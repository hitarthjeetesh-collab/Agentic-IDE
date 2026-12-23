import { randomBytes } from 'node:crypto';
import tls, { type TLSSocket } from 'node:tls';
import type { AddressInfo } from 'node:net';
import type { TransportChannel } from '@agentic-ide/contracts';
import { FrameChannel } from './channel';
import {
  ClaimThrottle,
  firstHandshakeKind,
  parseClaimHello,
  serveClaimHandshake,
  type ClaimCodeGrant,
  type ClaimMode,
  type DesktopHello,
} from './claim';
import { backendIdFromCertificate, verifyAuthChallenge, type ServerCertificate } from './crypto';
import {
  LAN_PROTOCOL_VERSION,
  authHelloSchema,
  authResponseSchema,
  type PairedDesktop,
  type PairedDeviceStore,
} from './protocol';

export interface LanAuthenticatedPeer {
  deviceId: string;
  kind: 'desktop';
  name: string;
}

export interface LanBackendServerOptions {
  certificate: ServerCertificate;
  serverName: string;
  devices: PairedDeviceStore;
  /**
   * Returns the one-time code for an admin-opened pairing window, or null when
   * new desktops may not pair. The desktop operator sees the code in an
   * already-trusted IDE; nothing is printed on the headless AI Box.
   */
  getPairingCode?: () => string | null;
  /**
   * Full control over which code (if any) a connecting desktop must enter.
   * Used by the bootstrap agent to accept its factory setup code while the box
   * is unconfigured, and a pairing-window code afterwards.
   */
  getPairingGrant?: (desktop: DesktopHello) => ClaimCodeGrant | null;
  /** Mode reported inside the PAKE-protected backend record. */
  mode?: ClaimMode;
  onAuthenticated: (channel: TransportChannel, peer: LanAuthenticatedPeer) => void;
  onPaired?: (desktop: PairedDesktop, source: ClaimCodeGrant['source']) => void;
  host?: string;
  port?: number;
  handshakeTimeoutMs?: number;
  log?: (message: string) => void;
}

interface ConnectionContext {
  channel: FrameChannel;
  socket: TLSSocket;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * TLS LAN endpoint for a configured AI Box. New desktops pair only through a
 * short-lived pairing window opened by an already-trusted desktop, using the
 * PAKE claim handshake (the code never crosses the network). Paired desktops
 * then authenticate with their Ed25519 device key against a fresh nonce.
 */
export class LanBackendServer {
  readonly serverName: string;
  readonly certificate: ServerCertificate;
  private readonly devices: PairedDeviceStore;
  private readonly getPairingCode: () => string | null;
  private readonly getPairingGrant: ((desktop: DesktopHello) => ClaimCodeGrant | null) | undefined;
  private readonly mode: ClaimMode;
  private readonly onAuthenticated: LanBackendServerOptions['onAuthenticated'];
  private readonly onPaired: ((desktop: PairedDesktop, source: ClaimCodeGrant['source']) => void) | undefined;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly handshakeTimeoutMs: number;
  private readonly log: (message: string) => void;
  private readonly throttle = new ClaimThrottle();
  private readonly sockets = new Set<TLSSocket>();
  private readonly server: tls.Server;
  private port = 0;

  constructor(options: LanBackendServerOptions) {
    this.serverName = options.serverName;
    this.certificate = options.certificate;
    this.devices = options.devices;
    this.getPairingCode = options.getPairingCode ?? (() => null);
    this.getPairingGrant = options.getPairingGrant;
    this.mode = options.mode ?? 'backend';
    this.onAuthenticated = options.onAuthenticated;
    this.onPaired = options.onPaired;
    this.host = options.host ?? '0.0.0.0';
    this.requestedPort = options.port ?? 0;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000;
    this.log = options.log ?? (() => undefined);
    this.server = tls.createServer(
      {
        key: options.certificate.keyPem,
        cert: options.certificate.certPem,
        minVersion: 'TLSv1.3',
      },
      (socket) => {
        this.sockets.add(socket);
        socket.on('close', () => this.sockets.delete(socket));
        void this.handleConnection(socket);
      },
    );
    this.server.on('tlsClientError', () => undefined);
  }

  get fingerprint(): string {
    return this.certificate.fingerprint;
  }

