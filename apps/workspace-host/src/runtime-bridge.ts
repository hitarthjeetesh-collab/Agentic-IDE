import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import path from 'node:path';

export interface RuntimeProject {
  projectId: string;
  name: string;
  root: string;
}

export type ProjectKind = 'node' | 'typescript' | 'python' | 'generic';
export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';
export type RuntimeTaskCategory = 'run' | 'build' | 'test' | 'lint' | 'typecheck' | 'custom';
export type RuntimeStream = 'stdout' | 'stderr' | 'system';
export type RuntimeRunStatus = 'running' | 'passed' | 'failed' | 'cancelled' | 'timed-out';
export type RuntimeErrorCode = 'NOT_FOUND' | 'INVALID_PARAMS' | 'CONFLICT' | 'FAILED' | 'UNAVAILABLE';

export interface RuntimeTask {
  /** Stable identifier (`script:<name>`); sent back to `runtime.run`. */
  id: string;
  label: string;
  category: RuntimeTaskCategory;
  source: 'package-script';
  script: string;
  /** Package manager executable name, e.g. `npm`. */
  command: string;
  args: string[];
  /** Human-readable command line, e.g. `npm run build`. */
  display: string;
  available: boolean;
  reason?: string;
}

export interface RuntimeDetection {
  projectId: string;
  projectName: string;
  kinds: ProjectKind[];
  packageManager: PackageManager | null;
  packageManagerAvailable: boolean;
  packageName: string | null;
  tasks: RuntimeTask[];
  warnings: string[];
  detectedAt: string;
}

export interface RuntimeOutputChunk {
  seq: number;
  stream: RuntimeStream;
  text: string;
  at: string;
}

export interface RuntimeRunSummary {
  runId: string;
  projectId: string;
  taskId: string;
  label: string;
  category: RuntimeTaskCategory;
  command: string;
  args: string[];
  display: string;
  status: RuntimeRunStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  outputBytes: number;
  truncated: boolean;
  /** Number of stored chunks (next expected seq). */
  chunkCount: number;
}

export interface RuntimeUpdate {
  projectId: string;
  run: RuntimeRunSummary;
  /** New chunks since the previous update; may be empty for status changes. */
  chunks: RuntimeOutputChunk[];
}

export interface RuntimeBridgeOptions {
  /** Maximum bytes of output retained per run (default 512 KiB). */
  maxOutputBytes?: number;
  /** Maximum retained runs per project (default 30). */
  maxRunsPerProject?: number;
  /** Active runs allowed per project (default 1: tasks run sequentially). */
  maxConcurrentPerProject?: number;
  /** Active runs allowed across all projects (default 2). */
  maxConcurrentTotal?: number;
  /** Hard timeout per run in milliseconds (0 disables; default 15 minutes). */
  timeoutMs?: number;
  /** Grace period between SIGTERM and SIGKILL (default 3 s). */
  killGraceMs?: number;
  /** Output notification batching interval (default 40 ms). */
  flushIntervalMs?: number;
  /** Override executable lookup (used by tests). Returns an absolute path or null. */
  resolveExecutable?: (command: string) => string | null;
}

export class RuntimeError extends Error {
  constructor(
    readonly code: RuntimeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RuntimeError';
  }
}

const MAX_PACKAGE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_TASKS = 200;
const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_MAX_RUNS = 30;
const TRUNCATED_NOTICE = '\n[output truncated]\n';

const SCRIPT_NAME_PATTERN = /^[A-Za-z0-9:_.@-]{1,120}$/;

const ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATHEXT',
  'ProgramFiles',
  'ProgramData',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
];

interface PackageJson {
  name?: unknown;
  scripts?: unknown;
  packageManager?: unknown;
  dependencies?: unknown;
  devDependencies?: unknown;
}

function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n');
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function truncateToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let end = maxBytes;
  // Avoid splitting a multi-byte UTF-8 sequence.
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString('utf8');
}

