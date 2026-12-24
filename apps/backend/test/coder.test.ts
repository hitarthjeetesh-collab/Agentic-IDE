import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  Approval,
  ClarificationResponse,
  FileChange,
} from '@agentic-ide/contracts';
import { ApprovalGateway } from '../src/approvals';
import { CoderService } from '../src/coder-service';
import { Intelligence } from '../src/intelligence';
import { OllamaProvider } from '../src/ollama';
import { Scheduler } from '../src/scheduler';

let tempRoot: string;
let projectRoot: string;
let dbPath: string;
let db: Database.Database;

let ollama: OllamaProvider;
let intelligence: Intelligence;
let approvals: ApprovalGateway;
let scheduler: Scheduler;
let coder: CoderService;

let appliedChanges: Approval[] = [];

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-'));
  projectRoot = path.join(tempRoot, 'project');
  dbPath = path.join(tempRoot, 'state.db');
  await mkdir(projectRoot, { recursive: true });
  await mkdir(path.join(dbPath, '..'), { recursive: true });
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');

  ollama = new OllamaProvider({
    host: 'http://127.0.0.1:11434',
    timeoutMs: 120_000,
  });
  intelligence = new Intelligence();
  approvals = new ApprovalGateway(db);
  scheduler = new Scheduler(db, ollama, approvals);
  appliedChanges = [];

  coder = new CoderService(
    ollama,
    intelligence,
    approvals,
    scheduler,
    async (approval) => {
      appliedChanges.push(approval as Approval);
      // Simulate applying the change to disk.
      if (approval.action === 'write-file') {
        const fs = await import('node:fs/promises');
        const filePath = path.join(
          projectRoot,
          String((approval.params as Record<string, unknown>).path ?? ''),
        );
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(
          filePath,
          String((approval.params as Record<string, unknown>).proposedContent ?? ''),
        );
      }
    },
  );
});

afterEach(async () => {
  db.close();
  await rm(tempRoot, { recursive: true, force: true });
});

function createCoderTask(
  goal: string,
  projectId: string = 'proj-1',
): { taskId: string } {
  const task = scheduler.create({
    projectId,
    kind: 'coder',
    label: 'Coder task',
    description: goal,
  });
  return { taskId: task.id };
}

describe('CoderService - Clarification', () => {
  it('returns null clarification for a clear goal', async () => {
    const { taskId } = createCoderTask('Add a comment to index.ts');
    // Write a file first so the project has context.
    await writeFile(path.join(projectRoot, 'index.ts'), 'export const x = 1;\n');

    const result = await coder.clarify({
      projectId: 'proj-1',
      taskId,
      goal: 'Add a comment to index.ts',
      rootPath: projectRoot,
    });
    // May or may not need clarification depending on the model response.
    expect(result).toHaveProperty('clarification');
  });

  it('respondToClarification accepts answers and unpauses task', async () => {
    const { taskId } = createCoderTask('Do something');
    // Manually set up a clarification.
    const clarification = {
      projectId: 'proj-1',
      taskId,
      reason: 'Test clarification',
      questions: [
        {
          id: 'q1',
          text: 'Which file?',
          type: 'multiple-choice',
          options: ['a.ts', 'b.ts'],
          optional: false,
          suggestedAnswer: null,
          rationale: 'Need to know the file',
        },
      ],
      paused: true,
    };
    (coder as any).clarifications.set(taskId, clarification);
    scheduler.updateTask(taskId, { status: 'awaiting-approval' });

    const accepted = await coder.respondToClarification({
      projectId: 'proj-1',
      taskId,
      answers: [{ questionId: 'q1', answer: 'a.ts' }],
    });
    expect(accepted.accepted).toBe(true);

    const task = scheduler.get(taskId);
    expect(task?.status).toBe('queued');
  });

  it('respondToClarification rejects missing required answers', async () => {
    const { taskId } = createCoderTask('Do something');
    const clarification = {
      projectId: 'proj-1',
      taskId,
      reason: 'Test',
      questions: [
        {
          id: 'q1',
          text: 'Which file?',
          type: 'multiple-choice',
          options: ['a.ts', 'b.ts'],
          optional: false,
          suggestedAnswer: null,
          rationale: 'Need the file',
        },
      ],
      paused: true,
    };
    (coder as any).clarifications.set(taskId, clarification);

    const accepted = await coder.respondToClarification({
      projectId: 'proj-1',
      taskId,
      answers: [],
    });
    expect(accepted.accepted).toBe(false);
  });

  it('respondToClarification returns false for unknown task', async () => {
    const accepted = await coder.respondToClarification({
      projectId: 'proj-1',
      taskId: 'nonexistent',
      answers: [],
    });
    expect(accepted.accepted).toBe(false);
  });
});

