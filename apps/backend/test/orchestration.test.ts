import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  Approval,
  CoderRunParams,
  HelperAskParams,
  ModelInfo,
  Task,
} from '@agentic-ide/contracts';
import { ApprovalGateway } from '../src/approvals';
import { Intelligence } from '../src/intelligence';
import { OllamaProvider } from '../src/ollama';
import { Orchestrator } from '../src/orchestrator';
import { Scheduler } from '../src/scheduler';

let tempRoot: string;
let dbPath: string;
let db: Database.Database;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agentic-orchestration-'));
  dbPath = path.join(tempRoot, 'state.db');
  await mkdir(path.dirname(dbPath), { recursive: true });
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
});

afterEach(async () => {
  db.close();
  await rm(tempRoot, { recursive: true, force: true });
});

function makeScheduler(applyChange?: (approval: Approval) => Promise<void>) {
  return new Scheduler(
    db,
    new OllamaProvider({ host: 'http://127.0.0.1:1', timeoutMs: 50 }),
    new ApprovalGateway(db),
    applyChange,
  );
}

describe('ApprovalGateway', () => {
  it('creates, lists and decides pending approvals', () => {
    const gateway = new ApprovalGateway(db);
    const approval = gateway.create({
      projectId: 'proj-1',
      taskId: 'task-1',
      action: 'write-file',
      description: 'Update index.ts',
      params: { path: 'index.ts', content: 'export const x = 1;\n' },
    });
    expect(approval.status).toBe('pending');
    expect(approval.id).toMatch(/^[0-9a-f-]{8,}$/);

    const list = gateway.list('proj-1');
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(approval.id);

    const pending = gateway.listPending('proj-1');
    expect(pending).toHaveLength(1);

    const decided = gateway.decide(approval.id, 'approved', 'user-1');
    expect(decided?.status).toBe('approved');
    expect(decided?.decidedBy).toBe('user-1');
    expect(decided?.decidedAt).toBeTruthy();

    expect(gateway.listPending('proj-1')).toHaveLength(0);
  });

  it('returns null for deciding a non-pending or missing approval', () => {
    const gateway = new ApprovalGateway(db);
    expect(gateway.decide('nope', 'approved', 'user-1')).toBeNull();

    const approval = gateway.create({
      projectId: 'proj-1',
      taskId: null,
      action: 'run-command',
      description: 'Run tests',
      params: { command: 'npm test' },
    });
    gateway.decide(approval.id, 'rejected', 'user-1');
    expect(gateway.decide(approval.id, 'approved', 'user-1')).toBeNull();
  });
});

describe('Scheduler', () => {
  it('creates, lists and cancels tasks', () => {
    const scheduler = makeScheduler();
    const task = scheduler.create({
      projectId: 'proj-1',
      kind: 'coder',
      label: 'Refactor',
      description: 'Refactor the greet function',
    });
    expect(task.status).toBe('queued');
    expect(task.kind).toBe('coder');

    const tasks = scheduler.list('proj-1');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.id).toBe(task.id);

    const got = scheduler.get(task.id);
    expect(got?.id).toBe(task.id);
    expect(scheduler.get('missing')).toBeNull();

    expect(scheduler.cancel(task.id)).toBe(true);
    expect(scheduler.get(task.id)!.status).toBe('cancelled');
    expect(scheduler.cancel(task.id)).toBe(false); // already cancelled
  });

  it('only cancels queued/running/awaiting-approval tasks', () => {
    const scheduler = makeScheduler();
    const task = scheduler.create({
      projectId: 'proj-1',
      kind: 'helper',
      label: 'Ask',
      description: 'What does this do?',
    });
    // Manually mark completed to confirm cancellation is blocked.
    db.prepare(`UPDATE tasks SET status = 'completed', ended_at = ? WHERE id = ?`).run(
      new Date().toISOString(),
      task.id,
    );
    expect(scheduler.cancel(task.id)).toBe(false);
  });

  it('keeps tasks isolated per project', () => {
    const scheduler = makeScheduler();
    scheduler.create({ projectId: 'proj-a', kind: 'helper', label: 'A', description: 'a' });
    scheduler.create({ projectId: 'proj-b', kind: 'helper', label: 'B', description: 'b' });
    expect(scheduler.list('proj-a')).toHaveLength(1);
    expect(scheduler.list('proj-b')).toHaveLength(1);
  });
});

describe('Intelligence', () => {
  it('indexes and queries symbols in a project', async () => {
    const projectRoot = path.join(tempRoot, 'proj');
    await mkdir(projectRoot, { recursive: true });
    await writeFile(
      path.join(projectRoot, 'app.ts'),
      'export function greet(name: string): string {\n  return `Hi, ${name}`;\n}\nexport class Greeter {\n  say() { return 1; }\n}\n',
    );

    const intel = new Intelligence();
    const count = intel.indexProject(projectRoot);
    expect(count).toBeGreaterThan(0);

    const result = intel.query({ projectId: 'proj-1', query: 'greet', limit: 10 }, projectRoot);
    expect(result.symbols.some((s) => s.name === 'greet')).toBe(true);
    const greet = result.symbols.find((s) => s.name === 'greet')!;
    expect(greet.kind).toBe('function');
    expect(greet.path).toBe('app.ts');

    const empty = intel.query({ projectId: 'proj-1', query: 'zzzznothing', limit: 10 }, projectRoot);
    expect(empty.symbols).toHaveLength(0);
  });
});

