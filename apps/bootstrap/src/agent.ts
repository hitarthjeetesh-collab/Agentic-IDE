import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { ZodType } from 'zod';
import {
  bootstrapInstallBeginParamsSchema,
  bootstrapInstallChunkParamsSchema,
  bootstrapInstallIdParamsSchema,
  errorCodes,
  helloParamsSchema,
  openPairingWindowParamsSchema,
  PROTOCOL_VERSION,
  revokeDeviceParamsSchema,
  type BootstrapStatus,
  type HelloResult,
  type TransportChannel,
  type TrustedDeviceInfo,
} from '@agentic-ide/contracts';
import { RpcFailure, RpcPeer } from '@agentic-ide/rpc';
import {
  ClaimThrottle,
  LanAnnouncer,
  LanBackendServer,
  PAIRING_CODE_TTL_MS,
  generatePairingCode,
  type DesktopHello,
  type LanAuthenticatedPeer,
  type PairedDeviceStore,
} from '@agentic-ide/transport-lan';
import { BootstrapInstaller, InstallerError } from './installer';
import { BootstrapProfile, type InstalledBackend } from './profile';

export type BootstrapAgentState = 'idle' | 'bootstrap' | 'handoff' | 'backend-running' | 'stopped';

export interface BootstrapAgentOptions {
  dataDir: string;
  host?: string;
  port?: number;
  serverName?: string;
  advertise?: boolean;
  /** Factory-provisioned 8-digit setup code; also read from AGENTIC_SETUP_CODE. */
  setupCode?: string;
  /** Node-compatible executable used to launch the installed backend. */
  nodePath?: string;
  log?: (message: string) => void;
  onStateChange?: (state: BootstrapAgentState) => void;
}

interface PeerRecord {
  peer: RpcPeer;
  deviceId: string;
  ready: boolean;
}

function parse<T>(schema: ZodType<T>, params: unknown): T {
  const result = schema.safeParse(params);
  if (!result.success) {
    throw new RpcFailure(errorCodes.invalidParams, result.error.issues[0]?.message ?? 'Invalid parameters', false);
  }
  return result.data;
}

function asRpcFailure(error: unknown): RpcFailure {
  if (error instanceof RpcFailure) return error;
  if (error instanceof InstallerError) {
    const code =
      error.code === 'NOT_FOUND'
        ? errorCodes.notFound
        : error.code === 'INVALID_PARAMS'
          ? errorCodes.invalidParams
          : error.code === 'CONFLICT'
            ? errorCodes.conflict
            : errorCodes.internal;
    return new RpcFailure(code, error.message, false);
  }
  return new RpcFailure(errorCodes.internal, error instanceof Error ? error.message : 'Unknown error', false);
}

