import { z } from 'zod';
import type {
  Actor,
  Approval,
  ClarificationResponse,
  CoderClarifyParams,
  CoderClarifyResult,
  CoderImplementParams,
  CoderImplementResult,
  CoderPlanParams,
  CoderPlanResult,
  CoderRepairParams,
  CoderRepairResult,
  CoderRunParams,
  CoderRunResult,
  CoderVerifyParams,
  CoderVerifyResult,
  DiffResult,
  DiscoveredBackend,
  FileContent,
  FileEntry,
  HelperAskParams,
  HelperAskResult,
  HelperConversation,
  HelperConversationCreateParams,
  HelperConversationDeleteParams,
  HelperConversationGetParams,
  HelperConversationListParams,
  HelperConversationMessage,
  HelperNavigateParams,
  HelperNavigateResult,
  HelperSearchParams,
  HelperSearchResult,
  HelperSettings,
  HistoryEntry,
  HistoryStream,
  ModelInfo,
  SnapshotInfo,
  Task,
  TaskStatus,
  TrustedDeviceInfo,
  UpdateStatus,
} from '@agentic-ide/contracts';
import type {
  RuntimeDetection,
  RuntimeOutputChunk,
  RuntimeRunSummary,
} from './runtime-bridge';

export interface TrustedBackendSummary {
  backendId: string;
  name: string;
  fingerprint: string;
  host: string;
  port: number;
  pairedAt: string;
}

export interface PairingSummary {
  pairingId: string;
  expiresAt: string;
  backend: { id: string; name: string; fingerprint: string };
  /** Where the user finds the 8-digit code: on the AI Box label or in a trusted IDE. */
  source: 'setup-code' | 'pairing-window';
}

export interface PairingStatus extends PairingSummary {
  backendId: string;
}

export interface DesktopProjectInfo {
  projectId: string;
  name: string;
  root: string;
}

export interface HostStatus {
  /** Version of the host daemon build currently running (not the staged update version). */
  hostVersion: string;
  device: { id: string; name: string; fingerprint: string };
  connection: {
    state: 'offline' | 'connecting' | 'online';
    lastError?: string;
    activeBackendId: string | null;
    /** Present while online: the box is still in setup or running the installed backend. */
    mode: 'bootstrap' | 'backend' | null;
  };
  backends: {
    trusted: TrustedBackendSummary[];
    discovered: DiscoveredBackend[];
    pendingPairing?: PairingStatus;
  };
  projects: DesktopProjectInfo[];
}

export type DaemonNotification =
  | {
      type: 'changed';
      reason: 'connection' | 'discovery' | 'pairing' | 'projects' | 'backend' | 'files';
      projectId?: string;
      path?: string;
    }
  | {
      type: 'install';
      backendId: string;
      state: 'uploading' | 'verifying' | 'complete' | 'error';
      bytesSent: number;
      totalBytes: number;
      message?: string;
    }
  | {
      type: 'runtime';
      projectId: string;
      run: RuntimeRunSummary;
      /** Output chunks not included in earlier notifications; may be empty for state changes. */
      chunks: RuntimeOutputChunk[];
    }
  | {
      type: 'update';
      status: UpdateStatus;
    };

/**
 * Local desktop-process API. Electron's main process and the Host daemon speak
 * this contract over an authenticated per-user local socket; the renderer only
 * reaches it through the preload bridge.
 */
