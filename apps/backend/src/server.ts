import { randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import {
  PROTOCOL_VERSION,
  approveParamsSchema,
  actorSchema,
  cancelTaskParamsSchema,
  coderClarifyParamsSchema,
  coderImplementParamsSchema,
  coderPlanParamsSchema,
  coderRepairParamsSchema,
  coderRunParamsSchema,
  coderVerifyParamsSchema,
  clarificationResponseSchema,
  createTaskParamsSchema,
  diffParamsSchema,
  errorCodes,
  eventsSubscribeParamsSchema,
  getTaskParamsSchema,
  helloParamsSchema,
  helperAskParamsSchema,
  helperConversationCreateParamsSchema,
  helperConversationDeleteParamsSchema,
  helperConversationGetParamsSchema,
  helperConversationListParamsSchema,
  helperNavigateParamsSchema,
  helperSearchParamsSchema,
  helperSettingsSchema,
  historyLogParamsSchema,
  intelligenceIndexParamsSchema,
  intelligenceQueryParamsSchema,
  listApprovalsParamsSchema,
  listFilesParamsSchema,
  listTasksParamsSchema,
  ollamaChatParamsSchema,
  ollamaListParamsSchema,
  openPairingWindowParamsSchema,
  readFileParamsSchema,
  registerProjectParamsSchema,
  revokeDeviceParamsSchema,
  snapshotParamsSchema,
  updateManifestParamsSchema,
  updatePackageChunkParamsSchema,
  workspaceChangedParamsSchema,
  writeFileParamsSchema,
  type Approval,
  type ChatMessage,
  type CoderRunParams,
  type HelperAskParams,
  type HelperConversation,
  type HelperConversationMessage,
  type HelperNavigateParams,
  type HelperNavigateResult,
  type HelperSearchParams,
  type HelperSearchResult,
  type HelperSettings,
  type HelloParams,
  type HelloResult,
  type IntelligenceQueryParams,
  type ModelInfo,
  type ProjectSummary,
  type SequencedEvent,
  type TransportChannel,
  type TrustedDeviceInfo,
} from '@agentic-ide/contracts';
import { RpcFailure, RpcPeer } from '@agentic-ide/rpc';
import {
  PAIRING_CODE_TTL_MS,
  generatePairingCode,
  type PairedDeviceStore,
} from '@agentic-ide/transport-lan';
import type { AuthenticatedConnection } from './auth';
import { EventLog, BackendStore } from './store';
import { Orchestrator } from './orchestrator';
import { UpdateFeed } from './update-feed';

interface Session {
  id: string;
  identity: AuthenticatedConnection;
  peer: RpcPeer;
  client: HelloParams['client'] | null;
  ready: boolean;
}

export interface BackendServerOptions {
  store: BackendStore;
  /** Paired desktop registry; enables admin.device* RPCs and pairing windows. */
  devices?: PairedDeviceStore;
  serverName?: string;
  serverVersion?: string;
  /** Orchestration layer (Ollama, scheduler, coder, helper, approvals). */
  orchestrator?: Orchestrator;
  /** Directory containing signed desktop release feeds (manifest + package). */
  updateFeedDir?: string;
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

/**
 * Transport-independent backend protocol service. Authenticated transport
 * channels (LAN TLS, a local development gateway) are passed to `accept`; all
 * device authentication and encryption must have happened before that point.
 */
export class BackendServer {
  readonly store: BackendStore;
  readonly events: EventLog;
  private readonly sessions = new Set<Session>();
  private readonly hostSessions = new Map<string, Session>();
  private readonly unsubscribeEvents: () => void;
  private readonly serverVersion: string;
  private readonly serverName: string;
  private readonly devices: PairedDeviceStore | undefined;
  private readonly updateFeed: UpdateFeed | null;
  public orchestrator: Orchestrator | undefined;
  private pairingWindow: { code: string; expiresAtMs: number } | null = null;
  private closing = false;

  constructor(options: BackendServerOptions) {
    this.store = options.store;
    this.devices = options.devices;
    this.orchestrator = options.orchestrator;
    this.events = new EventLog(options.store);
    this.serverName = options.serverName ?? 'agentic-backend';
    this.serverVersion = options.serverVersion ?? '0.1.0';
    this.updateFeed = options.updateFeedDir ? new UpdateFeed(options.updateFeedDir) : null;
    this.unsubscribeEvents = this.events.subscribe((event) => this.broadcastEvent(event));
  }

  /**
   * Starts an RPC session on a channel whose peer identity has already been
   * verified by the transport (for example TLS + signed challenge on LAN).
   */
  accept(channel: TransportChannel, identity: AuthenticatedConnection): string {
    const session: Session = {
      id: randomUUID(),
      identity,
      peer: undefined as unknown as RpcPeer,
      client: null,
      ready: false,
    };
    session.peer = new RpcPeer(channel, { onProtocolViolation: () => undefined });
    this.sessions.add(session);
    this.installHandlers(session);
    session.peer.onClose(() => this.removeSession(session));
    return session.id;
  }

  private removeSession(session: Session): void {
    if (!this.sessions.delete(session)) return;
    if (this.hostSessions.get(session.identity.deviceId) === session) {
      this.hostSessions.delete(session.identity.deviceId);
      if (!this.closing) {
        this.events.append('host.disconnected', { hostDeviceId: session.identity.deviceId });
      }
    }
  }

  private broadcastEvent(event: SequencedEvent): void {
    for (const session of this.sessions) {
      if (!session.ready) continue;
      try {
        session.peer.notify('events.event', event);
      } catch {
        // A dead socket will be cleaned up by its close handler.
      }
    }
  }

  private installHandlers(session: Session): void {
    const peer = session.peer;

    peer.register('system.hello', (raw) => {
      const params = parse(helloParamsSchema, raw);
      const supported = params.protocolVersions.includes(PROTOCOL_VERSION);
      if (!supported) {
        throw new RpcFailure(
          'UNSUPPORTED_PROTOCOL',
          `No shared protocol version. Server supports ${PROTOCOL_VERSION}.`,
          false,
        );
      }
      if (params.client.id !== session.identity.deviceId) {
        throw new RpcFailure(errorCodes.unauthorized, 'Client identity does not match authenticated device', false);
      }
      if (params.client.kind === 'workspace-host' && session.identity.kind !== 'desktop') {
        throw new RpcFailure(errorCodes.forbidden, 'Only desktop hosts may register a workspace', false);
      }
      const latest = this.events.latestSeq();
      const resumed = params.lastEventSeq !== undefined && params.lastEventSeq <= latest;
      session.client = params.client;
      session.ready = true;

      if (params.client.kind === 'workspace-host') {
        const previous = this.hostSessions.get(session.identity.deviceId);
        this.hostSessions.set(session.identity.deviceId, session);
        if (previous && previous !== session) previous.peer.close('replaced by newer connection');
        this.events.append('host.connected', {
          hostDeviceId: session.identity.deviceId,
          name: params.client.name,
        });
      }

      const result: HelloResult = {
        protocolVersion: PROTOCOL_VERSION,
        sessionId: session.id,
        server: { name: this.serverName, version: this.serverVersion },
        capabilities: [
          'workspace.rpc.v1',
          'events.sequenced',
          'system.health.v1',
          'updates.feed.v1',
          ...(this.orchestrator ? ['orchestration.v1'] : []),
        ],
        resumed,
      };
      return result;
    });

    peer.register('system.health', () => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      return {
        ok: true as const,
        name: this.serverName,
        version: this.serverVersion,
        time: new Date().toISOString(),
      };
    });

    peer.register('updates.manifest', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(updateManifestParamsSchema, raw);
      return { manifest: this.updateFeed ? await this.updateFeed.manifest(params) : null };
    });

    peer.register('updates.packageChunk', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(updatePackageChunkParamsSchema, raw);
      if (!this.updateFeed) {
        throw new RpcFailure(errorCodes.unavailable, 'No update feed is configured on this AI Box', false);
      }
      return this.updateFeed.packageChunk(params);
    });

    peer.register('events.subscribe', (raw) => {
      const params = parse(eventsSubscribeParamsSchema, raw);
      return { events: this.events.since(params.afterSeq), latestSeq: this.events.latestSeq() };
    });

    peer.register('projects.register', (raw) => {
      if (!session.ready || session.client?.kind !== 'workspace-host') {
        throw new RpcFailure(errorCodes.forbidden, 'Workspace host handshake required', false);
      }
      const params = parse(registerProjectParamsSchema, raw);
      if (params.hostDeviceId !== session.identity.deviceId) {
        throw new RpcFailure(errorCodes.forbidden, 'Cannot register a project for another device', false);
      }
      const { project, event } = this.store.registerProject({
        hostProjectId: params.hostProjectId,
        hostDeviceId: params.hostDeviceId,
        name: params.name,
        rootPath: params.rootPath,
      });
      if (event) this.events.publish(event);
      return project;
    });

    peer.register('projects.list', () => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      return { projects: this.store.listProjects() };
    });

    const proxy = (method: string, schema: ZodType<{ projectId: string }>) => {
      peer.register(method, async (raw) => {
        if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
        if (session.client?.kind !== 'ui' && session.client?.kind !== 'workspace-host') {
          throw new RpcFailure(errorCodes.forbidden, 'Client may not access workspaces', false);
        }
        const params = parse(schema, raw);
        return this.callHost(params.projectId, method, params);
      });
    };

    peer.register('admin.openPairingWindow', (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      if (!this.devices) throw new RpcFailure(errorCodes.unavailable, 'Device registry is unavailable', false);
      parse(openPairingWindowParamsSchema, raw);
      const window = this.openPairingWindow();
      this.events.append('admin.pairingWindowOpened', { hostDeviceId: session.identity.deviceId, expiresAt: window.expiresAt });
      return window;
    });

    peer.register('admin.listDevices', (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      if (!this.devices) throw new RpcFailure(errorCodes.unavailable, 'Device registry is unavailable', false);
      parse(openPairingWindowParamsSchema, raw);
      return { devices: this.listTrustedDevices(session.identity.deviceId) };
    });

    peer.register('admin.revokeDevice', (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      if (!this.devices) throw new RpcFailure(errorCodes.unavailable, 'Device registry is unavailable', false);
      const params = parse(revokeDeviceParamsSchema, raw);
      const exists = this.devices.getDevice(params.deviceId) !== undefined;
      if (exists) {
        this.devices.removeDevice(params.deviceId);
        for (const target of [...this.sessions]) {
          if (target.identity.deviceId !== params.deviceId) continue;
          if (target === session) {
            // Let the revocation response reach the desktop before disconnect.
            const timer = setTimeout(() => target.peer.close('device revoked'), 250);
            timer.unref?.();
          } else {
            target.peer.close('device revoked');
          }
        }
      }
      return {
        revoked: exists,
        devices: this.listTrustedDevices(session.identity.deviceId),
      };
    });

    proxy('workspace.listFiles', listFilesParamsSchema);
    proxy('workspace.readFile', readFileParamsSchema);
    proxy('workspace.writeFile', writeFileParamsSchema);
    proxy('history.log', historyLogParamsSchema);
    proxy('history.snapshot', snapshotParamsSchema);
    proxy('history.diff', diffParamsSchema);

    // ---------------------------------------------------------------- orchestration

    const requireOrchestrator = (): Orchestrator => {
      if (!this.orchestrator) {
        throw new RpcFailure(errorCodes.unavailable, 'AI orchestration is not available on this AI Box', true);
      }
      return this.orchestrator;
    };

    peer.register('ollama.list', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      parse(ollamaListParamsSchema, raw);
      return requireOrchestrator().listModels();
    });

    peer.register('ollama.chat', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(ollamaChatParamsSchema, raw);
      return requireOrchestrator().ollama.chat(params as { model: string; messages: ChatMessage[]; stream?: boolean });
    });

    peer.register('helper.ask', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(helperAskParamsSchema, raw);
      return requireOrchestrator().askHelper(params as { model?: string } & Omit<HelperAskParams, 'model'>);
    });

    peer.register('helper.conversations.create', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(helperConversationCreateParamsSchema, raw);
      return requireOrchestrator().helperConversationsCreate(params);
    });

    peer.register('helper.conversations.list', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(helperConversationListParamsSchema, raw);
      return requireOrchestrator().helperConversationsList(params);
    });

    peer.register('helper.conversations.get', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(helperConversationGetParamsSchema, raw);
      return requireOrchestrator().helperConversationsGet(params);
    });

    peer.register('helper.conversations.delete', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(helperConversationDeleteParamsSchema, raw);
      return requireOrchestrator().helperConversationsDelete(params);
    });

    peer.register('helper.search', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(helperSearchParamsSchema, raw);
      return requireOrchestrator().helperSearch(params as { limit?: number } & Omit<HelperSearchParams, 'limit'>);
    });

    peer.register('helper.navigate', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(helperNavigateParamsSchema, raw);
      return requireOrchestrator().helperNavigate(params);
    });

    peer.register('helper.settings.get', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      parse(helperSettingsSchema, raw);
      return requireOrchestrator().helperSettingsGet();
    });

    peer.register('helper.settings.set', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(helperSettingsSchema, raw);
      return requireOrchestrator().helperSettingsSet(params);
    });

    peer.register('coder.run', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(coderRunParamsSchema, raw);
      return requireOrchestrator().runCoder(params as { model?: string } & Omit<CoderRunParams, 'model'>);
    });

    peer.register('tasks.create', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(createTaskParamsSchema, raw);
      return { task: requireOrchestrator().createTask(params) };
    });

    peer.register('tasks.list', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(listTasksParamsSchema, raw);
      return { tasks: requireOrchestrator().listTasks(params.projectId) };
    });

    peer.register('tasks.get', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(getTaskParamsSchema, raw);
      return { task: requireOrchestrator().getTask(params.taskId) };
    });

    peer.register('tasks.cancel', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(cancelTaskParamsSchema, raw);
      return { cancelled: requireOrchestrator().cancelTask(params.taskId) };
    });

    peer.register('tasks.approve', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(approveParamsSchema, raw);
      await requireOrchestrator().applyApproval(params.approvalId);
      return { approved: true };
    });

    peer.register('tasks.reject', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(approveParamsSchema, raw);
      requireOrchestrator().rejectApproval(params.approvalId);
      return { rejected: true };
    });

    peer.register('tasks.approvals', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(listApprovalsParamsSchema, raw);
      return { approvals: requireOrchestrator().listApprovals(params.projectId) };
    });

    peer.register('intelligence.index', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(intelligenceIndexParamsSchema, raw);
      // The projectId is the Host's hostProjectId; resolve via the desktop
      // device that registered it.
      const project = this.store.findProjectByHostId(session.identity.deviceId, params.projectId);
      if (!project) throw new RpcFailure(errorCodes.notFound, 'Project is not registered', false);
      return { indexed: requireOrchestrator().indexProject(project.rootPath) };
    });

    peer.register('intelligence.query', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(intelligenceQueryParamsSchema, raw);
      const project = this.store.findProjectByHostId(session.identity.deviceId, params.projectId);
      if (!project) throw new RpcFailure(errorCodes.notFound, 'Project is not registered', false);
      return requireOrchestrator().queryIntelligence(params as { limit?: number } & Omit<IntelligenceQueryParams, 'limit'>, project.rootPath);
    });

    peer.register('snapshotIntelligence', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(intelligenceIndexParamsSchema, raw);
      const project = this.store.findProjectByHostId(session.identity.deviceId, params.projectId);
      if (!project) throw new RpcFailure(errorCodes.notFound, 'Project is not registered', false);
      return requireOrchestrator().snapshotIntelligence(project.rootPath);
    });

    // ---------------------------------------------------------------- coder pipeline

    peer.register('coder.clarify', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(coderClarifyParamsSchema, raw);
      return requireOrchestrator().clarify(params);
    });

    peer.register('coder.respondToClarification', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(clarificationResponseSchema, raw);
      return requireOrchestrator().respondToClarification(params);
    });

    peer.register('coder.plan', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(coderPlanParamsSchema, raw);
      return requireOrchestrator().plan(params);
    });

    peer.register('coder.implement', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(coderImplementParamsSchema, raw);
      return requireOrchestrator().implement(params);
    });

    peer.register('coder.applyApprovedChange', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(approveParamsSchema, raw);
      await requireOrchestrator().applyApprovedChange(params.approvalId);
      return { applied: true };
    });

    peer.register('coder.verify', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(coderVerifyParamsSchema, raw);
      return requireOrchestrator().verify(params);
    });

    peer.register('coder.repair', async (raw) => {
      if (!session.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
      const params = parse(coderRepairParamsSchema, raw);
      return requireOrchestrator().repair(params);
    });

    peer.register('workspace.changed', (raw) => {
      if (!session.ready || session.client?.kind !== 'workspace-host') {
        throw new RpcFailure(errorCodes.forbidden, 'Workspace host handshake required', false);
      }
      const params = parse(workspaceChangedParamsSchema, raw);
      const project = this.store.findProjectByHostId(session.identity.deviceId, params.projectId);
      if (!project) throw new RpcFailure(errorCodes.notFound, 'Project is not registered', false);
      const event = this.events.append('workspace.filesChanged', {
        projectId: project.id,
        changes: [params.change],
      });
      return { seq: event.seq };
    });
  }

  private async callHost(projectId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    const project: ProjectSummary | null = this.store.getProject(projectId);
    if (!project) throw new RpcFailure(errorCodes.notFound, 'Project is not registered', false);
    const host = this.hostSessions.get(project.hostDeviceId);
    if (!host || !host.ready) {
      throw new RpcFailure(errorCodes.unavailable, 'The desktop workspace host is offline', true);
    }
    try {
      return await host.peer.rawRequest(method, { ...params, projectId: project.hostProjectId });
    } catch (error) {
      if (error instanceof RpcFailure) throw error;
      throw new RpcFailure(errorCodes.unavailable, 'Workspace request failed', true);
    }
  }

  isHostOnline(hostDeviceId: string): boolean {
    return this.hostSessions.get(hostDeviceId)?.ready ?? false;
  }

  /**
   * Apply an approved AI change through the connected Workspace Host. Used as
   * the change applier by the orchestration layer.
   */
  async applyWorkspaceChange(approval: Approval): Promise<void> {
    if (approval.action !== 'write-file') {
      throw new RpcFailure(errorCodes.unavailable, `Action ${approval.action} is not supported by the workspace applier`, false);
    }
    const path = String(approval.params.path ?? '');
    const content = String((approval.params as Record<string, unknown>).proposedContent ?? '');
    const project = this.store.findProjectByHostProjectId(approval.projectId);
    if (!project) throw new RpcFailure(errorCodes.notFound, 'Project is not registered', false);
    const host = this.hostSessions.get(project.hostDeviceId);
    if (!host || !host.ready) {
      throw new RpcFailure(errorCodes.unavailable, 'The desktop workspace host is offline', true);
    }
    // Read the current file revision to use as expectedRevision for the write
    const currentFile: { revision: string } = (await host.peer.rawRequest('workspace.readFile', {
      projectId: project.hostProjectId,
      path,
    })) as { revision: string };
    try {
      await host.peer.rawRequest('workspace.writeFile', {
        projectId: project.hostProjectId,
        path,
        content,
        expectedRevision: currentFile.revision,
        actor: 'coder',
      });
      this.events.append('workspace.filesChanged', {
        projectId: project.id,
        changes: [{ path, revision: currentFile.revision, actor: 'coder', operationId: approval.id, kind: 'modified' }],
      });
    } catch (error) {
      if (error instanceof RpcFailure) throw error;
      throw new RpcFailure(errorCodes.unavailable, 'Workspace request failed', true);
    }
  }

  /** Opens a short-lived, single-use pairing window for another desktop. */
  openPairingWindow(ttlMs = PAIRING_CODE_TTL_MS): { code: string; expiresAt: string } {
    const code = generatePairingCode();
    const expiresAtMs = Date.now() + ttlMs;
    this.pairingWindow = { code, expiresAtMs };
    return { code, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  getPairingCode(): string | null {
    if (!this.pairingWindow) return null;
    if (Date.now() >= this.pairingWindow.expiresAtMs) {
      this.pairingWindow = null;
      return null;
    }
    return this.pairingWindow.code;
  }

  closePairingWindow(): void {
    this.pairingWindow = null;
  }

  private listTrustedDevices(currentDeviceId: string): TrustedDeviceInfo[] {
    return (this.devices?.listDevices() ?? [])
      .map((device) => ({
        deviceId: device.deviceId,
        name: device.name,
        pairedAt: device.pairedAt,
        current: device.deviceId === currentDeviceId,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  stop(): void {
    this.closing = true;
    this.unsubscribeEvents();
    for (const session of [...this.sessions]) session.peer.close('server shutting down');
    this.sessions.clear();
    this.hostSessions.clear();
  }
}
