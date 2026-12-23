import type { ZodType } from 'zod';
import {
  PROTOCOL_VERSION,
  diffParamsSchema,
  errorCodes,
  eventsSubscribeParamsSchema,
  historyLogParamsSchema,
  listFilesParamsSchema,
  readFileParamsSchema,
  sequencedEventSchema,
  snapshotParamsSchema,
  writeFileParamsSchema,
  type ProjectSummary,
  type SequencedEvent,
  type TransportChannel,
} from '@agentic-ide/contracts';
import { RpcFailure, RpcPeer } from '@agentic-ide/rpc';
import { WorkspaceError, toRpcError } from './errors';
import type { HostChangeEvent, WorkspaceHostService } from './host-service';

export type ConnectionState = 'offline' | 'connecting' | 'online';

export interface BackendClientOptions {
  host: WorkspaceHostService;
  /** Supplied by the selected transport (LAN or remote); owns encryption and authentication. */
  channelFactory: () => Promise<TransportChannel>;
  appVersion?: string;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  capabilities?: string[];
}

export type BackendSessionMode = 'bootstrap' | 'backend';

export interface ConnectionStateChange {
  state: ConnectionState;
  lastError?: string;
  mode?: BackendSessionMode;
}

function parse<T>(schema: ZodType<T>, params: unknown): T {
  const result = schema.safeParse(params);
  if (!result.success) {
    throw new RpcFailure(
      errorCodes.invalidParams,
      result.error.issues[0]?.message ?? 'Invalid parameters',
      false,
    );
  }
  return result.data;
}

function asRpcFailure(error: unknown): RpcFailure {
  if (error instanceof RpcFailure) return error;
  if (error instanceof WorkspaceError || (error instanceof Error && error.name === 'WorkspaceError')) {
    const mapped = toRpcError(error);
    return new RpcFailure(mapped.code, mapped.message, mapped.retryable, mapped.data);
  }
  return new RpcFailure(errorCodes.internal, error instanceof Error ? error.message : 'Unknown error', false);
}

/**
 * Desktop-side backend connection. Owns reconnection, the single authenticated
 * session to the AI Box, workspace tool handlers invoked by the backend, and
 * replay of missed backend events. It does not depend on how bytes reach the
 * backend; LAN and remote transports both supply a TransportChannel.
 */
export class BackendClient {
  private readonly host: WorkspaceHostService;
  private readonly channelFactory: () => Promise<TransportChannel>;
  private readonly appVersion: string;
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private readonly capabilities: string[];
  private readonly stateListeners = new Set<(change: ConnectionStateChange) => void>();
  private readonly eventListeners = new Set<(event: SequencedEvent) => void>();
  private readonly onlineWaiters = new Set<() => void>();
  private readonly unsubscribeHost: () => void;
  private peer: RpcPeer | undefined;
  private state: ConnectionState = 'offline';
  private sessionMode: BackendSessionMode | undefined;
  private lastError: string | undefined;
  private lastEventSeq = 0;
  private running = false;
  private loopPromise: Promise<void> | undefined;
  private resyncInFlight = false;

  constructor(options: BackendClientOptions) {
    this.host = options.host;
    this.channelFactory = options.channelFactory;
    this.appVersion = options.appVersion ?? '0.1.0';
    this.reconnectMinMs = options.reconnectMinMs ?? 250;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 5000;
    this.capabilities = options.capabilities ?? ['workspace.fs.v1', 'workspace.history.v1'];
    this.unsubscribeHost = this.host.subscribe((event) => {
      void this.reportChange(event);
    });
  }

  get connectionState(): ConnectionState {
    return this.state;
  }

  get lastEventSequence(): number {
    return this.lastEventSeq;
  }

  get isOnline(): boolean {
    return this.state === 'online';
  }

  /** 'bootstrap' while the AI Box only runs its setup agent, 'backend' once installed. */
  get mode(): BackendSessionMode | undefined {
    return this.sessionMode;
  }