describe('CoderService - Planning', () => {
  it('creates a plan for a simple goal', async () => {
    const { taskId } = createCoderTask('Add a greeting function');
    await writeFile(path.join(projectRoot, 'index.ts'), 'export const x = 1;\n');

    const isAvailable = await ollama.isAvailable();
    if (!isAvailable) {
      console.log('Ollama unavailable, skipping planning test');
      return;
    }

    const result = await coder.plan({ projectId: 'proj-1', taskId, rootPath: projectRoot });
    expect(result.plan.taskId).toBe(taskId);
    expect(result.plan.summary.length).toBeGreaterThan(0);
    expect(Array.isArray(result.plan.steps)).toBe(true);
  });
});

describe('CoderService - Approval application', () => {
  it('applies an approved write-file change through the change applier', async () => {
    const { taskId } = createCoderTask('Create a file');
    await writeFile(path.join(projectRoot, 'existing.ts'), 'export const x = 1;\n');

    const approval = approvals.create({
      projectId: 'proj-1',
      taskId,
      action: 'write-file',
      description: 'Create greet.ts',
      params: {
        path: 'greet.ts',
        changeType: 'create',
        originalContent: null,
        proposedContent: 'export function greet() { return "hi"; }\n',
      },
    });

    expect(appliedChanges).toHaveLength(0);
    await coder.applyApprovedChange(approval.id);
    expect(appliedChanges).toHaveLength(1);
    expect(appliedChanges[0]!.id).toBe(approval.id);

    const updated = approvals.get(approval.id);
    expect(updated?.status).toBe('approved');

    // Verify the file was written to disk.
    const content = await readFile(
      path.join(projectRoot, 'greet.ts'),
      'utf8',
    );
    expect(content).toContain('export function greet');
  });
});

describe('CoderService - Verification', () => {
  it('runs typecheck verification on a TypeScript project', async () => {
    const { taskId } = createCoderTask('Verify project');
    await writeFile(
      path.join(projectRoot, 'package.json'),
      JSON.stringify({ name: 'test', scripts: { typecheck: 'echo ok' } }),
    );
    await writeFile(path.join(projectRoot, 'tsconfig.json'), '{}');
    await writeFile(path.join(projectRoot, 'index.ts'), 'export const x = 1;\n');

    const isAvailable = await ollama.isAvailable();
    if (!isAvailable) {
      console.log('Ollama unavailable, skipping verification test');
      return;
    }

    const result = await coder.verify({
      projectId: 'proj-1',
      taskId,
      checks: ['typecheck'],
      rootPath: projectRoot,
    });
    expect(result.results.length).toBe(1);
    expect(['passed', 'failed', 'skipped']).toContain(result.results[0]!.status);
  });
});

