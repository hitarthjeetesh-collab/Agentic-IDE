import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type {
  Approval,
  ApprovalStatus,
  CoderRunParams,
  CoderRunResult,
  Finding,
  FindingKind,
  HelperAskParams,
  HelperAskResult,
  HelperConversation,
  HelperConversationMessage,
  ModelInfo,
  Task,
  TaskKind,
  TaskStatus,
} from '@agentic-ide/contracts';
import { OllamaProvider } from './ollama';
import { ApprovalGateway } from './approvals';

interface TaskRow {
  id: string;
  project_id: string;
  kind: string;
  label: string;
  status: string;
  description: string;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
  awaiting_approval_id: string | null;
  error: string | null;
}

interface FindingRow {
  id: string;
  project_id: string;
  task_id: string | null;
  kind: string;
  path: string;
  line: number | null;
  message: string;
  created_at: string;
}

function now(): string {
  return new Date().toISOString();
}

function rowToTask(row: TaskRow): Task {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind as TaskKind,
    label: row.label,
    status: row.status as TaskStatus,
    description: row.description,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
    awaitingApprovalId: row.awaiting_approval_id,
    error: row.error,
  };
}

/** A proposed change the Coder wants the user to approve before applying. */
export interface ProposedChange {
  action: 'write-file' | 'run-command' | 'delete-file';
  description: string;
  params: Record<string, unknown>;
}

/** Callback the backend server provides to apply an approved change through the Workspace Host. */
export interface ChangeApplier {
  (approval: Approval): Promise<void>;
}

/**
 * Sequential task scheduler.
 *
 * Tasks are queued per project and run one at a time (FIFO). The scheduler
 * owns task lifecycle: queued -> running -> terminal (completed/failed/
 * cancelled). A task that needs a user file/command mutation transitions to
 * awaiting-approval and waits for the approval gateway to decide.
 *
 * Persistence is in SQLite so tasks survive backend restarts; in-flight
 * tasks are marked failed on restart.
 */
export class Scheduler {
  private readonly db: Database.Database;
  private readonly ollama: OllamaProvider;
  private readonly approvals: ApprovalGateway;
  private applyChange: ChangeApplier | undefined;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly running = new Set<string>();
  private disposed = false;

  constructor(
    db: Database.Database,
    ollama: OllamaProvider,
    approvals: ApprovalGateway,
    applyChange?: ChangeApplier,
  ) {
    this.db = db;
    this.ollama = ollama;
    this.approvals = approvals;
    this.applyChange = applyChange;
    this.migrate();
  }

  /** Register (or replace) the change applier used to apply approved changes. */
  setChangeApplier(applier: ChangeApplier): void {
    this.applyChange = applier;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        description TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        ended_at TEXT,
        awaiting_approval_id TEXT,
        error TEXT
      );
      CREATE TABLE IF NOT EXISTS task_steps (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        label TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        started_at TEXT,
        ended_at TEXT,
        output TEXT NOT NULL DEFAULT '',
        error TEXT
      );
      CREATE TABLE IF NOT EXISTS findings (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT,
        kind TEXT NOT NULL,
        path TEXT NOT NULL,
        line INTEGER,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, status);
      CREATE INDEX IF NOT EXISTS idx_task_steps_task ON task_steps(task_id);
      CREATE INDEX IF NOT EXISTS idx_findings_project ON findings(project_id);
      CREATE TABLE IF NOT EXISTS helper_conversations (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS helper_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_helper_conversations_project ON helper_conversations(project_id);
      CREATE INDEX IF NOT EXISTS idx_helper_messages_conversation ON helper_messages(conversation_id);
    `);
  }

  /** Create a new task and enqueue it for its project. */
  create(params: {
    projectId: string;
    kind: TaskKind;
    label: string;
    description: string;
  }): Task {
    const id = randomUUID();
    const created = now();
    const task: Task = {
      id,
      projectId: params.projectId,
      kind: params.kind,
      label: params.label,
      status: 'queued',
      description: params.description,
      createdAt: created,
      updatedAt: created,
      endedAt: null,
      awaitingApprovalId: null,
      error: null,
    };
    this.db
      .prepare(
        `INSERT INTO tasks (id, project_id, kind, label, status, description, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`,
      )
      .run(
        id,
        params.projectId,
        params.kind,
        params.label,
        params.description,
        created,
        created,
      );
    this.schedule(params.projectId);
    return task;
  }

  list(projectId: string): Task[] {
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC`)
      .all(projectId) as TaskRow[];
    return rows.map(rowToTask);
  }