  onStateChange(listener: (change: ConnectionStateChange) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  onEvent(listener: (event: SequencedEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  waitUntilOnline(timeoutMs = 10_000): Promise<void> {
    if (this.state === 'online') return Promise.resolve();
    return new Promise((resolve, reject) => {
      let waiter: () => void;
      const timer = setTimeout(() => {
        this.onlineWaiters.delete(waiter);
        reject(new Error('Timed out waiting for backend connection'));
      }, timeoutMs);
      waiter = () => {
        clearTimeout(timer);
        resolve();
      };
      this.onlineWaiters.add(waiter);
    });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loopPromise = this.connectionLoop();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.peer?.close('client stopped');
    this.peer = undefined;
    await this.loopPromise;
    this.loopPromise = undefined;
    this.unsubscribeHost();
    this.setState('offline');
  }

  private setState(state: ConnectionState, lastError?: string): void {
    this.state = state;
    this.lastError = lastError;
    if (state === 'offline') this.sessionMode = undefined;
    const change: ConnectionStateChange = {
      state,
      ...(lastError ? { lastError } : {}),
      ...(state === 'online' && this.sessionMode ? { mode: this.sessionMode } : {}),
    };
    for (const listener of this.stateListeners) listener(change);
    if (state === 'online') {
      for (const waiter of this.onlineWaiters) waiter();
      this.onlineWaiters.clear();
    }
  }

  private async connectionLoop(): Promise<void> {
    let delay = this.reconnectMinMs;
    while (this.running) {
      this.setState('connecting');
      let peer: RpcPeer | undefined;
      try {
        const channel = await this.channelFactory();
        if (!this.running) {
          channel.close();
          break;
        }
        peer = new RpcPeer(channel);
        this.peer = peer;
        this.installWorkspaceHandlers(peer);
        const closed = new Promise<'closed'>((resolve) => {
          peer!.onClose(() => resolve('closed'));
        });
        const mode = await this.handshake(peer);
        if (this.peer !== peer || peer.isClosed) throw new Error('Connection closed during handshake');
        this.sessionMode = mode;
        delay = this.reconnectMinMs;
        this.setState('online');
        await closed;
        if (this.peer === peer) this.peer = undefined;
        this.lastError = 'Connection closed';
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Connection failed';
        this.lastError = message;
        if (this.peer === peer) this.peer = undefined;
        peer?.close('handshake failed');
        if (!this.running) break;
        this.setState('connecting', message);
        await sleep(Math.min(this.reconnectMaxMs, delay));
        delay = Math.min(this.reconnectMaxMs, delay * 2);
        continue;
      }
      if (!this.running) break;
      this.setState('offline', this.lastError);
      await sleep(Math.min(this.reconnectMaxMs, delay));
      delay = Math.min(this.reconnectMaxMs, delay * 2);
    }
    if (this.state !== 'offline') this.setState('offline', this.lastError);
  }

  private async handshake(peer: RpcPeer): Promise<BackendSessionMode> {
    const hello = (await peer.request('system.hello', {
      protocolVersions: [PROTOCOL_VERSION],
      client: {
        id: this.host.deviceId,
        name: this.host.name,
        kind: 'workspace-host',
        version: this.appVersion,
      },
      capabilities: this.capabilities,
      lastEventSeq: this.lastEventSeq,
    })) as { capabilities?: unknown };

    const capabilities = Array.isArray(hello?.capabilities)
      ? hello.capabilities.filter((value): value is string => typeof value === 'string')
      : [];
    if (capabilities.includes('bootstrap.v1') && !capabilities.includes('workspace.rpc.v1')) {
      return 'bootstrap';
    }

    peer.onNotification((method, params) => {
      if (method !== 'events.event') return;
      const parsed = sequencedEventSchema.safeParse(params);
      if (parsed.success) this.applyEvent(parsed.data);
    });

    // Catch up on anything committed while disconnected (or before subscribe).
    const replay = await peer.request('events.subscribe', { afterSeq: this.lastEventSeq });
    this.applyReplay(replay.events);
    if (replay.latestSeq > this.lastEventSeq) {
      // A gap during replay is unusual; ask once more from our cursor.
      await this.resync(peer);
    }

    // Registering is idempotent, so reconnect always reasserts open projects.
    for (const project of this.host.listProjects()) {
      await this.registerProjectWith(peer, project.projectId);
    }
    return 'backend';
  }

  private async resync(peer: RpcPeer): Promise<void> {
    if (this.resyncInFlight) return;
    this.resyncInFlight = true;
    try {
      const replay = await peer.request('events.subscribe', { afterSeq: this.lastEventSeq });
      this.applyReplay(replay.events);
    } finally {
      this.resyncInFlight = false;
    }
  }

  private applyReplay(events: unknown[]): void {
    for (const candidate of events) {
      const parsed = sequencedEventSchema.safeParse(candidate);
      if (parsed.success) this.applyEvent(parsed.data);
    }
  }

  private applyEvent(event: SequencedEvent): void {
    if (event.seq <= this.lastEventSeq) return;
    const hadGap = event.seq > this.lastEventSeq + 1 && this.lastEventSeq !== 0;
    this.lastEventSeq = event.seq;
    for (const listener of this.eventListeners) listener(event);
    if (hadGap && this.peer) void this.resync(this.peer).catch(() => undefined);
  }

  /** Sends an authenticated RPC to the backend on the current session. */
  async rawRequest(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const peer = this.peer;
    if (!peer || this.state !== 'online') {
      throw new RpcFailure(errorCodes.unavailable, 'AI Box is offline', true);
    }
    return peer.rawRequest(method, params, timeoutMs);
  }

  async registerProject(projectId: string): Promise<ProjectSummary> {
    const peer = this.peer;
    if (!peer || this.state !== 'online') {
      throw new RpcFailure(errorCodes.unavailable, 'AI Box is offline', true);
    }
    return this.registerProjectWith(peer, projectId);
  }

  private registerProjectWith(peer: RpcPeer, projectId: string): Promise<ProjectSummary> {
    const project = this.host.getProject(projectId);
    if (!project) throw new RpcFailure(errorCodes.notFound, 'Project is not open', false);
    return peer.request('projects.register', {
      hostProjectId: project.projectId,
      name: project.name,
      rootPath: project.root,
      hostDeviceId: this.host.deviceId,
    });
  }

  private async reportChange(event: HostChangeEvent): Promise<void> {
    const peer = this.peer;
    if (!peer || this.state !== 'online' || this.sessionMode !== 'backend') return;
    const project = this.host.getProject(event.projectId);
    if (!project) return;
    try {
      await peer.request('workspace.changed', {
        projectId: project.projectId,
        change: event.change,
      });
    } catch {
      // The change is already durable on the Host and in its journal. Backend
      // event delivery is best-effort here; the project can be re-synchronised
      // when the connection returns.
    }
  }

  private installWorkspaceHandlers(peer: RpcPeer): void {
    peer.register('workspace.listFiles', async (raw) => {
      const params = parse(listFilesParamsSchema, raw);
      return this.withProjectError(params.projectId, async (project) => ({
        entries: await project.session.workspace.listFiles(params.path),
      }));
    });

    peer.register('workspace.readFile', async (raw) => {
      const params = parse(readFileParamsSchema, raw);
      return this.withProjectError(params.projectId, (project) => project.session.workspace.readFile(params.path));
    });

    peer.register('workspace.writeFile', async (raw) => {
      const params = parse(writeFileParamsSchema, raw);
      return this.withProjectError(params.projectId, async (project) => {
        const written = await project.session.workspace.writeFile(params.path, params.content, {
          expectedRevision: params.expectedRevision,
          actor: params.actor,
          ...(params.operationId ? { operationId: params.operationId } : {}),
        });
        return {
          path: written.path,
          revision: written.revision,
          changed: written.changed,
          operationId: written.operationId,
        };
      });
    });

    peer.register('history.log', async (raw) => {
      const params = parse(historyLogParamsSchema, raw);
      return this.withProjectError(params.projectId, async (project) => ({
        entries: await project.session.log(params.stream, params.limit),
      }));
    });

    peer.register('history.snapshot', async (raw) => {
      const params = parse(snapshotParamsSchema, raw);
      return this.withProjectError(params.projectId, (project) =>
        project.session.snapshot(params.label, params.taskId),
      );
    });

    peer.register('history.diff', async (raw) => {
      const params = parse(diffParamsSchema, raw);
      return this.withProjectError(params.projectId, (project) =>
        project.session.diff(params.from, params.to, params.path),
      );
    });
  }

  private async withProjectError<T>(
    hostProjectId: string,
    operation: (project: NonNullable<ReturnType<WorkspaceHostService['getProject']>>) => Promise<T>,
  ): Promise<T> {
    const project = this.host.getProject(hostProjectId);
    if (!project) throw new RpcFailure(errorCodes.notFound, 'Project is not open on this device', false);
    try {
      return await operation(project);
    } catch (error) {
      throw asRpcFailure(error);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
