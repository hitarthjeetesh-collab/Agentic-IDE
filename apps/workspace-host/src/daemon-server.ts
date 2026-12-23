import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import net, { type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  DaemonError,
  daemonRequestSchema,
  type DaemonAuthMessage,
  type DaemonNotification,
  type DaemonServerMessage,
  type DaemonResponse,
} from './daemon-protocol';
import type { DesktopHostRuntime } from './desktop-runtime';

export interface DaemonPaths {
  root: string;
  socketPath: string;
  infoPath: string;
  lockPath: string;
}

export function daemonPaths(profileRoot: string): DaemonPaths {
  const root = path.resolve(profileRoot);
  const hash = createHash('sha256').update(root).digest('hex').slice(0, 16);
  let socketPath: string;
  if (process.platform === 'win32') {
    socketPath = `\\\\.\\pipe\\agentic-ide-host-${hash}`;
  } else {
    const candidate = path.join(root, 'host.sock');
    // Unix domain socket addresses are limited to roughly 100 bytes.
    socketPath = Buffer.byteLength(candidate) <= 96 ? candidate : path.join(os.tmpdir(), `agentic-ide-${hash}.sock`);
  }
  return {
    root,
    socketPath,
    infoPath: path.join(root, 'host.json'),
    lockPath: path.join(root, 'host.lock'),
  };
}

export interface DaemonInfo {
  v: 1;
  socketPath: string;
  token: string;
  pid: number;
  startedAt: string;
}