  get(taskId: string): Task | null {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(taskId) as TaskRow | undefined;
    return row ? rowToTask(row) : null;
  }

  cancel(taskId: string): boolean {
    const task = this.get(taskId);
    if (!task) return false;
    if (task.status !== 'queued' && task.status !== 'running' && task.status !== 'awaiting-approval') {
      return false;
    }
    this.db
      .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?')
      .run('cancelled', now(), taskId);
    this.running.delete(taskId);
    return true;
  }

  /** Ollama-backed model discovery. */
  async listModels(): Promise<ModelInfo[]> {
    return this.ollama.listModels();
  }

  /** Check whether Ollama is reachable. */
  async isOllamaAvailable(): Promise<boolean> {
    return this.ollama.isAvailable();
  }

  /**
   * Helper: read-only question answering over a project. Does not mutate
   * anything and requires no approval.
   */
  async askHelper(params: HelperAskParams): Promise<HelperAskResult> {
    const available = await this.ollama.isAvailable();
    if (!available) {
      throw new Error('Ollama is unavailable; AI features are offline.');
    }
    const model = params.model ?? (await this.defaultModel());

    // Ensure a conversation exists for this interaction.
    let conversationId = params.conversationId;
    if (!conversationId) {
      const conversation = this.createConversation({
        projectId: params.projectId,
        title: params.question.slice(0, 60),
      });
      conversationId = conversation.id;
    }

    // Store the user message.
    this.addConversationMessage(conversationId, 'user', params.question);

    const response = await this.ollama.chat({
      model,
      messages: [
        { role: 'system', content: 'You are a helpful coding assistant answering questions about a project. Be concise.' },
        ...params.history,
        { role: 'user', content: params.question },
      ],
    });

    const answer = response.message.content;

    // Store the assistant message.
    this.addConversationMessage(conversationId, 'assistant', answer);

    // Detect whether the question seems to ask for code changes.
    const suggestsCoder = this.suggestsCoderAction(params.question);

    return {
      conversationId,
      answer,
      model,
      findings: [],
      suggestsCoder,
    };
  }

  private async defaultModel(): Promise<string> {
    try {
      const models = await this.ollama.listModels();
      if (models.length > 0) return models[0]!.name;
    } catch {
      // Fall through to a reasonable default.
    }
    return 'qwen3:latest';
  }

  /**
   * Coder: run an AI-driven modification task. Inspects the project via Ollama,
   * proposes changes as pending approvals, and transitions the task to
   * awaiting-approval. Changes are applied only after the user approves them.
   */
  async runCoder(params: CoderRunParams): Promise<CoderRunResult> {
    const available = await this.ollama.isAvailable();
    if (!available) {
      throw new Error('Ollama is unavailable; AI features are offline.');
    }
    const task = this.get(params.taskId);
    if (!task) throw new Error('Task not found');
    if (task.kind !== 'coder') throw new Error('Task is not a coder task');

    const findings: Finding[] = [];
    const approvals: Approval[] = [];

    try {
      this.setTaskStep(params.taskId, 'Analyze goal', 'running');
      const plan = await this.planCoder(task, params.goal);
      this.setTaskStep(params.taskId, 'Analyze goal', 'completed');

      for (const finding of plan.findings) {
        findings.push(
          this.addFinding(
            params.projectId,
            params.taskId,
            finding.kind,
            finding.path,
            finding.line,
            finding.message,
          ),
        );
      }

      for (const change of plan.changes) {
        const approval = this.approvals.create({
          projectId: params.projectId,
          taskId: params.taskId,
          action: change.action,
          description: change.description,
          params: change.params,
        });
        approvals.push(approval);
      }

      if (approvals.length > 0) {
        this.updateTask(params.taskId, { status: 'awaiting-approval' });
      } else {
        this.updateTask(params.taskId, { status: 'completed', endedAt: now() });
      }
      return { taskId: params.taskId, status: task.status, findings, approvals };
    } catch (error) {
      this.updateTask(params.taskId, { status: 'failed', error: String(error), endedAt: now() });
      throw error;
    }
  }

