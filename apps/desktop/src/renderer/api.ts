import type { DiscoveredBackend, UpdateAvailableInfo } from '@agentic-ide/contracts';
import type {
  DaemonMethod,
  DaemonNotification,
  DaemonParams,
  DaemonResult,
  HostStatus,
} from '@agentic-ide/workspace-host';

export type {
  Approval,
  ApprovalStatus,
  BootstrapStatus,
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
  DiffFile,
  DiscoveredBackend,
  FileContent,
  FileEntry,
  HelperAskParams,
  HelperAskResult,
  HistoryEntry,
  ImplementationPlan,
  ModelInfo,
  PlanStep,
  SnapshotInfo,
  Task,
  TaskKind,
  TaskStatus,
  TrustedDeviceInfo,
} from '@agentic-ide/contracts';

export type {
  DaemonMethod,
  DaemonNotification,
  DaemonParams,
  DaemonResult,
  DesktopProjectInfo,
  HostStatus,
  PairingStatus,
  PairingSummary,
  TrustedBackendSummary,
} from '@agentic-ide/workspace-host';

export type {
  UpdateAvailableInfo,
  UpdateFailureInfo,
  UpdateHistoryEntry,
  UpdateProgress,
  UpdateReadyInfo,
  UpdateStatus,
} from '@agentic-ide/contracts';

interface IpcResponse {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

interface AgenticBridge {
  rawRequest(method: string, params: unknown): Promise<IpcResponse>;
  onNotification(listener: (notification: DaemonNotification) => void): () => void;
  openDirectory(): Promise<string | null>;
  openFile(): Promise<string | null>;
  copyText(text: string): Promise<void>;
  restartForUpdate(version?: string): Promise<{ ok: boolean; error?: string; code?: string }>;
  rendererReady(): void;
  appInfo(): Promise<{
    platform: string;
    version: string;
    profileRoot: string;
    hostLogPath: string;
    bundledBackend: { path: string; version: string } | null;
  }>;
}

declare global {
  interface Window {
    agentic: AgenticBridge;
  }
}

export class HostError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HostError';
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Unexpected error';
}

export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'INTERNAL';
}

/**
 * Renderer-side façade over the preload bridge. Errors carry their host error
 * code because Electron's context bridge strips custom properties from Error
 * instances; the envelope crosses the bridge and is converted here.
 */
export const api = {
  async request<M extends DaemonMethod>(method: M, params: DaemonParams<M>): Promise<DaemonResult<M>> {
    const response = await window.agentic.rawRequest(method, params);
    if (response.ok) return response.result as DaemonResult<M>;
    throw new HostError(response.error?.code ?? 'INTERNAL', response.error?.message ?? 'Host request failed');
  },
  onNotification(listener: (notification: DaemonNotification) => void): () => void {
    return window.agentic.onNotification(listener);
  },
  openDirectory(): Promise<string | null> {
    return window.agentic.openDirectory();
  },
  openFile(): Promise<string | null> {
    return window.agentic.openFile();
  },
  copyText(text: string): Promise<void> {
    return window.agentic.copyText(text);
  },
  appInfo() {
    return window.agentic.appInfo();
  },
  restartForUpdate(version?: string) {
    return window.agentic.restartForUpdate(version);
  },
  rendererReady(): void {
    window.agentic.rendererReady();
  },
};

export interface DiscoveredInfo {
  mode: 'bootstrap' | 'backend';
  host: string;
  port: number;
  fingerprint: string;
}

export function parseDiscovered(backend: DiscoveredBackend): DiscoveredInfo | null {
  try {
    const payload = JSON.parse(backend.endpoint) as {
      host?: unknown;
      port?: unknown;
      fingerprint?: unknown;
      mode?: unknown;
    };
    if (
      typeof payload.host !== 'string' ||
      typeof payload.port !== 'number' ||
      typeof payload.fingerprint !== 'string'
    ) {
      return null;
    }
    return {
      mode: payload.mode === 'bootstrap' ? 'bootstrap' : 'backend',
      host: payload.host,
      port: payload.port,
      fingerprint: payload.fingerprint,
    };
  } catch {
    return null;
  }
}

export async function fetchStatus(): Promise<HostStatus> {
  return api.request('host.status', {});
}
