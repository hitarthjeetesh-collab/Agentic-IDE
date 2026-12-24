import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { statfs } from 'node:fs/promises';
import path from 'node:path';
import {
  UPDATE_CHUNK_BYTES,
  UPDATE_FAILURE_MESSAGE,
  releaseManifestPayloadSchema,
  updateFailureInfoSchema,
  updateHistoryEntrySchema,
  updateReadyInfoSchema,
  type DesktopUpdateState,
  type ReleaseFile,
  type ReleaseManifestPayload,
  type SignedReleaseManifest,
  type UpdateAvailableInfo,
  type UpdateFailureInfo,
  type UpdateHistoryEntry,
  type UpdatePackageChunkResult,
  type UpdateProduct,
  type UpdateProgress,
  type UpdateReadyInfo,
  type UpdateStatus,
} from '@agentic-ide/contracts';
import {
  verifyReleaseManifest,
  type TrustedReleaseKey,
} from './canonical';
import {
  ArchiveError,
  collectRegularFiles,
  extractReleaseArchive,
  sha256File,
  validateRelativeFilePath,
} from './tar';

export class UpdateError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'UpdateError';
  }
}

export interface HealthCheckOutcome {
  ok: boolean;
  detail: string;
  exitCode?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  stdout?: string;
  stderr?: string;
}

export type HealthCheckRunner = (
  installDir: string,
  manifest: ReleaseManifestPayload,
) => Promise<HealthCheckOutcome>;

export interface UpdateManagerOptions {
  /** Desktop profile root; all derived update data lives in <profileRoot>/updates. */
  profileRoot: string;
  /** Version of the currently running desktop build. May be a getter refreshed after restart. */
  currentVersion: string | (() => string);
  /** Target platform identifier, e.g. linux-x64 or win32-x64. */
  platform: string;
  /** Pinned Ed25519 release keys. An empty list fails closed. */
  trustedKeys: TrustedReleaseKey[];
  fetchManifest: (params: {
    product: UpdateProduct;
    platform: string;
    currentVersion: string;
  }) => Promise<SignedReleaseManifest | null>;
  fetchChunk: (params: {
    product: UpdateProduct;
    platform: string;
    version: string;
    offset: number;
    length: number;
  }) => Promise<UpdatePackageChunkResult>;
  /** Confirms the desktop can still reach the AI Box after staging the new version. */
  checkAiBox: () => Promise<boolean>;
  healthCheckRunner?: HealthCheckRunner;
  diskFreeBytes?: (directory: string) => Promise<number>;
  diskMarginBytes?: number;
  chunkSize?: number;
  healthTimeoutMs?: number;
  /** How long the relaunched desktop has to confirm startup before automatic rollback. */
  startupGraceMs?: number;
  maxHistory?: number;
  product?: UpdateProduct;
  now?: () => Date;
  onChange?: (status: UpdateStatus) => void;
}

interface ActiveInstall {
  version: string;
  dir: string | null;
}

interface RestartMarker {
  version: string;
  transactionId: string;
  requestedAt: string;
}

interface PersistedUpdateState {
  v: 1;
  active: ActiveInstall;
  previous: { version: string; dir: string } | null;
  pendingRestart: UpdateReadyInfo | null;
  /** Written when the UI asks the desktop to relaunch into the staged version. */
  restartRequested: RestartMarker | null;
  dismissedVersion: string | null;
  lastFailure: UpdateFailureInfo | null;
}

type TransactionPhase =
  | 'downloading'
  | 'verifying'
  | 'staging'
  | 'installing'
  | 'health-checking'
  | 'activating'
  | 'ready';

interface TransactionRecord {
  v: 1;
  id: string;
  version: string;
  previousVersion: string;
  previousActive: ActiveInstall;
  phase: TransactionPhase;
  startedAt: string;
  installDir: string;
  packageSha256: string;
}

interface DiagnosticsRecord {
  v: 1;
  transactionId: string;
  version: string;
  previousVersion: string;
  startedAt: string;
  endedAt: string | null;
  outcome: string;
  lastStage: string;
  manifest: {
    keyId: string;
    packageSha256: string;
    packageSize: number;
    files: number;
    buildId: string;
  } | null;
  verification: {
    manifest: boolean;
    package: boolean;
    files: boolean;
  };
  healthCheck: Record<string, unknown> | null;
  aiBoxCheck: { ok: boolean; detail: string } | null;
  stages: Array<{ at: string; stage: string; message?: string }>;
  error: { code: string; message: string; stack?: string } | null;
  paths: {
    installDir: string;
    stagingDir: string;
    downloadDir: string;
    diagnosticsPath: string;
  };
}

/**
 * Locks held by updater instances in this process. The lock file alone cannot
 * distinguish two managers sharing the same process, so concurrent managers
 * are detected through this registry as well.
 */
const processLocks = new Map<string, string>();

/**
 * A lock file that exists but cannot be parsed may be mid-write by an older
 * updater or another process. Only treat it as stale after this grace period
 * unless a valid dead PID proves otherwise.
 */
const LOCK_UNREADABLE_GRACE_MS = 1000;

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'Unknown error';
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function atomicWriteJsonSync(filePath: string, value: unknown, mode = 0o600): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, 'wx', mode);
    try {
      const data = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
      let offset = 0;
      while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, filePath);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file was never created or was already renamed.
    }
    throw error;
  }
  try {
    chmodSync(filePath, mode);
  } catch {
    // Windows does not use POSIX modes; the profile directory is owner-only.
  }
}

function readJson(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function parseVersion(version: string): { core: number[]; prerelease: string[] } | null {
  const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

/**
 * Reads the committed active version directory from persisted updater state
 * without constructing a manager. Used by the Electron launcher to redirect an
 * old shortcut into the installed version before starting the host daemon.
 */
export function readPersistedActiveInstallDir(profileRoot: string): string | null {
  try {
    const root = path.join(path.resolve(profileRoot), 'updates');
    const statePath = path.join(root, 'state.json');
    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as { active?: { dir?: unknown } } | null;
    const dir = raw?.active?.dir;
    if (typeof dir !== 'string' || dir.length === 0) return null;
    // Only version directories managed by the updater may be launched.
    return isInside(path.join(root, 'versions'), path.resolve(dir)) ? path.resolve(dir) : null;
  } catch {
    return null;
  }
}

export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return left.localeCompare(right);
  for (let index = 0; index < 3; index += 1) {
    const delta = (a.core[index] ?? 0) - (b.core[index] ?? 0);
    if (delta !== 0) return delta < 0 ? -1 : 1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const partA = a.prerelease[index];
    const partB = b.prerelease[index];
    if (partA === undefined) return -1;
    if (partB === undefined) return 1;
    const numericA = /^[0-9]+$/.test(partA);
    const numericB = /^[0-9]+$/.test(partB);
    if (numericA && numericB) {
      const delta = Number(partA) - Number(partB);
      if (delta !== 0) return delta < 0 ? -1 : 1;
    } else if (partA !== partB) {
      return partA < partB ? -1 : 1;
    }
  }
  return 0;
}

function defaultHealthCheckRunner(timeoutMs: number): HealthCheckRunner {
  return (installDir, manifest) =>
    new Promise<HealthCheckOutcome>((resolve) => {
      const script = path.join(installDir, manifest.healthCheck);
      const args = [script, '--agentic-health-check'];
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(process.execPath, args, {
          cwd: installDir,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        resolve({ ok: false, detail: `Could not start health check: ${errorMessage(error)}` });
        return;
      }
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      const finish = (outcome: HealthCheckOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(outcome);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
        finish({
          ok: false,
          detail: `Health check timed out after ${timeoutMs}ms`,
          timedOut: true,
          stdout: stdout.slice(-8192),
          stderr: stderr.slice(-8192),
        });
      }, timeoutMs);
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout = (stdout + chunk.toString('utf8')).slice(-65_536);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-65_536);
      });
      child.on('error', (error) => {
        finish({ ok: false, detail: `Health check could not start: ${error.message}`, stdout, stderr });
      });
      child.on('close', (code, signal) => {
        if (timedOut) return;
        const ok = code === 0;
        const output = `${stdout}\n${stderr}`.trim();
        const detail = ok
          ? 'Health check passed'
          : output
            ? `Health check failed (exit ${code ?? signal ?? 'unknown'}): ${output.slice(-600)}`
            : `Health check failed (exit ${code ?? signal ?? 'unknown'})`;
        finish({
          ok,
          detail,
          exitCode: code,
          signal,
          stdout: stdout.slice(-8192),
          stderr: stderr.slice(-8192),
        });
      });
    });
}

