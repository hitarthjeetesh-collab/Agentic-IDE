import { z } from 'zod';
import type {
  SignedReleaseManifest,
  SystemHealthResult,
  UpdateManifestParams,
  UpdatePackageChunkParams,
  UpdatePackageChunkResult,
} from './update';

/**
 * Increment this only for breaking wire changes. Additive changes are expressed
 * through capability flags negotiated during `system.hello`.
 */
export const PROTOCOL_VERSION = 1 as const;

export const rpcErrorSchema = z
  .object({
    code: z.string().min(1),
    message: z.string(),
    retryable: z.boolean().default(false),
    data: z.unknown().optional(),
  })
  .strict();

export type RpcError = z.infer<typeof rpcErrorSchema>;

export const requestEnvelopeSchema = z
  .object({
    v: z.literal(PROTOCOL_VERSION),
    kind: z.literal('request'),
    id: z.string().min(1).max(128),
    method: z.string().min(1).max(128),
    params: z.unknown().optional(),
  })
  .strict();

export const responseEnvelopeSchema = z
  .object({
    v: z.literal(PROTOCOL_VERSION),
    kind: z.literal('response'),
    id: z.string().min(1).max(128),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: rpcErrorSchema.optional(),
  })
  .strict()
  .refine((value) => value.ok !== (value.error !== undefined), {
    message: 'A failed response must contain an error and a successful response must not',
  });

export const notificationEnvelopeSchema = z
  .object({
    v: z.literal(PROTOCOL_VERSION),
    kind: z.literal('notification'),
    method: z.string().min(1).max(128),
    params: z.unknown().optional(),
  })
  .strict();

export const envelopeSchema = z.discriminatedUnion('kind', [
  requestEnvelopeSchema,
  responseEnvelopeSchema,
  notificationEnvelopeSchema,
]);

export type RequestEnvelope = z.infer<typeof requestEnvelopeSchema>;
export type ResponseEnvelope = z.infer<typeof responseEnvelopeSchema>;
export type NotificationEnvelope = z.infer<typeof notificationEnvelopeSchema>;
export type Envelope = z.infer<typeof envelopeSchema>;

export const errorCodes = {
  invalidRequest: 'INVALID_REQUEST',
  methodNotFound: 'METHOD_NOT_FOUND',
  invalidParams: 'INVALID_PARAMS',
  unauthorized: 'UNAUTHORIZED',
  forbidden: 'FORBIDDEN',
  notFound: 'NOT_FOUND',
  conflict: 'CONFLICT',
  unavailable: 'UNAVAILABLE',
  internal: 'INTERNAL',
} as const;

/** Typed method catalogue shared by the backend, workspace host and UI gateway. */
export interface RpcMethods {
  'system.hello': {
    params: HelloParams;
    result: HelloResult;
  };
  /** Lightweight readiness probe used by the Desktop updater health check. */
  'system.health': {
    params: Record<string, never>;
    result: SystemHealthResult;
  };
  /** Release feed served by the AI Box to connected desktops. */
  'updates.manifest': {
    params: UpdateManifestParams;
    result: { manifest: SignedReleaseManifest | null };
  };
  /** Chunked package download for the release described by updates.manifest. */
  'updates.packageChunk': {
    params: UpdatePackageChunkParams;
    result: UpdatePackageChunkResult;
  };
  'projects.register': {
    params: RegisterProjectParams;
    result: ProjectSummary;
  };
  'projects.list': {
    params: Record<string, never>;
    result: { projects: ProjectSummary[] };
  };
  'events.subscribe': {
    params: { afterSeq: number };
    result: { events: SequencedEvent[]; latestSeq: number };
  };
  'workspace.listFiles': {
    params: { projectId: string; path: string };
    result: { entries: FileEntry[] };
  };
  'workspace.readFile': {
    params: { projectId: string; path: string };
    result: FileContent;
  };
  'workspace.writeFile': {
    params: WriteFileParams;
    result: WriteFileResult;
  };
  'history.log': {
    params: { projectId: string; stream: HistoryStream; limit: number };
    result: { entries: HistoryEntry[] };
  };
  'history.snapshot': {
    params: { projectId: string; label: string; taskId?: string };
    result: SnapshotInfo;
  };
  'history.diff': {
    params: { projectId: string; from: string; to: string; path?: string };
    result: DiffResult;
  };
  /** Host-only: reports a completed local file mutation to the backend event log. */
  'workspace.changed': {
    params: { projectId: string; change: WorkspaceChangeReport };
    result: { seq: number };
  };
  /** Desktop-admin: opens a short-lived window for pairing another desktop. */
  'admin.openPairingWindow': {
    params: Record<string, never>;
    result: { code: string; expiresAt: string };
  };
  'admin.listDevices': {
    params: Record<string, never>;
    result: { devices: TrustedDeviceInfo[] };
  };
  'admin.revokeDevice': {
    params: { deviceId: string };
    result: { revoked: boolean; devices: TrustedDeviceInfo[] };
  };
  /** Temporary provisioning service exposed by the unconfigured-AI-Box bootstrap. */
  'bootstrap.status': {
    params: Record<string, never>;
    result: BootstrapStatus;
  };
  'bootstrap.openPairingWindow': {
    params: Record<string, never>;
    result: { code: string; expiresAt: string };
  };
  'bootstrap.revokeDevice': {
    params: { deviceId: string };
    result: { revoked: boolean; devices: TrustedDeviceInfo[] };
  };
  'bootstrap.installBegin': {
    params: { version: string; sha256: string; size: number; filename: string };
    result: { uploadId: string; chunkSize: number };
  };
  'bootstrap.installChunk': {
    params: { uploadId: string; offset: number; data: string };
    result: { received: number };
  };
  'bootstrap.installFinish': {
    params: { uploadId: string };
    result: { accepted: true; version: string };
  };
  'bootstrap.installAbort': {
    params: { uploadId: string };
    result: { aborted: true };
  };
}