  get backendId(): string {
    return backendIdFromCertificate(this.certificate.certPem);
  }

  async start(): Promise<{ port: number; fingerprint: string; backendId: string }> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server.once('error', onError);
      this.server.listen(this.requestedPort, this.host, () => {
        this.server.off('error', onError);
        resolve();
      });
    });
    this.port = (this.server.address() as AddressInfo).port;
    return { port: this.port, fingerprint: this.fingerprint, backendId: this.backendId };
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private send(channel: FrameChannel, message: Record<string, unknown>): void {
    if (!channel.isClosed) channel.send(JSON.stringify(message));
  }

  private sendError(channel: FrameChannel, code: string, message: string): void {
    this.send(channel, { type: 'error', v: LAN_PROTOCOL_VERSION, code, message });
  }

  private async handleConnection(socket: TLSSocket): Promise<void> {
    socket.setNoDelay(true);
    const channel = new FrameChannel(socket);
    try {
      const firstRaw = await channel.nextMessage(this.handshakeTimeoutMs);
      const kind = firstHandshakeKind(firstRaw);
      if (kind === 'claim') {
        const hello = parseClaimHello(firstRaw);
        if (!hello) {
          this.sendError(channel, 'PROTOCOL_ERROR', 'Unsupported pairing message');
          channel.close();
          return;
        }
        await serveClaimHandshake(channel, hello, {
          backend: {
            backendId: this.backendId,
            name: this.serverName,
            fingerprint: this.fingerprint,
            certPem: this.certificate.certPem,
            protocolVersions: [LAN_PROTOCOL_VERSION],
            mode: this.mode,
          },
          devices: this.devices,
          getCode: (desktop) => {
            if (this.getPairingGrant) return this.getPairingGrant(desktop);
            const code = this.getPairingCode();
            return code ? { code, source: 'pairing-window' } : null;
          },
          throttle: this.throttle,
          ...(this.onPaired ? { onPaired: (desktop: PairedDesktop, source: ClaimCodeGrant['source']) => this.onPaired?.(desktop, source) } : {}),
          handshakeTimeoutMs: this.handshakeTimeoutMs,
          log: this.log,
        });
        return;
      }
      if (kind === 'auth') {
        const hello = parseJson(firstRaw);
        const parsed = authHelloSchema.safeParse(hello);
        if (!parsed.success) {
          this.sendError(channel, 'PROTOCOL_ERROR', 'Unsupported authentication message');
          channel.close();
          return;
        }
        await this.handleAuthentication(channel, parsed.data.deviceId);
        return;
      }
      this.sendError(channel, 'PROTOCOL_ERROR', 'Unsupported handshake message');
      channel.close();
    } catch {
      if (!channel.isClosed) {
        this.sendError(channel, 'HANDSHAKE_FAILED', 'Handshake failed');
        channel.close();
      }
    }
  }

  private async handleAuthentication(channel: FrameChannel, deviceId: string): Promise<void> {
    const device = this.devices.getDevice(deviceId);
    if (!device) {
      this.sendError(channel, 'DEVICE_NOT_PAIRED', 'This desktop is not paired with the AI Box');
      channel.close();
      return;
    }
    const nonce = randomBytes(32).toString('base64');
    this.send(channel, { type: 'auth/challenge', v: LAN_PROTOCOL_VERSION, nonce });

    let raw: string;
    try {
      raw = await channel.nextMessage(this.handshakeTimeoutMs);
    } catch {
      this.sendError(channel, 'AUTH_TIMEOUT', 'Authentication timed out');
      channel.close();
      return;
    }
    const response = authResponseSchema.safeParse(parseJson(raw));
    if (!response.success) {
      this.sendError(channel, 'PROTOCOL_ERROR', 'Expected authentication response');
      channel.close();
      return;
    }
    if (!verifyAuthChallenge(device.publicKey, deviceId, nonce, response.data.signature)) {
      this.sendError(channel, 'AUTH_FAILED', 'Device authentication failed');
      channel.close();
      return;
    }
    this.send(channel, { type: 'auth/ok', v: LAN_PROTOCOL_VERSION });
    this.onAuthenticated(channel, { deviceId, kind: 'desktop', name: device.name });
  }
}

export type { PairedDeviceStore, PairedDesktop };
export type { ConnectionContext };
