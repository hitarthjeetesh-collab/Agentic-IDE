import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  UPDATE_FAILURE_MESSAGE,
  updateHistoryEntrySchema,
  type SignedReleaseManifest,
  type UpdatePackageChunkParams,
  type UpdateStatus,
} from '@agentic-ide/contracts';
import {
  UpdateError,
  UpdateManager,
  readPersistedActiveInstallDir,
  type UpdateManagerOptions,
} from '../src';
import {
  TEST_PLATFORM,
  buildSignedManifest,
  chunkResult,
  defaultReleaseFiles,
  makeArchive,
  makeRelease,
  sha256,
  sleep,
  tempDir,
  waitFor,
  type ReleaseFixture,
} from './helpers';

const tempRoots: string[] = [];
const managers: UpdateManager[] = [];

function profile(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'agentic-profile-'));
  tempRoots.push(directory);
  return directory;
}

function track(manager: UpdateManager): UpdateManager {
  managers.push(manager);
  return manager;
}

function createManager(
  profileRoot: string,
  fixture: Pick<ReleaseFixture, 'manifest' | 'trustedKey'>,
  archive: Buffer,
  overrides: Partial<UpdateManagerOptions> = {},
  transport?: {
    manifest?: SignedReleaseManifest | null;
    fetchChunk?: UpdateManagerOptions['fetchChunk'];
  },
): UpdateManager {
  const fetchChunk: UpdateManagerOptions['fetchChunk'] =
    transport?.fetchChunk ??
    (async (params) => chunkResult(params, archive, fixture.manifest));
  return track(
    new UpdateManager({
      profileRoot,
      currentVersion: '0.1.0',
      platform: TEST_PLATFORM,
      trustedKeys: [fixture.trustedKey],
      fetchManifest: async () => (transport && 'manifest' in transport ? transport.manifest ?? null : fixture.manifest),
      fetchChunk,
      checkAiBox: async () => true,
      healthCheckRunner: async () => ({ ok: true, detail: 'Health check passed' }),
      diskFreeBytes: async () => 1024 * 1024 * 1024,
      chunkSize: 1024,
      startupGraceMs: 50,
      ...overrides,
    }),
  );
}

function updatesRoot(profileRoot: string): string {
  return path.join(profileRoot, 'updates');
}

function readState(profileRoot: string): Record<string, any> {
  return JSON.parse(readFileSync(path.join(updatesRoot(profileRoot), 'state.json'), 'utf8')) as Record<string, any>;
}

function readHistory(profileRoot: string): Array<Record<string, unknown>> {
  const historyPath = path.join(updatesRoot(profileRoot), 'history.jsonl');
  if (!existsSync(historyPath)) return [];
  return readFileSync(historyPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => updateHistoryEntrySchema.parse(JSON.parse(line)) as unknown as Record<string, unknown>);
}

function expectRolledBack(status: UpdateStatus, code: string): void {
  expect(status.failure?.message).toBe(UPDATE_FAILURE_MESSAGE);
  expect(status.failure?.code).toBe(code);
  expect(status.failure?.diagnosticsPath).toBeTruthy();
  expect(existsSync(status.failure!.diagnosticsPath)).toBe(true);
  expect(status.ready).toBeNull();
  expect(status.busy).toBe(false);
  expect(status.history[0]).toMatchObject({ outcome: 'rolled-back', errorCode: code });
}

afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('UpdateManager transactional updates', () => {
  it('downloads, verifies, stages, health-checks, activates and confirms a signed update', async () => {
    const fixture = makeRelease({ version: '0.2.0' });
    const profileRoot = profile();
    const manager = createManager(profileRoot, fixture, fixture.archive);

    const checked = await manager.checkForUpdates();
    expect(checked.state).toBe('available');
    expect(checked.available).toMatchObject({
      version: '0.2.0',
      currentVersion: '0.1.0',
      platform: TEST_PLATFORM,
    });
    expect(checked.lastCheckError).toBeNull();
    expect(checked.lastCheckedAt).not.toBeNull();

    const started = manager.startInstall('0.2.0');
    expect(started.busy).toBe(true);
    expect(started.state).toBe('downloading');

    const installed = await manager.waitForIdle();
    expect(installed.state).toBe('installed');
    expect(installed.ready).toMatchObject({ version: '0.2.0', previousVersion: '0.1.0' });
    expect(installed.ready?.installDir).toBe(installed.activeInstallDir);
    expect(installed.failure).toBeNull();
    expect(installed.currentVersion).toBe('0.1.0');

    const installDir = installed.ready!.installDir;
    expect(readFileSync(path.join(installDir, 'version.json'), 'utf8')).toContain('0.2.0');
    expect(readFileSync(path.join(installDir, 'main.cjs'), 'utf8')).toContain('0.2.0');
    expect(existsSync(path.join(updatesRoot(profileRoot), 'transaction.json'))).toBe(false);
    expect(existsSync(path.join(updatesRoot(profileRoot), 'update.lock'))).toBe(false);
    expect(readdirSync(path.join(updatesRoot(profileRoot), 'downloads'))).toEqual([]);
    expect(readdirSync(path.join(updatesRoot(profileRoot), 'staging'))).toEqual([]);

    const history = readHistory(profileRoot);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      outcome: 'installed',
      version: '0.2.0',
      previousVersion: '0.1.0',
      manifestVerified: true,
      packageVerified: true,
      filesVerified: true,
    });
    expect(readPersistedActiveInstallDir(profileRoot)).toBe(installDir);

    // Simulate clicking "Restart now" and the relaunched desktop reporting its version.
    const restarting = manager.beginRestart('0.2.0');
    expect(restarting.ready?.version).toBe('0.2.0');
    expect(readState(profileRoot).restartRequested).toMatchObject({ version: '0.2.0' });
    manager.dispose();

    const relaunched = createManager(profileRoot, fixture, fixture.archive, { currentVersion: '0.2.0' });
    expect(relaunched.status().ready?.version).toBe('0.2.0');
    const confirmed = relaunched.confirmStartup('0.2.0');
    expect(confirmed.ready).toBeNull();
    expect(confirmed.failure).toBeNull();
    expect(confirmed.currentVersion).toBe('0.2.0');
    expect(confirmed.activeInstallDir).toBe(installDir);
    expect(confirmed.available).toBeNull();
    expect(confirmed.history[0]).toMatchObject({ outcome: 'installed', version: '0.2.0' });
    expect(readState(profileRoot)).toMatchObject({
      active: { version: '0.2.0', dir: installDir },
      pendingRestart: null,
      restartRequested: null,
    });
  });

  it('keeps the working install intact across sequential updates', async () => {
    const firstFixture = makeRelease({ version: '0.2.0' });
    const profileRoot = profile();
    const first = createManager(profileRoot, firstFixture, firstFixture.archive);
    await first.checkForUpdates();
    first.startInstall();
    const firstReady = await first.waitForIdle();
    const firstDir = firstReady.ready!.installDir;
    first.beginRestart();
    first.confirmStartup('0.2.0');
    first.dispose();

    const secondFixture = makeRelease({ version: '0.3.0' });
    const second = createManager(profileRoot, secondFixture, secondFixture.archive, {
      currentVersion: '0.2.0',
    });
    await second.checkForUpdates();
    second.startInstall();
    const secondReady = await second.waitForIdle();
    const secondDir = secondReady.ready!.installDir;
    expect(secondDir).not.toBe(firstDir);
    expect(readFileSync(path.join(firstDir, 'version.json'), 'utf8')).toContain('0.2.0');
    expect(readFileSync(path.join(secondDir, 'version.json'), 'utf8')).toContain('0.3.0');
    expect(secondReady.failure).toBeNull();
    second.beginRestart();
    const confirmed = second.confirmStartup('0.3.0');
    expect(confirmed.activeInstallDir).toBe(secondDir);
    expect(existsSync(path.join(firstDir, 'main.cjs'))).toBe(true);
  });

  it('rejects an update package whose SHA-256 does not match the signed manifest', async () => {
    const fixture = makeRelease({ version: '0.2.0' });
    const profileRoot = profile();
    const tampered = Buffer.from(fixture.archive);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    const manager = createManager(profileRoot, fixture, fixture.archive, {}, {
      fetchChunk: async (params) => chunkResult(params, tampered, fixture.manifest),
    });

    await manager.checkForUpdates();
    manager.startInstall();
    const status = await manager.waitForIdle();

    expectRolledBack(status, 'HASH_MISMATCH');
    expect(status.failure?.stage).toBe('verifying');
    expect(status.activeInstallDir).toBeNull();
    expect(status.ready).toBeNull();
    expect(status.available?.version).toBe('0.2.0');
    expect(readState(profileRoot).active).toEqual({ version: '0.1.0', dir: null });
    expect(existsSync(path.join(updatesRoot(profileRoot), 'versions'))).toBe(true);
    expect(readdirSync(path.join(updatesRoot(profileRoot), 'versions'))).toEqual([]);
    expect(existsSync(path.join(updatesRoot(profileRoot), 'transaction.json'))).toBe(false);
    expect(existsSync(path.join(updatesRoot(profileRoot), 'update.lock'))).toBe(false);
  });

  it('fails closed for untrusted signatures, tampered manifests and missing trusted keys', async () => {
    const profileRoot = profile();
    const trustedFixture = makeRelease({ version: '0.2.0' });
    const untrustedFixture = makeRelease({ version: '0.2.0' });

    const untrustedManager = createManager(profileRoot, trustedFixture, trustedFixture.archive, {}, {
      manifest: untrustedFixture.manifest,
    });
    const untrusted = await untrustedManager.checkForUpdates();
    expect(untrusted.available).toBeNull();
    expect(untrusted.lastCheckError).toMatch(/untrusted|signature/i);
    expect(untrusted.state).toBe('idle');
    expect(() => untrustedManager.startInstall()).toThrow(/No update is available/);

    const tampered = JSON.parse(JSON.stringify(trustedFixture.manifest)) as SignedReleaseManifest;
    tampered.payload.notes = 'Tampered release notes';
    const tamperedManager = createManager(profileRoot, trustedFixture, trustedFixture.archive, {}, {
      manifest: tampered,
    });
    const tamperedStatus = await tamperedManager.checkForUpdates();
    expect(tamperedStatus.available).toBeNull();
    expect(tamperedStatus.lastCheckError).toMatch(/signature/i);

    const noKeys = createManager(
      profileRoot,
      trustedFixture,
      trustedFixture.archive,
      { trustedKeys: [] },
    );
    const noKeysStatus = await noKeys.checkForUpdates();
    expect(noKeysStatus.available).toBeNull();
    expect(noKeysStatus.lastCheckError).toMatch(/signing keys/i);
  });

  it('rolls back cleanly when the download is interrupted and can be retried', async () => {
    const fixture = makeRelease({ version: '0.2.0', large: true });
    const profileRoot = profile();
    let failDownloads = true;
    const manager = createManager(profileRoot, fixture, fixture.archive, { chunkSize: 1024 }, {
      fetchChunk: async (params: UpdatePackageChunkParams) => {
        if (failDownloads && params.offset >= 1024) throw new Error('simulated network drop');
        return chunkResult(params, fixture.archive, fixture.manifest);
      },
    });

    await manager.checkForUpdates();
    manager.startInstall();
    const failed = await manager.waitForIdle();

    expectRolledBack(failed, 'DOWNLOAD_FAILED');
    expect(failed.failure?.detail).toMatch(/interrupted/i);
    expect(failed.failure?.stage).toBe('downloading');
    expect(failed.activeInstallDir).toBeNull();
    expect(readdirSync(path.join(updatesRoot(profileRoot), 'downloads'))).toEqual([]);
    expect(existsSync(path.join(updatesRoot(profileRoot), 'transaction.json'))).toBe(false);
    expect(existsSync(path.join(updatesRoot(profileRoot), 'update.lock'))).toBe(false);

    failDownloads = false;
    manager.startInstall('0.2.0');
    const retried = await manager.waitForIdle();
    expect(retried.failure).toBeNull();
    expect(retried.ready?.version).toBe('0.2.0');
    expect(retried.state).toBe('installed');
  });

  it('cancels an in-flight download without marking it as a failure', async () => {
    const fixture = makeRelease({ version: '0.2.0', large: true });
    const profileRoot = profile();
    let releaseChunk!: () => void;
    const chunkGate = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let calls = 0;
    const manager = createManager(profileRoot, fixture, fixture.archive, { chunkSize: 1024 }, {
      fetchChunk: async (params) => {
        calls += 1;
        if (calls === 1) {
          markStarted();
          await chunkGate;
        }
        return chunkResult(params, fixture.archive, fixture.manifest);
      },
    });

    await manager.checkForUpdates();
    manager.startInstall();
    await started;
    const cancelling = manager.cancel();
    expect(cancelling.progress?.message).toMatch(/Cancelling/);
    releaseChunk();
    const status = await manager.waitForIdle();

    expect(status.failure).toBeNull();
    expect(status.ready).toBeNull();
    expect(status.activeInstallDir).toBeNull();
    expect(status.state).toBe('available');
    expect(status.history[0]).toMatchObject({ outcome: 'cancelled', errorCode: 'CANCELLED' });
    expect(readdirSync(path.join(updatesRoot(profileRoot), 'downloads'))).toEqual([]);
    expect(existsSync(path.join(updatesRoot(profileRoot), 'update.lock'))).toBe(false);
    expect(existsSync(path.join(updatesRoot(profileRoot), 'transaction.json'))).toBe(false);
  });

  it('refuses to install when there is not enough disk space for download or staging', async () => {
    const fixture = makeRelease({ version: '0.2.0' });
    const downloadProfile = profile();
    const noDisk = createManager(downloadProfile, fixture, fixture.archive, {
      diskFreeBytes: async () => 1024 * 1024,
    });
    await noDisk.checkForUpdates();
    noDisk.startInstall();
    const downloadFailure = await noDisk.waitForIdle();
    expectRolledBack(downloadFailure, 'INSUFFICIENT_DISK');
    expect(downloadFailure.failure?.stage).toBe('downloading');
    expect(downloadFailure.activeInstallDir).toBeNull();

    const stagingProfile = profile();
    let diskChecks = 0;
    const tightStaging = createManager(stagingProfile, fixture, fixture.archive, {
      diskFreeBytes: async () => {
        diskChecks += 1;
        return diskChecks === 1 ? 1024 * 1024 * 1024 : 1024 * 1024;
      },
    });
    await tightStaging.checkForUpdates();
    tightStaging.startInstall();
    const stagingFailure = await tightStaging.waitForIdle();
    expectRolledBack(stagingFailure, 'INSUFFICIENT_DISK');
    expect(stagingFailure.failure?.stage).toBe('staging');
    expect(stagingFailure.activeInstallDir).toBeNull();
  });

  it('rolls back when the package cannot be unpacked or files do not match the manifest', async () => {
    const corruptProfile = profile();
    const key = makeRelease().key;
    const files = defaultReleaseFiles('0.2.0');
    const corruptArchive = Buffer.from('this is not a valid gzip archive');
    const corruptManifest = buildSignedManifest({
      version: '0.2.0',
      archive: corruptArchive,
      files,
      key,
    });
    const corrupt = createManager(
      corruptProfile,
      { manifest: corruptManifest, trustedKey: { keyId: key.keyId, publicKey: key.publicKey } },
      corruptArchive,
    );
    await corrupt.checkForUpdates();
    corrupt.startInstall();
    const corruptStatus = await corrupt.waitForIdle();
    expectRolledBack(corruptStatus, 'TAR_FAILED');
    expect(corruptStatus.failure?.stage).toBe('staging');
    expect(corruptStatus.activeInstallDir).toBeNull();

    const mismatchProfile = profile();
    const originalFiles = defaultReleaseFiles('0.2.0');
    const tamperedFiles = { ...originalFiles, 'main.cjs': 'console.log("tampered");\n' };
    const tamperedArchive = makeArchive(tamperedFiles);
    // The archive hash is signed, but one extracted file hash is not.
    const mismatchManifest = buildSignedManifest({
      version: '0.2.0',
      archive: tamperedArchive,
      files: originalFiles,
      key,
    });
    const mismatch = createManager(
      mismatchProfile,
      { manifest: mismatchManifest, trustedKey: { keyId: key.keyId, publicKey: key.publicKey } },
      tamperedArchive,
    );
    await mismatch.checkForUpdates();
    mismatch.startInstall();
    const mismatchStatus = await mismatch.waitForIdle();
    expectRolledBack(mismatchStatus, 'FILE_HASH_MISMATCH');
    expect(mismatchStatus.failure?.stage).toBe('staging');
    expect(mismatchStatus.activeInstallDir).toBeNull();
  });

  it('rejects a package whose version.json disagrees with the signed manifest version', async () => {
    const fixture = makeRelease({
      version: '0.2.0',
      files: { 'version.json': `${JSON.stringify({ version: '0.1.0' })}\n` },
    });
    const profileRoot = profile();
    const manager = createManager(profileRoot, fixture, fixture.archive);
    await manager.checkForUpdates();
    manager.startInstall();
    const status = await manager.waitForIdle();
    expectRolledBack(status, 'VERSION_MISMATCH');
    expect(status.failure?.stage).toBe('staging');
    expect(status.activeInstallDir).toBeNull();
  });

  it('rolls back when the staged health check fails', async () => {
    const fixture = makeRelease({ version: '0.2.0' });
    const profileRoot = profile();
    const manager = createManager(profileRoot, fixture, fixture.archive, {
      healthCheckRunner: async () => ({
        ok: false,
        detail: 'renderer failed to mount',
        exitCode: 1,
        stderr: 'missing asset',
      }),
    });
    await manager.checkForUpdates();
    manager.startInstall();
    const status = await manager.waitForIdle();

    expectRolledBack(status, 'HEALTH_CHECK_FAILED');
    expect(status.failure?.stage).toBe('health-checking');
    expect(status.failure?.detail).toContain('renderer failed to mount');
    expect(status.activeInstallDir).toBeNull();
    expect(readdirSync(path.join(updatesRoot(profileRoot), 'versions'))).toEqual([]);
    expect(status.history[0]).toMatchObject({
      failedStage: 'health-checking',
      healthCheck: 'renderer failed to mount',
    });
    const diagnostics = JSON.parse(readFileSync(status.failure!.diagnosticsPath, 'utf8')) as Record<string, any>;
    expect(diagnostics.outcome).toBe('rolled-back');
    expect(diagnostics.healthCheck.ok).toBe(false);
  });

  it('rolls back when AI Box communication cannot be confirmed after staging', async () => {
    const fixture = makeRelease({ version: '0.2.0' });
    const profileRoot = profile();
    const manager = createManager(profileRoot, fixture, fixture.archive, {
      checkAiBox: async () => false,
    });
    await manager.checkForUpdates();
    manager.startInstall();
    const status = await manager.waitForIdle();

    expectRolledBack(status, 'AI_BOX_CHECK_FAILED');
    expect(status.failure?.stage).toBe('ai-box-check');
    expect(status.activeInstallDir).toBeNull();
    expect(readdirSync(path.join(updatesRoot(profileRoot), 'versions'))).toEqual([]);
    const diagnostics = JSON.parse(readFileSync(status.failure!.diagnosticsPath, 'utf8')) as Record<string, any>;
    expect(diagnostics.aiBoxCheck).toMatchObject({ ok: false });
    expect(status.history[0]).toMatchObject({
      failedStage: 'ai-box-check',
      aiBoxCheck: expect.stringContaining('AI Box'),
    });
  });

  it('automatically restores the previous version when the relaunched app does not confirm startup in time', async () => {
    const fixture = makeRelease({ version: '0.2.0' });
    const profileRoot = profile();
    const manager = createManager(profileRoot, fixture, fixture.archive, { startupGraceMs: 30 });
    await manager.checkForUpdates();
    manager.startInstall();
    const installed = await manager.waitForIdle();
    const installDir = installed.ready!.installDir;
    const transactionId = installed.ready!.transactionId;
    manager.beginRestart('0.2.0');

    await waitFor(() => manager.status().failure?.code === 'STARTUP_TIMEOUT', 3000);
    const status = manager.status();
    expectRolledBack(status, 'STARTUP_TIMEOUT');
    expect(status.failure?.stage).toBe('startup');
    expect(status.currentVersion).toBe('0.1.0');
    expect(status.activeInstallDir).toBeNull();
    expect(existsSync(installDir)).toBe(false);
    const startupDiagnostics = path.join(
      updatesRoot(profileRoot),
      'diagnostics',
      `${transactionId}-startup.json`,
    );
    expect(existsSync(startupDiagnostics)).toBe(true);
    expect(status.history[0]).toMatchObject({
      outcome: 'rolled-back',
      failedStage: 'startup',
      errorCode: 'STARTUP_TIMEOUT',
    });
    expect(readState(profileRoot)).toMatchObject({
      active: { version: '0.1.0', dir: null },
      pendingRestart: null,
      restartRequested: null,
    });
  });

  it('restores the previous version when the relaunch crashes and the old version starts instead', async () => {
    const fixture = makeRelease({ version: '0.2.0' });
    const profileRoot = profile();
    const manager = createManager(profileRoot, fixture, fixture.archive);
    await manager.checkForUpdates();
    manager.startInstall();
    const installed = await manager.waitForIdle();
    const installDir = installed.ready!.installDir;
    manager.beginRestart('0.2.0');
    manager.dispose();

    // A new daemon starting with the old version means the staged version never came up.
    const recovered = createManager(profileRoot, fixture, fixture.archive, { currentVersion: '0.1.0' });
    const status = recovered.status();
    expectRolledBack(status, 'STARTUP_FAILED');
    expect(status.failure?.stage).toBe('startup');
    expect(status.currentVersion).toBe('0.1.0');
    expect(status.activeInstallDir).toBeNull();
    expect(existsSync(installDir)).toBe(false);
    expect(status.history[0]).toMatchObject({
      outcome: 'rolled-back',
      failedStage: 'startup',
      errorCode: 'STARTUP_FAILED',
    });
  });

  it('allows the relaunched app to report an explicit startup failure', async () => {
    const fixture = makeRelease({ version: '0.2.0' });
    const profileRoot = profile();
    const manager = createManager(profileRoot, fixture, fixture.archive);
    await manager.checkForUpdates();
    manager.startInstall();
    const installed = await manager.waitForIdle();
    manager.beginRestart('0.2.0');
    const status = manager.reportStartupFailure('window failed to initialise');
    expectRolledBack(status, 'STARTUP_FAILED');
    expect(status.failure?.detail).toBe('window failed to initialise');
    expect(status.failure?.stage).toBe('startup');
  });

  it('recovers from power loss before activation by rolling back and preserving diagnostics', () => {
    const profileRoot = profile();
    const root = updatesRoot(profileRoot);
    const versionsDir = path.join(root, 'versions');
    const installDir = path.join(versionsDir, '0.2.0-abc123def456');
    for (const directory of [versionsDir, path.join(root, 'staging'), path.join(root, 'downloads'), path.join(root, 'diagnostics')]) {
      mkdirSync(directory, { recursive: true });
    }
    mkdirSync(installDir, { recursive: true });
    writeFileSync(path.join(installDir, 'main.cjs'), 'console.log("half installed");\n');
    writeFileSync(
      path.join(root, 'state.json'),
      JSON.stringify({
        v: 1,
        active: { version: '0.1.0', dir: null },
        previous: null,
        pendingRestart: null,
        restartRequested: null,
        dismissedVersion: null,
        lastFailure: null,
      }),
    );
    writeFileSync(
      path.join(root, 'transaction.json'),
      JSON.stringify({
        v: 1,
        id: 'txn-power-loss',
        version: '0.2.0',
        previousVersion: '0.1.0',
        previousActive: { version: '0.1.0', dir: null },
        phase: 'installing',
        startedAt: new Date().toISOString(),
        installDir,
        packageSha256: sha256('package'),
      }),
    );
    writeFileSync(
      path.join(root, 'update.lock'),
      JSON.stringify({ pid: 999_999_999, transactionId: 'txn-power-loss', startedAt: new Date().toISOString() }),
    );

    const fixture = makeRelease({ version: '0.2.0' });
    const recovered = createManager(profileRoot, fixture, fixture.archive, { currentVersion: '0.1.0' });
    const status = recovered.status();
    expect(status.failure?.message).toBe(UPDATE_FAILURE_MESSAGE);
    expect(status.failure?.code).toBe('POWER_LOSS');
    expect(status.failure?.attemptedVersion).toBe('0.2.0');
    expect(status.activeInstallDir).toBeNull();
    expect(status.ready).toBeNull();
    expect(existsSync(installDir)).toBe(false);
    expect(existsSync(path.join(root, 'transaction.json'))).toBe(false);
    expect(existsSync(path.join(root, 'update.lock'))).toBe(false);
    const history = readHistory(profileRoot);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      outcome: 'interrupted',
      errorCode: 'POWER_LOSS',
      version: '0.2.0',
      previousVersion: '0.1.0',
    });
    const diagnostics = JSON.parse(readFileSync(status.failure!.diagnosticsPath, 'utf8')) as Record<string, any>;
    expect(diagnostics.outcome).toBe('interrupted');
    expect(diagnostics.error.code).toBe('POWER_LOSS');
  });

  it('keeps a committed update after power loss and finishes its bookkeeping', () => {
    const profileRoot = profile();
    const root = updatesRoot(profileRoot);
    const versionsDir = path.join(root, 'versions');
    const installDir = path.join(versionsDir, '0.2.0-committed');
    for (const directory of [versionsDir, path.join(root, 'staging'), path.join(root, 'downloads'), path.join(root, 'diagnostics')]) {
      mkdirSync(directory, { recursive: true });
    }
    mkdirSync(installDir, { recursive: true });
    writeFileSync(path.join(installDir, 'main.cjs'), 'console.log("committed");\n');
    const ready = {
      version: '0.2.0',
      previousVersion: '0.1.0',
      installedAt: new Date().toISOString(),
      transactionId: 'txn-committed',
      installDir,
    };
    writeFileSync(
      path.join(root, 'state.json'),
      JSON.stringify({
        v: 1,
        active: { version: '0.2.0', dir: installDir },
        previous: null,
        pendingRestart: ready,
        restartRequested: null,
        dismissedVersion: null,
        lastFailure: null,
      }),
    );
    writeFileSync(
      path.join(root, 'transaction.json'),
      JSON.stringify({
        v: 1,
        id: 'txn-committed',
        version: '0.2.0',
        previousVersion: '0.1.0',
        previousActive: { version: '0.1.0', dir: null },
        phase: 'activating',
        startedAt: new Date().toISOString(),
        installDir,
        packageSha256: sha256('package'),
      }),
    );
    writeFileSync(
      path.join(root, 'update.lock'),
      JSON.stringify({ pid: 999_999_999, transactionId: 'txn-committed', startedAt: new Date().toISOString() }),
    );

    const fixture = makeRelease({ version: '0.2.0' });
    const recovered = createManager(profileRoot, fixture, fixture.archive, { currentVersion: '0.1.0' });
    const status = recovered.status();
    expect(status.failure).toBeNull();
    expect(status.ready).toEqual(ready);
    expect(status.activeInstallDir).toBe(installDir);
    expect(existsSync(installDir)).toBe(true);
    expect(existsSync(path.join(root, 'transaction.json'))).toBe(false);
    expect(existsSync(path.join(root, 'update.lock'))).toBe(false);
    expect(readHistory(profileRoot)).toHaveLength(1);
    expect(readHistory(profileRoot)[0]).toMatchObject({
      outcome: 'installed',
      transactionId: 'txn-committed',
      version: '0.2.0',
    });
  });

  it('prevents concurrent updates in the same process and clears stale locks', async () => {
    const fixture = makeRelease({ version: '0.2.0', large: true });
    const profileRoot = profile();
    let releaseChunk!: () => void;
    const chunkGate = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    let firstChunk = true;

    const first = createManager(profileRoot, fixture, fixture.archive, { chunkSize: 1024 }, {
      fetchChunk: async (params) => {
        if (firstChunk) {
          firstChunk = false;
          markLocked();
          await chunkGate;
        }
        return chunkResult(params, fixture.archive, fixture.manifest);
      },
    });
    const second = createManager(profileRoot, fixture, fixture.archive, { chunkSize: 1024 });
    await first.checkForUpdates();
    await second.checkForUpdates();

    // Both managers now share this process and profile root.
    first.startInstall();
    await locked;
    expect(existsSync(path.join(updatesRoot(profileRoot), 'update.lock'))).toBe(true);
    expect(() => second.startInstall()).toThrow(UpdateError);
    try {
      second.startInstall();
    } catch (error) {
      expect((error as UpdateError).code).toBe('CONFLICT');
    }
    expect(() => first.startInstall()).toThrow(/already in progress/);
    releaseChunk();
    const result = await first.waitForIdle();
    expect(result.ready?.version).toBe('0.2.0');
    expect(existsSync(path.join(updatesRoot(profileRoot), 'update.lock'))).toBe(false);

    // A dead process's lock file must not permanently block future updates.
    const staleProfile = profile();
    const staleRoot = updatesRoot(staleProfile);
    mkdirSync(staleRoot, { recursive: true });
    writeFileSync(
      path.join(staleRoot, 'update.lock'),
      JSON.stringify({ pid: 999_999_999, transactionId: 'dead', startedAt: new Date().toISOString() }),
    );
    const recover = createManager(staleProfile, fixture, fixture.archive, { chunkSize: 1024 });
    await recover.checkForUpdates();
    recover.startInstall();
    const recovered = await recover.waitForIdle();
    expect(recovered.failure).toBeNull();
    expect(recovered.ready?.version).toBe('0.2.0');
  });

  it('reports up-to-date status, persists dismissal and clears it for a newer version', async () => {
    const profileRoot = profile();
    const sameVersion = makeRelease({ version: '0.1.0' });
    const fixture = makeRelease({ version: '0.2.0' });
    let currentManifest: SignedReleaseManifest | null = sameVersion.manifest;
    const manager = track(
      new UpdateManager({
        profileRoot,
        currentVersion: '0.1.0',
        platform: TEST_PLATFORM,
        trustedKeys: [sameVersion.trustedKey, fixture.trustedKey],
        fetchManifest: async () => currentManifest,
        fetchChunk: async (params) => chunkResult(params, fixture.archive, fixture.manifest),
        checkAiBox: async () => true,
        healthCheckRunner: async () => ({ ok: true, detail: 'ok' }),
        diskFreeBytes: async () => 1024 * 1024 * 1024,
      }),
    );

    const upToDate = await manager.checkForUpdates();
    expect(upToDate.state).toBe('up-to-date');
    expect(upToDate.available).toBeNull();

    currentManifest = fixture.manifest;
    const available = await manager.checkForUpdates();
    expect(available.state).toBe('available');
    expect(available.available?.version).toBe('0.2.0');
    const dismissed = manager.dismiss('0.2.0');
    expect(dismissed.dismissedVersion).toBe('0.2.0');
    const rechecked = await manager.checkForUpdates();
    expect(rechecked.available?.version).toBe('0.2.0');
    expect(rechecked.dismissedVersion).toBe('0.2.0');

    const newer = makeRelease({ version: '0.3.0', key: fixture.key });
    currentManifest = newer.manifest;
    const cleared = await manager.checkForUpdates();
    expect(cleared.available?.version).toBe('0.3.0');
    expect(cleared.dismissedVersion).toBeNull();
  });

  it('rejects installs while a check is in flight and lets the check finish cleanly', async () => {
    const fixture = makeRelease({ version: '0.2.0' });
    const profileRoot = profile();
    let releaseCheck!: () => void;
    const checkGate = new Promise<void>((resolve) => {
      releaseCheck = resolve;
    });
    let markCheckStarted!: () => void;
    const checkStarted = new Promise<void>((resolve) => {
      markCheckStarted = resolve;
    });
    const manager = createManager(profileRoot, fixture, fixture.archive, {
      fetchManifest: async () => {
        markCheckStarted();
        await checkGate;
        return fixture.manifest;
      },
    });

    const pendingCheck = manager.checkForUpdates();
    await checkStarted;
    expect(manager.status().state).toBe('checking');
    expect(() => manager.startInstall()).toThrow(/check is already in progress/i);
    releaseCheck();
    const checked = await pendingCheck;
    expect(checked.state).toBe('available');
    expect(checked.available?.version).toBe('0.2.0');
    expect(checked.busy).toBe(false);

    // The check's finally block must not clear state belonging to a new install.
    manager.startInstall();
    const installed = await manager.waitForIdle();
    expect(installed.ready?.version).toBe('0.2.0');
    expect(installed.failure).toBeNull();
  });

  it('does not treat non-newer manifests as available and preserves dismissal state', async () => {
    const profileRoot = profile();
    const current = makeRelease({ version: '0.2.0' });
    const older = makeRelease({ version: '0.1.0', key: current.key });
    const newer = makeRelease({ version: '0.3.0', key: current.key });
    let currentManifest: SignedReleaseManifest | null = current.manifest;
    const manager = createManager(profileRoot, current, current.archive, {
      trustedKeys: [current.trustedKey],
      fetchManifest: async () => currentManifest,
    });

    const available = await manager.checkForUpdates();
    expect(available.available?.version).toBe('0.2.0');
    expect(manager.dismiss('0.2.0').dismissedVersion).toBe('0.2.0');

    // A stale manifest that is not newer must clear availability without
    // clearing the dismissal recorded for the newer version.
    currentManifest = older.manifest;
    const olderStatus = await manager.checkForUpdates();
    expect(olderStatus.state).toBe('up-to-date');
    expect(olderStatus.available).toBeNull();
    expect(olderStatus.dismissedVersion).toBe('0.2.0');

    currentManifest = newer.manifest;
    const newerStatus = await manager.checkForUpdates();
    expect(newerStatus.available?.version).toBe('0.3.0');
    expect(newerStatus.dismissedVersion).toBeNull();
  });

  it('ignores stale dismiss requests for versions that are not currently offered', async () => {
    const fixture = makeRelease({ version: '0.2.0' });
    const profileRoot = profile();
    const manager = createManager(profileRoot, fixture, fixture.archive);
    expect(manager.dismiss('0.2.0').dismissedVersion).toBeNull();
    await manager.checkForUpdates();
    expect(manager.dismiss('0.1.0').dismissedVersion).toBeNull();
    expect(manager.dismiss('0.2.0').dismissedVersion).toBe('0.2.0');
    expect(manager.dismiss('0.3.0').dismissedVersion).toBe('0.2.0');
  });

  it('records the offending manifest in invalid-manifest check diagnostics', async () => {
    const profileRoot = profile();
    const fixture = makeRelease({ version: '0.2.0' });
    const wrongPlatform = makeRelease({ version: '0.2.0', key: fixture.key, platform: 'win32-x64' });
    const manager = createManager(profileRoot, fixture, fixture.archive, {
      trustedKeys: [fixture.trustedKey],
      fetchManifest: async () => wrongPlatform.manifest,
    });

    const status = await manager.checkForUpdates();
    expect(status.available).toBeNull();
    expect(status.lastCheckError).toMatch(/win32-x64, expected linux-test/);
    const diagnosticsDir = path.join(updatesRoot(profileRoot), 'diagnostics');
    const checkFiles = readdirSync(diagnosticsDir).filter((name) => name.startsWith('check-'));
    expect(checkFiles.length).toBeGreaterThan(0);
    const diagnostic = JSON.parse(readFileSync(path.join(diagnosticsDir, checkFiles[0]!), 'utf8')) as Record<string, any>;
    expect(diagnostic.reason).toMatch(/win32-x64, expected linux-test/);
    expect(diagnostic.manifest?.payload?.version).toBe('0.2.0');
    expect(diagnostic.manifest?.payload?.platform).toBe('win32-x64');
  });

  it('quarantines a corrupt state.json containing JSON null', () => {
    const profileRoot = profile();
    const root = updatesRoot(profileRoot);
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, 'state.json'), 'null\n');
    const fixture = makeRelease({ version: '0.2.0' });
    const manager = createManager(profileRoot, fixture, fixture.archive);

    const diagnosticsDir = path.join(root, 'diagnostics');
    const quarantined = readdirSync(diagnosticsDir).filter((name) => name.startsWith('corrupt-state-'));
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(path.join(diagnosticsDir, quarantined[0]!), 'utf8')).toBe('null\n');
    expect(readState(profileRoot)).toMatchObject({
      active: { version: '0.1.0', dir: null },
      pendingRestart: null,
    });
    expect(manager.status().state).toBe('idle');
  });

  it('does not steal a fresh unreadable lock but clears it once it is stale', async () => {
    const fixture = makeRelease({ version: '0.2.0' });
    const profileRoot = profile();
    const root = updatesRoot(profileRoot);
    mkdirSync(root, { recursive: true });
    const lockPath = path.join(root, 'update.lock');
    writeFileSync(lockPath, '');

    const manager = createManager(profileRoot, fixture, fixture.archive);
    await manager.checkForUpdates();
    expect(() => manager.startInstall()).toThrow(/already installing/i);

    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    manager.startInstall();
    const result = await manager.waitForIdle();
    expect(result.ready?.version).toBe('0.2.0');
    expect(existsSync(lockPath)).toBe(false);
  });

  it('does not mutate startup recovery state while another updater holds the lock', () => {
    const profileRoot = profile();
    const root = updatesRoot(profileRoot);
    const installDir = path.join(root, 'versions', '0.2.0-external');
    mkdirSync(installDir, { recursive: true });
    writeFileSync(path.join(installDir, 'main.cjs'), 'console.log("0.2.0");\n');
    const ready = {
      version: '0.2.0',
      previousVersion: '0.1.0',
      installedAt: new Date().toISOString(),
      transactionId: 'txn-external',
      installDir,
    };
    writeFileSync(
      path.join(root, 'state.json'),
      JSON.stringify({
        v: 1,
        active: { version: '0.2.0', dir: installDir },
        previous: null,
        pendingRestart: ready,
        restartRequested: { version: '0.2.0', transactionId: 'txn-external', requestedAt: new Date().toISOString() },
        dismissedVersion: null,
        lastFailure: null,
      }),
    );
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
    writeFileSync(
      path.join(root, 'update.lock'),
      JSON.stringify({ pid: child.pid, transactionId: 'txn-other', startedAt: new Date().toISOString() }),
    );

    try {
      const fixture = makeRelease({ version: '0.3.0' });
      const manager = createManager(profileRoot, fixture, fixture.archive, { currentVersion: '0.1.0' });
      const status = manager.status();
      expect(status.ready?.version).toBe('0.2.0');
      expect(status.failure).toBeNull();
      expect(status.activeInstallDir).toBe(installDir);
      expect(existsSync(installDir)).toBe(true);
      expect(status.history).toEqual([]);
      expect(readState(profileRoot).pendingRestart?.version).toBe('0.2.0');
      expect(existsSync(path.join(root, 'update.lock'))).toBe(true);
    } finally {
      child.kill();
    }
  });

  it('never rolls back a committed install when post-commit status confirmation fails', async () => {
    const fixture = makeRelease({ version: '0.2.0' });
    const profileRoot = profile();
    const manager = createManager(profileRoot, fixture, fixture.archive);
    await manager.checkForUpdates();
    const originalStatus = manager.status.bind(manager);
    let injected = false;
    manager.status = () => {
      const next = originalStatus();
      if (!injected && next.ready) {
        injected = true;
        throw new Error('simulated post-commit failure');
      }
      return next;
    };

    manager.startInstall();
    const status = await manager.waitForIdle();
    expect(injected).toBe(true);
    expect(status.ready?.version).toBe('0.2.0');
    expect(status.failure).toBeNull();
    expect(status.activeInstallDir).toBe(status.ready?.installDir);
    expect(existsSync(status.ready!.installDir)).toBe(true);
    expect(readState(profileRoot)).toMatchObject({
      active: { version: '0.2.0', dir: status.ready?.installDir },
      pendingRestart: { version: '0.2.0' },
      lastFailure: null,
    });
    expect(readHistory(profileRoot)).toHaveLength(1);
    expect(readHistory(profileRoot)[0]).toMatchObject({ outcome: 'installed', version: '0.2.0' });
  });

  it('restores the bundled version with no previous install directory after a fresh-install failure', async () => {
    const fixture = makeRelease({ version: '0.2.0' });
    const profileRoot = profile();
    const manager = createManager(profileRoot, fixture, fixture.archive, {
      checkAiBox: async () => false,
    });
    await manager.checkForUpdates();
    manager.startInstall();
    const failed = await manager.waitForIdle();

    expectRolledBack(failed, 'AI_BOX_CHECK_FAILED');
    expect(failed.currentVersion).toBe('0.1.0');
    expect(failed.activeInstallDir).toBeNull();
    expect(failed.failure?.previousVersion).toBe('0.1.0');
    expect(failed.failure?.attemptedVersion).toBe('0.2.0');
    expect(readState(profileRoot)).toMatchObject({
      active: { version: '0.1.0', dir: null },
      previous: null,
      pendingRestart: null,
    });
    expect(readdirSync(path.join(updatesRoot(profileRoot), 'versions'))).toEqual([]);
  });

  it('keeps a previously updated install active when a later update fails', async () => {
    const profileRoot = profile();
    const firstFixture = makeRelease({ version: '0.2.0' });
    const first = createManager(profileRoot, firstFixture, firstFixture.archive);
    await first.checkForUpdates();
    first.startInstall();
    const firstReady = await first.waitForIdle();
    const firstDir = firstReady.ready!.installDir;
    first.beginRestart('0.2.0');
    first.confirmStartup('0.2.0');
    first.dispose();

    const secondFixture = makeRelease({ version: '0.3.0' });
    const second = createManager(profileRoot, secondFixture, secondFixture.archive, {
      currentVersion: '0.2.0',
      healthCheckRunner: async () => ({ ok: false, detail: 'renderer crashed' }),
    });
    await second.checkForUpdates();
    second.startInstall();
    const failed = await second.waitForIdle();

    expectRolledBack(failed, 'HEALTH_CHECK_FAILED');
    expect(failed.currentVersion).toBe('0.2.0');
    expect(failed.activeInstallDir).toBe(firstDir);
    expect(failed.failure?.previousVersion).toBe('0.2.0');
    expect(failed.failure?.attemptedVersion).toBe('0.3.0');
    expect(existsSync(path.join(firstDir, 'main.cjs'))).toBe(true);
    expect(readState(profileRoot)).toMatchObject({
      active: { version: '0.2.0', dir: firstDir },
      previous: null,
      pendingRestart: null,
    });
    expect(readdirSync(path.join(updatesRoot(profileRoot), 'versions'))).toEqual([path.basename(firstDir)]);
  });
});