  /** Apply an approved change through the registered applier (Workspace Host). */
  async applyApproval(approvalId: string): Promise<void> {
    const approval = this.approvals.get(approvalId);
    if (!approval) throw new Error('Approval not found');
    if (approval.status !== 'pending') throw new Error('Approval is not pending');
    if (!this.applyChange) {
      throw new Error('No change applier is configured');
    }
    await this.applyChange(approval);
    this.approvals.decide(approvalId, 'approved', 'user');
  }

  /** Reject a pending approval without applying. */
  rejectApproval(approvalId: string): void {
    const approval = this.approvals.get(approvalId);
    if (!approval || approval.status !== 'pending') return;
    this.approvals.decide(approvalId, 'rejected', 'user');
    // If the task was awaiting this approval, mark it failed (no changes applied).
    const task = this.get(approval.taskId ?? '');
    if (task && task.awaitingApprovalId === approvalId) {
      this.updateTask(task.id, { status: 'failed', error: 'Approval rejected', endedAt: now() });
    }
  }

  /** Shut down: mark in-flight tasks failed and stop accepting new work. */
  async shutdown(): Promise<void> {
    this.disposed = true;
    const nowTime = now();
    this.db
      .prepare(
        `UPDATE tasks SET status = 'failed', error = ?, updated_at = ?, ended_at = ?
         WHERE status IN ('queued', 'running', 'awaiting-approval')`,
      )
      .run('Backend shut down', nowTime, nowTime);
    this.running.clear();
    this.queues.clear();
  }

  // ---------------------------------------------------------------- private

  private schedule(projectId: string): void {
    if (this.disposed) return;
    if (this.queues.has(projectId)) return;
    const queue = this.processQueue(projectId).finally(() => {
      this.queues.delete(projectId);
    });
    this.queues.set(projectId, queue);
  }

  private async processQueue(projectId: string): Promise<void> {
    while (!this.disposed) {
      let task: Task | null;
      try {
        task = this.nextQueuedTask(projectId);
      } catch {
        // The database was closed (for example during shutdown); stop the queue.
        return;
      }
      if (!task) return;
      this.running.add(task.id);
      try {
        if (task.kind === 'coder') {
          await this.runCoderTask(task);
        } else {
          await this.runHelperTask(task);
        }
      } catch {
        // Errors are recorded inside the task runner; continue the queue.
      }
      this.running.delete(task.id);
    }
  }

  private nextQueuedTask(projectId: string): Task | null {
    const row = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE project_id = ? AND status = 'queued'
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(projectId) as TaskRow | undefined;
    return row ? rowToTask(row) : null;
  }

  private async runCoderTask(task: Task): Promise<void> {
    this.updateTask(task.id, { status: 'running' });
    const available = await this.ollama.isAvailable();
    if (!available) {
      this.updateTask(task.id, { status: 'failed', error: 'Ollama unavailable', endedAt: now() });
      return;
    }
    try {
      const plan = await this.planCoder(task, task.description);
      const findings: Finding[] = [];
      for (const finding of plan.findings) {
        findings.push(
          this.addFinding(
            task.projectId,
            task.id,
            finding.kind,
            finding.path,
            finding.line,
            finding.message,
          ),
        );
      }
      const approvals: Approval[] = [];
      for (const change of plan.changes) {
        approvals.push(
          this.approvals.create({
            projectId: task.projectId,
            taskId: task.id,
            action: change.action,
            description: change.description,
            params: change.params,
          }),
        );
      }
      if (approvals.length > 0) {
        this.updateTask(task.id, { status: 'awaiting-approval' });
      } else {
        this.updateTask(task.id, { status: 'completed', endedAt: now() });
      }
    } catch (error) {
      this.updateTask(task.id, { status: 'failed', error: String(error), endedAt: now() });
    }
  }

