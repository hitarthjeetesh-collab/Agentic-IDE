import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BootstrapAgent } from '../src/agent';
import { DesktopHostRuntime } from '../../workspace-host/src/desktop-runtime';
import { HostDaemonServer } from '../../workspace-host/src/daemon-server';
import { HostDaemonClient } from '../../workspace-host/src/daemon-client';

const tempRoots: string[] = [];
const agents: BootstrapAgent[] = [];
const runtimes: DesktopHostRuntime[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor<T>(
  check: () => Promise<T | undefined | false>,
  timeoutMs = 20_000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(
    `Timed out waiting for condition${lastError instanceof Error ? `: ${lastError.message}` : ''}`,
  );
}

function buildBackendBundle(version: string): string {
  const staging = tempDir('agentic-bundle-stage-');
  writeFileSync(
    path.join(staging, 'manifest.json'),
    JSON.stringify({ name: 'agentic-backend', version, entry: 'backend.mjs' }),
  );
  writeFileSync(path.join(staging, 'backend.mjs'), '// Test backend entry; the wrapper launches the real backend.\n');
  const bundle = path.join(tempDir('agentic-bundle-'), 'agentic-backend.tar.gz');
  execFileSync('tar', ['-czf', bundle, '-C', staging, 'manifest.json', 'backend.mjs']);
  return bundle;
}

function writeBackendLauncher(dir: string): string {
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  const launcher = path.join(dir, 'launch-backend.sh');
  writeFileSync(
    launcher,
    `#!/bin/sh\nexec "${repoRoot}/node_modules/.bin/tsx" "${repoRoot}/apps/backend/src/main.ts"\n`,
  );
  chmodSync(launcher, 0o700);
  return launcher;
}

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.stop().catch(() => undefined);
  for (const agent of agents.splice(0)) await agent.stop().catch(() => undefined);
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('headless bootstrap pairing and backend installation', () => {
  it('pairs with a factory setup code, installs the backend and hands off trust', async () => {
    const port = await freePort();
    const dataDir = tempDir('agentic-bootstrap-');
    const launcher = writeBackendLauncher(tempDir('agentic-launcher-'));
    const logs: string[] = [];
    const startAgent = async () => {
      const agent = new BootstrapAgent({
        dataDir,
        host: '127.0.0.1',
        port,
        serverName: 'Fresh AI Box',
        advertise: false,
        setupCode: '48219037',
        nodePath: launcher,
        log: (line) => logs.push(line),
      });
      agents.push(agent);
      await agent.start();
      return agent;
    };
    const agent = await startAgent();
    expect(agent.state).toBe('bootstrap');

    const profileRoot = tempDir('agentic-desktop-');
    const runtime = await DesktopHostRuntime.start({
      profileRoot,
      name: 'Test Desktop',
      discoveryEnabled: false,
      reconnectMinMs: 50,
      reconnectMaxMs: 150,
    });
    runtimes.push(runtime);

    // Wrong code is rejected and the pending session remains usable.
    const begun = await runtime.call('pairing.begin', { host: '127.0.0.1', port });
    expect(begun.source).toBe('setup-code');
    expect(begun.backend.id).toBe(agent.backendId);
    await expect(
      runtime.call('pairing.confirm', { pairingId: begun.pairingId, code: '00000000' }),
    ).rejects.toMatchObject({ code: 'PAIRING_CODE_INVALID' });
    const confirmed = await runtime.call('pairing.confirm', {
      pairingId: begun.pairingId,
      code: '48219037',
    });
    expect(confirmed.mode).toBe('bootstrap');
    expect(confirmed.trusted.fingerprint).toBe(agent.fingerprint);

    const onlineBootstrap = await waitFor(async () => {
      const status = await runtime.call('host.status', {});
      return status.connection.state === 'online' && status.connection.mode === 'bootstrap' ? status : undefined;
    });
    expect(onlineBootstrap.backends.trusted).toHaveLength(1);

    const devices = await runtime.call('backends.devices', {});
    expect(devices.mode).toBe('bootstrap');
    expect(devices.devices).toEqual([
      expect.objectContaining({ name: 'Test Desktop', current: true }),
    ]);

    // A second, unknown desktop cannot claim the box with the setup code once paired.
    const secondProfile = tempDir('agentic-desktop-2-');
    const secondRuntime = await DesktopHostRuntime.start({
      profileRoot: secondProfile,
      name: 'Intruder',
      discoveryEnabled: false,
      reconnectMinMs: 50,
      reconnectMaxMs: 150,
    });
    runtimes.push(secondRuntime);
    await expect(secondRuntime.call('pairing.begin', { host: '127.0.0.1', port })).rejects.toMatchObject({
      code: 'PAIRING_DISABLED',
    });

    const installEvents: Array<{ state: string; bytes: number; total: number }> = [];
    runtime.onNotification((notification) => {
      if (notification.type === 'install') {
        installEvents.push({
          state: notification.state,
          bytes: notification.bytesSent,
          total: notification.totalBytes,
        });
      }
    });

    const version = '0.1.0-test';
    const bundle = buildBackendBundle(version);
    const installed = await runtime.call('bootstrap.install', { version, artifactPath: bundle });
    expect(installed).toEqual({ installed: true, version });
    expect(installEvents.at(-1)?.state).toBe('complete');
    expect(agent.profile.installed?.version).toBe(version);

    // Bootstrap hands off to the installed backend on the same port/identity.
    const onlineBackend = await waitFor(async () => {
      const status = await runtime.call('host.status', {});
      return status.connection.state === 'online' && status.connection.mode === 'backend' ? status : undefined;
    }, 25_000);
    expect(onlineBackend.backends.trusted[0]?.backendId).toBe(agent.backendId);
    expect(agent.state).toBe('backend-running');

    const backendDevices = await runtime.call('backends.devices', {});
    expect(backendDevices.mode).toBe('backend');
    expect(backendDevices.devices).toEqual([
      expect.objectContaining({ name: 'Test Desktop', current: true }),
    ]);

    // Open a project and save a local file through the daemon-facing runtime API.
    const projectRoot = tempDir('agentic-project-');
    writeFileSync(path.join(projectRoot, 'hello.txt'), 'hello\n');
    const project = await runtime.call('projects.open', { root: projectRoot });
    const read = await runtime.call('files.read', { projectId: project.projectId, path: 'hello.txt' });
    expect(read.content).toBe('hello\n');
    const saved = await runtime.call('files.write', {
      projectId: project.projectId,
      path: 'hello.txt',
      content: 'hello offline\n',
      expectedRevision: read.revision,
    });
    expect(saved.changed).toBe(true);

    // Backend outage: the box goes offline while local editing continues.
    await agent.stop();
    await waitFor(async () => {
      const status = await runtime.call('host.status', {});
      return status.connection.state !== 'online';
    });
    const offlineRead = await runtime.call('files.read', { projectId: project.projectId, path: 'hello.txt' });
    expect(offlineRead.content).toBe('hello offline\n');
    const offlineSave = await runtime.call('files.write', {
      projectId: project.projectId,
      path: 'hello.txt',
      content: 'edited while offline\n',
      expectedRevision: offlineRead.revision,
    });
    expect(offlineSave.changed).toBe(true);

    // Reboot equivalent: a fresh bootstrap agent detects the installed bundle,
    // restarts the backend, and the desktop reconnects without re-pairing.
    const restarted = await startAgent();
    expect(restarted.state).toBe('backend-running');
    await waitFor(async () => {
      const status = await runtime.call('host.status', {});
      return status.connection.state === 'online' && status.connection.mode === 'backend';
    }, 25_000);
    const status = await runtime.call('host.status', {});
    expect(status.backends.trusted).toHaveLength(1);
    expect(status.projects.some((entry) => entry.projectId === project.projectId)).toBe(true);
    expect(
      await runtime.call('files.read', { projectId: project.projectId, path: 'hello.txt' }),
    ).toMatchObject({ content: 'edited while offline\n' });

    // Opening a pairing window from the trusted desktop authorizes another desktop.
    const window = await runtime.call('backends.openPairingWindow', {});
    expect(window.code).toMatch(/^\d{8}$/);
    const secondBegun = await secondRuntime.call('pairing.begin', { host: '127.0.0.1', port });
    expect(secondBegun.source).toBe('pairing-window');
    const secondConfirmed = await secondRuntime.call('pairing.confirm', {
      pairingId: secondBegun.pairingId,
      code: window.code,
    });
    expect(secondConfirmed.mode).toBe('backend');
    waitFor(async () => {
      const secondStatus = await secondRuntime.call('host.status', {});
      return secondStatus.connection.state === 'online' && secondStatus.connection.mode === 'backend';
    });
    const listed = await runtime.call('backends.devices', {});
    expect(listed.devices.some((device) => device.name === 'Intruder')).toBe(true);

    // Revoking removes the device and disconnects it.
    const intruder = listed.devices.find((device) => device.name === 'Intruder');
    expect(intruder).toBeTruthy();
    const revoked = await runtime.call('backends.revokeDevice', { deviceId: intruder!.deviceId });
    expect(revoked.revoked).toBe(true);
    expect(revoked.devices.some((device) => device.name === 'Intruder')).toBe(false);
    await waitFor(async () => {
      const secondStatus = await secondRuntime.call('host.status', {});
      return secondStatus.connection.state !== 'online';
    });

    expect(logs.some((line) => line.includes('Running backend') || line.includes('is running'))).toBe(true);
  }, 120_000);

  it('serves the host daemon over its authenticated local socket', async () => {
    const port = await freePort();
    const dataDir = tempDir('agentic-bootstrap-');
    const agent = new BootstrapAgent({
      dataDir,
      host: '127.0.0.1',
      port,
      serverName: 'Daemon AI Box',
      advertise: false,
      setupCode: '11223344',
      log: () => undefined,
    });
    agents.push(agent);
    await agent.start();

    const profileRoot = tempDir('agentic-daemon-');
    const runtime = await DesktopHostRuntime.start({
      profileRoot,
      name: 'Daemon Desktop',
      discoveryEnabled: false,
      reconnectMinMs: 50,
      reconnectMaxMs: 150,
    });
    runtimes.push(runtime);
    const server = new HostDaemonServer(runtime, profileRoot);
    await server.start();
    const client = new HostDaemonClient(profileRoot);
    try {
      const notifications: string[] = [];
      client.onNotification((notification) => notifications.push(notification.type));
      const status = await client.request('host.status', {});
      expect(status.device.name).toBe('Daemon Desktop');

      const begun = await client.request('pairing.begin', { host: '127.0.0.1', port });
      await expect(
        client.request('pairing.confirm', { pairingId: begun.pairingId, code: '99999999' }),
      ).rejects.toMatchObject({ code: 'PAIRING_CODE_INVALID' });
      // Invalid codes keep the pairing pending for retry.
      const retry = await client.request('pairing.cancel', { pairingId: begun.pairingId });
      expect(retry.cancelled).toBe(true);
      expect(notifications).toContain('changed');

      // A second daemon cannot steal the lock/socket.
      const secondServer = new HostDaemonServer(runtime, profileRoot);
      await expect(secondServer.start()).rejects.toMatchObject({ name: 'DaemonAlreadyRunningError' });
    } finally {
      client.close();
      await server.stop();
    }
  }, 30_000);
});
