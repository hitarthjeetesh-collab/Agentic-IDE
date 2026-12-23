import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuntimeBridge } from '../src/runtime-bridge';

const tempRoots: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writePackageJson(root: string, contents: Record<string, unknown>): void {
  writeFileSync(path.join(root, 'package.json'), JSON.stringify(contents, null, 2));
}

function makeBridge() {
  return new RuntimeBridge({
    maxOutputBytes: 1024,
    maxRunsPerProject: 10,
    maxConcurrentPerProject: 1,
    maxConcurrentTotal: 2,
    timeoutMs: 5000,
  });
}

async function waitForRun(
  bridge: ReturnType<typeof makeBridge>,
  projectId: string,
  runId: string,
  status: 'running' | 'passed' | 'failed' | 'cancelled' | 'timed-out',
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = bridge.listRuns(projectId).find((run) => run.runId === runId);
    if (found && found.status === status) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`run ${runId} did not reach ${status}`);
}

describe('RuntimeBridge', () => {
  it('detects package.json scripts and categorizes them', async () => {
    const root = tempDir('agentic-runtime-');
    writePackageJson(root, {
      name: 'demo',
      scripts: { start: 'node index.js', build: 'tsc', test: 'vitest run', lint: 'eslint .' },
    });
    const bridge = makeBridge();
    try {
      const detection = await bridge.detect({
        projectId: 'p1',
        name: 'demo',
        root,
      });
      expect(detection.kinds).toContain('node');
      expect(detection.packageManager).toBe('npm');
      const ids = detection.tasks.map((task) => task.id);
      expect(ids).toContain('script:start');
      expect(ids).toContain('script:build');
      expect(ids).toContain('script:test');
      expect(ids).toContain('script:lint');
      const start = detection.tasks.find((task) => task.id === 'script:start')!;
      expect(start.category).toBe('run');
      expect(start.display).toBe('npm run start');
      const build = detection.tasks.find((task) => task.id === 'script:build')!;
      expect(build.category).toBe('build');
    } finally {
      bridge.shutdown();
    }
  });

  it('runs a script and streams output chunks', async () => {
    const root = tempDir('agentic-runtime-');
    writeFileSync(path.join(root, 'say.js'), 'console.log("hello from say");\n');
    writePackageJson(root, { name: 'say', scripts: { say: 'node say.js' } });
    const bridge = makeBridge();
    const updates: any[] = [];
    const unsub = bridge.onUpdate((update) => updates.push(update));
    try {
      const run = await bridge.run({ projectId: 'p1', name: 'say', root }, 'script:say');
      expect(run.status).toBe('running');
      await waitForRun(bridge, 'p1', run.runId, 'passed');
      const got = bridge.getOutput('p1', run.runId);
      expect(got.run.status).toBe('passed');
      const text = got.chunks.map((chunk) => chunk.text).join('');
      expect(text).toContain('hello from say');
    } finally {
      unsub();
      bridge.shutdown();
    }
  });

  it('rejects unknown tasks', async () => {
    const root = tempDir('agentic-runtime-');
    writePackageJson(root, { name: 'demo', scripts: {} });
    const bridge = makeBridge();
    try {
      await expect(
        bridge.run({ projectId: 'p1', name: 'demo', root }, 'script:does-not-exist'),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      bridge.shutdown();
    }
  });

  it('lists runs for a project', async () => {
    const root = tempDir('agentic-runtime-');
    writeFileSync(path.join(root, 'done.js'), '');
    writePackageJson(root, { name: 'done', scripts: { done: 'node done.js' } });
    const bridge = makeBridge();
    try {
      const run = await bridge.run({ projectId: 'p1', name: 'done', root }, 'script:done');
      await waitForRun(bridge, 'p1', run.runId, 'passed');
      const runs = bridge.listRuns('p1');
      expect(runs.length).toBeGreaterThan(0);
      const latest = runs.find((r) => r.runId === run.runId)!;
      expect(latest.status).toBe('passed');
    } finally {
      bridge.shutdown();
    }
  });

  it('cancels a running long task', async () => {
    const root = tempDir('agentic-runtime-');
    writeFileSync(path.join(root, 'long.js'), 'setInterval(() => {}, 1000);\n');
    writePackageJson(root, { name: 'long', scripts: { long: 'node long.js' } });
    const bridge = makeBridge();
    try {
      const run = await bridge.run({ projectId: 'p1', name: 'long', root }, 'script:long');
      await waitForRun(bridge, 'p1', run.runId, 'running');
      const cancelled = await bridge.cancel('p1', run.runId);
      expect(cancelled.status).toBe('cancelled');
    } finally {
      bridge.shutdown();
    }
  });

  it('supports no PATH fallback executable resolution override', async () => {
    const root = tempDir('agentic-runtime-');
    writePackageJson(root, { name: 'demo', scripts: { start: 'node index.js' } });
    const bridge = new RuntimeBridge({ resolveExecutable: () => null });
    try {
      await expect(
        bridge.run({ projectId: 'p1', name: 'demo', root }, 'script:start'),
      ).rejects.toMatchObject({ code: 'FAILED' });
    } finally {
      bridge.shutdown();
    }
  });
});
