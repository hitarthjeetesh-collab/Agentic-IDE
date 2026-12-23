import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectSession } from '../src/project';

let tempRoot: string;
let projectDir: string;
let profileDir: string;
let session: ProjectSession;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agentic-history-'));
  projectDir = path.join(tempRoot, 'project');
  profileDir = path.join(tempRoot, 'profile');
  await mkdir(projectDir);
  await writeFile(path.join(projectDir, 'index.ts'), 'export const version = 1;\n');
  session = await ProjectSession.open(projectDir, { id: 'project-1', profileDir });
});

afterEach(async () => {
  session.close();
  await rm(tempRoot, { recursive: true, force: true });
});

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: projectDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function entriesBaseline(entries: Array<{ kind: string; id: string }>): string {
  const baseline = entries.find((entry) => entry.kind === 'baseline');
  if (!baseline) throw new Error('baseline history entry missing');
  return baseline.id;
}

describe('ProjectSession history', () => {
  it('initializes Git internally and records a baseline without touching branches', async () => {
    const entries = await session.log('history');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'baseline', actor: 'system', files: ['index.ts'] });

    // No branch or commit was created in the user's namespace.
    expect(() => git('rev-parse', '--verify', 'HEAD')).toThrow();
    expect(git('for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('');
    expect(git('symbolic-ref', '--short', 'HEAD')).toBeTruthy();
  });

  it('records a manual save with its diff and leaves the user index untouched', async () => {
    const current = await session.workspace.readFile('index.ts');
    const saved = await session.saveFile('index.ts', 'export const version = 2;\n', current.revision);
    expect(saved.changed).toBe(true);
    expect(saved.history).toMatchObject({ kind: 'manual-save', actor: 'user', files: ['index.ts'] });

    const entries = await session.log('history');
    expect(entries.map((entry) => entry.kind)).toEqual(['manual-save', 'baseline']);

    const diff = await session.diff(entries[1]!.id, entries[0]!.id);
    expect(diff.files).toHaveLength(1);
    expect(diff.files[0]!.patch).toContain('-export const version = 1;');
    expect(diff.files[0]!.patch).toContain('+export const version = 2;');

    // The real index is still empty; the save exists only in IDE history.
    expect(git('ls-files')).toBe('');
  });

  it('does not add a history entry when saving identical content', async () => {
    const current = await session.workspace.readFile('index.ts');
    const saved = await session.saveFile('index.ts', current.content, current.revision);
    expect(saved.changed).toBe(false);
    expect(saved.history).toBeNull();
    expect(await session.log('history')).toHaveLength(1);
  });

  it('creates snapshots on a separate stream and preserves earlier diffs', async () => {
    const current = await session.workspace.readFile('index.ts');
    const first = await session.saveFile('index.ts', 'export const version = 2;\n', current.revision);
    const snapshotA = await session.snapshot('before tests: v2', 'task-1');

    const second = await session.saveFile('index.ts', 'export const version = 3;\n', first.revision);
    const snapshotB = await session.snapshot('before tests: v3', 'task-2');

    expect(snapshotA.id).not.toBe(snapshotB.id);
    const snapshots = await session.log('snapshots');
    expect(snapshots.map((entry) => entry.message)).toEqual(['before tests: v3', 'before tests: v2']);

    // A diff captured earlier can still be reproduced after newer edits.
    const oldDiff = await session.diff(first.history!.id, snapshotA.id);
    expect(oldDiff.files).toHaveLength(0);
    const afterFirst = await session.diff(entriesBaseline(await session.log('history')), snapshotA.id);
    expect(afterFirst.files[0]!.patch).toContain('+export const version = 2;');
    const newDiff = await session.diff(snapshotA.id, snapshotB.id);
    expect(newDiff.files[0]!.patch).toContain('+export const version = 3;');
    expect(newDiff.files[0]!.patch).not.toContain('+export const version = 2;');
    expect(second.history).not.toBeNull();
  });

  it('records Coder changes with actor attribution and supports a path-filtered diff', async () => {
    await writeFile(path.join(projectDir, 'other.ts'), 'export const other = true;\n');
    const current = await session.workspace.readFile('index.ts');
    const base = await session.snapshot('before coder');
    const changed = await session.applyCoderChange(
      'index.ts',
      'export const version = 10;\n',
      current.revision,
      { summary: 'Bump version', taskId: 'task-9' },
    );
    expect(changed.history).toMatchObject({ kind: 'ai-change', actor: 'coder', message: 'Bump version' });

    const after = await session.snapshot('after coder');
    const diff = await session.diff(base.id, after.id, 'index.ts');
    expect(diff.files.map((file) => file.path)).toEqual(['index.ts']);
    const unrelated = await session.diff(base.id, after.id, 'other.ts');
    expect(unrelated.files).toEqual([]);
  });

  it('captures new and untracked files but excludes node_modules', async () => {
    await mkdir(path.join(projectDir, 'src'));
    await writeFile(path.join(projectDir, 'src', 'new.ts'), 'export {};\n');
    await mkdir(path.join(projectDir, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(projectDir, 'node_modules', 'pkg', 'index.js'), 'ignored');
    const before = await session.snapshot('before');
    await writeFile(path.join(projectDir, 'src', 'new.ts'), 'export const n = 1;\n');
    const after = await session.snapshot('after');
    const diff = await session.diff(before.id, after.id);
    expect(diff.files.map((file) => file.path)).toEqual(['src/new.ts']);
  });

  it('preserves an existing repository and its user commit state', async () => {
    const existing = await mkdtemp(path.join(os.tmpdir(), 'agentic-existing-'));
    try {
      await writeFile(path.join(existing, 'index.ts'), 'export const version = 1;\n');
      execFileSync('git', ['init', '--quiet'], { cwd: existing });
      execFileSync('git', ['config', 'user.name', 'Existing User'], { cwd: existing });
      execFileSync('git', ['config', 'user.email', 'user@example.com'], { cwd: existing });
      execFileSync('git', ['add', 'index.ts'], { cwd: existing });
      execFileSync('git', ['commit', '--quiet', '-m', 'User commit'], { cwd: existing });
      const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: existing, encoding: 'utf8' }).trim();

      const existingProfile = path.join(existing, '..', `${path.basename(existing)}-profile`);
      const existingSession = await ProjectSession.open(existing, { id: 'existing', profileDir: existingProfile });
      const file = await existingSession.workspace.readFile('index.ts');
      await existingSession.saveFile('index.ts', 'export const version = 2;\n', file.revision);

      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: existing, encoding: 'utf8' }).trim()).toBe(headBefore);
      expect(execFileSync('git', ['status', '--porcelain'], { cwd: existing, encoding: 'utf8' }).trim()).toBe(
        'M index.ts',
      );
      expect(await existingSession.log('history')).toHaveLength(2);
      existingSession.close();
      await rm(existingProfile, { recursive: true, force: true });
    } finally {
      await rm(existing, { recursive: true, force: true });
    }
  });
});