function connectProbe(host: string, port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Minimal bootstrap agent for a headless, unconfigured AI Box.
 *
 * Before a backend exists it owns discovery, the PAKE pairing service (factory
 * setup code printed on the device), trusted-device storage and a restricted
 * authenticated provisioning RPC. After the desktop uploads a backend bundle,
 * the agent stops its temporary pairing/provisioning listener, provisions the
 * backend with the same certificate and trusted devices, and supervises the
 * backend child process on the same port. If the backend exits, the bootstrap
 * listener returns so the box can be diagnosed or repaired without physical
 * access.
 */
export class BootstrapAgent {
  readonly profile: BootstrapProfile;
  private readonly options: BootstrapAgentOptions;
  private readonly installer: BootstrapInstaller;
  private readonly log: (message: string) => void;
  private readonly host: string;
  private readonly serverName: string;
  private readonly throttle = new ClaimThrottle();
  private readonly peers = new Set<PeerRecord>();
  private lan: LanBackendServer | undefined;
  private announcer: LanAnnouncer | undefined;
  private stateValue: BootstrapAgentState = 'idle';
  private portValue = 0;
  private backendIdValue = '';
  private fingerprintValue = '';
  private pairingWindow: { code: string; expiresAtMs: number } | null = null;
  private child: ChildProcess | null = null;
  private handoffTimer: NodeJS.Timeout | undefined;
  private handoffScheduled = false;
  private stopping = false;

  constructor(options: BootstrapAgentOptions) {
    this.options = options;
    this.log = options.log ?? ((message) => process.stderr.write(`[bootstrap] ${message}\n`));
    this.profile = new BootstrapProfile(options.dataDir);
    this.installer = new BootstrapInstaller(options.dataDir);
    this.host = options.host ?? '0.0.0.0';
    this.portValue = options.port ?? 47821;
    this.serverName = options.serverName ?? 'Agentic AI Box';
  }

  get state(): BootstrapAgentState {
    return this.stateValue;
  }

  get port(): number {
    return this.portValue;
  }

  get backendId(): string {
    return this.backendIdValue;
  }

  get fingerprint(): string {
    return this.fingerprintValue;
  }

  get setupCode(): string {
    return this.profile.setupCode;
  }

  private setState(state: BootstrapAgentState): void {
    this.stateValue = state;
    this.options.onStateChange?.(state);
  }

  async start(): Promise<void> {
    await this.profile.load({
      ...(this.options.setupCode !== undefined ? { setupCode: this.options.setupCode } : {}),
    });
    this.backendIdValue = this.profile.backendId;
    this.fingerprintValue = this.profile.getCertificate().fingerprint;
    const installed = this.profile.installed;
    if (installed) {
      if (this.entryExists(installed)) {
        this.log(`Starting installed backend ${installed.version}`);
        const started = await this.trySpawnBackend(installed);
        if (started) return;
        this.log('Installed backend did not become ready; starting bootstrap service instead');
      } else {
        this.log('Installed backend metadata points to a missing bundle; clearing it');
        this.profile.clearInstalled();
      }
    }
    await this.startBootstrapListener();
  }

  private entryExists(installed: InstalledBackend): boolean {
    return existsSync(this.entryPath(installed));
  }

  private entryPath(installed: InstalledBackend): string {
    return path.join(this.profile.installDirectory(installed.version), installed.entry);
  }

  private async startBootstrapListener(): Promise<void> {
    if (this.stopping) return;
    const lan = new LanBackendServer({
      certificate: this.profile.getCertificate(),
      serverName: this.serverName,
      devices: this.profile as PairedDeviceStore,
      mode: 'bootstrap',
      getPairingGrant: (desktop) => this.pairingGrant(desktop),
      host: this.host,
      port: this.portValue,
      log: (message) => this.log(message),
      onPaired: (desktop, source) => {
        if (source === 'pairing-window') this.pairingWindow = null;
        this.log(`Paired desktop "${desktop.name}" (${desktop.deviceId.slice(0, 8)}) via ${source}`);
      },
      onAuthenticated: (channel, peer) => this.acceptRpc(channel, peer),
    });
    this.lan = lan;
    const started = await lan.start();
    this.portValue = started.port;
    this.backendIdValue = started.backendId;
    this.fingerprintValue = started.fingerprint;
    this.handoffScheduled = false;
    if (this.options.advertise !== false) {
      this.announcer = new LanAnnouncer({
        name: this.serverName,
        backendId: this.backendIdValue,
        fingerprint: this.fingerprintValue,
        port: this.portValue,
        protocolVersions: [1],
        mode: 'bootstrap',
      });
      this.announcer.start();
    }
    this.setState('bootstrap');
    this.log(
      `Provisioning service ready on port ${this.portValue} (trusted desktops: ${this.profile.listDevices().length})`,
    );
  }

  private pairingGrant(desktop: DesktopHello): { code: string; source: 'setup-code' | 'pairing-window' } | null {
    const window = this.currentWindow();
    if (window) return { code: window.code, source: 'pairing-window' };
    const existing = this.profile.getDevice(desktop.deviceId);
    if (existing && existing.publicKey === desktop.publicKey) {
      return { code: this.profile.setupCode, source: 'setup-code' };
    }
    if (this.profile.listDevices().length === 0) {
      return { code: this.profile.setupCode, source: 'setup-code' };
    }
    return null;
  }

  private currentWindow(): { code: string; expiresAtMs: number } | null {
    if (!this.pairingWindow) return null;
    if (Date.now() >= this.pairingWindow.expiresAtMs) {
      this.pairingWindow = null;
      return null;
    }
    return this.pairingWindow;
  }

  private listDevices(currentDeviceId: string): TrustedDeviceInfo[] {
    return this.profile
      .listDevices()
      .map((device) => ({
        deviceId: device.deviceId,
        name: device.name,
        pairedAt: device.pairedAt,
        current: device.deviceId === currentDeviceId,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private acceptRpc(channel: TransportChannel, identity: LanAuthenticatedPeer): void {
    if (this.stateValue !== 'bootstrap') {
      channel.close();
      return;
    }
    const peer = new RpcPeer(channel, { onProtocolViolation: () => undefined });
    const record: PeerRecord = { peer, deviceId: identity.deviceId, ready: false };
    this.peers.add(record);
    peer.onClose(() => this.peers.delete(record));
    this.registerBootstrapHandlers(record);
  }

  private registerBootstrapHandlers(record: PeerRecord): void {
    const peer = record.peer;
    const requireReady = () => {
      if (!record.ready) throw new RpcFailure(errorCodes.unauthorized, 'Handshake required', false);
    };

    // Enough of the shared protocol for the desktop's normal connection loop
    // (including reconnection and state reporting) to attach during setup.
    peer.register('system.hello', (raw) => {
      const params = parse(helloParamsSchema, raw);
      if (!params.protocolVersions.includes(PROTOCOL_VERSION)) {
        throw new RpcFailure(
          'UNSUPPORTED_PROTOCOL',
          `No shared protocol version. Server supports ${PROTOCOL_VERSION}.`,
          false,
        );
      }
      if (params.client.id !== record.deviceId) {
        throw new RpcFailure(errorCodes.unauthorized, 'Client identity does not match authenticated device', false);
      }
      record.ready = true;
      const result: HelloResult = {
        protocolVersion: PROTOCOL_VERSION,
        sessionId: `${this.backendIdValue}:bootstrap`,
        server: { name: this.serverName, version: 'bootstrap' },
        capabilities: ['bootstrap.v1'],
        resumed: false,
      };
      return result;
    });

    peer.register('bootstrap.status', (raw) => {
      requireReady();
      parse(openPairingWindowParamsSchema, raw);
      const status: BootstrapStatus = {
        mode: 'bootstrap',
        deviceId: this.backendIdValue,
        name: this.serverName,
        installed: this.profile.installed !== null,
        version: this.profile.installed?.version ?? null,
        devices: this.listDevices(record.deviceId),
        pairingWindowOpen: this.currentWindow() !== null,
      };
      return status;
    });

    peer.register('bootstrap.openPairingWindow', (raw) => {
      requireReady();
      parse(openPairingWindowParamsSchema, raw);
      const code = generatePairingCode();
      const expiresAtMs = Date.now() + PAIRING_CODE_TTL_MS;
      this.pairingWindow = { code, expiresAtMs };
      return { code, expiresAt: new Date(expiresAtMs).toISOString() };
    });

    peer.register('bootstrap.revokeDevice', (raw) => {
      requireReady();
      const params = parse(revokeDeviceParamsSchema, raw);
      const exists = this.profile.getDevice(params.deviceId) !== undefined;
      if (exists) {
        this.profile.removeDevice(params.deviceId);
        for (const other of [...this.peers]) {
          if (other.deviceId !== params.deviceId) continue;
          if (other === record) {
            // Let the response reach the revoking desktop before closing it.
            setTimeout(() => other.peer.close('device revoked'), 250).unref?.();
          } else {
            other.peer.close('device revoked');
          }
        }
      }
      return { revoked: exists, devices: this.listDevices(record.deviceId) };
    });

    peer.register('bootstrap.installBegin', (raw) => {
      requireReady();
      const params = parse(bootstrapInstallBeginParamsSchema, raw);
      if (this.profile.listDevices().length === 0) {
        throw new RpcFailure(errorCodes.forbidden, 'Pair a desktop before installing a backend', false);
      }
      return this.installer.begin(params);
    });

    peer.register('bootstrap.installChunk', (raw) => {
      requireReady();
      const params = parse(bootstrapInstallChunkParamsSchema, raw);
      return this.installer.chunk(params.uploadId, params.offset, params.data);
    });

    peer.register('bootstrap.installFinish', async (raw) => {
      requireReady();
      const params = parse(bootstrapInstallIdParamsSchema, raw);
      if (this.handoffScheduled) {
        throw new RpcFailure(errorCodes.conflict, 'Backend installation is already completing', false);
      }
      const installed = await this.installer.finish(params.uploadId);
      this.profile.setInstalled(installed);
      this.handoffScheduled = true;
      // Deliver the RPC response before the listener closes for handoff.
      this.handoffTimer = setTimeout(() => {
        this.handoffTimer = undefined;
        void this.handoff(installed);
      }, 120);
      this.handoffTimer.unref?.();
      this.log(`Backend ${installed.version} uploaded and verified; handing off`);
      return { accepted: true as const, version: installed.version };
    });

    peer.register('bootstrap.installAbort', (raw) => {
      requireReady();
      const params = parse(bootstrapInstallIdParamsSchema, raw);
      this.installer.abort(params.uploadId);
      return { aborted: true as const };
    });
  }

  private async handoff(installed: InstalledBackend): Promise<void> {
    if (this.stateValue !== 'bootstrap' || this.stopping) return;
    this.setState('handoff');
    this.closeAllPeers();
    this.pairingWindow = null;
    const lan = this.lan;
    this.lan = undefined;
    this.announcer?.stop();
    this.announcer = undefined;
    if (lan) await lan.stop();
    try {
      this.profile.provisionBackendData();
      const started = await this.trySpawnBackend(installed);
      if (!started) {
        this.log('Backend did not become ready during handoff; restoring provisioning service');
        await this.startBootstrapListener();
      }
    } catch (error) {
      this.log(`Handoff failed: ${error instanceof Error ? error.message : String(error)}`);
      await this.startBootstrapListener().catch(() => undefined);
    }
  }

  private spawnBackend(installed: InstalledBackend): ChildProcess {
    const entry = this.entryPath(installed);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AGENTIC_BACKEND_DATA: this.profile.backendDataDir,
      AGENTIC_BACKEND_HOST: this.host,
      AGENTIC_BACKEND_PORT: String(this.portValue),
      AGENTIC_BACKEND_NAME: this.serverName,
      AGENTIC_DISABLE_MDNS: this.options.advertise === false ? '1' : '0',
    };
    const child = spawn(this.options.nodePath ?? process.execPath, [entry], {
      cwd: path.dirname(entry),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const forward = (label: string) => (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) this.log(`${label} ${line}`);
      }
    };
    child.stdout?.on('data', forward('[backend]'));
    child.stderr?.on('data', forward('[backend]'));
    return child;
  }

  private async trySpawnBackend(installed: InstalledBackend): Promise<boolean> {
    const child = this.spawnBackend(installed);
    this.child = child;
    const probeHost = this.host === '0.0.0.0' || this.host === '::' ? '127.0.0.1' : this.host;
    const deadline = Date.now() + 15_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      if (await connectProbe(probeHost, this.portValue)) {
        ready = true;
        break;
      }
      await sleep(100);
    }
    if (!ready) {
      await this.terminateChild(child);
      if (this.child === child) this.child = null;
      return false;
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.stopping || this.stateValue !== 'backend-running') return;
      this.log(`Backend exited (${signal ?? code ?? 'unknown'}); restoring provisioning service`);
      void this.recoverFromBackendExit();
    };
    child.once('exit', onExit);
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode);
      return false;
    }
    this.setState('backend-running');
    this.log(`Backend ${installed.version} is running on port ${this.portValue}`);
    return true;
  }

  private async recoverFromBackendExit(): Promise<void> {
    if (this.stopping) return;
    this.profile.syncDevicesFromBackend();
    // Give the OS a moment to release the port held by the exited child.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        await this.startBootstrapListener();
        return;
      } catch (error) {
        if (attempt === 19) {
          this.log(`Unable to restore provisioning service: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        await sleep(150);
      }
    }
  }

  private terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
      }, 3000);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }

  private closeAllPeers(): void {
    for (const record of [...this.peers]) record.peer.close('bootstrap handoff');
    this.peers.clear();
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.handoffTimer) clearTimeout(this.handoffTimer);
    this.closeAllPeers();
    this.announcer?.stop();
    this.announcer = undefined;
    const lan = this.lan;
    this.lan = undefined;
    if (lan) await lan.stop();
    const child = this.child;
    this.child = null;
    if (child) await this.terminateChild(child);
    this.setState('stopped');
  }
}
