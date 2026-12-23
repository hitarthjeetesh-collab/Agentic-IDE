import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PROTOCOL_VERSION,
  type HelloParams,
  type SequencedEvent,
  type TransportChannel,
} from '@agentic-ide/contracts';
import { RpcFailure, RpcPeer, connectWebSocket } from '@agentic-ide/rpc';
import {
  BackendClient,
  WorkspaceHostService,
  type ConnectionState,
} from '@agentic-ide/workspace-host';
import { BackendServer, BackendStore, WebSocketGateway, type Authenticator } from '../src';

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Test-only authenticator. Production connections use the pairing transport. */
const testAuthenticator: Authenticator = {
  authenticate(context) {
    const id = header(context.headers['x-test-device']);
    if (!id) return null;
    const isBackend = header(context.headers['x-test-kind']) === 'backend';
    return { deviceId: id, kind: isBackend ? 'backend' : 'desktop', name: `Device ${id}` };
  },
};

interface Harness {
  port: number;
  url: string;
  backend: BackendServer;
  gateway: WebSocketGateway;
  store: BackendStore;
}

async function startServer(options: { port?: number; dbPath: string }): Promise<Harness> {
  const store = new BackendStore(options.dbPath);
  const backend = new BackendServer({ store });
  const gateway = new WebSocketGateway({
    port: options.port ?? 0,
    backend,
    authenticator: testAuthenticator,
  });
  const { port } = await gateway.start();
  return { port, url: `ws://127.0.0.1:${port}`, backend, gateway, store };
}

async function connectPeer(
  url: string,
  deviceId: string,
  clientKind: HelloParams['client']['kind'],
  lastEventSeq?: number,
): Promise<RpcPeer> {
  const channel = await connectWebSocket(url, {
    'x-test-device': deviceId,
    'x-test-kind': clientKind === 'ui' ? 'ui' : 'host',
  });
  const peer = new RpcPeer(channel);
  await peer.request('system.hello', {
    protocolVersions: [PROTOCOL_VERSION],
    client: { id: deviceId, name: `Peer ${deviceId}`, kind: clientKind, version: '0.1.0' },
    capabilities: [],
    ...(lastEventSeq !== undefined ? { lastEventSeq } : {}),
  });
  return peer;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for condition');
}

let tempRoot: string;
let projectDir: string;
let profileRoot: string;
let dbPath: string;
let harness: Harness;
let host: WorkspaceHostService;
let client: BackendClient;
const peers: RpcPeer[] = [];

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agentic-backend-'));
  projectDir = path.join(tempRoot, 'project');
  profileRoot = path.join(tempRoot, 'host-profile');
  dbPath = path.join(tempRoot, 'backend', 'state.db');
  await mkdir(projectDir);
  await writeFile(path.join(projectDir, 'index.ts'), 'export const answer = 41;\n');
  harness = await startServer({ dbPath });
  host = new WorkspaceHostService({ deviceId: 'host-1', name: 'My PC', profileRoot });
  client = new BackendClient({
    host,
    appVersion: '0.1.0',
    reconnectMinMs: 20,
    reconnectMaxMs: 80,
    channelFactory: () =>
      connectWebSocket(harness.url, { 'x-test-device': 'host-1', 'x-test-kind': 'host' }),
  });
});

afterEach(async () => {
  for (const peer of peers.splice(0)) peer.close();
  await client.stop();
  host.closeAll();
  await harness.gateway.stop();
  harness.backend.stop();
  harness.store.close();
  await rm(tempRoot, { recursive: true, force: true });
});

