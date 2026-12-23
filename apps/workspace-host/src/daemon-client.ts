import { randomUUID } from 'node:crypto';
import net from 'node:net';
import {
  DaemonError,
  daemonRequestSchema,
  type DaemonMethod,
  type DaemonNotification,
  type DaemonParams,
  type DaemonResult,
} from './daemon-protocol';
import { readDaemonInfo, type DaemonInfo } from './daemon-server';

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface Connection {
  socket: net.Socket;
  buffer: string;
}

/**
 * Client used by the Electron main process to talk to the background Host
 * daemon. Reconnects lazily if the daemon was restarted; requests are typed by
 * the shared DaemonMethods contract.
 */
export class HostDaemonClient {
  private connection: Connection | undefined;
  private connecting: Promise<Connection> | undefined;
  private info: DaemonInfo | undefined;
  private readonly pending = new Map<string, PendingCall>();
  private readonly notificationListeners = new Set<(notification: DaemonNotification) => void>();

  constructor(private readonly profileRoot: string) {}

  onNotification(listener: (notification: DaemonNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  async connect(): Promise<void> {
    await this.ensureConnection();
  }

  private ensureConnection(): Promise<Connection> {
    if (this.connection && !this.connection.socket.destroyed) return Promise.resolve(this.connection);
    if (this.connecting) return this.connecting;
    this.connecting = this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private open(): Promise<Connection> {
    return new Promise((resolve, reject) => {
      const info = readDaemonInfo(this.profileRoot);
      if (!info) {
        reject(new DaemonError('UNAVAILABLE', 'The Agentic IDE workspace host is not running'));
        return;
      }
      const socket = net.connect(info.socketPath);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new DaemonError('UNAVAILABLE', 'Timed out connecting to the workspace host'));
      }, 5000);
      timer.unref?.();
      socket.once('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new DaemonError('UNAVAILABLE', `Cannot reach the workspace host: ${error.message}`));
      });
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.setNoDelay(true);
        const connection: Connection = { socket, buffer: '' };
        this.info = info;
        this.attach(connection);
        socket.write(`${JSON.stringify({ type: 'auth', token: info.token })}\n`);
        this.connection = connection;
        resolve(connection);
      });
    });
  }

  private attach(connection: Connection): void {
    connection.socket.on('data', (chunk: Buffer) => {
      connection.buffer += chunk.toString('utf8');
      for (;;) {
        const newline = connection.buffer.indexOf('\n');
        if (newline === -1) break;
        const line = connection.buffer.slice(0, newline);
        connection.buffer = connection.buffer.slice(newline + 1);
        if (!line.trim()) continue;
        this.onLine(line);
      }
    });
    const close = () => {
      if (this.connection === connection) this.connection = undefined;
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new DaemonError('UNAVAILABLE', 'Connection to the workspace host was lost'));
      }
      this.pending.clear();
    };
    connection.socket.on('close', close);
    connection.socket.on('error', () => undefined);
  }

  private onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const candidate = parsed as {
      type?: unknown;
      notification?: DaemonNotification;
      id?: unknown;
      ok?: unknown;
      result?: unknown;
      error?: { code?: unknown; message?: unknown };
    };
    if (candidate.type === 'notification' && candidate.notification) {
      for (const listener of this.notificationListeners) listener(candidate.notification);
      return;
    }
    if (typeof candidate.id !== 'string') return;
    const pending = this.pending.get(candidate.id);
    if (!pending) return;
    this.pending.delete(candidate.id);
    clearTimeout(pending.timer);
    if (candidate.ok === true) {
      pending.resolve(candidate.result);
    } else {
      pending.reject(
        new DaemonError(
          typeof candidate.error?.code === 'string' ? candidate.error.code : 'INTERNAL',
          typeof candidate.error?.message === 'string' ? candidate.error.message : 'Host request failed',
        ),
      );
    }
  }

  async request<M extends DaemonMethod>(
    method: M,
    params: DaemonParams<M>,
    timeoutMs = 30_000,
  ): Promise<DaemonResult<M>> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const connection = await this.ensureConnection();
        return await this.send(connection, method, params, timeoutMs);
      } catch (error) {
        lastError = error;
        // Reconnect once when the existing socket was stale (for example the
        // daemon was restarted); other errors (validation, conflicts) are final.
        if (!(error instanceof DaemonError) || error.code !== 'UNAVAILABLE') throw error;
        this.connection = undefined;
      }
    }
    throw lastError instanceof Error ? lastError : new DaemonError('UNAVAILABLE', 'Workspace host is unavailable');
  }

  private send<M extends DaemonMethod>(
    connection: Connection,
    method: M,
    params: DaemonParams<M>,
    timeoutMs: number,
  ): Promise<DaemonResult<M>> {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const request = daemonRequestSchema.parse({ id, method, params });
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DaemonError('UNAVAILABLE', `Host request ${method} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => resolve(value as DaemonResult<M>),
        reject,
        timer,
      });
      try {
        connection.socket.write(`${JSON.stringify(request)}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new DaemonError('UNAVAILABLE', error instanceof Error ? error.message : 'Failed to send request'));
      }
    });
  }

  close(): void {
    this.connection?.socket.destroy();
    this.connection = undefined;
  }
}
