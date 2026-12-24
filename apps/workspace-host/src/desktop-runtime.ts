import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { ZodType } from 'zod';
import path from 'node:path';
import {
  LanDiscovery,
  LanError,
  LanTransportProvider,
  beginClaim,
  openUnverifiedChannel,
  type ClaimSession,
  type TrustedBackend,
} from '@agentic-ide/transport-lan';
import type {
  BootstrapStatus,
  DiscoveredBackend,
  SignedReleaseManifest,
  SystemHealthResult,
  TransportChannel,
  TrustedDeviceInfo,
  UpdatePackageChunkResult,
  UpdateStatus,
} from '@agentic-ide/contracts';
import {
  UpdateManager,
  type TrustedReleaseKey,
  type UpdateManagerOptions,
} from '@agentic-ide/updater';
import { RpcFailure, RpcPeer } from '@agentic-ide/rpc';
import { BackendClient, type BackendSessionMode, type ConnectionState } from './backend-client';
import { RuntimeBridge, type RuntimeDetection, type RuntimeOutputChunk, type RuntimeRunSummary } from './runtime-bridge';
import {
  daemonParamsSchemas,
  DaemonError,
  type DaemonMethod,
  type DaemonNotification,
  type DaemonParams,
  type DaemonResult,
  type DesktopProjectInfo,
  type HostStatus,
  type PairingStatus,
  type PairingSummary,
  type TrustedBackendSummary,
} from './daemon-protocol';
import { DesktopProfile, type DesktopIdentity } from './desktop-profile';
import { WorkspaceError } from './errors';
import { WorkspaceHostService, type OpenedProject } from './host-service';
import { DESKTOP_RELEASE_KEYS } from './release-keys';

export interface DesktopDiscovery {
  start(): void;
  stop(): void;
  discover(): DiscoveredBackend[];
  onChange(listener: () => void): () => void;
  refresh(): void;
}

export interface DesktopRuntimeOptions {
  profileRoot: string;
  /** Override the desktop display name (defaults to the machine hostname). */
  name?: string;
  discovery?: DesktopDiscovery;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  /** Disable mDNS discovery, for tests or environments where multicast is blocked. */
  discoveryEnabled?: boolean;
  /** Version of the running desktop build, passed by the Electron main process. */
  desktopVersion?: string;
  /** Override the pinned release signing keys (tests only). */
  releaseKeys?: TrustedReleaseKey[];
  /** Override the updater platform tag (tests only). */
  updatePlatform?: string;
  /** Extra updater overrides used by integration tests. */
  updateManagerOptions?: Partial<
    Omit<
      UpdateManagerOptions,
      | 'profileRoot'
      | 'currentVersion'
      | 'platform'
      | 'trustedKeys'
      | 'fetchManifest'
      | 'fetchChunk'
      | 'checkAiBox'
      | 'onChange'
    >
  >;
}

interface PendingState {
  session: ClaimSession;
  backendId: string | undefined;
  endpoint: { host: string; port: number };
}

interface ConnectionSnapshot {
  state: ConnectionState;
  lastError?: string;
  mode: BackendSessionMode | null;
}

const MAX_UPLOAD_CHUNK_BYTES = 256 * 1024;
const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;

function endpointOfTrusted(backend: TrustedBackend): string {
  return JSON.stringify({ host: backend.host, port: backend.port, fingerprint: backend.fingerprint });
}

export function desktopFingerprint(publicKeySpki: string): string {
  const digest = createHash('sha256')
    .update('agentic-ide-desktop-identity:v1:')
    .update(Buffer.from(publicKeySpki, 'base64'))
    .digest('hex');
  return digest.match(/.{1,4}/g)?.slice(0, 4).join('-') ?? digest.slice(0, 16);
}

function toSummary(backend: TrustedBackend): TrustedBackendSummary {
  return {
    backendId: backend.backendId,
    name: backend.name,
    fingerprint: backend.fingerprint,
    host: backend.host,
    port: backend.port,
    pairedAt: backend.pairedAt,
  };
}