function defaultResolveExecutable(command: string): string | null {
  const pathValue = process.env.PATH ?? '';
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  if (dirs.length === 0) return null;
  const extensions =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = path.join(dir, process.platform === 'win32' ? `${command}${extension.toLowerCase()}` : command);
      try {
        const info = statSync(candidate);
        if (!info.isFile()) continue;
        if (process.platform !== 'win32') accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // Try the next PATH entry or extension.
      }
    }
  }
  return null;
}

function buildRuntimeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const sourceKeys = Object.keys(process.env);
  for (const allowed of ENV_ALLOWLIST) {
    const actualKey =
      process.platform === 'win32'
        ? sourceKeys.find((key) => key.toUpperCase() === allowed.toUpperCase())
        : allowed;
    if (!actualKey) continue;
    const value = process.env[actualKey];
    if (value !== undefined) env[actualKey] = value;
  }
  env.AGENTIC_RUNTIME = '1';
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  return env;
}

function quoteWindowsArg(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function spawnSpecFor(executable: string, args: string[]): { command: string; args: string[] } {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
    const comspec = process.env.ComSpec ?? 'cmd.exe';
    const line = [executable, ...args].map(quoteWindowsArg).join(' ');
    // cmd /s /c strips one pair of outer quotes; arguments are fixed, safe tokens.
    return { command: comspec, args: ['/d', '/s', '/c', `"${line}"`] };
  }
  return { command: executable, args };
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    const killer = spawn(
      process.env.ComSpec ?? 'cmd.exe',
      ['/d', '/s', '/c', `taskkill /pid ${pid} /T /F`],
      { stdio: 'ignore', windowsHide: true },
    );
    killer.on('error', () => undefined);
    killer.unref();
    return;
  }
  try {
    // Children are spawned detached so the whole process group can be stopped,
    // including grandchildren started by package scripts.
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process already exited.
    }
  }
}

interface PackageManifest {
  json: PackageJson;
}

interface RunState {
  summary: RuntimeRunSummary;
  child: ChildProcess;
  chunks: RuntimeOutputChunk[];
  nextSeq: number;
  storedBytes: number;
  pendingChunks: RuntimeOutputChunk[];
  truncated: boolean;
  truncatedNoticeSent: boolean;
  cancelRequested: boolean;
  timedOut: boolean;
  finalized: boolean;
  dropped: boolean;
  flushTimer: NodeJS.Timeout | undefined;
  timeoutTimer: NodeJS.Timeout | undefined;
  killTimer: NodeJS.Timeout | undefined;
  closePromise: Promise<void>;
  resolveClose: () => void;
  lastOutputEndedWithNewline: boolean;
}

function cloneSummary(summary: RuntimeRunSummary): RuntimeRunSummary {
  return { ...summary, args: [...summary.args] };
}

export class RuntimeBridge {
  private readonly maxOutputBytes: number;
  private readonly maxRunsPerProject: number;
  private readonly maxConcurrentPerProject: number;
  private readonly maxConcurrentTotal: number;
  private readonly timeoutMs: number;
  private readonly killGraceMs: number;
  private readonly flushIntervalMs: number;
  private readonly resolveExecutable: (command: string) => string | null;
  private readonly runs = new Map<string, Map<string, RunState>>();
  private readonly starting = new Map<string, number>();
  private readonly listeners = new Set<(update: RuntimeUpdate) => void>();
  private disposed = false;

  constructor(options: RuntimeBridgeOptions = {}) {
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.maxRunsPerProject = options.maxRunsPerProject ?? DEFAULT_MAX_RUNS;
    this.maxConcurrentPerProject = options.maxConcurrentPerProject ?? 1;
    this.maxConcurrentTotal = options.maxConcurrentTotal ?? 2;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? 3000;
    this.flushIntervalMs = options.flushIntervalMs ?? 40;
    this.resolveExecutable = options.resolveExecutable ?? defaultResolveExecutable;
  }