  private async runHelperTask(task: Task): Promise<void> {
    this.updateTask(task.id, { status: 'running' });
    const available = await this.ollama.isAvailable();
    if (!available) {
      this.updateTask(task.id, { status: 'failed', error: 'Ollama unavailable', endedAt: now() });
      return;
    }
    try {
      const model = await this.defaultModel();
      const response = await this.ollama.chat({
        model,
        messages: [
          { role: 'system', content: 'You are a helpful coding assistant answering questions about a project. Be concise.' },
          { role: 'user', content: task.description },
        ],
      });
      this.updateTask(task.id, { status: 'completed', endedAt: now() });
      this.setTaskStep(task.id, 'Answer question', 'completed', response.message.content);
    } catch (error) {
      this.updateTask(task.id, { status: 'failed', error: String(error), endedAt: now() });
      this.setTaskStep(task.id, 'Answer question', 'failed', String(error));
    }
  }

  private async planCoder(task: Task, goal: string): Promise<{
    findings: Array<{ kind: FindingKind; path: string; line: number | null; message: string }>;
    changes: ProposedChange[];
  }> {
    const system = `You are an AI coding agent (Coder). Given a project and a goal, propose a plan.
Return JSON only, no markdown fences, with keys: findings (array), changes (array).
Each finding: {kind:'symbol'|'reference'|'note', path, line:number|null, message}.
Each change: {action:'write-file'|'run-command'|'delete-file', description, params:{path?,content?,command?}}.
Keep changes small and targeted. Only propose changes needed to achieve the goal.`;
    const model = await this.defaultModel();
    const response = await this.ollama.chat({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: `Project goal: ${goal}\nTask: ${task.label}\n` },
      ],
    });
    let parsed: { findings?: unknown; changes?: unknown } = {};
    try {
      parsed = JSON.parse(response.message.content);
    } catch {
      parsed = {};
    }
    const findings = Array.isArray(parsed.findings) ? parsed.findings : [];
    const changes = Array.isArray(parsed.changes) ? parsed.changes : [];
    return {
      findings: findings.map((f: any) => ({
        kind: ['symbol', 'reference', 'note'].includes(f.kind) ? f.kind : 'note',
        path: String(f.path ?? ''),
        line: typeof f.line === 'number' ? f.line : null,
        message: String(f.message ?? ''),
      })),
      changes: changes.map((c: any) => ({
        action: ['write-file', 'run-command', 'delete-file'].includes(c.action) ? c.action : 'run-command',
        description: String(c.description ?? 'AI-proposed change'),
        params: typeof c.params === 'object' && c.params ? c.params : {},
      })),
    };
  }

  private setTaskStep(
    taskId: string,
    label: string,
    status: 'pending' | 'running' | 'completed' | 'failed',
    output = '',
    error: string | null = null,
  ): void {
    const id = randomUUID();
    const started = status === 'running' ? now() : null;
    const ended = status === 'completed' || status === 'failed' ? now() : null;
    this.db
      .prepare(
        `INSERT INTO task_steps (id, task_id, label, status, started_at, ended_at, output, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, taskId, label, status, started, ended, output, error ?? null);
  }

  private addFinding(
    projectId: string,
    taskId: string | null,
    kind: FindingKind,
    path: string,
    line: number | null,
    message: string,
  ): Finding {
    const id = randomUUID();
    const created = now();
    const finding: Finding = {
      id,
      projectId,
      taskId,
      kind,
      path,
      line,
      message,
      createdAt: created,
    };
    this.db
      .prepare(
        `INSERT INTO findings (id, project_id, task_id, kind, path, line, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, taskId ?? null, kind, path, line ?? null, message, created);
    return finding;
  }

  /** Update task fields (used by the Coder service). */
  updateTask(
    taskId: string,
    patch: Partial<
      Pick<
        Task,
        'status' | 'endedAt' | 'error' | 'awaitingApprovalId'
      >
    >,
  ): void {
    const fields: string[] = [];
    const values: unknown[] = [];
    if (patch.status !== undefined) { fields.push('status = ?'); values.push(patch.status); }
    if (patch.endedAt !== undefined) { fields.push('ended_at = ?'); values.push(patch.endedAt); }
    if (patch.error !== undefined) { fields.push('error = ?'); values.push(patch.error); }
    if (patch.awaitingApprovalId !== undefined) { fields.push('awaiting_approval_id = ?'); values.push(patch.awaitingApprovalId); }
    fields.push('updated_at = ?');
    values.push(now());
    values.push(taskId);
    this.db.prepare(`UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  }

  // ---------------------------------------------------------------- helper conversations

  /** Create a new Helper conversation. */
  createConversation(params: {
    projectId: string | null;
    title: string;
  }): HelperConversation {
    const id = randomUUID();
    const created = now();
    const conversation: HelperConversation = {
      id,
      projectId: params.projectId,
      title: params.title,
      createdAt: created,
      updatedAt: created,
    };
    this.db
      .prepare(
        `INSERT INTO helper_conversations (id, project_id, title, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, params.projectId, params.title, created, created);
    return conversation;
  }

  /** Add a message to a conversation. */
  addConversationMessage(
    conversationId: string,
    role: 'user' | 'assistant' | 'system',
    content: string,
  ): HelperConversationMessage {
    const id = randomUUID();
    const created = now();
    const message: HelperConversationMessage = {
      id,
      conversationId,
      role,
      content,
      createdAt: created,
    };
    this.db
      .prepare(
        `INSERT INTO helper_messages (id, conversation_id, role, content, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, conversationId, role, content, created);
    return message;
  }

  /** List conversations for a project (or all if projectId is null). */
  listConversations(projectId: string | null): HelperConversation[] {
    let rows: any[];
    if (projectId) {
      rows = this.db
        .prepare(
          `SELECT * FROM helper_conversations WHERE project_id = ? ORDER BY updated_at DESC`,
        )
        .all(projectId);
    } else {
      rows = this.db
        .prepare(`SELECT * FROM helper_conversations ORDER BY updated_at DESC`)
        .all();
    }
    return rows.map((row: any) => ({
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  /** Get a conversation with its messages. */
  getConversation(conversationId: string): {
    conversation: HelperConversation;
    messages: HelperConversationMessage[];
  } | null {
    const row = this.db
      .prepare('SELECT * FROM helper_conversations WHERE id = ?')
      .get(conversationId) as any;
    if (!row) return null;
    const conversation: HelperConversation = {
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    const messages = this.db
      .prepare(
        `SELECT * FROM helper_messages WHERE conversation_id = ? ORDER BY created_at ASC`,
      )
      .all(conversationId) as any[];
    const messagesList: HelperConversationMessage[] = messages.map((m: any) => ({
      id: m.id,
      conversationId: m.conversation_id,
      role: m.role,
      content: m.content,
      createdAt: m.created_at,
    }));
    return { conversation, messages: messagesList };
  }

  /** Delete a conversation and its messages. */
  deleteConversation(conversationId: string): boolean {
    const exists = this.db
      .prepare('SELECT id FROM helper_conversations WHERE id = ?')
      .get(conversationId) as any;
    if (!exists) return false;
    this.db
      .prepare('DELETE FROM helper_messages WHERE conversation_id = ?')
      .run(conversationId);
    this.db.prepare('DELETE FROM helper_conversations WHERE id = ?').run(conversationId);
    return true;
  }

  /** Heuristic: does the user's question seem to ask for code changes? */
  private suggestsCoderAction(question: string): boolean {
    const lower = question.toLowerCase();
    const changeKeywords = [
      'change',
      'modify',
      'edit',
      'rewrite',
      'refactor',
      'fix',
      'update',
      'add',
      'create',
      'delete',
      'remove',
      'implement',
      'write',
      'generate',
    ];
    return changeKeywords.some((kw) => lower.includes(kw));
  }
}