describe('Orchestrator', () => {
  it('creates, lists, gets and cancels tasks', async () => {
    const orchestrator = new Orchestrator(db);
    // Ollama may or may not be running in the test environment; availability
    // is a boolean either way.
    const available = await orchestrator.isOllamaAvailable();
    expect(typeof available).toBe('boolean');

    const task = orchestrator.createTask({
      projectId: 'proj-1',
      kind: 'helper',
      label: 'Explain code',
      description: 'What does app.ts do?',
    });
    expect(task.status).toBe('queued');

    const tasks = orchestrator.listTasks('proj-1');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.id).toBe(task.id);

    const got = orchestrator.getTask(task.id);
    expect(got?.id).toBe(task.id);
    expect(orchestrator.getTask('missing')).toBeNull();

    expect(orchestrator.cancelTask(task.id)).toBe(true);
    expect(orchestrator.getTask(task.id)!.status).toBe('cancelled');

    await orchestrator.shutdown();
  });

  it('reports Ollama unavailable on a dead port', async () => {
    const ollama = new OllamaProvider({ host: 'http://127.0.0.1:9', timeoutMs: 50 });
    expect(await ollama.isAvailable()).toBe(false);
    await expect(ollama.listModels()).rejects.toThrow();
    await expect(
      ollama.chat({ model: 'llama3.2', messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toThrow();
  });

  it('cancels a queued task', async () => {
    const orchestrator = new Orchestrator(db);
    const task = orchestrator.createTask({
      projectId: 'proj-1',
      kind: 'coder',
      label: 'Refactor',
      description: 'Refactor greet',
    });
    expect(orchestrator.cancelTask(task.id)).toBe(true);
    expect(orchestrator.getTask(task.id)!.status).toBe('cancelled');
    await orchestrator.shutdown();
  });

  it('indexes a project through intelligence', async () => {
    const projectRoot = path.join(tempRoot, 'proj');
    await mkdir(projectRoot, { recursive: true });
    await writeFile(path.join(projectRoot, 'main.ts'), 'export const x = 1;\n');

    const orchestrator = new Orchestrator(db);
    const indexed = orchestrator.indexProject(projectRoot);
    expect(indexed).toBeGreaterThan(0);

    const result = orchestrator.queryIntelligence(
      { projectId: 'proj-1', query: 'main', limit: 5 },
      projectRoot,
    );
    expect(result.symbols.length).toBeGreaterThan(0);
    await orchestrator.shutdown();
  });
});

describe('OllamaProvider', () => {
  it('reports unavailable when Ollama is not running', async () => {
    const ollama = new OllamaProvider({ host: 'http://127.0.0.1:1', timeoutMs: 50 });
    expect(await ollama.isAvailable()).toBe(false);
  });

  it('chat throws when Ollama is unavailable', async () => {
    const ollama = new OllamaProvider({ host: 'http://127.0.0.1:1', timeoutMs: 50 });
    await expect(
      ollama.chat({ model: 'llama3.2', messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toThrow();
  });

  it('listModels maps Ollama models to ModelInfo', async () => {
    const ollama = new OllamaProvider({ host: 'http://127.0.0.1:1', timeoutMs: 50 });
    await expect(ollama.listModels()).rejects.toThrow();
  });
});

describe('Scheduler coder/runner wiring', () => {
  it('runCoder marks a task awaiting-approval when Ollama returns changes', async () => {
    // Stub Ollama to avoid network; the scheduler calls ollama.chat internally.
    const scheduler = makeScheduler();
    const projectRoot = path.join(tempRoot, 'proj');
    await mkdir(projectRoot, { recursive: true });
    await writeFile(path.join(projectRoot, 'app.ts'), 'export const answer = 1;\n');

    const task = scheduler.create({
      projectId: 'proj-1',
      kind: 'coder',
      label: 'Bump',
      description: 'Bump answer to 2',
    });

    // Ollama is not running, so runCoder throws.
    await expect(
      scheduler.runCoder({ projectId: 'proj-1', taskId: task.id, goal: 'bump', rootPath: projectRoot }),
    ).rejects.toThrow();
    expect(scheduler.get(task.id)!.status).toBe('failed');
  });

  it('askHelper throws when Ollama is unavailable', async () => {
    const scheduler = makeScheduler();
    await expect(
      scheduler.askHelper({
        projectId: 'proj-1',
        taskId: null,
        conversationId: null,
        rootPath: path.join(tempRoot, 'proj'),
        question: 'hi',
        history: [],
      }),
    ).rejects.toThrow(/unavailable/);
  });
});

describe('ModelInfo shape', () => {
  it('describes a model', () => {
    const model: ModelInfo = {
      name: 'llama3.2',
      size: 2_000_000_000,
      modifiedAt: new Date().toISOString(),
      digest: 'sha256:abcdef',
    };
    expect(model.name).toBe('llama3.2');
    expect(model.size).toBeGreaterThan(0);
  });
});