export interface TrustedDeviceInfo {
  deviceId: string;
  name: string;
  pairedAt: string;
  /** True for the desktop making the request. */
  current: boolean;
}

export interface BootstrapStatus {
  mode: 'bootstrap';
  deviceId: string;
  name: string;
  /** True once a backend bundle has been installed (for example while it is restarting). */
  installed: boolean;
  version: string | null;
  devices: TrustedDeviceInfo[];
  pairingWindowOpen: boolean;
}

export interface WorkspaceChangeReport {
  path: string;
  revision: string;
  actor: Actor;
  operationId: string;
  kind: 'modified' | 'created' | 'deleted';
}

export interface HelloParams {
  protocolVersions: number[];
  client: {
    id: string;
    name: string;
    kind: 'workspace-host' | 'ui';
    version: string;
  };
  capabilities: string[];
  /** Last backend event sequence successfully applied by this client. */
  lastEventSeq?: number;
}

export interface HelloResult {
  protocolVersion: number;
  sessionId: string;
  server: { name: string; version: string };
  capabilities: string[];
  resumed: boolean;
}

export interface RegisterProjectParams {
  hostProjectId: string;
  name: string;
  rootPath: string;
  hostDeviceId: string;
}

export interface ProjectSummary {
  id: string;
  hostProjectId: string;
  hostDeviceId: string;
  name: string;
  rootPath: string;
  createdAt: string;
}

export type Actor = 'user' | 'coder' | 'helper' | 'system' | 'scanner';

export interface FileEntry {
  path: string;
  name: string;
  kind: 'file' | 'directory';
}

export interface FileContent {
  path: string;
  content: string;
  revision: string;
  size: number;
}

export interface WriteFileParams {
  projectId: string;
  path: string;
  content: string;
  expectedRevision: string | null;
  actor: Actor;
  operationId?: string;
}

export interface WriteFileResult {
  path: string;
  revision: string;
  changed: boolean;
  operationId: string;
}

export type HistoryStream = 'history' | 'snapshots';

export interface HistoryEntry {
  id: string;
  parent: string | null;
  tree: string;
  message: string;
  actor: Actor | 'git';
  timestamp: string;
  kind: 'manual-save' | 'ai-change' | 'snapshot' | 'baseline' | 'candidate';
  files: string[];
}

export interface SnapshotInfo {
  id: string;
  tree: string;
  parent: string | null;
  label: string;
  createdAt: string;
}

export interface DiffFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  patch: string;
}

export interface DiffResult {
  from: string;
  to: string;
  files: DiffFile[];
}

