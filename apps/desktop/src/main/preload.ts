import { contextBridge, ipcRenderer } from 'electron';

interface IpcResponse {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

const api = {
  rawRequest(method: string, params: unknown): Promise<IpcResponse> {
    return ipcRenderer.invoke('host:request', method, params) as Promise<IpcResponse>;
  },
  onNotification(listener: (notification: unknown) => void): () => void {
    const wrapped = (_event: unknown, notification: unknown) => listener(notification);
    ipcRenderer.on('host:notification', wrapped);
    return () => ipcRenderer.removeListener('host:notification', wrapped);
  },
  openDirectory(): Promise<string | null> {
    return ipcRenderer.invoke('dialog:openDirectory') as Promise<string | null>;
  },
  openFile(): Promise<string | null> {
    return ipcRenderer.invoke('dialog:openFile') as Promise<string | null>;
  },
  copyText(text: string): Promise<void> {
    return ipcRenderer.invoke('clipboard:write', text) as Promise<void>;
  },
  restartForUpdate(version?: string): Promise<{ ok: boolean; error?: string; code?: string }> {
    return ipcRenderer.invoke('update:restart', version) as Promise<{ ok: boolean; error?: string; code?: string }>;
  },
  rendererReady(): void {
    ipcRenderer.send('app:rendererReady');
  },
  appInfo(): Promise<{
    platform: string;
    version: string;
    profileRoot: string;
    hostLogPath: string;
    bundledBackend: { path: string; version: string } | null;
  }> {
    return ipcRenderer.invoke('app:info') as Promise<{
      platform: string;
      version: string;
      profileRoot: string;
      hostLogPath: string;
      bundledBackend: { path: string; version: string } | null;
    }>;
  },
};

contextBridge.exposeInMainWorld('agentic', api);
