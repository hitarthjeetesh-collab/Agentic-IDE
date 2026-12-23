import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { Approval, ApprovalAction, ApprovalStatus } from '@agentic-ide/contracts';

interface ApprovalRow {
  id: string;
  project_id: string;
  task_id: string | null;
  action: string;
  description: string;
  params: string;
  status: string;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

function now(): string {
  return new Date().toISOString();
}

function rowToApproval(row: ApprovalRow): Approval {
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    action: row.action as ApprovalAction,
    description: row.description,
    params: JSON.parse(row.params),
    status: row.status as ApprovalStatus,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
  };
}

/**
 * Capability gateway for AI-initiated actions.
 *
 * The backend may inspect projects freely, but any action that mutates files
 * or runs commands must be approved by the user. This gateway persists pending
 * approvals and records user decisions. Approvals are scoped to a project and
 * optionally to a task.
 */
export class ApprovalGateway {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT,
        action TEXT NOT NULL,
        description TEXT NOT NULL,
        params TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_project ON approvals(project_id, status);
    `);
  }

  /** Create a pending approval. Returns the durable approval record. */
  create(params: {
    projectId: string;
    taskId: string | null;
    action: ApprovalAction;
    description: string;
    params: Record<string, unknown>;
  }): Approval {
    const id = randomUUID();
    const created = now();
    const approval: Approval = {
      id,
      projectId: params.projectId,
      taskId: params.taskId,
      action: params.action,
      description: params.description,
      params: params.params,
      status: 'pending',
      createdAt: created,
      decidedAt: null,
      decidedBy: null,
    };
    this.db
      .prepare(
        `INSERT INTO approvals (id, project_id, task_id, action, description, params, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        id,
        params.projectId,
        params.taskId ?? null,
        params.action,
        params.description,
        JSON.stringify(params.params),
        created,
      );
    return approval;
  }

  get(approvalId: string): Approval | null {
    const row = this.db
      .prepare('SELECT * FROM approvals WHERE id = ?')
      .get(approvalId) as ApprovalRow | undefined;
    return row ? rowToApproval(row) : null;
  }

  list(projectId: string): Approval[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM approvals WHERE project_id = ?
         ORDER BY created_at ASC`,
      )
      .all(projectId) as ApprovalRow[];
    return rows.map(rowToApproval);
  }

  listPending(projectId: string): Approval[] {
    return this.list(projectId).filter((a) => a.status === 'pending');
  }

  /**
   * Record a user decision on a pending approval. Returns the updated record
   * or null if the approval doesn't exist or isn't pending.
   */
  decide(approvalId: string, status: Extract<ApprovalStatus, 'approved' | 'rejected'>, decidedBy: string): Approval | null {
    const approval = this.get(approvalId);
    if (!approval || approval.status !== 'pending') return null;
    const decided = now();
    this.db
      .prepare(
        `UPDATE approvals SET status = ?, decided_at = ?, decided_by = ? WHERE id = ?`,
      )
      .run(status, decided, decidedBy, approvalId);
    return { ...approval, status, decidedAt: decided, decidedBy };
  }

  /** Expire approvals older than maxAgeMs that are still pending. */
  expireStale(maxAgeMs: number): number {
    const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
    const result = this.db
      .prepare(
        `UPDATE approvals SET status = 'expired', decided_at = ?
         WHERE status = 'pending' AND created_at < ?`,
      )
      .run(cutoff, cutoff);
    return result.changes;
  }

  close(): void {
    this.db.close();
  }
}
