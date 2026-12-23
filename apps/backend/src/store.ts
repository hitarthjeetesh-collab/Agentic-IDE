import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  EventPayloads,
  EventType,
  ProjectSummary,
  RegisterProjectParams,
  SequencedEvent,
} from '@agentic-ide/contracts';

interface ProjectRow {
  id: string;
  host_project_id: string;
  host_device_id: string;
  name: string;
  root_path: string;
  created_at: string;
}

interface EventRow {
  seq: number;
  type: string;
  payload: string;
  created_at: string;
}

function projectFromRow(row: ProjectRow): ProjectSummary {
  return {
    id: row.id,
    hostProjectId: row.host_project_id,
    hostDeviceId: row.host_device_id,
    name: row.name,
    rootPath: row.root_path,
    createdAt: row.created_at,
  };
}

function eventFromRow(row: EventRow): SequencedEvent {
  return {
    seq: row.seq,
    type: row.type as EventType,
    payload: JSON.parse(row.payload) as unknown,
    createdAt: row.created_at,
  };
}

const MIGRATION_1 = `
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  host_project_id TEXT NOT NULL,
  host_device_id TEXT NOT NULL,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (host_device_id, host_project_id)
);
`;

/**
 * SQLite is the backend's authoritative durable store. WAL keeps commits cheap
 * and incremental; synchronous=FULL ensures a returned state transition has
 * reached stable storage before it is acknowledged to a client.
 */
export class BackendStore {
  readonly db: Database.Database;

  constructor(filePath: string) {
    if (filePath !== ':memory:') mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new Database(filePath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.migrate();
  }

  private migrate(): void {
    const version = this.db.pragma('user_version', { simple: true }) as number;
    if (version < 1) {
      this.db.exec(MIGRATION_1);
      this.db.pragma('user_version = 1');
    }
  }

  transaction<T>(operation: () => T): T {
    return this.db.transaction(operation)();
  }

  close(): void {
    this.db.close();
  }

  appendEvent(type: EventType, payload: unknown, createdAt = new Date().toISOString()): SequencedEvent {
    const result = this.db
      .prepare('INSERT INTO events (type, payload, created_at) VALUES (?, ?, ?)')
      .run(type, JSON.stringify(payload), createdAt);
    return { seq: Number(result.lastInsertRowid), type, payload, createdAt };
  }

  latestEventSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get() as { seq: number };
    return row.seq;
  }

  listEventsAfter(afterSeq: number, limit = 500): SequencedEvent[] {
    const rows = this.db
      .prepare('SELECT seq, type, payload, created_at FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?')
      .all(afterSeq, limit) as EventRow[];
    return rows.map(eventFromRow);
  }

  /**
   * Registers a project idempotently and records its creation event in the
   * same transaction. Re-registering refreshes mutable metadata without
   * emitting a duplicate creation event.
   */
  registerProject(params: {
    hostProjectId: string;
    hostDeviceId: string;
    name: string;
    rootPath: string;
  }): { project: ProjectSummary; event: SequencedEvent | null } {
    return this.transaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM projects WHERE host_device_id = ? AND host_project_id = ?')
        .get(params.hostDeviceId, params.hostProjectId) as ProjectRow | undefined;
      const now = new Date().toISOString();
      if (existing) {
        this.db
          .prepare('UPDATE projects SET name = ?, root_path = ?, updated_at = ? WHERE id = ?')
          .run(params.name, params.rootPath, now, existing.id);
        const updated = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(existing.id) as ProjectRow;
        return { project: projectFromRow(updated), event: null };
      }
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO projects (id, host_project_id, host_device_id, name, root_path, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, params.hostProjectId, params.hostDeviceId, params.name, params.rootPath, now, now);
      const project: ProjectSummary = {
        id,
        hostProjectId: params.hostProjectId,
        hostDeviceId: params.hostDeviceId,
        name: params.name,
        rootPath: params.rootPath,
        createdAt: now,
      };
      const event = this.appendEvent('project.registered', { project }, now);
      return { project, event };
    });
  }

  listProjects(): ProjectSummary[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY created_at ASC').all() as ProjectRow[];
    return rows.map(projectFromRow);
  }

  getProject(id: string): ProjectSummary | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    return row ? projectFromRow(row) : null;
  }

  findProjectByHostId(hostDeviceId: string, hostProjectId: string): ProjectSummary | null {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE host_device_id = ? AND host_project_id = ?')
      .get(hostDeviceId, hostProjectId) as ProjectRow | undefined;
    return row ? projectFromRow(row) : null;
  }

  findProjectByHostProjectId(hostProjectId: string): ProjectSummary | null {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE host_project_id = ?')
      .get(hostProjectId) as ProjectRow | undefined;
    return row ? projectFromRow(row) : null;
  }
}

export class EventLog {
  private readonly listeners = new Set<(event: SequencedEvent) => void>();

  constructor(private readonly store: BackendStore) {}

  latestSeq(): number {
    return this.store.latestEventSeq();
  }

  since(afterSeq: number, limit = 500): SequencedEvent[] {
    return this.store.listEventsAfter(afterSeq, limit);
  }

  append<K extends EventType>(type: K, payload: EventPayloads[K]): SequencedEvent {
    const event = this.store.appendEvent(type, payload);
    this.publish(event);
    return event;
  }

  /** Publishes an event already committed as part of a store transaction. */
  publish(event: SequencedEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  subscribe(listener: (event: SequencedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