describe('connected workspace', () => {
  it('registers an opened project and proxies file, history, snapshot and diff calls to the Host', async () => {
    const opened = await host.openProject(projectDir);
    client.start();
    await client.waitUntilOnline();

    const ui = await connectPeer(harness.url, 'ui-1', 'ui');
    peers.push(ui);

    const { projects } = await ui.request('projects.list', {});
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({ hostProjectId: opened.projectId, name: 'project', hostDeviceId: 'host-1' });
    const projectId = projects[0]!.id;

    const file = await ui.request('workspace.readFile', { projectId, path: 'index.ts' });
    expect(file.content).toBe('export const answer = 41;\n');

    const written = await ui.request('workspace.writeFile', {
      projectId,
      path: 'index.ts',
      content: 'export const answer = 42;\n',
      expectedRevision: file.revision,
      actor: 'coder',
    });
    expect(written.changed).toBe(true);
    expect(await readFile(path.join(projectDir, 'index.ts'), 'utf8')).toBe('export const answer = 42;\n');

    const snapshot = await ui.request('history.snapshot', {
      projectId,
      label: 'before running tests',
      taskId: 'task-1',
    });
    expect(snapshot.id).toMatch(/^[0-9a-f]{40,64}$/);

    const { entries } = await ui.request('history.log', { projectId, stream: 'history', limit: 10 });
    expect(entries.map((entry) => entry.kind)).toEqual(['baseline']);
    const snapshots = await ui.request('history.log', { projectId, stream: 'snapshots', limit: 10 });
    expect(snapshots.entries[0]).toMatchObject({ id: snapshot.id, message: 'before running tests' });

    const baseline = entries.find((entry) => entry.kind === 'baseline')!;
    const diff = await ui.request('history.diff', {
      projectId,
      from: baseline.id,
      to: snapshot.id,
      path: 'index.ts',
    });
    expect(diff.files[0]!.patch).toContain('+export const answer = 42;');
  });

  it('rejects stale writes with a conflict and never silently overwrites', async () => {
    await host.openProject(projectDir);
    client.start();
    await client.waitUntilOnline();
    const ui = await connectPeer(harness.url, 'ui-1', 'ui');
    peers.push(ui);
    const projectId = (await ui.request('projects.list', {})).projects[0]!.id;
    const file = await ui.request('workspace.readFile', { projectId, path: 'index.ts' });

    await ui.request('workspace.writeFile', {
      projectId,
      path: 'index.ts',
      content: 'first writer',
      expectedRevision: file.revision,
      actor: 'user',
    });
    await expect(
      ui.request('workspace.writeFile', {
        projectId,
        path: 'index.ts',
        content: 'second writer',
        expectedRevision: file.revision,
        actor: 'coder',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await readFile(path.join(projectDir, 'index.ts'), 'utf8')).toBe('first writer');
  });

  it('persists workspace change events and replays them after a UI disconnect', async () => {
    await host.openProject(projectDir);
    client.start();
    await client.waitUntilOnline();
    const firstUi = await connectPeer(harness.url, 'ui-1', 'ui');
    const projectId = (await firstUi.request('projects.list', {})).projects[0]!.id;
    const file = await firstUi.request('workspace.readFile', { projectId, path: 'index.ts' });
    const before = (await firstUi.request('events.subscribe', { afterSeq: 0 })).latestSeq;
    firstUi.close();

    await client.waitUntilOnline();
    // The backend writes through the Host; the result is committed to the event log.
    const liveUi = await connectPeer(harness.url, 'ui-2', 'ui');
    peers.push(liveUi);
    await liveUi.request('workspace.writeFile', {
      projectId,
      path: 'index.ts',
      content: 'export const answer = 43;\n',
      expectedRevision: file.revision,
      actor: 'coder',
    });
    await waitFor(async () => {
      const { latestSeq } = await liveUi.request('events.subscribe', { afterSeq: before });
      return latestSeq > before;
    });

    const reconnectUi = await connectPeer(harness.url, 'ui-1', 'ui', before);
    peers.push(reconnectUi);
    const replay = await reconnectUi.request('events.subscribe', { afterSeq: before });
    const changed = replay.events.find((event) => event.type === 'workspace.filesChanged');
    expect(changed?.payload).toMatchObject({
      projectId,
      changes: [{ path: 'index.ts', actor: 'coder', kind: 'modified' }],
    });
  });

  it('keeps events flowing to a connected UI through notifications', async () => {
    await host.openProject(projectDir);
    client.start();
    await client.waitUntilOnline();
    const ui = await connectPeer(harness.url, 'ui-1', 'ui');
    peers.push(ui);
    const received: SequencedEvent[] = [];
    ui.onNotification((method, params) => {
      if (method === 'events.event') received.push(params as SequencedEvent);
    });
    const projectId = (await ui.request('projects.list', {})).projects[0]!.id;
    const file = await ui.request('workspace.readFile', { projectId, path: 'index.ts' });
    await ui.request('workspace.writeFile', {
      projectId,
      path: 'index.ts',
      content: 'changed',
      expectedRevision: file.revision,
      actor: 'coder',
    });
    await waitFor(() => received.some((event) => event.type === 'workspace.filesChanged'));
  });

  it('reports the workspace as unavailable while the desktop Host is offline', async () => {
    await host.openProject(projectDir);
    client.start();
    await client.waitUntilOnline();
    const ui = await connectPeer(harness.url, 'ui-1', 'ui');
    peers.push(ui);
    const projectId = (await ui.request('projects.list', {})).projects[0]!.id;
    await client.stop();

    await expect(ui.request('workspace.readFile', { projectId, path: 'index.ts' })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      retryable: true,
    });
    await expect(ui.request('projects.list', {})).resolves.toMatchObject({ projects: [{ id: projectId }] });
  });

  it('reconnects after a backend restart, re-registers projects and continues serving calls', async () => {
    await host.openProject(projectDir);
    client.start();
    await client.waitUntilOnline();
    const states: ConnectionState[] = [];
    client.onStateChange((change) => states.push(change.state));

    const port = harness.port;
    await harness.gateway.stop();
    harness.backend.stop();
    harness.store.close();
    await waitFor(() => client.connectionState !== 'online');

    harness = await startServer({ port, dbPath });
    await waitFor(() => client.connectionState === 'online');
    expect(states).toContain('offline');

    const ui = await connectPeer(harness.url, 'ui-1', 'ui');
    peers.push(ui);
    const { projects } = await ui.request('projects.list', {});
    expect(projects).toHaveLength(1);
    const file = await ui.request('workspace.readFile', { projectId: projects[0]!.id, path: 'index.ts' });
    expect(file.content).toBe('export const answer = 41;\n');
  });

  it('refuses unpaired connections', async () => {
    const channel: TransportChannel = await connectWebSocket(harness.url);
    const peer = new RpcPeer(channel);
    peers.push(peer);
    await expect(
      peer.request('system.hello', {
        protocolVersions: [PROTOCOL_VERSION],
        client: { id: 'intruder', name: 'Intruder', kind: 'ui', version: '1' },
        capabilities: [],
      }),
    ).rejects.toBeInstanceOf(RpcFailure);
  });

  it('prevents a host from registering a project for another device or identity', async () => {
    const ui = await connectPeer(harness.url, 'ui-1', 'ui');
    peers.push(ui);
    await expect(
      ui.request('projects.register', {
        hostProjectId: 'x',
        name: 'x',
        rootPath: 'C:/x',
        hostDeviceId: 'other-host',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const channel = await connectWebSocket(harness.url, { 'x-test-device': 'host-1', 'x-test-kind': 'host' });
    const spoof = new RpcPeer(channel);
    peers.push(spoof);
    await expect(
      spoof.request('system.hello', {
        protocolVersions: [PROTOCOL_VERSION],
        client: { id: 'someone-else', name: 'Spoof', kind: 'workspace-host', version: '1' },
        capabilities: [],
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
