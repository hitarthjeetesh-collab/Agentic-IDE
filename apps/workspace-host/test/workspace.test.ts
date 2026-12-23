import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Workspace, revisionOf } from '../src/workspace';
import { WorkspaceError } from '../src/errors';

let tempRoot: string;
let projectDir: string;
let profileDir: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agentic-workspace-'));
  projectDir = path.join(tempRoot, 'project');
  profileDir = path.join(tempRoot, 'profile');
  await mkdir(projectDir);
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

async function openWorkspace(): Promise<Workspace> {
  return Workspace.open(projectDir, { profileDir });
}

describe('Workspace', () => {
  it('reads, lists, writes and attributes files', async () => {
    await writeFile(path.join(projectDir, 'hello.ts'), 'export const value = 1;\n');
    await mkdir(path.join(projectDir, 'src'));
    await writeFile(path.join(projectDir, 'src', 'nested.ts'), 'export {};\n');
    await mkdir(path.join(projectDir, 'node_modules'));
    await writeFile(path.join(projectDir, 'node_modules', 'ignored.js'), '');

    const workspace = await openWorkspace();
    const entries = await workspace.listFiles();
    expect(entries.map((entry) => entry.path)).toEqual(['hello.ts', 'src', 'src/nested.ts']);

    const original = await workspace.readFile('hello.ts');
    expect(original.content).toBe('export const value = 1;\n');
    expect(original.revision).toBe(revisionOf(original.content));

    const changes: string[] = [];
    workspace.subscribe((change) => changes.push(change.path));

    const written = await workspace.writeFile('src/new.ts', 'export const n = 2;\n', {
      expectedRevision: null,
      actor: 'coder',
    });
    expect(written).toMatchObject({ path: 'src/new.ts', changed: true, kind: 'created' });
    expect(changes).toEqual(['src/new.ts']);
    expect((await workspace.readFile('src/new.ts')).content).toBe('export const n = 2;\n');
  });

  it('rejects traversal, absolute paths and symlink escapes', async () => {
    const outside = path.join(tempRoot, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'secret.txt'), 'do not read');
    await symlink(outside, path.join(projectDir, 'escape'));

    const workspace = await openWorkspace();
    await expect(workspace.readFile('../outside/secret.txt')).rejects.toMatchObject({ code: 'OUTSIDE_PROJECT' });
    await expect(workspace.readFile('..\\outside\\secret.txt')).rejects.toMatchObject({ code: 'OUTSIDE_PROJECT' });
    await expect(workspace.readFile('/etc/passwd')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(workspace.readFile('C:outside.txt')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(workspace.readFile('\\outside.txt')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(workspace.readFile('escape/secret.txt')).rejects.toMatchObject({ code: 'OUTSIDE_PROJECT' });
    await expect(
      workspace.writeFile('escape/new.txt', 'nope', { expectedRevision: null, actor: 'user' }),
    ).rejects.toMatchObject({ code: 'OUTSIDE_PROJECT' });
    await expect(workspace.readFile('missing.txt')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('serializes concurrent writes and enforces optimistic concurrency', async () => {
    const workspace = await openWorkspace();
    await workspace.writeFile('a.txt', 'base', { expectedRevision: null, actor: 'user' });
    const base = await workspace.readFile('a.txt');

    const [first, second] = await Promise.allSettled([
      workspace.writeFile('a.txt', 'first', { expectedRevision: base.revision, actor: 'user' }),
      workspace.writeFile('a.txt', 'second', { expectedRevision: base.revision, actor: 'coder' }),
    ]);
    const fulfilled = [first, second].filter((result) => result.status === 'fulfilled');
    const rejected = [first, second].filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(WorkspaceError);
    expect((await workspace.readFile('a.txt')).content).toBe('first');
  });

  it('does not report a change when content is identical', async () => {
    const workspace = await openWorkspace();
    const created = await workspace.writeFile('same.txt', 'same', { expectedRevision: null, actor: 'user' });
    const events: number[] = [];
    workspace.subscribe(() => events.push(1));
    const again = await workspace.writeFile('same.txt', 'same', {
      expectedRevision: created.revision,
      actor: 'user',
    });
    expect(again.changed).toBe(false);
    expect(again.revision).toBe(created.revision);
    expect(events).toHaveLength(0);
  });

  it('journals durable intent and commit records', async () => {
    const workspace = await openWorkspace();
    await workspace.writeFile('file.txt', 'hello', { expectedRevision: null, actor: 'user', operationId: 'op-1' });
    const journal = await workspace.journal.read();
    expect(journal.truncatedTail).toBe(false);
    expect(journal.records.map((record) => record.type)).toEqual(['operation.intent', 'operation.commit']);
    expect(journal.records[0]).toMatchObject({ operationId: 'op-1', beforeRevision: null });
  });

  it('rejects binary files for text reading', async () => {
    await writeFile(path.join(projectDir, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
    const workspace = await openWorkspace();
    await expect(workspace.readFile('binary.bin')).rejects.toMatchObject({ code: 'NOT_TEXT' });
  });

  it('reads the written content back from disk', async () => {
    const workspace = await openWorkspace();
    await workspace.writeFile('persisted.txt', 'content', { expectedRevision: null, actor: 'user' });
    expect(await readFile(path.join(projectDir, 'persisted.txt'), 'utf8')).toBe('content');
  });
});
