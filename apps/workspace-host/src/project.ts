import type { Actor, DiffResult, HistoryEntry, HistoryStream, SnapshotInfo } from '@agentic-ide/contracts';
import { HistoryService } from './git-history';
import { Workspace, type WorkspaceChange, type WorkspaceOptions } from './workspace';

export interface ProjectSessionOptions extends WorkspaceOptions {
  id: string;
}

export interface SaveResult {
  path: string;
  revision: string;
  changed: boolean;
  history: HistoryEntry | null;
}

/**
 * A project's desktop-side authority. Composes the file workspace with Git
 * history so user saves and Coder changes are attributed and recorded in one
 * place.
 */
export class ProjectSession {
  readonly id: string;
  readonly workspace: Workspace;
  readonly history: HistoryService;
  private readonly listeners = new Set<(change: WorkspaceChange) => void>();
  private unsubscribeWorkspace: (() => void) | undefined;

  private constructor(id: string, workspace: Workspace, history: HistoryService) {
    this.id = id;
    this.workspace = workspace;
    this.history = history;
    this.unsubscribeWorkspace = workspace.subscribe((change) => {
      for (const listener of this.listeners) listener(change);
    });
  }

  static async open(root: string, options: ProjectSessionOptions): Promise<ProjectSession> {
    const workspace = await Workspace.open(root, options);
    const history = await HistoryService.open(workspace.realRoot, options.profileDir);
    await history.initialize();
    return new ProjectSession(options.id, workspace, history);
  }

  subscribe(listener: (change: WorkspaceChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * User-initiated save. The file is written first, then its exact resulting
   * state is captured in history. If history capture fails the save still
   * happened and the error says so explicitly.
   */
  async saveFile(wirePath: string, content: string, expectedRevision: string | null): Promise<SaveResult> {
    const written = await this.workspace.writeFile(wirePath, content, {
      expectedRevision,
      actor: 'user',
    });
    if (!written.changed) {
      return { path: written.path, revision: written.revision, changed: false, history: null };
    }
    try {
      const entry = await this.history.recordManualSave(`Saved ${written.path}`, [written.path], written.operationId);
      return { path: written.path, revision: written.revision, changed: true, history: entry };
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown error';
      throw new Error(`File was saved, but history recording failed: ${reason}`);
    }
  }

  async applyCoderChange(
    wirePath: string,
    content: string,
    expectedRevision: string | null,
    options: { operationId?: string; summary?: string; taskId?: string } = {},
  ): Promise<SaveResult> {
    const written = await this.workspace.writeFile(wirePath, content, {
      expectedRevision,
      actor: 'coder',
      ...(options.operationId ? { operationId: options.operationId } : {}),
    });
    if (!written.changed) {
      return { path: written.path, revision: written.revision, changed: false, history: null };
    }
    const entry = await this.history.recordAiChange(
      options.summary ?? `Changed ${written.path}`,
      options.taskId ?? written.operationId,
    );
    return { path: written.path, revision: written.revision, changed: true, history: entry };
  }

  async writeAs(actor: Actor, wirePath: string, content: string, expectedRevision: string | null): Promise<SaveResult> {
    const written = await this.workspace.writeFile(wirePath, content, { expectedRevision, actor });
    return { path: written.path, revision: written.revision, changed: written.changed, history: null };
  }

  log(stream: HistoryStream, limit = 50): Promise<HistoryEntry[]> {
    return this.history.log(stream, limit);
  }

  snapshot(label: string, taskId?: string): Promise<SnapshotInfo> {
    return this.history.createSnapshot(label, taskId);
  }

  diff(from: string, to: string, path?: string): Promise<DiffResult> {
    return this.history.diff(from, to, path);
  }

  close(): void {
    this.unsubscribeWorkspace?.();
    this.unsubscribeWorkspace = undefined;
    this.listeners.clear();
  }
}