  onUpdate(listener: (update: RuntimeUpdate) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private ensureOpen(): void {
    if (this.disposed) throw new RuntimeError('UNAVAILABLE', 'Runtime bridge is shutting down');
  }

  /**
   * Inspects a project for supported runtimes and the tasks the user may run.
   * Detection is read-only and never executes project code.
   */
  async detect(project: RuntimeProject): Promise<RuntimeDetection> {
    this.ensureOpen();
    const root = project.root;
    const warnings: string[] = [];
    const kinds = new Set<ProjectKind>();
    let packageManager: PackageManager | null = null;
    let packageManagerAvailable = false;
    let packageName: string | null = null;
    const tasks: RuntimeTask[] = [];
    const detectedAt = new Date().toISOString();

    const manifestPath = path.join(root, 'package.json');
    const tsconfig = existsSync(path.join(root, 'tsconfig.json'));
    let packageJson: PackageJson | null = null;
    let packageJsonExists = false;
    if (existsSync(manifestPath)) {
      packageJsonExists = true;
      const manifest = readPackageJson(manifestPath, warnings);
      if (manifest) {
        packageJson = manifest.json;
        if (typeof packageJson.name === 'string' && packageJson.name.trim()) {
          packageName = packageJson.name.trim().slice(0, 120);
        }
      }
    }

    if (packageJsonExists) {
      kinds.add('node');
      if (tsconfig) kinds.add('typescript');
      packageManager = detectPackageManager(root, packageJson, warnings);
      const executable = this.resolveExecutable(packageManager);
      packageManagerAvailable = executable !== null;
      if (!packageManagerAvailable) {
        warnings.push(`\`${packageManager}\` was not found on PATH. Install it or fix PATH to run project tasks.`);
      }
      if (packageJson) {
        if (hasTypeScript(packageJson, tsconfig)) kinds.add('typescript');
        const scripts = packageJson.scripts;
        if (scripts && typeof scripts === 'object' && !Array.isArray(scripts)) {
          const entries = Object.entries(scripts as Record<string, unknown>);
          const skipped: string[] = [];
          for (const [name, value] of entries) {
            if (typeof value !== 'string') continue;
            if (!SCRIPT_NAME_PATTERN.test(name)) {
              skipped.push(name);
              continue;
            }
            if (tasks.length >= MAX_TASKS) {
              warnings.push(`Only the first ${MAX_TASKS} package scripts are listed.`);
              break;
            }
            const category = categorizeScript(name);
            tasks.push({
              id: `script:${name}`,
              label: taskLabel(name, category),
              category,
              source: 'package-script',
              script: name,
              command: packageManager,
              args: ['run', name],
              display: `${packageManager} run ${name}`,
              available: packageManagerAvailable,
              ...(packageManagerAvailable ? {} : { reason: `\`${packageManager}\` is not available on PATH` }),
            });
          }
          if (skipped.length > 0) {
            warnings.push(
              `${skipped.length} package script${skipped.length === 1 ? '' : 's'} could not be listed because the name contains unsupported characters.`,
            );
          }
          if (entries.length === 0) {
            warnings.push('This package.json has no scripts. Add scripts such as build, test or lint to run them here.');
          }
        } else {
          warnings.push('This package.json has no scripts. Add scripts such as build, test or lint to run them here.');
        }
      }
    } else if (tsconfig) {
      kinds.add('typescript');
    }

    const pythonDetected = detectPython(root);
    if (pythonDetected) {
      kinds.add('python');
      warnings.push('Python projects are detected, but Python run/test adapters are not implemented yet.');
    }

    if (kinds.size === 0) {
      kinds.add('generic');
      warnings.push('No supported project configuration was found. Only Node.js package.json scripts can run today.');
    }

    if (packageJson && tasks.length > 0) {
      const deps = collectDependencyNames(packageJson);
      if (deps.length > 0 && !existsSync(path.join(root, 'node_modules'))) {
        warnings.push('Dependencies are not installed (node_modules is missing). Tasks that need dependencies may fail.');
      }
    }

    tasks.sort((left, right) => {
      const categoryOrder: RuntimeTaskCategory[] = ['run', 'build', 'test', 'lint', 'typecheck', 'custom'];
      const diff = categoryOrder.indexOf(left.category) - categoryOrder.indexOf(right.category);
      return diff !== 0 ? diff : left.script.localeCompare(right.script);
    });

    return {
      projectId: project.projectId,
      projectName: project.name,
      kinds: orderKinds(kinds),
      packageManager,
      packageManagerAvailable,
      packageName,
      tasks,
      warnings,
      detectedAt,
    };
  }

  async run(project: RuntimeProject, taskId: string): Promise<RuntimeRunSummary> {
    this.ensureOpen();
    const detection = await this.detect(project);
    const task = detection.tasks.find((candidate) => candidate.id === taskId);
    if (!task) {
      throw new RuntimeError('NOT_FOUND', 'That task is not available for this project. Refresh tasks and try again.');
    }
    if (!task.available) {
      throw new RuntimeError('FAILED', task.reason ?? 'That task is not available on this machine.');
    }
    const executable = this.resolveExecutable(task.command);
    if (!executable) {
      throw new RuntimeError('FAILED', `\`${task.command}\` was not found on PATH.`);
    }

    const busy = this.activeCount(project.projectId) + (this.starting.get(project.projectId) ?? 0);
    if (busy >= this.maxConcurrentPerProject) {
      throw new RuntimeError(
        'CONFLICT',
        this.maxConcurrentPerProject === 1
          ? 'Another task is already running for this project. Wait for it to finish or cancel it first.'
          : 'Too many tasks are already running for this project.',
      );
    }
    if (this.activeTotal() + this.startingTotal() >= this.maxConcurrentTotal) {
      throw new RuntimeError('CONFLICT', 'The runtime is already running the maximum number of tasks. Try again shortly.');
    }

    this.starting.set(project.projectId, (this.starting.get(project.projectId) ?? 0) + 1);
    const runId = randomUUID();
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const summary: RuntimeRunSummary = {
      runId,
      projectId: project.projectId,
      taskId: task.id,
      label: task.label,
      category: task.category,
      command: task.command,
      args: [...task.args],
      display: task.display,
      status: 'running',
      exitCode: null,
      signal: null,
      startedAt,
      endedAt: null,
      durationMs: null,
      outputBytes: 0,
      truncated: false,
      chunkCount: 0,
    };

    const spec = spawnSpecFor(executable, task.args);
    let child: ChildProcess;
    try {
      child = spawn(spec.command, spec.args, {
        cwd: project.root,
        env: buildRuntimeEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      this.decrementStarting(project.projectId);
      throw new RuntimeError('FAILED', `Could not start ${task.display}: ${error instanceof Error ? error.message : String(error)}`);
    }

    // Attach lifecycle listeners immediately, before any await. A fast-exiting
    // process can emit 'exit'/'close' while we wait for the 'spawn' event; we
    // capture the info here and finalize once the run object exists.
    let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let closedEarly = false;
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal };
    });

    try {
      await waitForSpawn(child);
    } catch (error) {
      this.decrementStarting(project.projectId);
      throw new RuntimeError('FAILED', `Could not start ${task.display}: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.decrementStarting(project.projectId);

    if (this.disposed) {
      killProcessTree(child, 'SIGKILL');
      throw new RuntimeError('UNAVAILABLE', 'Runtime bridge is shutting down');
    }

    let resolveClose!: () => void;
    const closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    const run: RunState = {
      summary,
      child,
      chunks: [],
      nextSeq: 0,
      storedBytes: 0,
      pendingChunks: [],
      truncated: false,
      truncatedNoticeSent: false,
      cancelRequested: false,
      timedOut: false,
      finalized: false,
      dropped: false,
      flushTimer: undefined,
      timeoutTimer: undefined,
      killTimer: undefined,
      closePromise,
      resolveClose,
      lastOutputEndedWithNewline: false,
    };

    this.storeRun(run);
    this.emitSystem(run, `$ ${task.display}\n`);

    // If the process already exited (possibly before we attached listeners),
    // finalize now so short-lived tasks like `node empty.js` reach a terminal state.
    if (!run.finalized && (exitInfo !== undefined || child.exitCode !== null)) {
      closedEarly = true;
      this.finalize(run, exitInfo ?? { code: child.exitCode ?? null, signal: null });
    }

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (text: string) => this.appendOutput(run, 'stdout', text));
    child.stderr?.on('data', (text: string) => this.appendOutput(run, 'stderr', text));

    if (this.timeoutMs > 0) {
      run.timeoutTimer = setTimeout(() => {
        if (run.finalized) return;
        run.timedOut = true;
        this.emitSystem(run, `\n[timeout after ${this.timeoutMs} ms]\n`);
        this.terminate(run);
      }, this.timeoutMs);
    }

    child.once('close', (code, signal) => {
      if (closedEarly) return;
      if (run.finalized) return;
      this.finalize(run, exitInfo ?? { code, signal });
    });
    child.once('error', (error) => {
      if (run.finalized) return;
      this.emitSystem(run, `\n[failed to start: ${error.message}]\n`);
      this.finalize(run, exitInfo ?? { code: null, signal: null });
    });

    return cloneSummary(summary);
  }

  listRuns(projectId: string): RuntimeRunSummary[] {
    const projectRuns = this.runs.get(projectId);
    if (!projectRuns) return [];
    return [...projectRuns.values()].reverse().map((run) => cloneSummary(run.summary));
  }

  getOutput(
    projectId: string,
    runId: string,
    fromSeq = 0,
  ): { run: RuntimeRunSummary; chunks: RuntimeOutputChunk[] } {
    const run = this.requireRun(projectId, runId);
    const chunks = run.chunks.filter((chunk) => chunk.seq >= fromSeq).map((chunk) => ({ ...chunk }));
    return { run: cloneSummary(run.summary), chunks };
  }

  async cancel(projectId: string, runId: string): Promise<RuntimeRunSummary> {
    this.ensureOpen();
    const run = this.requireRun(projectId, runId);
    if (run.summary.status !== 'running' || run.finalized) {
      return cloneSummary(run.summary);
    }
    run.cancelRequested = true;
    this.emitSystem(run, '\n[cancel requested]\n');
    this.terminate(run);
    await Promise.race([run.closePromise, sleep(this.killGraceMs + 2000)]);
    return cloneSummary(run.summary);
  }

  /** Cancels running processes and forgets a project's runs (called when a project closes). */
  dropProject(projectId: string): void {
    const projectRuns = this.runs.get(projectId);
    if (!projectRuns) return;
    for (const run of projectRuns.values()) {
      run.dropped = true;
      if (!run.finalized) {
        run.cancelRequested = true;
        this.terminate(run);
      }
    }
    this.runs.delete(projectId);
    this.starting.delete(projectId);
  }

  async shutdown(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const active: RunState[] = [];
    for (const projectRuns of this.runs.values()) {
      for (const run of projectRuns.values()) {
        if (run.finalized) continue;
        run.cancelRequested = true;
        this.terminate(run);
        active.push(run);
      }
    }
    await Promise.race([
      Promise.all(active.map((run) => run.closePromise)),
      sleep(this.killGraceMs + 1000),
    ]);
    for (const run of active) {
      if (run.flushTimer) clearTimeout(run.flushTimer);
      if (run.timeoutTimer) clearTimeout(run.timeoutTimer);
      if (run.killTimer) clearTimeout(run.killTimer);
      run.finalized = true;
    }
    this.runs.clear();
    this.starting.clear();
    this.listeners.clear();
  }

  private storeRun(run: RunState): void {
    const projectId = run.summary.projectId;
    let projectRuns = this.runs.get(projectId);
    if (!projectRuns) {
      projectRuns = new Map();
      this.runs.set(projectId, projectRuns);
    }
    projectRuns.set(run.summary.runId, run);
    while (projectRuns.size > this.maxRunsPerProject) {
      let removed = false;
      for (const [runId, candidate] of projectRuns) {
        if (candidate.summary.status === 'running') continue;
        projectRuns.delete(runId);
        removed = true;
        break;
      }
      if (!removed) break;
    }
  }

  private requireRun(projectId: string, runId: string): RunState {
    const run = this.runs.get(projectId)?.get(runId);
    if (!run) throw new RuntimeError('NOT_FOUND', 'That task run is no longer available. Run the task again.');
    return run;
  }

  private activeCount(projectId: string): number {
    const projectRuns = this.runs.get(projectId);
    if (!projectRuns) return 0;
    let count = 0;
    for (const run of projectRuns.values()) {
      if (!run.finalized && run.summary.status === 'running') count += 1;
    }
    return count;
  }

  private activeTotal(): number {
    let count = 0;
    for (const projectId of this.runs.keys()) count += this.activeCount(projectId);
    return count;
  }

  private startingTotal(): number {
    let count = 0;
    for (const value of this.starting.values()) count += value;
    return count;
  }

  private decrementStarting(projectId: string): void {
    const remaining = (this.starting.get(projectId) ?? 1) - 1;
    if (remaining <= 0) this.starting.delete(projectId);
    else this.starting.set(projectId, remaining);
  }

  private emitSystem(run: RunState, text: string): void {
    this.appendChunk(run, 'system', text, true, false);
  }

  private appendOutput(run: RunState, stream: 'stdout' | 'stderr', rawText: string): void {
    if (run.finalized) return;
    const clean = stripAnsi(rawText);
    if (!clean) return;
    this.appendChunk(run, stream, clean, false, false);
  }

  private appendChunk(
    run: RunState,
    stream: RuntimeStream,
    text: string,
    force: boolean,
    allowFinalized: boolean,
  ): void {
    if (run.dropped || !text) return;
    if (run.finalized && !allowFinalized) return;
    const remaining = this.maxOutputBytes - run.storedBytes;
    if (remaining <= 0) return;
    if (run.truncated && !(stream === 'system' && force)) return;

    // Process output leaves room for the truncation notice; status markers
    // emitted by the bridge itself may use the full remaining budget.
    const reserve = stream === 'system' ? 0 : byteLength(TRUNCATED_NOTICE);
    const allowed = Math.max(0, remaining - reserve);
    const bytes = byteLength(text);
    if (bytes <= allowed) {
      this.pushChunk(run, stream, text);
      if (!run.finalized) this.scheduleFlush(run);
      return;
    }

    if (stream === 'system') {
      const prefix = truncateToBytes(text, remaining);
      if (prefix) this.pushChunk(run, stream, prefix);
      if (!run.finalized) this.scheduleFlush(run);
      return;
    }

    const prefix = truncateToBytes(text, allowed);
    if (prefix) this.pushChunk(run, stream, prefix);
    run.truncated = true;
    run.summary.truncated = true;
    if (!run.truncatedNoticeSent) {
      run.truncatedNoticeSent = true;
      const seq = run.nextSeq++;
      const chunk: RuntimeOutputChunk = {
        seq,
        stream: 'system',
        text: TRUNCATED_NOTICE,
        at: new Date().toISOString(),
      };
      run.chunks.push(chunk);
      run.pendingChunks.push(chunk);
      run.storedBytes += byteLength(TRUNCATED_NOTICE);
      run.summary.outputBytes = run.storedBytes;
      run.summary.chunkCount = run.chunks.length;
    }
    this.emitPending(run);
  }

  private pushChunk(run: RunState, stream: RuntimeStream, text: string): void {
    const seq = run.nextSeq++;
    const chunk: RuntimeOutputChunk = {
      seq,
      stream,
      text,
      at: new Date().toISOString(),
    };
    run.chunks.push(chunk);
    run.pendingChunks.push(chunk);
    run.storedBytes += byteLength(text);
    run.summary.outputBytes = run.storedBytes;
    run.summary.chunkCount = run.chunks.length;
    if (text.length > 0) run.lastOutputEndedWithNewline = text.endsWith('\n');
  }

  private scheduleFlush(run: RunState): void {
    if (run.finalized || run.flushTimer) return;
    run.flushTimer = setTimeout(() => {
      run.flushTimer = undefined;
      this.emitPending(run);
    }, this.flushIntervalMs);
  }

  private emitPending(run: RunState): void {
    if (run.flushTimer) {
      clearTimeout(run.flushTimer);
      run.flushTimer = undefined;
    }
    if (run.dropped || run.finalized && run.pendingChunks.length === 0) return;
    const chunks = run.pendingChunks.splice(0, run.pendingChunks.length);
    this.publish(run, chunks);
  }

  private publish(run: RunState, chunks: RuntimeOutputChunk[]): void {
    if (run.dropped || this.disposed) return;
    const update: RuntimeUpdate = {
      projectId: run.summary.projectId,
      run: cloneSummary(run.summary),
      chunks,
    };
    for (const listener of [...this.listeners]) {
      try {
        listener(update);
      } catch {
        // Listener failures must never affect a running task.
      }
    }
  }

  private terminate(run: RunState): void {
    if (run.finalized) return;
    killProcessTree(run.child, 'SIGTERM');
    if (!run.killTimer) {
      run.killTimer = setTimeout(() => {
        if (run.finalized) return;
        killProcessTree(run.child, 'SIGKILL');
      }, this.killGraceMs);
      run.killTimer.unref?.();
    }
  }

  private finalize(run: RunState, info: { code: number | null; signal: NodeJS.Signals | null }): void {
    if (run.finalized) return;
    run.finalized = true;
    if (run.flushTimer) {
      clearTimeout(run.flushTimer);
      run.flushTimer = undefined;
    }
    if (run.timeoutTimer) {
      clearTimeout(run.timeoutTimer);
      run.timeoutTimer = undefined;
    }
    if (run.killTimer) {
      clearTimeout(run.killTimer);
      run.killTimer = undefined;
    }

    const endedAtMs = Date.now();
    const startedAtMs = Date.parse(run.summary.startedAt);
    const status: RuntimeRunStatus = run.timedOut
      ? 'timed-out'
      : run.cancelRequested
        ? 'cancelled'
        : info.code === 0 && info.signal === null
          ? 'passed'
          : 'failed';
    run.summary.status = status;
    run.summary.exitCode = info.code;
    run.summary.signal = info.signal;
    run.summary.endedAt = new Date(endedAtMs).toISOString();
    run.summary.durationMs = Math.max(0, endedAtMs - startedAtMs);

    if (!run.dropped && !run.truncated) {
      const duration = formatDuration(run.summary.durationMs);
      const exit = info.code !== null ? `exit ${info.code}` : info.signal ? `signal ${info.signal}` : 'no exit code';
      const prefix = run.lastOutputEndedWithNewline || run.chunks.length === 0 ? '' : '\n';
      const marker = `${prefix}[${status} · ${exit} · ${duration}]\n`;
      this.appendChunk(run, 'system', marker, true, true);
    }

    if (run.dropped) {
      run.pendingChunks.length = 0;
      run.resolveClose();
      return;
    }
    this.emitPending(run);
    run.resolveClose();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForSpawn(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const onSpawn = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      child.off('spawn', onSpawn);
      child.off('error', onError);
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

function formatDuration(durationMs: number | null): string {
  if (durationMs === null) return '—';
  if (durationMs < 1000) return `${durationMs} ms`;
  return `${(durationMs / 1000).toFixed(1)} s`;
}

function readPackageJson(manifestPath: string, warnings: string[]): PackageManifest | null {
  try {
    const info = statSync(manifestPath);
    if (!info.isFile()) {
      warnings.push('package.json is not a regular file and was ignored.');
      return null;
    }
    if (info.size > MAX_PACKAGE_JSON_BYTES) {
      warnings.push('package.json is larger than 2 MB and was ignored.');
      return null;
    }
    const raw = readFileSync(manifestPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      warnings.push('package.json is not a JSON object and was ignored.');
      return null;
    }
    return { json: parsed as PackageJson };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warnings.push(`package.json could not be read: ${reason}`);
    return null;
  }
}

function detectPackageManager(root: string, manifest: PackageJson | null, warnings: string[]): PackageManager {
  const declared = manifest?.packageManager;
  if (typeof declared === 'string') {
    const match = /^(npm|pnpm|yarn|bun)(?:@|$)/.exec(declared.trim());
    if (match) return match[1] as PackageManager;
    if (declared.trim()) warnings.push(`Unrecognized packageManager "${declared.slice(0, 40)}"; falling back to lockfiles.`);
  }
  if (existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(path.join(root, 'bun.lockb')) || existsSync(path.join(root, 'bun.lock'))) return 'bun';
  if (existsSync(path.join(root, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

function hasTypeScript(manifest: PackageJson, tsconfig: boolean): boolean {
  if (tsconfig) return true;
  return collectDependencyNames(manifest).includes('typescript');
}

function collectDependencyNames(manifest: PackageJson): string[] {
  const names: string[] = [];
  for (const group of [manifest.dependencies, manifest.devDependencies]) {
    if (group && typeof group === 'object' && !Array.isArray(group)) {
      names.push(...Object.keys(group as Record<string, unknown>));
    }
  }
  return names;
}

function detectPython(root: string): boolean {
  for (const marker of ['pyproject.toml', 'requirements.txt', 'setup.py', 'pytest.ini']) {
    if (existsSync(path.join(root, marker))) return true;
  }
  try {
    const entries = readdirSync(root, { withFileTypes: true });
    return entries.some((entry) => entry.isFile() && entry.name.endsWith('.py'));
  } catch {
    return false;
  }
}

function categorizeScript(name: string): RuntimeTaskCategory {
  switch (name.toLowerCase()) {
    case 'start':
    case 'dev':
    case 'serve':
    case 'develop':
      return 'run';
    case 'build':
    case 'compile':
      return 'build';
    case 'test':
    case 'tests':
    case 'e2e':
      return 'test';
    case 'lint':
    case 'format':
    case 'format:check':
      return 'lint';
    case 'typecheck':
    case 'type-check':
    case 'tsc':
      return 'typecheck';
    default:
      return 'custom';
  }
}

function taskLabel(name: string, category: RuntimeTaskCategory): string {
  switch (name.toLowerCase()) {
    case 'start':
      return 'Start';
    case 'dev':
      return 'Dev server';
    case 'serve':
      return 'Serve';
    case 'develop':
      return 'Develop';
    case 'build':
      return 'Build';
    case 'compile':
      return 'Compile';
    case 'test':
      return 'Test';
    case 'tests':
      return 'Tests';
    case 'e2e':
      return 'End-to-end tests';
    case 'lint':
      return 'Lint';
    case 'format':
      return 'Format';
    case 'format:check':
      return 'Check formatting';
    case 'typecheck':
    case 'type-check':
      return 'Typecheck';
    case 'tsc':
      return 'TypeScript compiler';
    default:
      return category === 'custom' ? name : name.charAt(0).toUpperCase() + name.slice(1);
  }
}

function orderKinds(kinds: Set<ProjectKind>): ProjectKind[] {
  const order: ProjectKind[] = ['node', 'typescript', 'python', 'generic'];
  return order.filter((kind) => kinds.has(kind));
}