/**
 * Transactional updater core shared by desktop releases now and reusable for a
 * future AI Box self-updater. It separates discovery, download, verification,
 * staging, installation, health checks, activation and rollback, never
 * overwriting the active install or files outside its own directory.
 */
export class UpdateManager {
  readonly root: string;
  readonly platform: string;
  readonly product: UpdateProduct;
  private readonly options: UpdateManagerOptions;
  private readonly instanceId = randomUUID();
  private readonly statePath: string;
  private readonly historyPath: string;
  private readonly transactionPath: string;
  private readonly lockPath: string;
  private readonly versionsDir: string;
  private readonly stagingDir: string;
  private readonly downloadsDir: string;
  private readonly diagnosticsDir: string;
  private readonly chunkSize: number;
  private readonly diskMarginBytes: number;
  private readonly healthRunner: HealthCheckRunner;
  private readonly maxHistory: number;
  private readonly startupGraceMs: number;
  private readonly diskFree: (directory: string) => Promise<number>;
  private state: PersistedUpdateState;
  private history: UpdateHistoryEntry[] = [];
  private availableManifest: SignedReleaseManifest | null = null;
  private phase: DesktopUpdateState | null = null;
  private progress: UpdateProgress | null = null;
  private lastCheckedAt: string | null = null;
  private lastCheckError: string | null = null;
  private running: Promise<UpdateStatus> | null = null;
  private checking: Promise<UpdateStatus> | null = null;
  private cancelRequested = false;
  private externalLock: { pid: number; transactionId?: string } | null = null;
  private lastProgressPercent = -1;
  private lastProgressPhase = '';
  private runningVersionOverride: string | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: UpdateManagerOptions) {
    this.options = options;
    this.product = options.product ?? 'desktop';
    this.platform = options.platform;
    this.root = path.join(path.resolve(options.profileRoot), 'updates');
    this.statePath = path.join(this.root, 'state.json');
    this.historyPath = path.join(this.root, 'history.jsonl');
    this.transactionPath = path.join(this.root, 'transaction.json');
    this.lockPath = path.join(this.root, 'update.lock');
    this.versionsDir = path.join(this.root, 'versions');
    this.stagingDir = path.join(this.root, 'staging');
    this.downloadsDir = path.join(this.root, 'downloads');
    this.diagnosticsDir = path.join(this.root, 'diagnostics');
    this.chunkSize = Math.max(1024, Math.min(options.chunkSize ?? UPDATE_CHUNK_BYTES, UPDATE_CHUNK_BYTES));
    this.diskMarginBytes = options.diskMarginBytes ?? 16 * 1024 * 1024;
    this.healthRunner = options.healthCheckRunner ?? defaultHealthCheckRunner(options.healthTimeoutMs ?? 45_000);
    this.maxHistory = options.maxHistory ?? 100;
    this.startupGraceMs = Math.max(10, options.startupGraceMs ?? 90_000);
    this.diskFree = options.diskFreeBytes ?? (async (directory) => {
      const stats = await statfs(directory);
      return Number(stats.bavail) * Number(stats.bsize);
    });

    for (const directory of [this.root, this.versionsDir, this.stagingDir, this.downloadsDir, this.diagnosticsDir]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }

    this.loadHistory();
    this.externalLock = this.detectExternalLock();
    this.state = this.loadState();
    if (!this.externalLock) {
      this.recoverInterrupted();
      this.cleanupTemporaryDirectories();
      this.recoverStartupState();
    }
  }

  private getCurrentVersion(): string {
    if (this.runningVersionOverride) return this.runningVersionOverride;
    const value = this.options.currentVersion;
    return typeof value === 'function' ? value() : value;
  }

  private now(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private emit(): void {
    this.options.onChange?.(this.status());
  }

  private loadHistory(): void {
    if (!existsSync(this.historyPath)) return;
    try {
      const lines = readFileSync(this.historyPath, 'utf8').split('\n').filter((line) => line.trim());
      const entries: UpdateHistoryEntry[] = [];
      for (const line of lines.slice(-this.maxHistory * 2)) {
        try {
          const parsed = updateHistoryEntrySchema.safeParse(JSON.parse(line));
          if (parsed.success) entries.push(parsed.data);
        } catch {
          // Skip a malformed diagnostic line rather than losing all history.
        }
      }
      this.history = entries.slice(-this.maxHistory);
    } catch {
      this.history = [];
    }
  }

  private appendHistory(entry: UpdateHistoryEntry): void {
    this.history.push(entry);
    if (this.history.length > this.maxHistory) this.history = this.history.slice(-this.maxHistory);
    try {
      appendFileSync(this.historyPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // History is in memory for this session even if the disk is full.
    }
  }

  private loadState(): PersistedUpdateState {
    const fallback: PersistedUpdateState = {
      v: 1,
      active: { version: this.getCurrentVersion(), dir: null },
      previous: null,
      pendingRestart: null,
      restartRequested: null,
      dismissedVersion: null,
      lastFailure: null,
    };
    const quarantine = (): void => {
      // Preserve the unreadable state beside diagnostics instead of deleting it.
      try {
        renameSync(this.statePath, path.join(this.diagnosticsDir, `corrupt-state-${Date.now()}.json`));
      } catch {
        // Best effort.
      }
    };
    if (!existsSync(this.statePath)) {
      atomicWriteJsonSync(this.statePath, fallback);
      return fallback;
    }
    let raw: unknown;
    try {
      raw = readJson(this.statePath);
    } catch {
      raw = undefined;
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      quarantine();
      atomicWriteJsonSync(this.statePath, fallback);
      return fallback;
    }
    const candidate = raw as Partial<PersistedUpdateState>;
    const active = candidate.active;
    const validManagedDir = (dir: unknown): dir is string | null =>
      dir === null || (typeof dir === 'string' && dir.length > 0 && isInside(this.versionsDir, path.resolve(dir)));
    if (
      candidate.v !== 1 ||
      !active ||
      typeof active !== 'object' ||
      typeof active.version !== 'string' ||
      active.version.length === 0 ||
      !validManagedDir(active.dir ?? null)
    ) {
      quarantine();
      atomicWriteJsonSync(this.statePath, fallback);
      return fallback;
    }
    const activeDir = active.dir === null || active.dir === undefined ? null : path.resolve(active.dir);
    let previous: PersistedUpdateState['previous'] = null;
    if (
      candidate.previous &&
      typeof candidate.previous.version === 'string' &&
      candidate.previous.version.length > 0 &&
      typeof candidate.previous.dir === 'string' &&
      isInside(this.versionsDir, path.resolve(candidate.previous.dir))
    ) {
      previous = { version: candidate.previous.version, dir: path.resolve(candidate.previous.dir) };
    }
    let pendingRestart: UpdateReadyInfo | null = null;
    if (candidate.pendingRestart !== null && candidate.pendingRestart !== undefined) {
      const parsedPending = updateReadyInfoSchema.safeParse(candidate.pendingRestart);
      if (!parsedPending.success || !isInside(this.versionsDir, path.resolve(parsedPending.data.installDir))) {
        quarantine();
        atomicWriteJsonSync(this.statePath, fallback);
        return fallback;
      }
      pendingRestart = { ...parsedPending.data, installDir: path.resolve(parsedPending.data.installDir) };
    }
    let restartRequested: RestartMarker | null = null;
    if (candidate.restartRequested !== null && candidate.restartRequested !== undefined) {
      const marker = candidate.restartRequested;
      if (
        !marker ||
        typeof marker !== 'object' ||
        typeof marker.version !== 'string' ||
        typeof marker.transactionId !== 'string'
      ) {
        quarantine();
        atomicWriteJsonSync(this.statePath, fallback);
        return fallback;
      }
      restartRequested = {
        version: marker.version,
        transactionId: marker.transactionId,
        requestedAt:
          typeof marker.requestedAt === 'string' ? marker.requestedAt : this.now().toISOString(),
      };
    }
    let lastFailure: UpdateFailureInfo | null = null;
    if (candidate.lastFailure !== null && candidate.lastFailure !== undefined) {
      const parsedFailure = updateFailureInfoSchema.safeParse(candidate.lastFailure);
      if (parsedFailure.success) lastFailure = parsedFailure.data;
    }
    return {
      v: 1,
      active: { version: active.version, dir: activeDir },
      previous,
      pendingRestart,
      restartRequested,
      dismissedVersion: typeof candidate.dismissedVersion === 'string' ? candidate.dismissedVersion : null,
      lastFailure,
    };
  }

  private saveState(): void {
    atomicWriteJsonSync(this.statePath, this.state);
  }

  private readLockFile(): { pid?: unknown; transactionId?: unknown } | null {
    try {
      const parsed = JSON.parse(readFileSync(this.lockPath, 'utf8')) as { pid?: unknown; transactionId?: unknown };
      return parsed;
    } catch {
      return null;
    }
  }

  private lockIsHeldByAnother(lock: { pid?: unknown } | null): number | null {
    const pid = typeof lock?.pid === 'number' ? lock.pid : null;
    if (pid === null) {
      // A fresh but unreadable lock may still be getting written. Report a
      // sentinel holder so callers do not steal it; an older unreadable file
      // is treated as stale after the grace period.
      try {
        const info = statSync(this.lockPath);
        if (Date.now() - info.mtimeMs < LOCK_UNREADABLE_GRACE_MS) return -1;
      } catch {
        // The lock disappeared between checks.
      }
      return null;
    }
    if (pid === process.pid) {
      const owner = processLocks.get(this.lockPath);
      return owner !== undefined && owner !== this.instanceId ? pid : null;
    }
    return processAlive(pid) ? pid : null;
  }

  /**
   * Creates the lock file atomically by fully writing a private temporary file
   * and hard-linking it into place. Readers never observe a half-written lock,
   * and the link fails with EEXIST when another updater already holds it.
   */
  private tryCreateLock(contents: string, txnId: string): boolean {
    const temporary = `${this.lockPath}.${process.pid}.${txnId}.tmp`;
    try {
      writeFileSync(temporary, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      try {
        linkSync(temporary, this.lockPath);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') return false;
        if (code === 'EPERM' || code === 'ENOSYS' || code === 'EOPNOTSUPP' || code === 'EXDEV') {
          // Some filesystems do not support hard links; exclusive create still
          // guarantees only one creator, and readers tolerate the brief write.
          try {
            writeFileSync(this.lockPath, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
            return true;
          } catch (fallbackError) {
            if ((fallbackError as NodeJS.ErrnoException).code === 'EEXIST') return false;
            throw fallbackError;
          }
        }
        throw error;
      }
    } finally {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary lock was already removed or never created.
      }
    }
  }

  private detectExternalLock(): { pid: number; transactionId?: string } | null {
    if (!existsSync(this.lockPath)) return null;
    const lock = this.readLockFile();
    const holder = this.lockIsHeldByAnother(lock);
    if (holder !== null) {
      return {
        pid: holder,
        ...(typeof lock?.transactionId === 'string' ? { transactionId: lock.transactionId } : {}),
      };
    }
    // Stale lock from a crashed process (or a lock left by a completed instance).
    this.removeLockIfStale();
    return null;
  }

  private removeLockIfStale(): void {
    try {
      unlinkSync(this.lockPath);
    } catch {
      // Already removed.
    }
  }

  private externalLockAlive(): boolean {
    if (!existsSync(this.lockPath)) return false;
    return this.lockIsHeldByAnother(this.readLockFile()) !== null;
  }

  private isActiveOrPrevious(dir: string): boolean {
    return dir === this.state.active.dir || dir === this.state.previous?.dir;
  }

  private writeDiagnostics(diagnostics: DiagnosticsRecord): string {
    const diagnosticsPath = diagnostics.paths.diagnosticsPath;
    try {
      atomicWriteJsonSync(diagnosticsPath, diagnostics);
    } catch {
      // Diagnostics writes are best-effort but normally succeed in the profile.
    }
    return diagnosticsPath;
  }

  private cleanupTemporaryDirectories(): void {
    for (const parent of [this.stagingDir, this.downloadsDir]) {
      try {
        for (const entry of readdirSync(parent)) {
          rmSync(path.join(parent, entry), { recursive: true, force: true });
        }
      } catch {
        // Best effort cleanup of temporary directories.
      }
    }
  }

  /**
   * Recovers from a crash mid-transaction. Activation is only considered
   * committed once state.json references the new version and the transaction
   * id; anything earlier is rolled back to the previous active version.
   */
  private recoverInterrupted(): void {
    if (!existsSync(this.transactionPath)) return;
    let transaction: TransactionRecord | null = null;
    try {
      const raw = readJson(this.transactionPath) as Partial<TransactionRecord> | null;
      if (
        raw &&
        raw.v === 1 &&
        typeof raw.id === 'string' &&
        typeof raw.version === 'string' &&
        typeof raw.previousVersion === 'string' &&
        raw.previousActive &&
        typeof raw.previousActive.version === 'string' &&
        raw.previousActive.version.length > 0 &&
        (raw.previousActive.dir === null ||
          (typeof raw.previousActive.dir === 'string' &&
            isInside(this.versionsDir, path.resolve(raw.previousActive.dir))))
      ) {
        transaction = {
          v: 1,
          id: raw.id,
          version: raw.version,
          previousVersion: raw.previousVersion,
          previousActive: {
            version: raw.previousActive.version,
            dir: raw.previousActive.dir === null ? null : path.resolve(raw.previousActive.dir),
          },
          phase: (raw.phase ?? 'downloading') as TransactionPhase,
          startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : this.now().toISOString(),
          installDir:
            typeof raw.installDir === 'string' && isInside(this.versionsDir, path.resolve(raw.installDir))
              ? path.resolve(raw.installDir)
              : '',
          packageSha256: typeof raw.packageSha256 === 'string' ? raw.packageSha256 : '',
        };
      }
    } catch {
      transaction = null;
    }

    const pending = this.state.pendingRestart;
    if (pending && (transaction === null || transaction.id === pending.transactionId)) {
      // Activation committed before power loss: keep the new version and finish bookkeeping.
      const txnId = transaction?.id ?? pending.transactionId;
      const version = transaction?.version ?? pending.version;
      const previousVersion = transaction?.previousVersion ?? pending.previousVersion;
      const startedAt = transaction?.startedAt ?? pending.installedAt;
      const diagnosticsPath = path.join(this.diagnosticsDir, `${txnId}.json`);
      if (!existsSync(diagnosticsPath)) {
        try {
          atomicWriteJsonSync(diagnosticsPath, {
            v: 1,
            kind: 'update',
            transactionId: txnId,
            version,
            previousVersion,
            startedAt,
            endedAt: this.now().toISOString(),
            outcome: 'installed',
            lastStage: 'activating',
            error: null,
          });
        } catch {
          // Diagnostics are best effort.
        }
      }
      const alreadyRecorded = this.history.some(
        (entry) => entry.transactionId === txnId && entry.outcome === 'installed',
      );
      if (!alreadyRecorded) {
        this.appendHistory({
          id: randomUUID(),
          transactionId: txnId,
          version,
          previousVersion,
          startedAt,
          endedAt: this.now().toISOString(),
          outcome: 'installed',
          manifestVerified: true,
          packageVerified: true,
          filesVerified: true,
          diagnosticsPath,
        });
      }
      this.state.active = { version: pending.version, dir: pending.installDir };
      try {
        this.saveState();
      } catch {
        // Recovery still finishes; the committed pending restart remains on disk.
      }
      try {
        unlinkSync(this.transactionPath);
      } catch {
        // Ignore.
      }
      this.removeLockIfStale();
      return;
    }

    // Uncommitted transaction: roll back to the previous active installation.
    const nowIso = this.now().toISOString();
    const txnId = transaction?.id ?? `recovered-${Date.now()}`;
    const previousActive: ActiveInstall = transaction?.previousActive
      ? {
          version: transaction.previousActive.version,
          dir: transaction.previousActive.dir ? path.resolve(transaction.previousActive.dir) : null,
        }
      : {
          version: this.state.active.dir ? this.state.active.version : this.getCurrentVersion(),
          dir: this.state.active.dir,
        };
    if (transaction?.installDir && isInside(this.versionsDir, path.resolve(transaction.installDir))) {
      const target = path.resolve(transaction.installDir);
      if (!this.isActiveOrPrevious(target) && target !== previousActive.dir) {
        try {
          rmSync(target, { recursive: true, force: true });
        } catch {
          // The version is not active; an orphaned directory is harmless.
        }
      }
    }
    const diagnosticsPath = path.join(this.diagnosticsDir, `${txnId}.json`);
    const diagnostics: DiagnosticsRecord = {
      v: 1,
      transactionId: txnId,
      version: transaction?.version ?? 'unknown',
      previousVersion: previousActive.version,
      startedAt: transaction?.startedAt ?? nowIso,
      endedAt: nowIso,
      outcome: 'interrupted',
      lastStage: transaction?.phase ?? 'recovered',
      manifest: null,
      verification: { manifest: false, package: false, files: false },
      healthCheck: null,
      aiBoxCheck: null,
      stages: [{ at: nowIso, stage: 'recovery', message: 'Recovered an interrupted update transaction' }],
      error: {
        code: 'POWER_LOSS',
        message: 'The update was interrupted before it finished. The previous version was restored.',
      },
      paths: {
        installDir: transaction?.installDir ?? '',
        stagingDir: path.join(this.stagingDir, txnId),
        downloadDir: path.join(this.downloadsDir, txnId),
        diagnosticsPath,
      },
    };
    this.writeDiagnostics(diagnostics);
    this.state.active = previousActive;
    this.state.pendingRestart = null;
    this.state.restartRequested = null;
    this.state.lastFailure = {
      message: UPDATE_FAILURE_MESSAGE,
      code: 'POWER_LOSS',
      detail: 'The update was interrupted before it finished. Your previous version is still active.',
      transactionId: txnId,
      occurredAt: nowIso,
      stage: transaction?.phase ?? 'recovered',
      diagnosticsPath,
      previousVersion: previousActive.version,
      ...(transaction?.version ? { attemptedVersion: transaction.version } : {}),
    };
    try {
      this.saveState();
    } catch {
      // Keep recovering; the transaction journal is removed below so a retry is possible.
    }
    if (!this.history.some((entry) => entry.transactionId === txnId)) {
      this.appendHistory({
        id: randomUUID(),
        transactionId: txnId,
        version: transaction?.version ?? 'unknown',
        previousVersion: previousActive.version,
        startedAt: transaction?.startedAt ?? nowIso,
        endedAt: nowIso,
        outcome: 'interrupted',
        failedStage: transaction?.phase ?? 'recovered',
        errorCode: 'POWER_LOSS',
        ...(diagnostics.error?.message ? { errorMessage: diagnostics.error.message } : {}),
        manifestVerified: false,
        packageVerified: false,
        filesVerified: false,
        diagnosticsPath,
      });
    }
    try {
      unlinkSync(this.transactionPath);
    } catch {
      // Ignore.
    }
    this.removeLockIfStale();
  }

  private clearStartupTimer(): void {
    if (!this.startupTimer) return;
    clearTimeout(this.startupTimer);
    this.startupTimer = null;
  }

  private armStartupTimer(): void {
    this.clearStartupTimer();
    const pending = this.state.pendingRestart;
    if (!pending) return;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      const current = this.state.pendingRestart;
      if (current && this.state.restartRequested && current.version === pending.version) {
        this.rollbackPendingStartup(
          'STARTUP_TIMEOUT',
          `Version ${pending.version} did not confirm a healthy startup within ${Math.round(this.startupGraceMs / 1000)}s`,
        );
      }
    }, this.startupGraceMs);
    this.startupTimer.unref?.();
  }

  /**
   * On a new manager instance, decide what to do about a pending relaunch. If a
   * restart was requested and the process running is not the installed version
   * (or it never confirms within the grace period), restore the previous one.
   */
  private recoverStartupState(): void {
    if (!this.state.pendingRestart) {
      if (this.state.restartRequested) {
        this.state.restartRequested = null;
        this.saveState();
      }
      return;
    }
    if (!existsSync(path.join(this.state.pendingRestart.installDir, 'main.cjs'))) {
      this.rollbackPendingStartup(
        'INSTALL_MISSING',
        'The installed update files are missing; restoring the previous version',
      );
      return;
    }
    if (!this.state.restartRequested) return;
    const running = this.getCurrentVersion();
    if (running === this.state.pendingRestart.version) {
      this.armStartupTimer();
      return;
    }
    this.rollbackPendingStartup(
      'STARTUP_FAILED',
      `The installed version ${this.state.pendingRestart.version} did not start cleanly; running ${running}`,
    );
  }

  private rollbackPendingStartup(code: string, detail: string): UpdateStatus {
    const pending = this.state.pendingRestart;
    if (!pending) return this.status();
    this.clearStartupTimer();
    const nowIso = this.now().toISOString();
    const previous = this.state.previous;
    const previousActive: ActiveInstall = previous
      ? { version: previous.version, dir: previous.dir }
      : { version: pending.previousVersion, dir: null };
    const diagnosticsPath = path.join(this.diagnosticsDir, `${pending.transactionId}-startup.json`);
    try {
      atomicWriteJsonSync(diagnosticsPath, {
        v: 1,
        kind: 'startup-health',
        transactionId: pending.transactionId,
        version: pending.version,
        previousVersion: pending.previousVersion,
        startedAt: pending.installedAt,
        endedAt: nowIso,
        outcome: 'rolled-back',
        lastStage: 'startup',
        error: { code, message: detail },
        installDir: pending.installDir,
        previousActive,
      });
    } catch {
      // Diagnostics are best effort; rollback must still complete.
    }
    this.state.active = previousActive;
    this.state.previous = null;
    this.state.pendingRestart = null;
    this.state.restartRequested = null;
    this.state.lastFailure = {
      message: UPDATE_FAILURE_MESSAGE,
      code,
      detail,
      transactionId: pending.transactionId,
      occurredAt: nowIso,
      stage: 'startup',
      diagnosticsPath,
      previousVersion: previousActive.version,
      attemptedVersion: pending.version,
    };
    this.saveState();
    this.appendHistory({
      id: randomUUID(),
      transactionId: pending.transactionId,
      version: pending.version,
      previousVersion: previousActive.version,
      startedAt: pending.installedAt,
      endedAt: nowIso,
      outcome: 'rolled-back',
      failedStage: 'startup',
      errorCode: code,
      errorMessage: detail,
      manifestVerified: true,
      packageVerified: true,
      filesVerified: true,
      diagnosticsPath,
    });
    if (
      isInside(this.versionsDir, pending.installDir) &&
      pending.installDir !== previousActive.dir
    ) {
      try {
        rmSync(pending.installDir, { recursive: true, force: true });
      } catch {
        // Windows may still hold a handle briefly; the broken version is no longer active.
      }
    }
    this.runningVersionOverride = previousActive.version;
    this.emit();
    return this.status();
  }

  /** Marks the start of the relaunch handshake so an unconfirmed startup can roll back. */
  beginRestart(version?: string): UpdateStatus {
    const pending = this.state.pendingRestart;
    if (!pending) throw new UpdateError('NOT_READY', 'No installed update is waiting for a restart');
    if (version && version !== pending.version) {
      throw new UpdateError('NOT_READY', 'The requested update is not the one waiting for a restart');
    }
    if (!existsSync(path.join(pending.installDir, 'main.cjs'))) {
      this.rollbackPendingStartup('INSTALL_MISSING', 'The installed update files are missing; restoring the previous version');
      return this.status();
    }
    this.state.restartRequested = {
      version: pending.version,
      transactionId: pending.transactionId,
      requestedAt: this.now().toISOString(),
    };
    this.saveState();
    this.armStartupTimer();
    this.emit();
    return this.status();
  }

  /**
   * Called by the relaunched desktop once its renderer is mounted. The old
   * manager instance keeps its grace timer; a restarted daemon arms one on boot.
   */
  confirmStartup(version: string): UpdateStatus {
    const pending = this.state.pendingRestart;
    if (!pending) {
      if (this.state.active.version === version) {
        this.runningVersionOverride = version;
        this.emit();
      }
      return this.status();
    }
    if (pending.version !== version) {
      if (this.state.restartRequested) {
        return this.rollbackPendingStartup(
          'STARTUP_FAILED',
          `The relaunched desktop reported version ${version} instead of ${pending.version}`,
        );
      }
      return this.status();
    }
    if (!existsSync(path.join(pending.installDir, 'main.cjs'))) {
      return this.rollbackPendingStartup('INSTALL_MISSING', 'The installed update files are missing; restoring the previous version');
    }
    this.clearStartupTimer();
    this.runningVersionOverride = version;
    this.state.active = { version, dir: pending.installDir };
    this.state.pendingRestart = null;
    this.state.restartRequested = null;
    this.state.dismissedVersion = null;
    this.state.lastFailure = null;
    this.availableManifest = null;
    this.saveState();
    this.emit();
    return this.status();
  }

  /** Lets the relaunched process abort explicitly if it detects a fatal startup error. */
  reportStartupFailure(reason: string): UpdateStatus {
    if (!this.state.pendingRestart) return this.status();
    return this.rollbackPendingStartup('STARTUP_FAILED', reason || 'The relaunched desktop reported a startup failure');
  }

  dispose(): void {
    this.clearStartupTimer();
  }

  status(): UpdateStatus {
    const currentVersion = this.getCurrentVersion();
    let available: UpdateAvailableInfo | null = null;
    const manifest = this.availableManifest;
    if (
      manifest &&
      compareVersions(manifest.payload.version, currentVersion) > 0 &&
      !(this.state.pendingRestart && this.state.pendingRestart.version === manifest.payload.version)
    ) {
      available = {
        version: manifest.payload.version,
        currentVersion,
        platform: manifest.payload.platform,
        notes: manifest.payload.notes,
        releasedAt: manifest.payload.releasedAt,
        packageSize: manifest.payload.package.size,
        sha256: manifest.payload.package.sha256,
        buildId: manifest.payload.buildId,
      };
    }
    let state: DesktopUpdateState;
    if (this.phase) state = this.phase;
    else if (this.state.pendingRestart) state = 'installed';
    else if (this.state.lastFailure) state = 'failed';
    else if (available) state = 'available';
    else if (this.lastCheckedAt && !this.lastCheckError) state = 'up-to-date';
    else state = 'idle';
    return {
      currentVersion,
      platform: this.platform,
      activeInstallDir: this.activeInstallDir(),
      state,
      available,
      progress: this.progress,
      ready: this.state.pendingRestart,
      failure: this.state.lastFailure,
      dismissedVersion: this.state.dismissedVersion,
      lastCheckedAt: this.lastCheckedAt,
      lastCheckError: this.lastCheckError,
      history: [...this.history].reverse(),
      busy: this.running !== null,
    };
  }

  /** Returns the version directory that should be launched next, when one is active. */
  activeInstallDir(): string | null {
    const dir = this.state.active.dir;
    if (dir && existsSync(path.join(dir, 'main.cjs'))) return dir;
    return null;
  }

  private setProgress(phase: UpdateProgress['phase'], message: string, bytesDone?: number, bytesTotal?: number): void {
    const percent =
      bytesDone !== undefined && bytesTotal !== undefined && bytesTotal > 0
        ? Math.min(100, Math.round((bytesDone / bytesTotal) * 100))
        : undefined;
    this.progress = {
      phase,
      message,
      ...(bytesDone !== undefined ? { bytesDone } : {}),
      ...(bytesTotal !== undefined ? { bytesTotal } : {}),
      ...(percent !== undefined ? { percent } : {}),
    };
    this.phase = phase;
    const shouldEmit =
      phase !== this.lastProgressPhase || percent === undefined || this.lastProgressPercent < 0 || percent >= this.lastProgressPercent + 1 || percent === 100;
    if (shouldEmit) {
      this.lastProgressPhase = phase;
      this.lastProgressPercent = percent ?? -1;
      this.emit();
    }
  }

  private validateSemantics(payload: ReleaseManifestPayload, currentVersion: string): string | null {
    if (payload.product !== this.product) {
      return `Release is for ${payload.product}, expected ${this.product}`;
    }
    if (payload.platform !== this.platform) {
      return `Release is for ${payload.platform}, expected ${this.platform}`;
    }
    if (compareVersions(payload.version, currentVersion) <= 0) {
      return 'Release version is not newer than the running version';
    }
    if (!validateRelativeFilePath(payload.entry)) return 'Release entry point path is unsafe';
    if (!validateRelativeFilePath(payload.healthCheck)) return 'Release health check path is unsafe';
    const seen = new Set<string>();
    for (const file of payload.files) {
      if (!validateRelativeFilePath(file.path)) return `Release contains an unsafe file path: ${file.path}`;
      if (seen.has(file.path)) return `Release lists duplicate file: ${file.path}`;
      seen.add(file.path);
    }
    if (!seen.has(payload.entry)) return 'Release entry point is missing from the file list';
    if (!seen.has(payload.healthCheck)) return 'Release health check is missing from the file list';
    return null;
  }

  private writeCheckDiagnostic(reason: string, manifest: unknown): void {
    try {
      const at = this.now();
      atomicWriteJsonSync(path.join(this.diagnosticsDir, `check-${at.getTime()}-${randomUUID().slice(0, 8)}.json`), {
        v: 1,
        kind: 'update-check',
        at: at.toISOString(),
        reason,
        manifest,
      });
    } catch {
      // Best effort.
    }
  }

  checkForUpdates(): Promise<UpdateStatus> {
    if (this.checking) return this.checking;
    if (this.running) return Promise.reject(new UpdateError('CONFLICT', 'An update is already in progress'));
    this.checking = this.performCheck().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  private async performCheck(): Promise<UpdateStatus> {
    this.phase = 'checking';
    this.progress = null;
    this.lastCheckError = null;
    this.emit();
    let candidateForDiagnostics: unknown = null;
    try {
      if (this.options.trustedKeys.length === 0) {
        throw new UpdateError('UPDATE_TRUST_NOT_CONFIGURED', 'No release signing keys are configured for this desktop');
      }
      const currentVersion = this.getCurrentVersion();
      const candidate = await this.options.fetchManifest({
        product: this.product,
        platform: this.platform,
        currentVersion,
      });
      candidateForDiagnostics = candidate;
      const checkedAt = this.now().toISOString();
      if (!candidate) {
        this.availableManifest = null;
        this.lastCheckedAt = checkedAt;
        this.lastCheckError = null;
      } else {
        const verified = verifyReleaseManifest(candidate, this.options.trustedKeys);
        if (!verified.ok) {
          throw new UpdateError('SIGNATURE_INVALID', `Release manifest signature is invalid: ${verified.reason}`);
        }
        const semanticError = this.validateSemantics(candidate.payload, currentVersion);
        if (semanticError) {
          if (semanticError === 'Release version is not newer than the running version') {
            this.availableManifest = null;
            this.lastCheckedAt = checkedAt;
            this.lastCheckError = null;
          } else {
            throw new UpdateError('INVALID_MANIFEST', semanticError);
          }
        } else {
          this.availableManifest = candidate;
          this.lastCheckedAt = checkedAt;
          this.lastCheckError = null;
          if (
            this.state.dismissedVersion &&
            this.state.dismissedVersion !== candidate.payload.version
          ) {
            // A newly published version clears an older dismissal.
            this.state.dismissedVersion = null;
            this.saveState();
          }
        }
      }
    } catch (error) {
      const failure = error instanceof UpdateError ? error : new UpdateError('CHECK_FAILED', errorMessage(error));
      this.availableManifest = null;
      this.lastCheckedAt = this.now().toISOString();
      this.lastCheckError = failure.message;
      this.writeCheckDiagnostic(failure.message, candidateForDiagnostics);
    } finally {
      // Never clobber a transaction that was somehow started during the check.
      if (!this.running) {
        this.phase = null;
        this.progress = null;
      }
      this.emit();
    }
    return this.status();
  }

  dismiss(version?: string): UpdateStatus {
    const available = this.availableManifest?.payload.version;
    const target = version ?? available;
    if (
      !available ||
      !target ||
      target !== available ||
      this.running ||
      this.state.pendingRestart ||
      compareVersions(available, this.getCurrentVersion()) <= 0
    ) {
      // Ignore stale UI requests or requests to dismiss a version that is not
      // currently offered, so an old banner cannot overwrite newer state.
      return this.status();
    }
    if (this.state.dismissedVersion !== target) {
      this.state.dismissedVersion = target;
      this.saveState();
      this.emit();
    }
    return this.status();
  }

  cancel(): UpdateStatus {
    if (!this.running) return this.status();
    if (this.phase !== 'downloading' && this.phase !== 'verifying' && this.phase !== 'staging') {
      throw new UpdateError('CONFLICT', 'The update can no longer be cancelled');
    }
    this.cancelRequested = true;
    if (this.progress) {
      this.progress = { ...this.progress, message: 'Cancelling update…' };
    }
    this.emit();
    return this.status();
  }

  startInstall(version?: string): UpdateStatus {
    if (this.running) throw new UpdateError('CONFLICT', 'An update is already in progress');
    if (this.checking) throw new UpdateError('CONFLICT', 'An update check is already in progress');
    if (this.externalLockAlive()) {
      throw new UpdateError('CONFLICT', 'Another process is already installing an update');
    }
    if (this.state.pendingRestart) {
      throw new UpdateError('CONFLICT', 'Restart Agentic IDE to finish the installed update first');
    }
    const manifest = this.availableManifest;
    if (!manifest) throw new UpdateError('NOT_AVAILABLE', 'No update is available to install');
    if (version && version !== manifest.payload.version) {
      throw new UpdateError('NOT_AVAILABLE', 'That update is no longer available');
    }
    const verified = verifyReleaseManifest(manifest, this.options.trustedKeys);
    if (!verified.ok) {
      throw new UpdateError('SIGNATURE_INVALID', `Release manifest signature is invalid: ${verified.reason}`);
    }
    const semanticError = this.validateSemantics(manifest.payload, this.getCurrentVersion());
    if (semanticError) throw new UpdateError('INVALID_MANIFEST', semanticError);

    this.cancelRequested = false;
    this.lastProgressPercent = -1;
    this.lastProgressPhase = '';
    this.progress = {
      phase: 'downloading',
      message: 'Preparing update…',
      bytesDone: 0,
      bytesTotal: manifest.payload.package.size,
      percent: 0,
    };
    this.phase = 'downloading';
    let run!: Promise<UpdateStatus>;
    run = this.runTransaction(manifest)
      .catch((error) => {
        // A committed activation is durable; never turn a post-commit error into
        // a reported failure that could prompt a rollback.
        if (this.state.pendingRestart) return this.status();
        // runTransaction is expected to record failures itself; this is a last-resort guard.
        const failure = error instanceof UpdateError ? error : new UpdateError('UPDATE_FAILED', errorMessage(error));
        this.state.lastFailure = {
          message: UPDATE_FAILURE_MESSAGE,
          code: failure.code,
          detail: failure.message,
          transactionId: randomUUID(),
          occurredAt: this.now().toISOString(),
          stage: this.phase ?? 'unknown',
          diagnosticsPath: this.diagnosticsDir,
          previousVersion: this.state.active.version,
        };
        try {
          this.saveState();
        } catch {
          // Best effort.
        }
        return this.status();
      })
      .finally(() => {
        if (this.running === run) {
          this.running = null;
          this.phase = null;
          this.progress = null;
          this.cancelRequested = false;
          this.emit();
        }
      });
    this.running = run;
    this.emit();
    return this.status();
  }

  async waitForIdle(): Promise<UpdateStatus> {
    while (this.running) {
      await this.running.catch(() => undefined);
    }
    return this.status();
  }

  private async ensureDiskSpace(requiredBytes: number, purpose: string): Promise<void> {
    const free = await this.diskFree(this.root);
    const required = requiredBytes + this.diskMarginBytes;
    if (!Number.isFinite(free) || free < required) {
      throw new UpdateError(
        'INSUFFICIENT_DISK',
        `Not enough disk space for update ${purpose}: need ${Math.ceil(required / (1024 * 1024))} MB, have ${Math.max(0, Math.floor(free / (1024 * 1024)))} MB`,
      );
    }
  }

  private async verifyExtractedFiles(rootDir: string, expectedFiles: ReleaseFile[]): Promise<void> {
    const actual = collectRegularFiles(rootDir);
    const expected = expectedFiles.map((file) => file.path).sort();
    if (actual.length !== expected.length) {
      throw new UpdateError('FILE_SET_MISMATCH', 'The update package contents do not match its signed manifest');
    }
    for (let index = 0; index < expected.length; index += 1) {
      if (actual[index] !== expected[index]) {
        throw new UpdateError('FILE_SET_MISMATCH', 'The update package contents do not match its signed manifest');
      }
    }
    for (const file of expectedFiles) {
      const fullPath = path.join(rootDir, file.path);
      let info;
      try {
        info = statSync(fullPath);
      } catch {
        throw new UpdateError('FILE_SET_MISMATCH', `Missing release file: ${file.path}`);
      }
      if (!info.isFile() || info.size !== file.size) {
        throw new UpdateError('FILE_HASH_MISMATCH', `Release file has an unexpected size: ${file.path}`);
      }
      const hash = await sha256File(fullPath);
      if (hash !== file.sha256) {
        throw new UpdateError('FILE_HASH_MISMATCH', `Release file failed SHA-256 verification: ${file.path}`);
      }
    }
  }

  private async runTransaction(manifest: SignedReleaseManifest): Promise<UpdateStatus> {
    const payload = manifest.payload;
    const txnId = randomUUID();
    const startedAt = this.now().toISOString();
    const previousActive: ActiveInstall = {
      version: this.state.active.dir ? this.state.active.version : this.getCurrentVersion(),
      dir: this.state.active.dir,
    };
    const installDir = path.join(this.versionsDir, `${payload.version}-${payload.package.sha256.slice(0, 12)}`);
    const stagingDir = path.join(this.stagingDir, txnId);
    const downloadDir = path.join(this.downloadsDir, txnId);
    const partialPath = path.join(downloadDir, payload.package.filename);
    const diagnosticsPath = path.join(this.diagnosticsDir, `${txnId}.json`);
    const diagnostics: DiagnosticsRecord = {
      v: 1,
      transactionId: txnId,
      version: payload.version,
      previousVersion: previousActive.version,
      startedAt,
      endedAt: null,
      outcome: 'in-progress',
      lastStage: 'downloading',
      manifest: null,
      verification: { manifest: false, package: false, files: false },
      healthCheck: null,
      aiBoxCheck: null,
      stages: [],
      error: null,
      paths: { installDir, stagingDir, downloadDir, diagnosticsPath },
    };
    let manifestVerified = false;
    let packageVerified = false;
    let filesVerified = false;
    let healthDetail: string | undefined;
    let aiBoxDetail: string | undefined;
    let targetStage = 'downloading';
    let lockAcquired = false;
    let committed = false;
    let handle: Awaited<ReturnType<typeof import('node:fs/promises').open>> | undefined;
    let installedDir: string | null = null;

    const addStage = (stage: string, message?: string): void => {
      diagnostics.lastStage = stage;
      diagnostics.stages.push({
        at: this.now().toISOString(),
        stage,
        ...(message ? { message } : {}),
      });
    };
    const writeTransaction = (phase: TransactionPhase): void => {
      const record: TransactionRecord = {
        v: 1,
        id: txnId,
        version: payload.version,
        previousVersion: previousActive.version,
        previousActive,
        phase,
        startedAt,
        installDir,
        packageSha256: payload.package.sha256,
      };
      atomicWriteJsonSync(this.transactionPath, record);
    };
    const removeTransaction = (): void => {
      try {
        unlinkSync(this.transactionPath);
      } catch {
        // Already removed.
      }
    };
    const releaseLock = (): void => {
      if (!lockAcquired) return;
      lockAcquired = false;
      if (processLocks.get(this.lockPath) === this.instanceId) processLocks.delete(this.lockPath);
      try {
        unlinkSync(this.lockPath);
      } catch {
        // Already removed.
      }
    };
    const updateJournalPhase = (phase: TransactionPhase): void => {
      writeTransaction(phase);
    };

    try {
      // Exclusive lock prevents concurrent updaters (including another daemon).
      mkdirSync(downloadDir, { recursive: true, mode: 0o700 });
      const lockContents = `${JSON.stringify({ pid: process.pid, transactionId: txnId, startedAt })}\n`;
      for (let attempt = 0; ; attempt += 1) {
        if (this.tryCreateLock(lockContents, txnId)) {
          lockAcquired = true;
          break;
        }
        if (attempt > 0) {
          throw new UpdateError('CONFLICT', 'Another update process is already running');
        }
        const existing = this.readLockFile();
        const holder = this.lockIsHeldByAnother(existing);
        if (holder !== null) {
          throw new UpdateError('CONFLICT', 'Another update process is already running');
        }
        // Stale lock left by a crashed or recovered process.
        this.removeLockIfStale();
      }
      processLocks.set(this.lockPath, this.instanceId);
      writeTransaction('downloading');
      if (this.state.lastFailure) {
        this.state.lastFailure = null;
        this.saveState();
      }

      // 1. Verify the signed manifest again inside the transaction.
      targetStage = 'verify-manifest';
      addStage('verify-manifest');
      const verified = verifyReleaseManifest(manifest, this.options.trustedKeys);
      if (!verified.ok) throw new UpdateError('SIGNATURE_INVALID', `Release manifest signature is invalid: ${verified.reason}`);
      const semanticError = this.validateSemantics(payload, this.getCurrentVersion());
      if (semanticError) throw new UpdateError('INVALID_MANIFEST', semanticError);
      manifestVerified = true;
      diagnostics.verification.manifest = true;
      diagnostics.manifest = {
        keyId: verified.keyId,
        packageSha256: payload.package.sha256,
        packageSize: payload.package.size,
        files: payload.files.length,
        buildId: payload.buildId,
      };

      // 2. Download into a private staging area (resumable/retried from scratch).
      targetStage = 'downloading';
      addStage('downloading');
      await this.ensureDiskSpace(payload.package.size, 'download');
      this.setProgress('downloading', 'Downloading update…', 0, payload.package.size);
      handle = await (await import('node:fs/promises')).open(partialPath, 'w', 0o600);
      let offset = 0;
      while (offset < payload.package.size) {
        if (this.cancelRequested) throw new UpdateError('CANCELLED', 'Update cancelled');
        const length = Math.min(this.chunkSize, payload.package.size - offset);
        let response: UpdatePackageChunkResult;
        try {
          response = await this.options.fetchChunk({
            product: this.product,
            platform: this.platform,
            version: payload.version,
            offset,
            length,
          });
        } catch (error) {
          if (error instanceof UpdateError) throw error;
          throw new UpdateError('DOWNLOAD_FAILED', `The update download was interrupted: ${errorMessage(error)}`);
        }
        if (!response || response.offset !== offset || typeof response.data !== 'string') {
          throw new UpdateError('PROTOCOL_ERROR', 'The AI Box returned an invalid update chunk');
        }
        if (response.size !== payload.package.size) {
          throw new UpdateError('PROTOCOL_ERROR', 'The AI Box returned an unexpected package size');
        }
        if (
          response.product !== this.product ||
          response.platform !== this.platform ||
          response.version !== payload.version ||
          response.sha256 !== payload.package.sha256
        ) {
          throw new UpdateError('PROTOCOL_ERROR', 'The AI Box returned a chunk for a different release');
        }
        const data = Buffer.from(response.data, 'base64');
        if (data.length === 0 || data.length > length) {
          throw new UpdateError('PROTOCOL_ERROR', 'The AI Box returned an out-of-range update chunk');
        }
        if (offset + data.length > payload.package.size) {
          throw new UpdateError('PROTOCOL_ERROR', 'The update download exceeded the declared package size');
        }
        await handle.write(data, 0, data.length, offset);
        offset += data.length;
        this.setProgress('downloading', 'Downloading update…', offset, payload.package.size);
        if (response.eof && offset !== payload.package.size) {
          throw new UpdateError('PROTOCOL_ERROR', 'The update download ended before the declared package size');
        }
      }
      await handle.close();
      handle = undefined;

      // 3. Verify the complete package before unpacking anything.
      targetStage = 'verifying';
      addStage('verify-package');
      this.setProgress('verifying', 'Verifying update package…', payload.package.size, payload.package.size);
      updateJournalPhase('verifying');
      const packageSize = statSync(partialPath).size;
      if (packageSize !== payload.package.size) {
        throw new UpdateError('HASH_MISMATCH', 'Downloaded update package has an unexpected size');
      }
      const packageHash = await sha256File(partialPath);
      if (packageHash !== payload.package.sha256) {
        throw new UpdateError('HASH_MISMATCH', 'Downloaded update package failed SHA-256 verification');
      }
      packageVerified = true;
      diagnostics.verification.package = true;

      // 4. Stage and verify every extracted file against the signed manifest.
      if (this.cancelRequested) throw new UpdateError('CANCELLED', 'Update cancelled');
      targetStage = 'staging';
      const extractedBytes = payload.files.reduce((total, file) => total + file.size, 0);
      // Both the package and its extracted files coexist during staging.
      await this.ensureDiskSpace(payload.package.size + extractedBytes, 'staging');
      addStage('staging');
      updateJournalPhase('staging');
      this.setProgress('staging', 'Installing update files…');
      mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
      try {
        await extractReleaseArchive(partialPath, stagingDir);
        await this.verifyExtractedFiles(stagingDir, payload.files);
        if (payload.files.some((file) => file.path === 'version.json')) {
          let builtVersion: unknown;
          try {
            builtVersion = (JSON.parse(readFileSync(path.join(stagingDir, 'version.json'), 'utf8')) as { version?: unknown })
              .version;
          } catch {
            throw new UpdateError('VERSION_MISMATCH', 'The update package has an unreadable version.json');
          }
          if (builtVersion !== payload.version) {
            throw new UpdateError(
              'VERSION_MISMATCH',
              `The update package reports version ${String(builtVersion)} but the signed manifest is ${payload.version}`,
            );
          }
        }
      } catch (error) {
        if (error instanceof UpdateError) throw error;
        if (error instanceof ArchiveError) throw new UpdateError(error.code, error.message);
        throw new UpdateError('EXTRACT_FAILED', `Could not unpack update package: ${errorMessage(error)}`);
      }
      filesVerified = true;
      diagnostics.verification.files = true;
      if (this.cancelRequested) throw new UpdateError('CANCELLED', 'Update cancelled');
      updateJournalPhase('installing');
      addStage('installing');
      this.setProgress('installing', 'Installing update files…');
      if (existsSync(installDir)) {
        if (this.isActiveOrPrevious(installDir)) {
          throw new UpdateError('CONFLICT', 'The target version directory is already active');
        }
        rmSync(installDir, { recursive: true, force: true });
      }
      renameSync(stagingDir, installDir);
      installedDir = installDir;

      // 5. Health check the staged version and confirm AI Box connectivity.
      targetStage = 'health-checking';
      updateJournalPhase('health-checking');
      this.setProgress('health-checking', 'Checking the new version…');
      addStage('health-check');
      let health: HealthCheckOutcome;
      try {
        health = await this.healthRunner(installDir, payload);
      } catch (error) {
        health = { ok: false, detail: errorMessage(error) };
      }
      healthDetail = health.detail || (health.ok ? 'Health check passed' : 'Health check failed');
      diagnostics.healthCheck = {
        ok: health.ok,
        detail: healthDetail,
        ...(health.exitCode !== undefined ? { exitCode: health.exitCode } : {}),
        ...(health.signal !== undefined ? { signal: health.signal } : {}),
        ...(health.timedOut !== undefined ? { timedOut: health.timedOut } : {}),
        ...(health.stderr ? { stderr: health.stderr.slice(-2000) } : {}),
      };
      if (!health.ok) {
        throw new UpdateError('HEALTH_CHECK_FAILED', healthDetail);
      }
      if (this.cancelRequested) throw new UpdateError('CANCELLED', 'Update cancelled');

      targetStage = 'ai-box-check';
      addStage('ai-box-check');
      let aiBoxOk = false;
      let aiBoxError: string | undefined;
      try {
        aiBoxOk = await this.options.checkAiBox();
      } catch (error) {
        aiBoxOk = false;
        aiBoxError = errorMessage(error);
      }
      aiBoxDetail = aiBoxOk ? 'AI Box communication verified' : aiBoxError ?? 'AI Box communication check failed';
      diagnostics.aiBoxCheck = { ok: aiBoxOk, detail: aiBoxDetail };
      if (!aiBoxOk) {
        throw new UpdateError('AI_BOX_CHECK_FAILED', 'Could not confirm communication with the AI Box after installing the update');
      }

      // 6. Commit activation atomically; previous install stays intact for rollback.
      targetStage = 'activating';
      updateJournalPhase('activating');
      this.setProgress('activating', 'Activating update…');
      addStage('activate');
      const ready: UpdateReadyInfo = {
        version: payload.version,
        previousVersion: previousActive.version,
        installedAt: this.now().toISOString(),
        transactionId: txnId,
        installDir,
      };
      const committedState: PersistedUpdateState = {
        v: 1,
        active: { version: payload.version, dir: installDir },
        previous: previousActive.dir
          ? { version: previousActive.version, dir: previousActive.dir }
          : this.state.previous,
        pendingRestart: ready,
        restartRequested: null,
        dismissedVersion: null,
        lastFailure: null,
      };
      // Save the commit record before mutating in-memory state so a write
      // failure rolls back cleanly instead of leaving a phantom active version.
      atomicWriteJsonSync(this.statePath, committedState);
      this.state = committedState;
      committed = true;
      this.cancelRequested = false;

      // Bookkeeping after the commit point never rolls the install back.
      try {
        const endedAt = this.now().toISOString();
        diagnostics.outcome = 'installed';
        diagnostics.endedAt = endedAt;
        this.writeDiagnostics(diagnostics);
        this.appendHistory({
          id: randomUUID(),
          transactionId: txnId,
          version: payload.version,
          previousVersion: previousActive.version,
          startedAt,
          endedAt,
          outcome: 'installed',
          manifestVerified,
          packageVerified,
          filesVerified,
          ...(healthDetail ? { healthCheck: healthDetail } : {}),
          ...(aiBoxDetail ? { aiBoxCheck: aiBoxDetail } : {}),
          diagnosticsPath,
        });
      } catch {
        // History and diagnostics are best effort and must never undo a commit.
      }
      return this.status();
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      if (committed) {
        // Post-commit bookkeeping or status errors must never roll back an
        // activation that is already durable in state.json.
        this.cancelRequested = false;
        return this.status();
      }
      const failure = error instanceof UpdateError ? error : new UpdateError('UPDATE_FAILED', errorMessage(error));
      const endedAt = this.now().toISOString();

      // Remove only artifacts created by this failed transaction; the new
      // version directory is never the active or previous install here.
      if (
        installedDir &&
        isInside(this.versionsDir, installedDir) &&
        installedDir !== previousActive.dir &&
        installedDir !== this.state.previous?.dir
      ) {
        try {
          rmSync(installedDir, { recursive: true, force: true });
        } catch {
          // A leftover directory is harmless; it will be replaced on retry.
        }
      }

      diagnostics.endedAt = endedAt;
      diagnostics.error = {
        code: failure.code,
        message: failure.message,
        ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
      };

      if (failure.code === 'CANCELLED') {
        diagnostics.outcome = 'cancelled';
        this.writeDiagnostics(diagnostics);
        this.appendHistory({
          id: randomUUID(),
          transactionId: txnId,
          version: payload.version,
          previousVersion: previousActive.version,
          startedAt,
          endedAt,
          outcome: 'cancelled',
          failedStage: targetStage,
          errorCode: failure.code,
          errorMessage: failure.message,
          manifestVerified,
          packageVerified,
          filesVerified,
          ...(healthDetail ? { healthCheck: healthDetail } : {}),
          ...(aiBoxDetail ? { aiBoxCheck: aiBoxDetail } : {}),
          diagnosticsPath,
        });
        this.cancelRequested = false;
        return this.status();
      }

      // Roll back to the previous active version (it was never modified).
      this.state.active = previousActive;
      this.state.pendingRestart = null;
      this.state.restartRequested = null;
      diagnostics.outcome = 'rolled-back';
      this.writeDiagnostics(diagnostics);
      this.state.lastFailure = {
        message: UPDATE_FAILURE_MESSAGE,
        code: failure.code,
        detail: failure.message,
        transactionId: txnId,
        occurredAt: endedAt,
        stage: targetStage,
        diagnosticsPath,
        previousVersion: previousActive.version,
        attemptedVersion: payload.version,
      };
      try {
        this.saveState();
      } catch {
        // The previous active state remains on disk; the update still failed safely.
      }
      this.appendHistory({
        id: randomUUID(),
        transactionId: txnId,
        version: payload.version,
        previousVersion: previousActive.version,
        startedAt,
        endedAt,
        outcome: 'rolled-back',
        failedStage: targetStage,
        errorCode: failure.code,
        errorMessage: failure.message,
        manifestVerified,
        packageVerified,
        filesVerified,
        ...(healthDetail ? { healthCheck: healthDetail } : {}),
        ...(aiBoxDetail ? { aiBoxCheck: aiBoxDetail } : {}),
        diagnosticsPath,
      });
      this.cancelRequested = false;
      return this.status();
    } finally {
      // Always release the lock and remove the journal even if bookkeeping
      // threw. Temporary download/staging trees never outlive a transaction.
      removeTransaction();
      releaseLock();
      for (const directory of [stagingDir, downloadDir]) {
        try {
          rmSync(directory, { recursive: true, force: true });
        } catch {
          // Startup cleanup retries stale temporary directories.
        }
      }
    }
  }
}

export { releaseManifestPayloadSchema };
