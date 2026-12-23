import { createHash, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { lstat, mkdir, readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Actor, FileContent, FileEntry } from '@agentic-ide/contracts';
import { atomicWriteFile } from './atomic-file';
import { WorkspaceError } from './errors';
import { DurableJournal } from './journal';
import { relativeWirePath, resolveExisting, resolveInsideRoot, toWirePath } from './paths';

const DEFAULT_IGNORED = new Set(['.git', 'node_modules', '.agentic']);
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_JOURNALED_CONTENT = 1024 * 1024;

export interface WorkspaceChange {
  path: string;
  revision: string;
  actor: Actor;
  operationId: string;
  kind: 'modified' | 'created' | 'deleted';
}

export interface WorkspaceOptions {
  profileDir: string;
  maxFileBytes?: number;
  ignoredDirectories?: string[];
}

export interface WriteOptions {
  expectedRevision: string | null;
  actor: Actor;
  operationId?: string;
}

export interface WriteResult {
  path: string;
  revision: string;
  changed: boolean;
  operationId: string;
  kind: WorkspaceChange['kind'];
}

export function revisionOf(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Owns the files of one project. This is the only service that writes project
 * content; every mutation is journaled and serialized, and paths are confined
 * to the project root even in the presence of symlinks.
 */
export class Workspace {
  readonly root: string;
  readonly realRoot: string;
  readonly journal: DurableJournal;
  readonly maxFileBytes: number;
  private readonly ignored: Set<string>;
  private readonly listeners = new Set<(change: WorkspaceChange) => void>();
  private writeTail: Promise<unknown> = Promise.resolve();

  private constructor(root: string, realRoot: string, profileDir: string, options: WorkspaceOptions) {
    this.root = root;
    this.realRoot = realRoot;
    this.journal = new DurableJournal(profileDir);
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.ignored = new Set([...DEFAULT_IGNORED, ...(options.ignoredDirectories ?? [])]);
  }

  static async open(root: string, options: WorkspaceOptions): Promise<Workspace> {
    const info = await stat(root).catch(() => null);
    if (!info?.isDirectory()) {
      throw new WorkspaceError('NOT_FOUND', `Project directory does not exist: ${root}`);
    }
    const realRoot = await realpath(root);
    const workspace = new Workspace(path.resolve(root), realRoot, options.profileDir, options);
    await workspace.journal.init();
    return workspace;
  }

  subscribe(listener: (change: WorkspaceChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async listFiles(relativeDirectory = ''): Promise<FileEntry[]> {
    const base = relativeDirectory
      ? await resolveExisting(this.realRoot, relativeDirectory)
      : this.realRoot;
    const baseInfo = await stat(base);
    if (!baseInfo.isDirectory()) {
      throw new WorkspaceError('INVALID_ARGUMENT', 'Path is not a directory');
    }
    const entries: FileEntry[] = [];

    const walk = async (directory: string, relative: string): Promise<void> => {
      const children = await readdir(directory, { withFileTypes: true });
      children.sort((a, b) => a.name.localeCompare(b.name));
      for (const child of children) {
        if (this.ignored.has(child.name)) continue;
        const childRelative = relative ? path.join(relative, child.name) : child.name;
        const wirePath = toWirePath(childRelative);
        if (child.isDirectory()) {
          entries.push({ path: wirePath, name: child.name, kind: 'directory' });
          await walk(path.join(directory, child.name), childRelative);
        } else if (child.isFile()) {
          entries.push({ path: wirePath, name: child.name, kind: 'file' });
        }
        // Symbolic links are omitted from navigation. Reading an explicitly
        // requested symlink is still allowed only when it resolves inside root.
      }
    };

    const startRelative = base === this.realRoot ? '' : path.relative(this.realRoot, base);
    await walk(base, startRelative);
    return entries;
  }

  async readFile(wirePath: string): Promise<FileContent> {
    const resolved = await resolveExisting(this.realRoot, wirePath);
    const info = await stat(resolved);
    if (!info.isFile()) throw new WorkspaceError('INVALID_ARGUMENT', 'Path is not a file');
    if (info.size > this.maxFileBytes) {
      throw new WorkspaceError('FILE_TOO_LARGE', `File exceeds the ${this.maxFileBytes} byte text limit`);
    }
    const data = await readFile(resolved);
    if (!isUtf8(data) || data.includes(0)) {
      throw new WorkspaceError('NOT_TEXT', 'File is not valid UTF-8 text');
    }
    const relative = relativeWirePath(this.realRoot, resolved);
    return {
      path: relative,
      content: data.toString('utf8'),
      revision: revisionOf(data),
      size: data.length,
    };
  }

  async revisionOfFile(wirePath: string): Promise<string | null> {
    const resolved = await resolveInsideRoot(this.realRoot, wirePath);
    try {
      const info = await lstat(resolved);
      if (info.isDirectory()) throw new WorkspaceError('INVALID_ARGUMENT', 'Path is a directory');
      if (info.isSymbolicLink()) return null;
      return revisionOf(await readFile(resolved));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /**
   * Writes a text file if the caller's revision matches the current content.
   * The check and the write happen in the same serialized section, so two
   * writers cannot both win against the same base revision.
   */
  writeFile(wirePath: string, content: string, options: WriteOptions): Promise<WriteResult> {
    const operation = this.writeTail.then(() => this.performWrite(wirePath, content, options));
    this.writeTail = operation.catch(() => undefined);
    return operation;
  }

  private async performWrite(wirePath: string, content: string, options: WriteOptions): Promise<WriteResult> {
    const destination = await resolveInsideRoot(this.realRoot, wirePath);
    const relative = relativeWirePath(this.realRoot, destination);
    if (!relative) throw new WorkspaceError('INVALID_PATH', 'Cannot write the project root');
    const nextBytes = Buffer.from(content, 'utf8');
    if (nextBytes.length > this.maxFileBytes) {
      throw new WorkspaceError('FILE_TOO_LARGE', `File exceeds the ${this.maxFileBytes} byte text limit`);
    }

    let previous: Buffer | null = null;
    try {
      const info = await lstat(destination);
      if (info.isDirectory()) throw new WorkspaceError('INVALID_ARGUMENT', 'Path is a directory');
      if (info.isSymbolicLink()) {
        throw new WorkspaceError('INVALID_PATH', 'Refusing to replace a symbolic link');
      }
      previous = await readFile(destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const beforeRevision = previous ? revisionOf(previous) : null;
    if (options.expectedRevision !== beforeRevision) {
      throw new WorkspaceError('REVISION_CONFLICT', 'The file changed since it was read', {
        path: relative,
        currentRevision: beforeRevision,
      });
    }

    const operationId = options.operationId ?? randomUUID();
    if (previous && previous.equals(nextBytes)) {
      return { path: relative, revision: beforeRevision!, changed: false, operationId, kind: 'modified' };
    }

    let beforeContent: string | undefined;
    if (previous && previous.length <= MAX_JOURNALED_CONTENT && isUtf8(previous)) {
      beforeContent = previous.toString('utf8');
    }

    await this.journal.append({
      type: 'operation.intent',
      operationId,
      actor: options.actor,
      path: relative,
      beforeRevision,
      ...(beforeContent !== undefined ? { beforeContent } : {}),
    });

    try {
      await mkdir(path.dirname(destination), { recursive: true });
      await atomicWriteFile(destination, nextBytes);
    } catch (error) {
      await this.journal
        .append({
          type: 'operation.abort',
          operationId,
          reason: error instanceof Error ? error.message : 'write failed',
        })
        .catch(() => undefined);
      throw error;
    }

    const revision = revisionOf(nextBytes);
    await this.journal.append({
      type: 'operation.commit',
      operationId,
      actor: options.actor,
      path: relative,
      beforeRevision,
      afterRevision: revision,
    });

    const kind: WorkspaceChange['kind'] = beforeRevision === null ? 'created' : 'modified';
    const change: WorkspaceChange = { path: relative, revision, actor: options.actor, operationId, kind };
    for (const listener of this.listeners) listener(change);
    return { ...change, changed: true };
  }
}
