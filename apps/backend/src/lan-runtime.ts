import path from 'node:path';
import { LanAnnouncer, LanBackendServer } from '@agentic-ide/transport-lan';
import { BackendProfile } from './profile';
import { BackendServer } from './server';
import { BackendStore } from './store';
import { Orchestrator } from './orchestrator';

export interface LanBackendRuntimeOptions {
  dataDir: string;
  serverName?: string;
  host?: string;
  port?: number;
  /** Disable mDNS advertisement in tests that connect directly. */
  advertise?: boolean;
  log?: (message: string) => void;
  serverVersion?: string;
  updateFeedDir?: string;
}

/**
 * Complete AI Box process: durable profile, SQLite state, LAN TLS endpoint and
 * mDNS advertisement. On a fresh box this normally runs only after the
 * bootstrap agent has paired a desktop and installed the backend bundle; the
 * bootstrap pre-provisions `server-identity.json` and `paired-desktops.json`
 * so trust is continuous across the handoff.
 */
export class LanBackendRuntime {
  readonly profile: BackendProfile;
  readonly store: BackendStore;
  readonly backend: BackendServer;
  readonly orchestrator: Orchestrator;
  readonly lan: LanBackendServer;
  readonly serverName: string;
  port = 0;
  backendId = '';
  fingerprint = '';
  private announcer: LanAnnouncer | undefined;

  private constructor(
    serverName: string,
    profile: BackendProfile,
    store: BackendStore,
    backend: BackendServer,
    orchestrator: Orchestrator,
    lan: LanBackendServer,
  ) {
    this.serverName = serverName;
    this.profile = profile;
    this.store = store;
    this.backend = backend;
    this.orchestrator = orchestrator;
    this.lan = lan;
  }

  static async start(options: LanBackendRuntimeOptions): Promise<LanBackendRuntime> {
    const profile = new BackendProfile(options.dataDir);
    const { certificate, backendId } = await profile.load();
    const store = new BackendStore(path.join(options.dataDir, 'backend.db'));
    const serverName = options.serverName ?? 'Agentic AI Box';
    const backend = new BackendServer({
      store,
      devices: profile,
      serverName,
      ...(options.serverVersion ? { serverVersion: options.serverVersion } : {}),
      ...(options.updateFeedDir ? { updateFeedDir: options.updateFeedDir } : {}),
    });

    // Orchestration layer shares the backend's SQLite database and applies
    // approved changes through the connected Workspace Host.
    const orchestrator = new Orchestrator(store.db);
    orchestrator.setChangeApplier((approval) => backend.applyWorkspaceChange(approval));
    backend.orchestrator = orchestrator;

    const log = options.log ?? ((message: string) => process.stderr.write(`[ai-box] ${message}\n`));
    const lan = new LanBackendServer({
      certificate,
      serverName,
      devices: profile,
      host: options.host ?? '0.0.0.0',
      port: options.port ?? 47821,
      log,
      getPairingGrant: (desktop) => {
        const windowCode = backend.getPairingCode();
        if (windowCode) return { code: windowCode, source: 'pairing-window' };
        const existing = profile.getDevice(desktop.deviceId);
        if (!profile.setupCode) return null;
        if (existing && existing.publicKey === desktop.publicKey) {
          return { code: profile.setupCode, source: 'setup-code' };
        }
        if (profile.listDevices().length === 0) {
          return { code: profile.setupCode, source: 'setup-code' };
        }
        return null;
      },
      onPaired: (desktop) => {
        backend.closePairingWindow();
        log(`Paired desktop "${desktop.name}" (${desktop.deviceId.slice(0, 8)})`);
      },
      onAuthenticated: (channel, peer) => {
        backend.accept(channel, peer);
      },
    });
    const { port, fingerprint } = await lan.start();
    const runtime = new LanBackendRuntime(serverName, profile, store, backend, orchestrator, lan);
    runtime.port = port;
    runtime.backendId = backendId;
    runtime.fingerprint = fingerprint;
    if (options.advertise !== false) {
      runtime.announcer = new LanAnnouncer({
        name: serverName,
        backendId,
        fingerprint,
        port,
        protocolVersions: [1],
        mode: 'backend',
      });
      runtime.announcer.start();
    }
    return runtime;
  }

  /** Shut down orchestration and the rest of the runtime. */
  async stop(): Promise<void> {
    await this.orchestrator.shutdown().catch(() => undefined);
    this.announcer?.stop();
    await this.lan.stop();
    this.backend.stop();
    this.store.close();
  }

  /** Opens a one-time pairing window and returns the code to show in a trusted IDE. */
  openPairingWindow(): { code: string; expiresAt: string } {
    return this.backend.openPairingWindow();
  }
}
