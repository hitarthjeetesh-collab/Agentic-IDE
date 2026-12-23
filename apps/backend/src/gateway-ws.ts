import type { AddressInfo } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { createWebSocketChannel } from '@agentic-ide/rpc';
import type { AuthenticatedConnection, Authenticator } from './auth';
import type { BackendServer } from './server';

export interface WebSocketGatewayOptions {
  backend: BackendServer;
  authenticator: Authenticator;
  port?: number;
  host?: string;
}

/**
 * WebSocket adapter used for local development and tests. It delegates identity
 * verification to an injected Authenticator and forwards authenticated
 * channels to BackendServer. Production LAN connections use LanBackendServer.
 */
export class WebSocketGateway {
  private readonly backend: BackendServer;
  private readonly authenticator: Authenticator;
  private readonly wss: WebSocketServer;
  private closing = false;

  constructor(options: WebSocketGatewayOptions) {
    this.backend = options.backend;
    this.authenticator = options.authenticator;
    this.wss = new WebSocketServer({ host: options.host ?? '127.0.0.1', port: options.port ?? 0 });
  }

  async start(): Promise<{ port: number }> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.wss.once('error', onError);
      this.wss.once('listening', () => {
        this.wss.off('error', onError);
        resolve();
      });
    });
    this.wss.on('connection', (socket, request) => {
      void this.accept(socket, {
        headers: request.headers,
        ...(request.socket.remoteAddress ? { remoteAddress: request.socket.remoteAddress } : {}),
        ...(request.url ? { url: request.url } : {}),
      });
    });
    return { port: this.port() };
  }

  port(): number {
    const address = this.wss.address();
    if (!address || typeof address === 'string') throw new Error('Server is not listening on TCP');
    return (address as AddressInfo).port;
  }

  private async accept(
    socket: WebSocket,
    context: { headers: IncomingHttpHeaders; remoteAddress?: string; url?: string },
  ): Promise<void> {
    socket.pause();
    let identity: AuthenticatedConnection | null = null;
    try {
      identity = await this.authenticator.authenticate(context);
    } catch {
      identity = null;
    }
    if (this.closing || !identity) {
      socket.resume();
      socket.close(4401, 'Unauthenticated');
      return;
    }
    this.backend.accept(createWebSocketChannel(socket), identity);
    socket.resume();
  }

  async stop(): Promise<void> {
    this.closing = true;
    for (const socket of this.wss.clients) socket.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
