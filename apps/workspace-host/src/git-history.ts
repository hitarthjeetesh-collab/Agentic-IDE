import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Actor, DiffFile, DiffResult, HistoryEntry, HistoryStream, SnapshotInfo } from '@agentic-ide/contracts';
import { WorkspaceError } from './errors';

const HISTORY_REF = 'refs/agentic/history';
const SNAPSHOT_REF = 'refs/agentic/snapshots';
const IDENTITY_NAME = 'Agentic IDE';
const IDENTITY_EMAIL = 'agentic-ide@localhost';
const COMMIT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

interface GitOutput {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number;
}

function runGit(args: string[], cwd: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<GitOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        exitCode: code ?? 1,
      });
    });
  });
}

async function git(args: string[], cwd: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<Buffer> {
  const result = await runGit(args, cwd, extraEnv);
  if (result.exitCode !== 0) {
    const detail = result.stderr.toString('utf8').trim() || `git ${args[0] ?? ''} exited with ${result.exitCode}`;
    throw new WorkspaceError('GIT_ERROR', detail);
  }
  return result.stdout;
}

function parseNameStatus(tokens: string[]): Array<{ status: DiffFile['status']; paths: string[] }> {
  const files: Array<{ status: DiffFile['status']; paths: string[] }> = [];
  let index = 0;
  while (index < tokens.length) {
    const code = tokens[index++];
    if (!code) continue;
    const letter = code[0];
    if (letter === 'R' || letter === 'C') {
      const from = tokens[index++];
      const to = tokens[index++];
      if (!from || !to) break;
      files.push({ status: letter === 'R' ? 'renamed' : 'modified', paths: [from, to] });
    } else {
      const filePath = tokens[index++];
      if (!filePath) break;
      const status = letter === 'A' ? 'added' : letter === 'D' ? 'deleted' : 'modified';
      files.push({ status, paths: [filePath] });
    }
  }
  return files;
}

function parseCommitFields(raw: string): {
  message: string;
  actor: Actor | 'git';
  kind: HistoryEntry['kind'];
} {
  const lines = raw.split(/\r?\n/);
  const summary = (lines[0] ?? '').trim();
  let actor: HistoryEntry['actor'] = 'git';
  let kind: HistoryEntry['kind'] = 'candidate';
  for (const line of lines.slice(1)) {
    if (line.startsWith('Agentic-Actor: ')) actor = line.slice('Agentic-Actor: '.length) as Actor;
    if (line.startsWith('Agentic-Kind: ')) kind = line.slice('Agentic-Kind: '.length) as HistoryEntry['kind'];
  }
  return { message: summary, actor, kind };
}

/**
 * Git-backed project history. Commits are created with a temporary index and
 * stored under IDE-owned refs, so reading history never stages, commits or
 * otherwise touches the user's branch, index or working tree.
 */
export class HistoryService {
  readonly repoRoot: string;
  private readonly profileDir: string;
  private readonly indexDir: string;
  private tail: Promise<unknown> = Promise.resolve();

  private constructor(repoRoot: string, profileDir: string) {
    this.repoRoot = repoRoot;
    this.profileDir = profileDir;
    this.indexDir = path.join(profileDir, 'git-indexes');
  }

  static async open(projectRoot: string, profileDir: string): Promise<HistoryService> {
    const top = await runGit(['rev-parse', '--show-toplevel'], projectRoot);
    let repoRoot: string;
    if (top.exitCode === 0) {
      repoRoot = top.stdout.toString('utf8').trim();
    } else {
      await git(['init', '--quiet'], projectRoot);
      repoRoot = (await git(['rev-parse', '--show-toplevel'], projectRoot)).toString('utf8').trim();
    }
    const history = new HistoryService(repoRoot, profileDir);
    await mkdir(history.indexDir, { recursive: true });
    return history;
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async revParse(ref: string): Promise<string | null> {
    const result = await runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], this.repoRoot);
    return result.exitCode === 0 ? result.stdout.toString('utf8').trim() : null;
  }

  private async resolveCommit(id: string): Promise<string> {
    if (!COMMIT_ID.test(id)) throw new WorkspaceError('INVALID_ARGUMENT', 'Invalid commit id');
    const resolved = await this.revParse(id);
    if (!resolved) throw new WorkspaceError('NOT_FOUND', `Commit not found: ${id}`);
    return resolved;
  }

  private async captureTree(
    summary: string,
    trailers: string[],
    parent: string | null,
  ): Promise<{ commit: string; tree: string }> {
    const temporary = await mkdtemp(path.join(this.indexDir, 'index-'));
    const env = { GIT_INDEX_FILE: path.join(temporary, 'index') };
    try {
      await git(['read-tree', '--empty'], this.repoRoot, env);
      await git(['add', '-A', '--', '.', ':(exclude,glob)**/node_modules/**'], this.repoRoot, env);
      const tree = (await git(['write-tree'], this.repoRoot, env)).toString('utf8').trim();
      const message = [summary, '', ...trailers].join('\n');
      const args = ['commit-tree', tree];
      if (parent) args.push('-p', parent);
      args.push('-m', message);
      const commit = (
        await git(args, this.repoRoot, {
          ...env,
          GIT_AUTHOR_NAME: IDENTITY_NAME,
          GIT_AUTHOR_EMAIL: IDENTITY_EMAIL,
          GIT_COMMITTER_NAME: IDENTITY_NAME,
          GIT_COMMITTER_EMAIL: IDENTITY_EMAIL,
        })
      )
        .toString('utf8')
        .trim();
      return { commit, tree };
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  private async record(
    stream: HistoryStream,
    summary: string,
    kind: HistoryEntry['kind'],
    actor: Actor | 'git',
    taskId?: string,
  ): Promise<HistoryEntry> {
    const ref = stream === 'history' ? HISTORY_REF : SNAPSHOT_REF;
    const previous = await this.revParse(ref);
    const trailers = [`Agentic-Kind: ${kind}`, `Agentic-Actor: ${actor}`];
    if (taskId) trailers.push(`Agentic-Task: ${taskId}`);
    const { commit, tree } = await this.captureTree(summary, trailers, previous);
    const update = await runGit(['update-ref', ref, commit, previous ?? ''], this.repoRoot);
    if (update.exitCode !== 0) {
      throw new WorkspaceError('GIT_ERROR', `Could not advance ${ref}: ${update.stderr.toString('utf8').trim()}`);
    }
    return {
      id: commit,
      parent: previous,
      tree,
      message: summary,
      actor,
      timestamp: new Date().toISOString(),
      kind,
      files: await this.changedFiles(commit),
    };
  }

  /** Creates the baseline history entry once, without touching user branches. */
  initialize(): Promise<HistoryEntry | null> {
    return this.serialize(async () => {
      if (await this.revParse(HISTORY_REF)) return null;
      return this.record('history', 'Initial project state', 'baseline', 'system');
    });
  }

  recordManualSave(summary: string, files: string[], operationId?: string): Promise<HistoryEntry> {
    return this.serialize(() =>
      this.record(
        'history',
        summary || `Saved ${files.length === 1 ? files[0] : `${files.length} files`}`,
        'manual-save',
        'user',
        operationId,
      ),
    );
  }

  recordAiChange(summary: string, taskId?: string): Promise<HistoryEntry> {
    return this.serialize(() => this.record('history', summary, 'ai-change', 'coder', taskId));
  }

  createSnapshot(label: string, taskId?: string): Promise<SnapshotInfo> {
    return this.serialize(async () => {
      const entry = await this.record('snapshots', label, 'snapshot', 'system', taskId);
      return {
        id: entry.id,
        tree: entry.tree,
        parent: entry.parent,
        label: entry.message,
        createdAt: entry.timestamp,
      };
    });
  }

  async log(stream: HistoryStream, limit: number): Promise<HistoryEntry[]> {
    const ref = stream === 'history' ? HISTORY_REF : SNAPSHOT_REF;
    const exists = await this.revParse(ref);
    if (!exists) return [];
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const format = '%H%x1f%P%x1f%T%x1f%an%x1f%aI%x1f%B';
    const output = await git(['log', `--max-count=${safeLimit}`, '-z', `--format=${format}`, ref], this.repoRoot);
    const records = output.toString('utf8').split('\0').map((item) => item.trim()).filter(Boolean);
    const entries: HistoryEntry[] = [];
    for (const record of records) {
      const [id, parents = '', tree = '', , timestamp = '', body = ''] = record.split('\x1f');
      if (!id) continue;
      const parsed = parseCommitFields(body);
      entries.push({
        id,
        parent: parents.split(' ').filter(Boolean)[0] ?? null,
        tree,
        message: parsed.message,
        actor: parsed.actor,
        timestamp,
        kind: parsed.kind,
        files: await this.changedFiles(id),
      });
    }
    return entries;
  }

  private async changedFiles(commit: string): Promise<string[]> {
    const output = await git(
      ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-M', '-z', commit],
      this.repoRoot,
    );
    const parsed = parseNameStatus(output.toString('utf8').split('\0'));
    return parsed.map((file) => file.paths[file.paths.length - 1]!).filter(Boolean);
  }

  async diff(fromId: string, toId: string, filePath?: string): Promise<DiffResult> {
    const from = await this.resolveCommit(fromId);
    const to = await this.resolveCommit(toId);
    const pathArgs = filePath ? ['--', `:(literal)${filePath}`] : [];
    const statusOutput = await git(
      ['diff', '--name-status', '-M', '-z', from, to, ...pathArgs],
      this.repoRoot,
    );
    const parsed = parseNameStatus(statusOutput.toString('utf8').split('\0'));
    const files: DiffFile[] = [];
    for (const file of parsed) {
      const patchArgs = file.status === 'renamed' ? file.paths : [file.paths[0]!];
      const patch = await git(
        [
          'diff',
          '--no-color',
          '--no-ext-diff',
          '--unified=3',
          from,
          to,
          '--',
          ...patchArgs.map((item) => `:(literal)${item}`),
        ],
        this.repoRoot,
      );
      files.push({
        path: file.paths[file.paths.length - 1]!,
        status: file.status,
        patch: patch.toString('utf8'),
      });
    }
    return { from, to, files };
  }
}