export function readDaemonInfo(profileRoot: string): DaemonInfo | null {
  const { infoPath } = daemonPaths(profileRoot);
  try {
    const parsed = JSON.parse(readFileSync(infoPath, 'utf8')) as DaemonInfo;
    if (parsed?.v !== 1 || typeof parsed.socketPath !== 'string' || typeof parsed.token !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

export class DaemonAlreadyRunningError extends Error {
  constructor(readonly pid: number | null) {
    super('Workspace host daemon is already running');
    this.name = 'DaemonAlreadyRunningError';
  }
}

interface Connection {
  socket: Socket;
  buffer: string;
  authenticated: boolean;
}

const MAX_LINE_BYTES = 32 * 1024 * 1024;

function tokenMatches(expected: string, actual: string): boolean {
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(actual, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function appendFileToTmp(method: string): void {
  try {
    appendFileSync('/tmp/opencode/daemon-methods.log', `${method}\n`, { encoding: 'utf8' });
  } catch {
    // best-effort debug
  }
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Exposes the DesktopHostRuntime on a per-user local socket. The socket is
 * authenticated with a random token stored with owner-only permissions; it is
 * the only way the Electron process (and therefore the renderer) can reach the
 * Host authority.
 */
export class HostDaemonServer {
  readonly paths: DaemonPaths;
  readonly token: string;
  private readonly server: net.Server;
  private readonly connections = new Set<Connection>();
  private readonly unsubscribe: () => void;
  private started = false;

  constructor(
    readonly runtime: DesktopHostRuntime,
    private readonly profileRoot: string,
  ) {
    this.paths = daemonPaths(profileRoot);
    this.token = randomBytes(32).toString('base64url');
    this.server = net.createServer((socket) => this.onConnection(socket));
    this.unsubscribe = runtime.onNotification((notification) => this.broadcast(notification));
  }

  async start(): Promise<{ socketPath: string; infoPath: string }> {
    mkdirSync(this.paths.root, { recursive: true, mode: 0o700 });
    await this.acquireLock();
    await this.listen();
    try {
      chmodSync(this.paths.socketPath, 0o600);
    } catch {
      // Named pipes on Windows do not use filesystem permissions.
    }
    const info: DaemonInfo = {
      v: 1,
      socketPath: this.paths.socketPath,
      token: this.token,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    };
    writeFileSync(this.paths.infoPath, `${JSON.stringify(info, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(this.paths.infoPath, 0o600);
    } catch {
      // Ignore on platforms without POSIX chmod.
    }
    this.started = true;
    return { socketPath: this.paths.socketPath, infoPath: this.paths.infoPath };
  }

  private async acquireLock(): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        writeFileSync(this.paths.lockPath, `${process.pid}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existing = Number.parseInt(readFileSync(this.paths.lockPath, 'utf8').trim(), 10);
        if (processAlive(existing)) throw new DaemonAlreadyRunningError(existing);
        // Stale lock from a crashed daemon: clear it and any stale socket file.
        try {
          unlinkSync(this.paths.lockPath);
        } catch {
          // Another process may have cleared it first.
        }
        if (process.platform !== 'win32') {
          try {
            unlinkSync(this.paths.socketPath);
          } catch {
            // Socket file may not exist.
          }
        }
      }
    }
    throw new DaemonAlreadyRunningError(null);
  }

  private listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server.once('error', onError);
      this.server.listen(this.paths.socketPath, () => {
        this.server.off('error', onError);
        resolve();
      });
    });
  }

  private onConnection(socket: Socket): void {
    const connection: Connection = { socket, buffer: '', authenticated: false };
    this.connections.add(connection);
    socket.setNoDelay(true);
    const authTimer = setTimeout(() => socket.destroy(), 5000);
    authTimer.unref?.();
    socket.on('data', (chunk: Buffer) => {
      connection.buffer += chunk.toString('utf8');
      if (Buffer.byteLength(connection.buffer, 'utf8') > MAX_LINE_BYTES) {
        socket.destroy();
        return;
      }
      for (;;) {
        const newline = connection.buffer.indexOf('\n');
        if (newline === -1) break;
        const line = connection.buffer.slice(0, newline);
        connection.buffer = connection.buffer.slice(newline + 1);
        if (!line.trim()) continue;
        this.onLine(connection, line, authTimer);
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearTimeout(authTimer);
      this.connections.delete(connection);
    });
  }

  private onLine(connection: Connection, line: string, authTimer: NodeJS.Timeout): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      connection.socket.destroy();
      return;
    }
    if (!connection.authenticated) {
      const auth = parsed as Partial<DaemonAuthMessage>;
      if (auth?.type !== 'auth' || typeof auth.token !== 'string' || !tokenMatches(this.token, auth.token)) {
        connection.socket.destroy();
        return;
      }
      connection.authenticated = true;
      clearTimeout(authTimer);
      return;
    }
    const request = daemonRequestSchema.safeParse(parsed);
    if (!request.success) {
      connection.socket.destroy();
      return;
    }
    void this.handleRequest(connection, request.data.id, request.data.method, request.data.params);
  }

  private async handleRequest(connection: Connection, id: string, method: string, params: unknown): Promise<void> {
    let response: DaemonResponse;
    try {
      await appendFileToTmp(method);
      const call = this.runtime.call.bind(this.runtime) as (method: string, params: unknown) => Promise<unknown>;
      const result = await call(method, params ?? {});
      response = { id, ok: true, result };
    } catch (error) {
      if (error instanceof DaemonError) {
        response = { id, ok: false, error: { code: error.code, message: error.message } };
      } else {
        console.error(`Daemon request error for method ${method}:`, error instanceof Error ? error.stack : String(error));
        response = {
          id,
          ok: false,
          error: { code: 'INTERNAL', message: error instanceof Error ? error.message : 'Unknown error' },
        };
      }
    }
    this.send(connection, response);
  }

  private send(connection: Connection, message: DaemonServerMessage): void {
    if (connection.socket.destroyed || !connection.socket.writable) return;
    connection.socket.write(`${JSON.stringify(message)}\n`);
  }

  private broadcast(notification: DaemonNotification): void {
    const message: DaemonServerMessage = { type: 'notification', notification };
    for (const connection of this.connections) {
      if (connection.authenticated) this.send(connection, message);
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.unsubscribe();
    for (const connection of this.connections) connection.socket.destroy();
    this.connections.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    for (const file of [this.paths.infoPath, this.paths.lockPath]) {
      try {
        unlinkSync(file);
      } catch {
        // Best-effort cleanup.
      }
    }
    if (process.platform !== 'win32') {
      try {
        unlinkSync(this.paths.socketPath);
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}