export interface DaemonMethods {
  'host.status': { params: Record<string, never>; result: HostStatus };
  'host.shutdown': { params: Record<string, never>; result: { ok: true } };
  'discovery.refresh': { params: Record<string, never>; result: HostStatus };
  'pairing.begin': { params: { backendId: string } | { host: string; port: number }; result: PairingSummary };
  'pairing.confirm': {
    params: { pairingId: string; code: string };
    result: { trusted: TrustedBackendSummary; mode: 'bootstrap' | 'backend'; status: HostStatus };
  };
  'pairing.cancel': { params: { pairingId: string }; result: { cancelled: boolean; status: HostStatus } };
  'backends.select': { params: { backendId: string }; result: HostStatus };
  'backends.forget': { params: { backendId: string }; result: HostStatus };
  'backends.devices': {
    params: { backendId?: string };
    result: { devices: TrustedDeviceInfo[]; mode: 'bootstrap' | 'backend' };
  };
  'backends.openPairingWindow': {
    params: Record<string, never>;
    result: { code: string; expiresAt: string };
  };
  'backends.revokeDevice': {
    params: { deviceId: string };
    result: { revoked: boolean; devices: TrustedDeviceInfo[] };
  };
  'bootstrap.install': {
    params: { backendId?: string; version: string; artifactPath: string };
    result: { installed: true; version: string };
  };
  'projects.open': { params: { root: string; name?: string }; result: DesktopProjectInfo };
  'projects.close': { params: { projectId: string }; result: { closed: boolean; status: HostStatus } };
  'projects.list': { params: Record<string, never>; result: { projects: DesktopProjectInfo[] } };
  'files.list': { params: { projectId: string; path: string }; result: { entries: FileEntry[] } };
  'files.read': { params: { projectId: string; path: string }; result: FileContent };
  'files.write': {
    params: { projectId: string; path: string; content: string; expectedRevision: string | null };
    result: { path: string; revision: string; changed: boolean };
  };
  'workspace.writeFile': {
    params: { projectId: string; path: string; content: string; expectedRevision: string | null; actor: Actor; operationId?: string };
    result: { path: string; revision: string; changed: boolean };
  };
  'history.log': {
    params: { projectId: string; stream: HistoryStream; limit: number };
    result: { entries: HistoryEntry[] };
  };
  'history.snapshot': {
    params: { projectId: string; label: string };
    result: SnapshotInfo;
  };
  'history.diff': {
    params: { projectId: string; from: string; to: string; path?: string };
    result: DiffResult;
  };
  'runtime.detect': { params: { projectId: string }; result: RuntimeDetection };
  'runtime.run': {
    params: { projectId: string; taskId: string };
    result: { run: RuntimeRunSummary };
  };
  'runtime.cancel': {
    params: { projectId: string; runId: string };
    result: { run: RuntimeRunSummary };
  };
  'runtime.runs': {
    params: { projectId: string };
    result: { runs: RuntimeRunSummary[] };
  };
  'runtime.output': {
    params: { projectId: string; runId: string; afterSeq?: number };
    result: { run: RuntimeRunSummary; chunks: RuntimeOutputChunk[] };
  };
  'orchestration.tasks.create': {
    params: { projectId: string; kind: 'coder' | 'helper'; label: string; description: string };
    result: { task: Task };
  };
  'orchestration.tasks.list': {
    params: { projectId: string };
    result: { tasks: Task[] };
  };
  'orchestration.tasks.get': {
    params: { taskId: string };
    result: { task: Task | null };
  };
  'orchestration.tasks.cancel': {
    params: { taskId: string };
    result: { cancelled: boolean };
  };
  'orchestration.tasks.approve': {
    params: { approvalId: string };
    result: { approved: boolean };
  };
  'orchestration.tasks.reject': {
    params: { approvalId: string };
    result: { rejected: boolean };
  };
  'orchestration.tasks.approvals': {
    params: { projectId: string };
    result: { approvals: Approval[] };
  };
  'orchestration.coder.run': {
    params: { projectId: string; taskId: string; goal: string; model?: string };
    result: CoderRunResult;
  };
  'orchestration.coder.clarify': {
    params: CoderClarifyParams;
    result: CoderClarifyResult;
  };
  'orchestration.coder.respondToClarification': {
    params: ClarificationResponse;
    result: { accepted: boolean };
  };
  'orchestration.coder.plan': {
    params: CoderPlanParams;
    result: CoderPlanResult;
  };
  'orchestration.coder.implement': {
    params: CoderImplementParams;
    result: CoderImplementResult;
  };
  'orchestration.coder.verify': {
    params: CoderVerifyParams;
    result: CoderVerifyResult;
  };
  'orchestration.coder.repair': {
    params: CoderRepairParams;
    result: CoderRepairResult;
  };
  'orchestration.helper.ask': {
    params: HelperAskParams;
    result: HelperAskResult;
  };
  'orchestration.helper.conversations.create': {
    params: HelperConversationCreateParams;
    result: { conversation: HelperConversation };
  };
  'orchestration.helper.conversations.list': {
    params: HelperConversationListParams;
    result: { conversations: HelperConversation[] };
  };
  'orchestration.helper.conversations.get': {
    params: HelperConversationGetParams;
    result: { conversation: HelperConversation; messages: HelperConversationMessage[] };
  };
  'orchestration.helper.conversations.delete': {
    params: HelperConversationDeleteParams;
    result: { deleted: boolean };
  };
  'orchestration.helper.search': {
    params: HelperSearchParams;
    result: { results: HelperSearchResult[] };
  };
  'orchestration.helper.navigate': {
    params: HelperNavigateParams;
    result: HelperNavigateResult;
  };
  'orchestration.helper.settings.get': {
    params: Record<string, never>;
    result: HelperSettings;
  };
  'orchestration.helper.settings.set': {
    params: Partial<HelperSettings>;
    result: HelperSettings;
  };
  'orchestration.ollama.list': {
    params: Record<string, never>;
    result: { models: ModelInfo[] };
  };
  'orchestration.intelligence.index': {
    params: { projectId: string };
    result: { indexed: number };
  };
  'orchestration.intelligence.query': {
    params: { projectId: string; query: string; limit?: number };
    result: { symbols: Array<{ id: string; path: string; line: number; name: string; kind: string; signature: string | null }> };
  };
  'updates.status': { params: Record<string, never>; result: UpdateStatus };
  'updates.check': { params: Record<string, never>; result: UpdateStatus };
  'updates.install': { params: { version?: string }; result: UpdateStatus };
  'updates.cancel': { params: Record<string, never>; result: UpdateStatus };
  'updates.dismiss': { params: { version?: string }; result: UpdateStatus };
  'updates.beginRestart': { params: { version?: string }; result: UpdateStatus };
  'updates.confirmStartup': { params: { version: string }; result: UpdateStatus };
  'updates.reportStartupFailure': { params: { reason?: string }; result: UpdateStatus };
}