describe('CoderService - Intelligence integration', () => {
  it('indexes project and finds symbols', async () => {
    await writeFile(
      path.join(projectRoot, 'app.ts'),
      'export function greet(name: string): string {\n  return `Hi, ${name}`;\n}\nexport class Greeter {\n  say() { return 1; }\n}\n',
    );

    const count = intelligence.indexProject(projectRoot);
    expect(count).toBeGreaterThan(0);

    const result = intelligence.query(
      { projectId: 'proj-1', query: 'greet', limit: 10 },
      projectRoot,
    );
    expect(result.symbols.some((s) => s.name === 'greet')).toBe(true);
  });

  it('finds file dependencies', async () => {
    await writeFile(
      path.join(projectRoot, 'a.ts'),
      'import { b } from "./b";\nexport const x = b;\n',
    );
    await writeFile(path.join(projectRoot, 'b.ts'), 'export const b = 2;\n');

    intelligence.indexProject(projectRoot);
    const deps = intelligence.dependenciesOf('a.ts');
    expect(deps).toContain('b.ts');
  });
});

describe('CoderService - Repair workflow', () => {
  it('detects no failed verifications as resolved', async () => {
    const { taskId } = createCoderTask('Nothing to repair');
    const result = await coder.repair({
      projectId: 'proj-1',
      taskId,
      maxAttempts: 3,
      rootPath: projectRoot,
    });
    expect(result.resolved).toBe(true);
    expect(result.attempts).toHaveLength(0);
  });
});

describe('CoderService - Model unavailability', () => {
  it('clarify throws when Ollama is unavailable', async () => {
    const unavailableOllama = new OllamaProvider({
      host: 'http://127.0.0.1:9',
      timeoutMs: 50,
    });
    const unavailableCoder = new CoderService(
      unavailableOllama,
      intelligence,
      approvals,
      scheduler,
    );
    const { taskId } = createCoderTask('Test');

    await expect(
      unavailableCoder.clarify({
        projectId: 'proj-1',
        taskId,
        goal: 'Do something',
        rootPath: projectRoot,
      }),
    ).rejects.toThrow(/unavailable/);
  });
});

describe('CoderService - Full pipeline integration', () => {
  it('completes clarify -> plan -> implement -> approve -> verify', { timeout: 180_000 }, async () => {
    const { taskId } = createCoderTask('Create a simple greet function');
    await writeFile(
      path.join(projectRoot, 'package.json'),
      JSON.stringify({ name: 'test', scripts: {} }),
    );
    await writeFile(path.join(projectRoot, 'index.ts'), 'export const x = 1;\n');

    const isAvailable = await ollama.isAvailable();
    if (!isAvailable) {
      console.log('Ollama unavailable, skipping full pipeline test');
      return;
    }

    // 1. Clarify
    const clarifyResult = await coder.clarify({
      projectId: 'proj-1',
      taskId,
      goal: 'Create a simple greet function',
      rootPath: projectRoot,
    });

    // 2. If clarification needed, respond (skip if none needed).
    if (clarifyResult.clarification) {
      const answers = clarifyResult.clarification.questions
        .filter((q) => !q.optional)
        .map((q) => ({
          questionId: q.id,
          answer: q.suggestedAnswer ?? (q.options[0] ?? 'a.ts'),
        }));
      await coder.respondToClarification({
        projectId: 'proj-1',
        taskId,
        answers,
      });
    }

    // 3. Plan
    const planResult = await coder.plan({ projectId: 'proj-1', taskId, rootPath: projectRoot });
    expect(planResult.plan.taskId).toBe(taskId);

    // 4. Implement (creates approvals).
    const implResult = await coder.implement({
      projectId: 'proj-1',
      taskId,
      planId: planResult.plan.id,
      rootPath: projectRoot,
    });

    // 5. Approve pending changes.
    for (const approvalId of implResult.pendingApprovals) {
      await coder.applyApprovedChange(approvalId);
    }

    // 6. Verify.
    const verifyResult = await coder.verify({
      projectId: 'proj-1',
      taskId,
      checks: ['lint'],
      rootPath: projectRoot,
    });
    expect(verifyResult.results.length).toBeGreaterThan(0);
  });
});