function asDaemonError(error: unknown): DaemonError {
  if (error instanceof DaemonError) return error;
  if (error instanceof LanError) return new DaemonError(error.code, error.message);
  if (error instanceof WorkspaceError) {
    const code = error.code === 'REVISION_CONFLICT' ? 'CONFLICT' : error.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'INVALID_PARAMS';
    return new DaemonError(code, error.message);
  }
  const rpcCode = (error as { code?: unknown } | null)?.code;
  if (typeof rpcCode === 'string' && typeof (error as { message?: unknown }).message === 'string') {
    return new DaemonError(rpcCode, (error as { message: string }).message);
  }
  return new DaemonError('INTERNAL', error instanceof Error ? error.message : 'Unknown error');
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Long-lived desktop authority process state. It owns the desktop identity,
 * paired AI Boxes, the active transport connection, projects and Git history.
 * The Electron window is only a view; closing or restarting it does not
 * interrupt editing, reconnection or background work.
 *
 * The single authenticated connection to the AI Box runs either the minimal
 * bootstrap agent (first-time setup / repair) or the installed backend. The
 * desktop's normal connection loop distinguishes them from the hello
 * capabilities; the certificate and device trust are shared across handoff.
 */
export class DesktopHostRuntime {
  readonly profile: DesktopProfile;
  host!: WorkspaceHostService;
  provider!: LanTransportProvider;
  private discoveryEnabled = true;
  private injectedDiscovery: DesktopDiscovery | undefined;
  private discoveryRef: DesktopDiscovery | undefined;
  private readonly reconnectMinMs: number | undefined;
  private readonly reconnectMaxMs: number | undefined;
  private identityValue: DesktopIdentity | undefined;
  private trusted = new Map<string, TrustedBackend>();
  private activeBackendId: string | null = null;
  private client: BackendClient | undefined;
  private unsubscribeState: (() => void) | undefined;
  private unsubscribeDiscovery: (() => void) | undefined;
  private connection: ConnectionSnapshot = { state: 'offline', mode: null };
  private pending: PendingState | undefined;
  private readonly projectRoots = new Map<string, string>();
  private readonly listeners = new Set<(notification: DaemonNotification) => void>();
  private started = false;
  private stopping = false;
  private hostUnsubscribe: (() => void) | undefined;
  private installInFlight = false;
  private bridge!: RuntimeBridge;
  private bridgeUnsubscribe: (() => void) | undefined;
  private desktopVersion: string;
  private readonly hostBuildVersion: string;
  private updates!: UpdateManager;

  private constructor(options: DesktopRuntimeOptions) {
    this.profile = new DesktopProfile(options.profileRoot);
    this.reconnectMinMs = options.reconnectMinMs;
    this.reconnectMaxMs = options.reconnectMaxMs;
    this.discoveryEnabled = options.discoveryEnabled !== false;
    this.injectedDiscovery = options.discovery;
    this.desktopVersion = options.desktopVersion ?? '0.1.0';
    this.hostBuildVersion = options.desktopVersion ?? '0.1.0';
  }

  static async start(options: DesktopRuntimeOptions): Promise<DesktopHostRuntime> {
    const runtime = new DesktopHostRuntime(options);
    await runtime.initialize(options);
    return runtime;
  }

  private async initialize(options: DesktopRuntimeOptions): Promise<void> {
    const identity = await this.profile.loadIdentity(options.name);
    this.identityValue = identity;
    const loaded = this.profile.loadTrusted();
    this.trusted = new Map(loaded.backends.map((backend) => [backend.backendId, backend]));
    this.activeBackendId = loaded.activeBackendId;

    const host = new WorkspaceHostService({
      deviceId: identity.deviceId,
      name: identity.name,
      profileRoot: options.profileRoot,
    });
    this.host = host;
    this.hostUnsubscribe = host.subscribe((event) => {
      this.emit({ type: 'changed', reason: 'files', projectId: event.projectId, path: event.change.path });
    });

    const discovery = this.injectedDiscovery ?? new LanDiscovery();
    this.discoveryRef = discovery;
    const provider = new LanTransportProvider({
      identity: { deviceId: identity.deviceId, privateKey: identity.privateKey },
      getTrusted: (backendId) => this.trusted.get(backendId),
      discovery: discovery as unknown as LanDiscovery,
    });
    this.provider = provider;
    this.unsubscribeDiscovery = provider.onChange(() => {
      this.emit({ type: 'changed', reason: 'discovery' });
    });
    if (this.discoveryEnabled) {
      await provider.start();
    }

    // Restore projects that were open when the UI last closed.
    const restore: string[] = [];
    for (const root of this.profile.loadOpenProjects()) {
      try {
        const opened = await host.openProject(root);
        this.projectRoots.set(opened.projectId, opened.root);
        restore.push(opened.root);
      } catch {
        // A folder that was deleted or moved is dropped from the open set.
      }
    }
    this.profile.saveOpenProjects(restore);

    this.updates = new UpdateManager({
      profileRoot: options.profileRoot,
      currentVersion: () => this.desktopVersion,
      platform: options.updatePlatform ?? `${process.platform}-${process.arch}`,
      trustedKeys: options.releaseKeys ?? DESKTOP_RELEASE_KEYS,
      fetchManifest: async (params) => {
        const result = (await this.updatesRequest('updates.manifest', params)) as { manifest?: unknown } | null;
        if (!result || result.manifest === null || result.manifest === undefined) return null;
        return result.manifest as SignedReleaseManifest;
      },
      fetchChunk: async (params) =>
        (await this.updatesRequest('updates.packageChunk', params)) as UpdatePackageChunkResult,
      checkAiBox: async () => {
        const client = this.client;
        if (!client?.isOnline || client.mode !== 'backend') return false;
        try {
          const health = (await client.rawRequest('system.health', {}, 5000)) as Partial<SystemHealthResult> | null;
          return health?.ok === true;
        } catch {
          return false;
        }
      },
      onChange: (status) => {
        this.emit({ type: 'update', status });
      },
      ...(options.updateManagerOptions ?? {}),
    });

    this.bridge = new RuntimeBridge();
    this.bridgeUnsubscribe = this.bridge.onUpdate((update) => {
      this.emit({
        type: 'runtime',
        projectId: update.projectId,
        run: update.run,
        chunks: update.chunks,
      });
    });
    this.started = true;

    if (this.activeBackendId) {
      this.ensureClient();
    }
  }

  private get identity(): DesktopIdentity {
    if (!this.identityValue) throw new Error('Desktop runtime is not initialized');
    return this.identityValue;
  }

  get deviceId(): string {
    return this.identity.deviceId;
  }

  onNotification(listener: (notification: DaemonNotification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(notification: DaemonNotification): void {
    if (this.stopping) return;
    for (const listener of this.listeners) listener(notification);
  }

  private emitStatus(): void {
    this.emit({ type: 'changed', reason: 'connection' });
  }

  private buildStatus(): HostStatus {
    const trusted = [...this.trusted.values()];
    const discovered = this.discoveryRef?.discover() ?? [];
    const pending: PairingStatus | undefined = this.pending
      ? {
          pairingId: this.pending.session.sessionId,
          expiresAt: this.pending.session.expiresAt,
          backend: this.pending.session.backend,
          backendId: this.pending.backendId ?? this.pending.session.backend.id,
          source: this.pending.session.source,
        }
      : undefined;
    return {
      hostVersion: this.hostBuildVersion,
      device: {
        id: this.identity.deviceId,
        name: this.identity.name,
        fingerprint: desktopFingerprint(this.identity.publicKey),
      },
      connection: {
        state: this.connection.state,
        ...(this.connection.lastError ? { lastError: this.connection.lastError } : {}),
        activeBackendId: this.activeBackendId,
        mode: this.connection.state === 'online' ? this.connection.mode : null,
      },
      backends: {
        trusted: trusted.map(toSummary).sort((a, b) => a.name.localeCompare(b.name)),
        discovered,
        ...(pending ? { pendingPairing: pending } : {}),
      },
      projects: this.listProjects(),
    };
  }

  private listProjects(): DesktopProjectInfo[] {
    return this.host.listProjects().map((project) => ({
      projectId: project.projectId,
      name: project.name,
      root: project.root,
    }));
  }

  async call<M extends DaemonMethod>(method: M, params: DaemonParams<M>): Promise<DaemonResult<M>> {
    if (!this.started) throw new DaemonError('UNAVAILABLE', 'Desktop host is not ready');
    const schema = (daemonParamsSchemas as any)[method] as ZodType<unknown>;
    const parsed = schema.safeParse(params);
    if (!parsed.success) {
      throw new DaemonError('INVALID_PARAMS', parsed.error.issues[0]?.message ?? 'Invalid parameters');
    }
    try {
      switch (method) {
        case 'host.status':
          return this.buildStatus() as DaemonResult<M>;
        case 'host.shutdown':
          return { ok: true } as DaemonResult<M>;
        case 'discovery.refresh':
          this.provider.refresh();
          return this.buildStatus() as DaemonResult<M>;
        case 'pairing.begin':
          return (await this.beginPairing(parsed.data as DaemonParams<'pairing.begin'>)) as DaemonResult<M>;
        case 'pairing.confirm':
          return (await this.confirmPairing(parsed.data as DaemonParams<'pairing.confirm'>)) as DaemonResult<M>;
        case 'pairing.cancel':
          return this.cancelPairing(parsed.data as DaemonParams<'pairing.cancel'>) as DaemonResult<M>;
        case 'backends.select':
          return (await this.selectBackend((parsed.data as DaemonParams<'backends.select'>).backendId)) as DaemonResult<M>;
        case 'backends.forget':
          return (await this.forgetBackend((parsed.data as DaemonParams<'backends.forget'>).backendId)) as DaemonResult<M>;
        case 'backends.devices':
          return (await this.devices(parsed.data as DaemonParams<'backends.devices'>)) as DaemonResult<M>;
        case 'backends.openPairingWindow':
          return (await this.openPairingWindow()) as DaemonResult<M>;
        case 'backends.revokeDevice':
          return (await this.revokeDevice(parsed.data as DaemonParams<'backends.revokeDevice'>)) as DaemonResult<M>;
        case 'bootstrap.install':
          return (await this.installBackend(parsed.data as DaemonParams<'bootstrap.install'>)) as DaemonResult<M>;
        case 'projects.open':
          return (await this.openProject(parsed.data as DaemonParams<'projects.open'>)) as DaemonResult<M>;
        case 'projects.close':
          return this.closeProject(parsed.data as DaemonParams<'projects.close'>) as DaemonResult<M>;
        case 'projects.list':
          return { projects: this.listProjects() } as DaemonResult<M>;
        case 'files.list':
          return (await this.listFiles(parsed.data as DaemonParams<'files.list'>)) as DaemonResult<M>;
        case 'files.read':
          return (await this.readFile(parsed.data as DaemonParams<'files.read'>)) as DaemonResult<M>;
        case 'files.write':
          return (await this.writeFile(parsed.data as DaemonParams<'files.write'>)) as DaemonResult<M>;
        case 'workspace.writeFile': {
          const p = parsed.data as DaemonParams<'workspace.writeFile'>;
          return (await this.writeFile({
            projectId: p.projectId,
            path: p.path,
            content: p.content,
            expectedRevision: p.expectedRevision,
          })) as DaemonResult<M>;
        }
        case 'history.log':
          return (await this.historyLog(parsed.data as DaemonParams<'history.log'>)) as DaemonResult<M>;
        case 'history.snapshot':
          return (await this.historySnapshot(parsed.data as DaemonParams<'history.snapshot'>)) as DaemonResult<M>;
        case 'history.diff':
          return (await this.historyDiff(parsed.data as DaemonParams<'history.diff'>)) as DaemonResult<M>;
        case 'runtime.detect':
          return (await this.runtimeDetect(parsed.data as DaemonParams<'runtime.detect'>)) as DaemonResult<M>;
        case 'runtime.run': {
          const { run } = await this.runtimeRun(parsed.data as DaemonParams<'runtime.run'>);
          return { run } as DaemonResult<M>;
        }
        case 'runtime.cancel': {
          const { run } = await this.runtimeCancel(parsed.data as DaemonParams<'runtime.cancel'>);
          return { run } as DaemonResult<M>;
        }
        case 'runtime.runs':
          return { runs: this.runtimeRuns((parsed.data as DaemonParams<'runtime.runs'>).projectId) } as DaemonResult<M>;
        case 'runtime.output':
          return (await this.runtimeOutput(parsed.data as DaemonParams<'runtime.output'>)) as DaemonResult<M>;
        case 'orchestration.tasks.create':
          return (await this.orchestrationRequest('tasks.create', parsed.data as DaemonParams<'orchestration.tasks.create'>)) as unknown as DaemonResult<M>;
        case 'orchestration.tasks.list': {
          const p = parsed.data as DaemonParams<'orchestration.tasks.list'>;
          return (await this.orchestrationRequest('tasks.list', { projectId: p.projectId })) as unknown as DaemonResult<M>;
        }
        case 'orchestration.tasks.get': {
          const p = parsed.data as DaemonParams<'orchestration.tasks.get'>;
          return (await this.orchestrationRequest('tasks.get', { taskId: p.taskId })) as unknown as DaemonResult<M>;
        }
        case 'orchestration.tasks.cancel': {
          const p = parsed.data as DaemonParams<'orchestration.tasks.cancel'>;
          return (await this.orchestrationRequest('tasks.cancel', { taskId: p.taskId })) as unknown as DaemonResult<M>;
        }
        case 'orchestration.tasks.approve': {
          const p = parsed.data as DaemonParams<'orchestration.tasks.approve'>;
          await this.orchestrationRequest('tasks.approve', { approvalId: p.approvalId });
          return { approved: true } as DaemonResult<M>;
        }
        case 'orchestration.tasks.reject': {
          const p = parsed.data as DaemonParams<'orchestration.tasks.reject'>;
          await this.orchestrationRequest('tasks.reject', { approvalId: p.approvalId });
          return { rejected: true } as DaemonResult<M>;
        }
        case 'orchestration.tasks.approvals': {
          const p = parsed.data as DaemonParams<'orchestration.tasks.approvals'>;
          return (await this.orchestrationRequest('tasks.approvals', { projectId: p.projectId })) as unknown as DaemonResult<M>;
        }
        case 'orchestration.coder.run': {
          const p = parsed.data as DaemonParams<'orchestration.coder.run'>;
          return (await this.orchestrationRequest('coder.run', {
            ...p,
            rootPath: this.host.getProject(p.projectId)?.root ?? '',
          })) as unknown as DaemonResult<M>;
        }
        case 'orchestration.coder.clarify': {
          const p = parsed.data as DaemonParams<'orchestration.coder.clarify'>;
          return (await this.orchestrationRequest('coder.clarify', {
            ...p,
            rootPath: this.host.getProject(p.projectId)?.root ?? '',
          })) as unknown as DaemonResult<M>;
        }
        case 'orchestration.coder.respondToClarification': {
          const p = parsed.data as DaemonParams<'orchestration.coder.respondToClarification'>;
          return (await this.orchestrationRequest('coder.respondToClarification', p)) as unknown as DaemonResult<M>;
        }
        case 'orchestration.coder.plan': {
          const p = parsed.data as DaemonParams<'orchestration.coder.plan'>;
          return (await this.orchestrationRequest('coder.plan', {
            ...p,
            rootPath: this.host.getProject(p.projectId)?.root ?? '',
          })) as unknown as DaemonResult<M>;
        }
        case 'orchestration.coder.implement': {
          const p = parsed.data as DaemonParams<'orchestration.coder.implement'>;
          return (await this.orchestrationRequest('coder.implement', {
            ...p,
            rootPath: this.host.getProject(p.projectId)?.root ?? '',
          })) as unknown as DaemonResult<M>;
        }
        case 'orchestration.coder.verify': {
          const p = parsed.data as DaemonParams<'orchestration.coder.verify'>;
          return (await this.orchestrationRequest('coder.verify', {
            ...p,
            rootPath: this.host.getProject(p.projectId)?.root ?? '',
          })) as unknown as DaemonResult<M>;
        }
        case 'orchestration.coder.repair': {
          const p = parsed.data as DaemonParams<'orchestration.coder.repair'>;
          return (await this.orchestrationRequest('coder.repair', {
            ...p,
            rootPath: this.host.getProject(p.projectId)?.root ?? '',
          })) as unknown as DaemonResult<M>;
        }
        case 'orchestration.helper.ask': {
          const p = parsed.data as DaemonParams<'orchestration.helper.ask'>;
          return (await this.orchestrationRequest('helper.ask', {
            ...p,
            rootPath: this.host.getProject(p.projectId)?.root ?? '',
          })) as unknown as DaemonResult<M>;
        }
        case 'orchestration.helper.conversations.create': {
          const p = parsed.data as DaemonParams<'orchestration.helper.conversations.create'>;
          return (await this.orchestrationRequest('helper.conversations.create', p)) as unknown as DaemonResult<M>;
        }
        case 'orchestration.helper.conversations.list': {
          const p = parsed.data as DaemonParams<'orchestration.helper.conversations.list'>;
          return (await this.orchestrationRequest('helper.conversations.list', p)) as unknown as DaemonResult<M>;
        }
        case 'orchestration.helper.conversations.get': {
          const p = parsed.data as DaemonParams<'orchestration.helper.conversations.get'>;
          return (await this.orchestrationRequest('helper.conversations.get', p)) as unknown as DaemonResult<M>;
        }
        case 'orchestration.helper.conversations.delete': {
          const p = parsed.data as DaemonParams<'orchestration.helper.conversations.delete'>;
          return (await this.orchestrationRequest('helper.conversations.delete', p)) as unknown as DaemonResult<M>;
        }
        case 'orchestration.helper.search': {
          const p = parsed.data as DaemonParams<'orchestration.helper.search'>;
          return (await this.orchestrationRequest('helper.search', p)) as unknown as DaemonResult<M>;
        }
        case 'orchestration.helper.navigate': {
          const p = parsed.data as DaemonParams<'orchestration.helper.navigate'>;
          return (await this.orchestrationRequest('helper.navigate', p)) as unknown as DaemonResult<M>;
        }
        case 'orchestration.helper.settings.get':
          return (await this.orchestrationRequest('helper.settings.get', {})) as unknown as DaemonResult<M>;
        case 'orchestration.helper.settings.set': {
          const p = parsed.data as DaemonParams<'orchestration.helper.settings.set'>;
          return (await this.orchestrationRequest('helper.settings.set', p)) as unknown as DaemonResult<M>;
        }
        case 'orchestration.ollama.list':
          return { models: await this.orchestrationRequest('ollama.list', {}) } as DaemonResult<M>;
        case 'orchestration.intelligence.index': {
          const p = parsed.data as DaemonParams<'orchestration.intelligence.index'>;
          return { indexed: await this.orchestrationRequest('intelligence.index', { projectId: p.projectId }) } as DaemonResult<M>;
        }
        case 'orchestration.intelligence.query': {
          const p = parsed.data as DaemonParams<'orchestration.intelligence.query'>;
          return (await this.orchestrationRequest('intelligence.query', {
            projectId: p.projectId,
            query: p.query,
            ...(p.limit ? { limit: p.limit } : {}),
          })) as unknown as DaemonResult<M>;
        }
        case 'updates.status':
          return this.updates.status() as DaemonResult<M>;
        case 'updates.check':
          return (await this.updates.checkForUpdates()) as DaemonResult<M>;
        case 'updates.install': {
          const p = parsed.data as DaemonParams<'updates.install'>;
          return this.updates.startInstall(p.version) as DaemonResult<M>;
        }
        case 'updates.cancel':
          return this.updates.cancel() as DaemonResult<M>;
        case 'updates.dismiss': {
          const p = parsed.data as DaemonParams<'updates.dismiss'>;
          return this.updates.dismiss(p.version) as DaemonResult<M>;
        }
        case 'updates.beginRestart': {
          const p = parsed.data as DaemonParams<'updates.beginRestart'>;
          return this.updates.beginRestart(p.version) as DaemonResult<M>;
        }
        case 'updates.confirmStartup': {
          const p = parsed.data as DaemonParams<'updates.confirmStartup'>;
          const status = this.updates.confirmStartup(p.version);
          this.desktopVersion = status.currentVersion;
          return status as DaemonResult<M>;
        }
        case 'updates.reportStartupFailure': {
          const p = parsed.data as DaemonParams<'updates.reportStartupFailure'>;
          return this.updates.reportStartupFailure(
            p.reason ?? 'The relaunched desktop reported a startup failure',
          ) as DaemonResult<M>;
        }
        default:
          throw new DaemonError('METHOD_NOT_FOUND', `Unknown method: ${String(method)}`);
      }
    } catch (error) {
      throw asDaemonError(error);
    }
  }

  // ---------------------------------------------------------------- pairing

  private async beginPairing(params: DaemonParams<'pairing.begin'>): Promise<PairingSummary> {
    let endpoint: { host: string; port: number };
    let backendId: string | undefined;
    if ('backendId' in params) {
      const discovered = this.discoveryRef?.discover().find((entry) => entry.backendId === params.backendId);
      if (!discovered) {
        throw new DaemonError('NOT_FOUND', 'The AI Box is no longer visible on the local network. Refresh and try again.');
      }
      endpoint = this.parseDiscoveredEndpoint(discovered);
      backendId = discovered.backendId;
    } else {
      endpoint = { host: params.host, port: params.port };
    }
    this.cancelPending();
    const session = await beginClaim(
      {
        deviceId: this.identity.deviceId,
        name: this.identity.name,
        publicKey: this.identity.publicKey,
        privateKey: this.identity.privateKey,
      },
      {
        ...(backendId ? { expectedBackendId: backendId } : {}),
        openChannel: () => openUnverifiedChannel(endpoint),
        handshakeTimeoutMs: 10_000,
      },
    );
    if (backendId && session.backend.id !== backendId) {
      session.cancel();
      throw new DaemonError('UNTRUSTED_BACKEND', 'The AI Box identity changed during discovery. Refresh and try again.');
    }
    this.pending = { session, backendId, endpoint };
    this.emit({ type: 'changed', reason: 'pairing' });
    return {
      pairingId: session.sessionId,
      expiresAt: session.expiresAt,
      backend: session.backend,
      source: session.source,
    };
  }

  private parseDiscoveredEndpoint(discovered: DiscoveredBackend): { host: string; port: number } {
    try {
      const parsed = JSON.parse(discovered.endpoint) as { host?: unknown; port?: unknown };
      if (typeof parsed.host !== 'string' || typeof parsed.port !== 'number') throw new Error('bad endpoint');
      return { host: parsed.host, port: parsed.port };
    } catch {
      throw new DaemonError('INVALID_ARGUMENT', 'The discovered AI Box address is invalid');
    }
  }

  private async confirmPairing(params: DaemonParams<'pairing.confirm'>): Promise<{
    trusted: TrustedBackendSummary;
    mode: 'bootstrap' | 'backend';
    status: HostStatus;
  }> {
    const current = this.pending;
    if (!current || current.session.sessionId !== params.pairingId) {
      throw new DaemonError('PAIRING_NOT_FOUND', 'This pairing request has expired. Start pairing again.');
    }
    let confirmed: { trusted: TrustedBackend; mode: 'bootstrap' | 'backend' };
    try {
      confirmed = await current.session.confirm(params.code);
    } catch (error) {
      // Keep the pending state on invalid codes so the user can retry.
      if (!(error instanceof LanError) || error.code !== 'PAIRING_CODE_INVALID') {
        if (this.pending === current) {
          this.pending = undefined;
          this.emit({ type: 'changed', reason: 'pairing' });
        }
      }
      throw error;
    }
    this.pending = undefined;
    const trusted: TrustedBackend = {
      ...confirmed.trusted,
      host: current.endpoint.host,
      port: current.endpoint.port,
    };
    this.trusted.set(trusted.backendId, trusted);
    this.activeBackendId = trusted.backendId;
    this.persistTrusted();
    await this.restartClient();
    this.emit({ type: 'changed', reason: 'backend' });
    this.emit({ type: 'changed', reason: 'pairing' });
    return { trusted: toSummary(trusted), mode: confirmed.mode, status: this.buildStatus() };
  }

  private cancelPending(): void {
    if (!this.pending) return;
    this.pending.session.cancel();
    this.pending = undefined;
  }

  private cancelPairing(params: DaemonParams<'pairing.cancel'>): { cancelled: boolean; status: HostStatus } {
    const current = this.pending;
    const cancelled = Boolean(current && current.session.sessionId === params.pairingId);
    if (cancelled) {
      this.cancelPending();
      this.emit({ type: 'changed', reason: 'pairing' });
    }
    return { cancelled, status: this.buildStatus() };
  }

  private async selectBackend(backendId: string): Promise<HostStatus> {
    if (!this.trusted.has(backendId)) throw new DaemonError('NOT_FOUND', 'That AI Box is not paired with this desktop');
    if (this.activeBackendId !== backendId) {
      this.activeBackendId = backendId;
      this.persistTrusted();
      await this.restartClient();
    }
    this.emit({ type: 'changed', reason: 'backend' });
    return this.buildStatus();
  }

  private async forgetBackend(backendId: string): Promise<HostStatus> {
    if (!this.trusted.delete(backendId)) throw new DaemonError('NOT_FOUND', 'That AI Box is not paired with this desktop');
    const wasActive = this.activeBackendId === backendId;
    if (wasActive) {
      this.activeBackendId = [...this.trusted.keys()][0] ?? null;
      this.persistTrusted();
      await this.restartClient();
    } else {
      this.persistTrusted();
    }
    this.emit({ type: 'changed', reason: 'backend' });
    return this.buildStatus();
  }

  private persistTrusted(): void {
    this.profile.saveTrusted([...this.trusted.values()], this.activeBackendId);
  }

  private buildDiscoveredFor(trusted: TrustedBackend): DiscoveredBackend {
    return {
      backendId: trusted.backendId,
      name: trusted.name,
      protocolVersions: [1],
      endpoint: endpointOfTrusted(trusted),
      transportId: 'lan',
    };
  }

  private async openChannelFor(backendId: string): Promise<TransportChannel> {
    const trusted = this.trusted.get(backendId);
    if (!trusted) throw new LanError('NO_BACKEND', 'The selected AI Box is no longer paired');
    const discovered = this.discoveryRef?.discover().find((entry) => entry.backendId === backendId);
    const target = discovered ?? this.buildDiscoveredFor(trusted);
    const endpoint = this.parseDiscoveredEndpoint(target);
    const channel = await this.provider.connect(target);
    // Persist a moved LAN address so the next launch reconnects before mDNS resolves.
    if (endpoint.host !== trusted.host || endpoint.port !== trusted.port) {
      const updated: TrustedBackend = { ...trusted, host: endpoint.host, port: endpoint.port };
      this.trusted.set(backendId, updated);
      this.persistTrusted();
    }
    return channel;
  }

  private async openChannel(): Promise<TransportChannel> {
    const activeId = this.activeBackendId;
    if (!activeId) throw new LanError('NO_BACKEND', 'No AI Box is selected');
    return this.openChannelFor(activeId);
  }

  /**
   * Sends an update feed request to the connected AI Box backend. Update
   * packages are streamed in chunks by the backend; the desktop verifies
   * signatures and hashes locally before staging anything.
   */
  private async updatesRequest(method: string, params: unknown): Promise<unknown> {
    const client = this.client;
    if (!client || !client.isOnline || client.mode !== 'backend') {
      throw new DaemonError('UNAVAILABLE', 'Connect to the AI Box backend to check for updates');
    }
    return client.rawRequest(method, params, 45_000);
  }

  private ensureClient(): void {
    if (this.client || !this.activeBackendId || this.stopping) return;
    const client = new BackendClient({
      host: this.host,
      channelFactory: () => this.openChannel(),
      ...(this.reconnectMinMs !== undefined ? { reconnectMinMs: this.reconnectMinMs } : {}),
      ...(this.reconnectMaxMs !== undefined ? { reconnectMaxMs: this.reconnectMaxMs } : {}),
    });
    this.unsubscribeState = client.onStateChange((change) => {
      this.connection = {
        state: change.state,
        ...(change.lastError ? { lastError: change.lastError } : {}),
        mode: change.state === 'online' ? change.mode ?? null : null,
      };
      this.emit({ type: 'changed', reason: 'connection' });
      if (change.state === 'online' && change.mode === 'backend' && !this.updates.status().ready) {
        // Checking the connected AI Box for a newer desktop release is
        // best-effort and never blocks local editing or AI orchestration.
        void this.updates.checkForUpdates().catch(() => undefined);
      }
    });
    this.client = client;
    client.start();
  }

  private async stopClient(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.unsubscribeState?.();
    this.unsubscribeState = undefined;
    this.connection = { state: 'offline', mode: null };
    if (client) await client.stop();
  }

  private async restartClient(): Promise<void> {
    await this.stopClient();
    if (this.activeBackendId && !this.stopping) {
      this.ensureClient();
      this.emitStatus();
    }
  }

  // ------------------------------------------------------- connected control

  private async backendRequestFor(
    backendId: string,
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (backendId === this.activeBackendId) {
      if (!this.client?.isOnline) throw new DaemonError('UNAVAILABLE', 'AI Box is offline');
      return this.client.rawRequest(method, params, timeoutMs);
    }
    // Non-active boxes use a short-lived authenticated session.
    const trusted = this.trusted.get(backendId);
    if (!trusted) throw new DaemonError('NOT_FOUND', 'That AI Box is not paired with this desktop');
    const channel = await this.openChannelFor(backendId);
    try {
      const peer = new RpcPeer(channel);
      try {
        await peer.request('system.hello', {
          protocolVersions: [1],
          client: { id: this.identity.deviceId, name: this.identity.name, kind: 'workspace-host', version: '0.1.0' },
          capabilities: ['desktop.control.v1'],
          lastEventSeq: 0,
        });
        return await peer.rawRequest(method, params, timeoutMs);
      } catch (error) {
        if (error instanceof RpcFailure) {
          const code = error.code === 'METHOD_NOT_FOUND' ? 'METHOD_NOT_FOUND' : error.code;
          throw new DaemonError(code, error.message);
        }
        throw error;
      } finally {
        peer.close('control request complete');
      }
    } finally {
      channel.close();
    }
  }

  private isBootstrapStatus(value: unknown): value is BootstrapStatus {
    const candidate = value as Partial<BootstrapStatus> | null;
    return Boolean(
      candidate &&
        candidate.mode === 'bootstrap' &&
        Array.isArray(candidate.devices) &&
        typeof candidate.deviceId === 'string',
    );
  }

  private async devices(params: DaemonParams<'backends.devices'>): Promise<DaemonResult<'backends.devices'>> {
    const backendId = params.backendId ?? this.activeBackendId;
    if (!backendId) throw new DaemonError('NO_BACKEND', 'Pair an AI Box first');
    if (backendId === this.activeBackendId) {
      if (!this.client?.isOnline) throw new DaemonError('UNAVAILABLE', 'AI Box is offline');
      if (this.client.mode === 'bootstrap') {
        const status = await this.client.rawRequest('bootstrap.status', {});
        if (!this.isBootstrapStatus(status)) throw new DaemonError('PROTOCOL_ERROR', 'AI Box returned an invalid setup status');
        return { devices: status.devices, mode: 'bootstrap' };
      }
      const result = (await this.client.rawRequest('admin.listDevices', {})) as { devices?: unknown };
      if (!Array.isArray(result?.devices)) throw new DaemonError('PROTOCOL_ERROR', 'AI Box returned an invalid device list');
      return { devices: result.devices as TrustedDeviceInfo[], mode: 'backend' };
    }
    try {
      const status = await this.backendRequestFor(backendId, 'bootstrap.status', {});
      if (this.isBootstrapStatus(status)) return { devices: status.devices, mode: 'bootstrap' };
    } catch (error) {
      if (!(error instanceof DaemonError) || error.code !== 'METHOD_NOT_FOUND') throw error;
    }
    const result = (await this.backendRequestFor(backendId, 'admin.listDevices', {})) as { devices?: unknown };
    if (!Array.isArray(result?.devices)) throw new DaemonError('PROTOCOL_ERROR', 'AI Box returned an invalid device list');
    return { devices: result.devices as TrustedDeviceInfo[], mode: 'backend' };
  }

  private async openPairingWindow(): Promise<{ code: string; expiresAt: string }> {
    if (!this.client?.isOnline) throw new DaemonError('UNAVAILABLE', 'Connect to the AI Box first');
    const method = this.client.mode === 'bootstrap' ? 'bootstrap.openPairingWindow' : 'admin.openPairingWindow';
    const result = (await this.client.rawRequest(method, {})) as { code?: unknown; expiresAt?: unknown };
    if (typeof result?.code !== 'string' || typeof result?.expiresAt !== 'string') {
      throw new DaemonError('PROTOCOL_ERROR', 'AI Box did not return a pairing code');
    }
    return { code: result.code, expiresAt: result.expiresAt };
  }

  private async revokeDevice(params: DaemonParams<'backends.revokeDevice'>): Promise<{
    revoked: boolean;
    devices: TrustedDeviceInfo[];
  }> {
    if (!this.client?.isOnline) throw new DaemonError('UNAVAILABLE', 'Connect to the AI Box first');
    const method = this.client.mode === 'bootstrap' ? 'bootstrap.revokeDevice' : 'admin.revokeDevice';
    const result = (await this.client.rawRequest(method, { deviceId: params.deviceId })) as {
      revoked?: unknown;
      devices?: unknown;
    };
    if (typeof result?.revoked !== 'boolean' || !Array.isArray(result.devices)) {
      throw new DaemonError('PROTOCOL_ERROR', 'AI Box returned an invalid revocation response');
    }
    this.emit({ type: 'changed', reason: 'backend' });
    return { revoked: result.revoked, devices: result.devices as TrustedDeviceInfo[] };
  }

  private emitInstall(
    backendId: string,
    state: 'uploading' | 'verifying' | 'complete' | 'error',
    bytesSent: number,
    totalBytes: number,
    message?: string,
  ): void {
    this.emit({
      type: 'install',
      backendId,
      state,
      bytesSent,
      totalBytes,
      ...(message ? { message } : {}),
    });
  }

  private async installBackend(params: DaemonParams<'bootstrap.install'>): Promise<{
    installed: true;
    version: string;
  }> {
    const backendId = params.backendId ?? this.activeBackendId;
    if (!backendId) throw new DaemonError('NO_BACKEND', 'Pair an AI Box first');
    if (backendId !== this.activeBackendId) throw new DaemonError('INVALID_PARAMS', 'Select the AI Box before installing');
    const client = this.client;
    if (!client?.isOnline || client.mode !== 'bootstrap') {
      throw new DaemonError('CONFLICT', 'The AI Box is not waiting for a backend installation');
    }
    if (this.installInFlight) throw new DaemonError('CONFLICT', 'A backend installation is already in progress');
    this.installInFlight = true;
    const artifactPath = path.resolve(params.artifactPath);
    let uploadId: string | undefined;
    let totalBytes = 0;
    try {
      const info = await stat(artifactPath);
      if (!info.isFile()) throw new DaemonError('INVALID_PARAMS', 'The backend bundle must be a file');
      if (info.size <= 0 || info.size > MAX_ARTIFACT_BYTES) {
        throw new DaemonError('INVALID_PARAMS', 'The backend bundle has an unsupported size');
      }
      totalBytes = info.size;
      const sha256 = await sha256File(artifactPath);
      const begin = (await client.rawRequest('bootstrap.installBegin', {
        version: params.version,
        sha256,
        size: info.size,
        filename: path.basename(artifactPath),
      })) as { uploadId?: unknown; chunkSize?: unknown };
      if (typeof begin?.uploadId !== 'string' || typeof begin.chunkSize !== 'number') {
        throw new DaemonError('PROTOCOL_ERROR', 'AI Box did not accept the backend installation');
      }
      uploadId = begin.uploadId;
      const chunkSize = Math.max(1024, Math.min(begin.chunkSize, MAX_UPLOAD_CHUNK_BYTES));
      this.emitInstall(backendId, 'uploading', 0, totalBytes);
      const handle = await open(artifactPath, 'r');
      try {
        const buffer = Buffer.allocUnsafe(chunkSize);
        let offset = 0;
        while (offset < totalBytes) {
          const { bytesRead } = await handle.read(buffer, 0, Math.min(chunkSize, totalBytes - offset), offset);
          if (bytesRead <= 0) throw new DaemonError('INTERNAL', 'Backend bundle ended unexpectedly');
          const data = buffer.subarray(0, bytesRead).toString('base64');
          const chunk = (await client.rawRequest('bootstrap.installChunk', {
            uploadId,
            offset,
            data,
          })) as { received?: unknown };
          if (chunk?.received !== offset + bytesRead) {
            throw new DaemonError('PROTOCOL_ERROR', 'AI Box did not acknowledge the uploaded bytes');
          }
          offset += bytesRead;
          this.emitInstall(backendId, 'uploading', offset, totalBytes);
        }
      } finally {
        await handle.close();
      }
      this.emitInstall(backendId, 'verifying', totalBytes, totalBytes);
      const finished = (await client.rawRequest('bootstrap.installFinish', { uploadId }, 120_000)) as {
        accepted?: unknown;
        version?: unknown;
      };
      uploadId = undefined;
      if (finished?.accepted !== true || typeof finished.version !== 'string') {
        throw new DaemonError('INTERNAL', 'AI Box did not accept the backend bundle');
      }
      this.emitInstall(backendId, 'complete', totalBytes, totalBytes);
      this.emit({ type: 'changed', reason: 'connection' });
      return { installed: true, version: finished.version };
    } catch (error) {
      if (uploadId) {
        void client.rawRequest('bootstrap.installAbort', { uploadId }).catch(() => undefined);
      }
      const message = error instanceof Error ? error.message : 'Backend installation failed';
      if (totalBytes > 0) this.emitInstall(backendId, 'error', 0, totalBytes, message);
      throw asDaemonError(error);
    } finally {
      this.installInFlight = false;
    }
  }

  // --------------------------------------------------------------- projects

  private async openProject(params: DaemonParams<'projects.open'>): Promise<DesktopProjectInfo> {
    const opened = await this.host.openProject(params.root, params.name);
    this.projectRoots.set(opened.projectId, opened.root);
    this.persistOpenProjects();
    this.emit({ type: 'changed', reason: 'projects' });
    if (this.client?.isOnline && this.client.mode === 'backend') {
      void this.client.registerProject(opened.projectId).catch(() => undefined);
    }
    return { projectId: opened.projectId, name: opened.name, root: opened.root };
  }

  private closeProject(params: DaemonParams<'projects.close'>): { closed: boolean; status: HostStatus } {
    const project = this.host.getProject(params.projectId);
    const closed = this.host.closeProject(params.projectId);
    if (closed && project) {
      this.projectRoots.delete(params.projectId);
      this.persistOpenProjects();
      this.emit({ type: 'changed', reason: 'projects' });
    }
    return { closed, status: this.buildStatus() };
  }

  private persistOpenProjects(): void {
    this.profile.saveOpenProjects([...this.projectRoots.values()]);
  }

  private requireProject(projectId: string): OpenedProject {
    const project = this.host.getProject(projectId);
    if (!project) throw new DaemonError('NOT_FOUND', 'Project is not open');
    return project;
  }

  private async listFiles(params: DaemonParams<'files.list'>): Promise<DaemonResult<'files.list'>> {
    const project = this.requireProject(params.projectId);
    return { entries: await project.session.workspace.listFiles(params.path) };
  }

  private async readFile(params: DaemonParams<'files.read'>): Promise<DaemonResult<'files.read'>> {
    const project = this.requireProject(params.projectId);
    return project.session.workspace.readFile(params.path);
  }

  private async writeFile(params: DaemonParams<'files.write'>): Promise<DaemonResult<'files.write'>> {
    const project = this.requireProject(params.projectId);
    const saved = await project.session.saveFile(params.path, params.content, params.expectedRevision);
    return { path: saved.path, revision: saved.revision, changed: saved.changed };
  }

  private async historyLog(params: DaemonParams<'history.log'>): Promise<DaemonResult<'history.log'>> {
    const project = this.requireProject(params.projectId);
    return { entries: await project.session.log(params.stream, params.limit) };
  }

  private async historySnapshot(params: DaemonParams<'history.snapshot'>): Promise<DaemonResult<'history.snapshot'>> {
    const project = this.requireProject(params.projectId);
    return project.session.snapshot(params.label);
  }

  private async historyDiff(params: DaemonParams<'history.diff'>): Promise<DaemonResult<'history.diff'>> {
    const project = this.requireProject(params.projectId);
    return project.session.diff(params.from, params.to, params.path);
  }

  // ------------------------------------------------------------ runtime bridge

  private async runtimeDetect(params: DaemonParams<'runtime.detect'>): Promise<RuntimeDetection> {
    const project = this.requireProject(params.projectId);
    return this.bridge.detect({
      projectId: project.projectId,
      name: project.name,
      root: project.root,
    });
  }

  private async runtimeRun(params: DaemonParams<'runtime.run'>): Promise<{ run: RuntimeRunSummary }> {
    const project = this.requireProject(params.projectId);
    const run = await this.bridge.run(
      {
        projectId: project.projectId,
        name: project.name,
        root: project.root,
      },
      params.taskId,
    );
    return { run };
  }

  private async runtimeCancel(params: DaemonParams<'runtime.cancel'>): Promise<{ run: RuntimeRunSummary }> {
    const project = this.requireProject(params.projectId);
    const run = await this.bridge.cancel(params.projectId, params.runId);
    return { run };
  }

  private runtimeRuns(projectId: string): RuntimeRunSummary[] {
    return this.bridge.listRuns(projectId);
  }

  private async runtimeOutput(params: DaemonParams<'runtime.output'>): Promise<{
    run: RuntimeRunSummary;
    chunks: RuntimeOutputChunk[];
  }> {
    return this.bridge.getOutput(params.projectId, params.runId, params.afterSeq);
  }

  /**
   * Forward an orchestration RPC to the connected AI Box backend. The daemon
   * is only a conduit; the backend owns Ollama, the scheduler and approvals.
   */
  private async orchestrationRequest(method: string, params: unknown): Promise<unknown> {
    const client = this.client;
    if (!client || !client.isOnline || client.mode !== 'backend') {
      throw new DaemonError('UNAVAILABLE', 'The AI Box backend is not connected');
    }
    return client.rawRequest(method, params);
  }

  // ------------------------------------------------------------------ admin

  renameDevice(name: string): HostStatus {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 64) throw new DaemonError('INVALID_PARAMS', 'Device name must be 1–64 characters');
    this.identityValue = this.profile.renameIdentity(this.identity, trimmed);
    this.emit({ type: 'changed', reason: 'backend' });
    return this.buildStatus();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.cancelPending();
    this.unsubscribeDiscovery?.();
    await this.stopClient();
    if (this.discoveryRef) {
      try {
        await this.provider.stop();
      } catch {
        // Discovery shutdown is best-effort.
      }
    }
    this.hostUnsubscribe?.();
    this.host.closeAll();
    if (this.bridgeUnsubscribe) {
      this.bridgeUnsubscribe();
      this.bridgeUnsubscribe = undefined;
    }
    await this.bridge.shutdown().catch(() => undefined);
    this.updates?.dispose();
    this.listeners.clear();
  }
}