/** Typed server-to-client event catalogue. */
export interface EventPayloads {
  'workspace.filesChanged': {
    projectId: string;
    changes: Array<{
      path: string;
      revision: string;
      actor: Actor;
      operationId: string;
      kind: 'modified' | 'created' | 'deleted';
    }>;
  };
  'project.registered': {
    project: ProjectSummary;
  };
  'host.connected': {
    hostDeviceId: string;
    name: string;
  };
  'host.disconnected': {
    hostDeviceId: string;
  };
  'admin.pairingWindowOpened': {
    hostDeviceId: string;
    expiresAt: string;
  };
}

export type EventType = keyof EventPayloads;

export interface SequencedEvent {
  seq: number;
  type: EventType;
  payload: unknown;
  createdAt: string;
}

export const helloParamsSchema = z
  .object({
    protocolVersions: z.array(z.number().int().positive()).min(1),
    client: z
      .object({
        id: z.string().min(1).max(128),
        name: z.string().min(1).max(128),
        kind: z.enum(['workspace-host', 'ui']),
        version: z.string().min(1).max(64),
      })
      .strict(),
    capabilities: z.array(z.string().min(1)).max(128),
    lastEventSeq: z.number().int().nonnegative().optional(),
  })
  .strict();

export const registerProjectParamsSchema = z
  .object({
    hostProjectId: z.string().min(1).max(128),
    name: z.string().min(1).max(256),
    rootPath: z.string().min(1).max(4096),
    hostDeviceId: z.string().min(1).max(128),
  })
  .strict();

export const eventsSubscribeParamsSchema = z.object({ afterSeq: z.number().int().nonnegative() }).strict();

export const sequencedEventSchema = z
  .object({
    seq: z.number().int().positive(),
    type: z.enum([
      'workspace.filesChanged',
      'project.registered',
      'host.connected',
      'host.disconnected',
      'admin.pairingWindowOpened',
    ]),
    payload: z.unknown(),
    createdAt: z.string(),
  })
  .strict();

const projectIdSchema = z.string().min(1).max(128);

export const listFilesParamsSchema = z
  .object({ projectId: projectIdSchema, path: z.string().max(4096) })
  .strict();

export const readFileParamsSchema = z
  .object({ projectId: projectIdSchema, path: z.string().min(1).max(4096) })
  .strict();

export const actorSchema = z.enum(['user', 'coder', 'helper', 'system', 'scanner']);

export const writeFileParamsSchema = z
  .object({
    projectId: projectIdSchema,
    path: z.string().min(1).max(4096),
    content: z.string(),
    expectedRevision: z.string().min(1).max(128).nullable(),
    actor: actorSchema,
    operationId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const historyLogParamsSchema = z
  .object({
    projectId: projectIdSchema,
    stream: z.enum(['history', 'snapshots']),
    limit: z.number().int().min(1).max(200),
  })
  .strict();

export const snapshotParamsSchema = z
  .object({
    projectId: projectIdSchema,
    label: z.string().min(1).max(200),
    taskId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const diffParamsSchema = z
  .object({
    projectId: projectIdSchema,
    from: z.string().min(1).max(128),
    to: z.string().min(1).max(128),
    path: z.string().min(1).max(4096).optional(),
  })
  .strict();

export const workspaceChangedParamsSchema = z
  .object({
    projectId: projectIdSchema,
    change: z
      .object({
        path: z.string().min(1).max(4096),
        revision: z.string().min(1).max(128),
        actor: actorSchema,
        operationId: z.string().min(1).max(128),
        kind: z.enum(['modified', 'created', 'deleted']),
      })
      .strict(),
  })
  .strict();

export const openPairingWindowParamsSchema = z.object({}).strict();

export const revokeDeviceParamsSchema = z.object({ deviceId: z.string().min(8).max(128) }).strict();

export const bootstrapInstallBeginParamsSchema = z
  .object({
    version: z.string().min(1).max(64).regex(/^[0-9A-Za-z._-]+$/),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    size: z.number().int().min(1).max(512 * 1024 * 1024),
    filename: z.string().min(1).max(200),
  })
  .strict();

export const bootstrapInstallChunkParamsSchema = z
  .object({
    uploadId: z.string().min(1).max(128),
    offset: z.number().int().nonnegative(),
    data: z.string().min(1).max(4 * 1024 * 1024),
  })
  .strict();

export const bootstrapInstallIdParamsSchema = z.object({ uploadId: z.string().min(1).max(128) }).strict();