export type DaemonMethod = keyof DaemonMethods;
export type DaemonParams<M extends DaemonMethod> = DaemonMethods[M]['params'];
export type DaemonResult<M extends DaemonMethod> = DaemonMethods[M]['result'];

export const daemonParamsSchemas = {
  'host.status': z.object({}).strict(),
  'host.shutdown': z.object({}).strict(),
  'discovery.refresh': z.object({}).strict(),
  'pairing.begin': z.union([
    z.object({ backendId: z.string().min(1).max(128) }).strict(),
    z
      .object({
        host: z.string().min(1).max(255).regex(/^[a-zA-Z0-9.:_-]+$/, 'Enter a hostname or LAN IP address'),
        port: z.number().int().min(1).max(65535),
      })
      .strict(),
  ]),
  'pairing.confirm': z
    .object({
      pairingId: z.string().min(1).max(128),
      code: z.string().regex(/^\d{8}$/, 'Enter the 8-digit pairing code'),
    })
    .strict(),
  'pairing.cancel': z.object({ pairingId: z.string().min(1).max(128) }).strict(),
  'backends.select': z.object({ backendId: z.string().min(1).max(128) }).strict(),
  'backends.forget': z.object({ backendId: z.string().min(1).max(128) }).strict(),
  'backends.devices': z
    .object({ backendId: z.string().min(1).max(128).optional() })
    .strict(),
  'backends.openPairingWindow': z.object({}).strict(),
  'backends.revokeDevice': z.object({ deviceId: z.string().min(8).max(128) }).strict(),
  'bootstrap.install': z
    .object({
      backendId: z.string().min(1).max(128).optional(),
      version: z.string().min(1).max(64).regex(/^[0-9A-Za-z._-]+$/),
      artifactPath: z.string().min(1).max(4096),
    })
    .strict(),
  'projects.open': z
    .object({
      root: z.string().min(1).max(4096),
      name: z.string().min(1).max(128).optional(),
    })
    .strict(),
  'projects.close': z.object({ projectId: z.string().min(1).max(128) }).strict(),
  'projects.list': z.object({}).strict(),
  'files.list': z.object({ projectId: z.string().min(1).max(128), path: z.string().max(4096) }).strict(),
  'files.read': z.object({ projectId: z.string().min(1).max(128), path: z.string().min(1).max(4096) }).strict(),
  'files.write': z
    .object({
      projectId: z.string().min(1).max(128),
      path: z.string().min(1).max(4096),
      content: z.string().max(16 * 1024 * 1024),
      expectedRevision: z.string().min(1).max(128).nullable(),
    })
    .strict(),
  'history.log': z
    .object({
      projectId: z.string().min(1).max(128),
      stream: z.enum(['history', 'snapshots']),
      limit: z.number().int().min(1).max(500),
    })
    .strict(),
  'history.snapshot': z
    .object({
      projectId: z.string().min(1).max(128),
      label: z.string().min(1).max(200),
    })
    .strict(),
  'history.diff': z
    .object({
      projectId: z.string().min(1).max(128),
      from: z.string().min(1).max(128),
      to: z.string().min(1).max(128),
      path: z.string().min(1).max(4096).optional(),
    })
    .strict(),
  'runtime.detect': z.object({ projectId: z.string().min(1).max(128) }).strict(),
  'runtime.run': z
    .object({
      projectId: z.string().min(1).max(128),
      taskId: z.string().min(1).max(200).regex(/^script:[A-Za-z0-9:_.@-]+$/),
    })
    .strict(),
  'runtime.cancel': z
    .object({
      projectId: z.string().min(1).max(128),
      runId: z.string().min(1).max(128),
    })
    .strict(),
  'runtime.runs': z.object({ projectId: z.string().min(1).max(128) }).strict(),
  'runtime.output': z
    .object({
      projectId: z.string().min(1).max(128),
      runId: z.string().min(1).max(128),
      afterSeq: z.number().int().min(0).optional(),
    })
    .strict(),
  'orchestration.tasks.create': z
    .object({
      projectId: z.string().min(1).max(128),
      kind: z.enum(['coder', 'helper']),
      label: z.string().min(1).max(200),
      description: z.string().min(1).max(2000),
    })
    .strict(),
  'orchestration.tasks.list': z.object({ projectId: z.string().min(1).max(128) }).strict(),
  'orchestration.tasks.get': z.object({ taskId: z.string().min(1).max(128) }).strict(),
  'orchestration.tasks.cancel': z.object({ taskId: z.string().min(1).max(128) }).strict(),
  'orchestration.tasks.approve': z.object({ approvalId: z.string().min(1).max(128) }).strict(),
  'orchestration.tasks.reject': z.object({ approvalId: z.string().min(1).max(128) }).strict(),
  'orchestration.tasks.approvals': z
    .object({ projectId: z.string().min(1).max(128) })
    .strict(),
  'orchestration.coder.run': z
    .object({
      projectId: z.string().min(1).max(128),
      taskId: z.string().min(1).max(128),
      goal: z.string().min(1).max(4000),
      rootPath: z.string().min(1).max(4096),
      model: z.string().min(1).max(200).optional(),
    })
    .strict(),
  'orchestration.coder.clarify': z
    .object({
      projectId: z.string().min(1).max(128),
      taskId: z.string().min(1).max(128),
      goal: z.string().min(1).max(4000),
      rootPath: z.string().min(1).max(4096),
    })
    .strict(),
  'orchestration.coder.respondToClarification': z
    .object({
      projectId: z.string().min(1).max(128),
      taskId: z.string().min(1).max(128),
      answers: z.array(
        z.object({
          questionId: z.string().min(1).max(128),
          answer: z.union([z.string(), z.array(z.string())]),
        }),
      ),
    })
    .strict(),
  'orchestration.coder.plan': z
    .object({
      projectId: z.string().min(1).max(128),
      taskId: z.string().min(1).max(128),
      rootPath: z.string().min(1).max(4096),
    })
    .strict(),
  'orchestration.coder.implement': z
    .object({
      projectId: z.string().min(1).max(128),
      taskId: z.string().min(1).max(128),
      planId: z.string().min(1).max(128),
      rootPath: z.string().min(1).max(4096),
    })
    .strict(),
  'orchestration.coder.verify': z
    .object({
      projectId: z.string().min(1).max(128),
      taskId: z.string().min(1).max(128),
      checks: z.array(z.enum(['typecheck', 'lint', 'test', 'build'])).min(1).max(10),
      rootPath: z.string().min(1).max(4096),
    })
    .strict(),
  'orchestration.coder.repair': z
    .object({
      projectId: z.string().min(1).max(128),
      taskId: z.string().min(1).max(128),
      maxAttempts: z.number().int().min(1).max(10),
      rootPath: z.string().min(1).max(4096),
    })
    .strict(),
  'orchestration.helper.ask': z
    .object({
      projectId: z.string().min(1).max(128),
      taskId: z.string().min(1).max(128).nullable(),
      conversationId: z.string().min(1).max(128).nullable(),
      rootPath: z.string().min(1).max(4096),
      question: z.string().min(1).max(4000),
      history: z.array(
        z.object({ role: z.enum(['user', 'assistant', 'system']), content: z.string() }),
      ),
      model: z.string().min(1).max(200).optional(),
    })
    .strict(),
  'orchestration.helper.conversations.create': z
    .object({
      projectId: z.string().min(1).max(128).nullable(),
      title: z.string().min(1).max(200),
    })
    .strict(),
  'orchestration.helper.conversations.list': z
    .object({
      projectId: z.string().min(1).max(128).nullable(),
    })
    .strict(),
  'orchestration.helper.conversations.get': z
    .object({
      conversationId: z.string().min(1).max(128),
    })
    .strict(),
  'orchestration.helper.conversations.delete': z
    .object({
      conversationId: z.string().min(1).max(128),
    })
    .strict(),
  'orchestration.helper.search': z
    .object({
      projectId: z.string().min(1).max(128).nullable(),
      query: z.string().min(1).max(1000),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  'orchestration.helper.navigate': z
    .object({
      target: z.discriminatedUnion('type', [
        z.object({ type: z.literal('file'), path: z.string().min(1).max(4096) }),
        z.object({
          type: z.literal('panel'),
          panel: z.enum(['explorer', 'history', 'runtime', 'ai']),
        }),
        z.object({ type: z.literal('setting'), setting: z.string().min(1).max(200) }),
        z.object({ type: z.literal('command'), command: z.string().min(1).max(200) }),
      ]),
    })
    .strict(),
  'orchestration.helper.settings.get': z.object({}).strict(),
  'orchestration.helper.settings.set': z
    .object({
      askBeforeModify: z.boolean().optional(),
    })
    .strict(),
  'orchestration.ollama.list': z.object({}).strict(),
  'orchestration.intelligence.index': z
    .object({ projectId: z.string().min(1).max(128) })
    .strict(),
  'orchestration.intelligence.query': z
    .object({
      projectId: z.string().min(1).max(128),
      query: z.string().min(1).max(1000),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  'updates.status': z.object({}).strict(),
  'updates.check': z.object({}).strict(),
  'updates.install': z.object({ version: z.string().min(1).max(64).optional() }).strict(),
  'updates.cancel': z.object({}).strict(),
  'updates.dismiss': z.object({ version: z.string().min(1).max(64).optional() }).strict(),
  'updates.beginRestart': z.object({ version: z.string().min(1).max(64).optional() }).strict(),
  'updates.confirmStartup': z.object({ version: z.string().min(1).max(64) }).strict(),
  'updates.reportStartupFailure': z.object({ reason: z.string().min(1).max(2000).optional() }).strict(),
} as const;

export class DaemonError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DaemonError';
  }
}

// Local socket framing: newline-delimited JSON.

export const daemonRequestSchema = z
  .object({
    id: z.string().min(1).max(128),
    method: z.string().min(1).max(128),
    params: z.unknown().optional(),
  })
  .strict();

export type DaemonRequest = z.infer<typeof daemonRequestSchema>;

export type DaemonResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: { code: string; message: string } };

export type DaemonNotificationMessage = { type: 'notification'; notification: DaemonNotification };
export type DaemonAuthMessage = { type: 'auth'; token: string };
export type DaemonServerMessage = DaemonResponse | DaemonNotificationMessage;
