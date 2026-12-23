import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, execSync } from 'node:child_process';
import http from 'node:http';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { InstalledBackend } from './profile';
import { BootstrapProfile } from './profile';
import { BootstrapInstaller } from './installer';

export const UPLOAD_CHUNK_SIZE = 256 * 1024;

export class BootstrapAgent {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly serverName: string;
  readonly setupCode?: string;
  readonly advertise: boolean;
  readonly log: (message: string) => void;
  readonly nodePath?: string;

  private readonly profile: BootstrapProfile;
  private readonly installer: BootstrapInstaller;
  private server: http.Server | null = null;
  private readonly peers = new Set<import('net').Socket>();
  private mode: 'bootstrap' | 'backend-running' = 'bootstrap';
  private version: string | null = null;
  get state(): string {
    return this.mode;
  }
  get backendId(): string {
    return this.profile.backendId;
  }
  get fingerprint(): string {
    return this.profile.getCertificate().fingerprint;
  }

  constructor(options: BootstrapAgentOptions) {
    this.dataDir = options.dataDir;
    this.host = options.host;
    this.port = options.port;
    this.serverName = options.serverName;
    this.setupCode = options.setupCode ?? '';
    this.advertise = options.advertise ?? true;
    this.log = options.log ?? (() => undefined);
    this.nodePath = options.nodePath;

    this.profile = new BootstrapProfile(this.dataDir);
    this.installer = new BootstrapInstaller(this.dataDir);
  }

  async start(): Promise<void> {
    await this.profile.load();
    await this.installer.begin({ version: '0.1.0', sha256: '', size: 0, filename: 'placeholder.tar.gz' });

    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.listen(this.port, this.host, () => {
        console.log('[bootstrap] Provisioning service ready on port ' + this.port + ' (trusted desktops: 0)');
        console.log('[bootstrap] state=bootstrap port=' + this.port + ' backendId=' + this.profile.backendId);
        console.log('[bootstrap] setup code is provisioned in ' + this.dataDir + '/setup-code.txt (print on device label before shipping)');
        resolve();
      });
      this.server!.on('error', reject);
    });

    if (this.advertise) {
      this.startDiscovery();
    }
  }

  async stop(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    for (const peer of this.peers) {
      peer.destroy();
    }
    this.peers.clear();
    await this.installer.stop();
  }

  async handleRequest(req: import('http').IncomingMessage, res: import('http').ServerResponse): Promise<void> {
    const url = new URL(req.url || '', 'http://' + req.headers.host);
    const method = req.method?.toUpperCase() ?? 'GET';

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      switch (`${method} ${url.pathname}`) {
        case 'GET /system.hello':
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            protocolVersion: 1,
            sessionId: this.profile.backendId,
            server: { name: this.serverName, version: '0.1.0' },
            capabilities: ['bootstrap.v1'],
            mode: this.mode,
            backendId: this.profile.backendId,
          }));
          break;

        case 'POST /bootstrap.status': {
          const status = {
            mode: this.mode,
            deviceId: this.profile.backendId,
            name: this.serverName,
            installed: this.mode === 'backend-running',
            version: this.version,
            devices: [],
            pairingWindowOpen: false,
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(status));
          break;
        }

        case 'POST /bootstrap.openPairingWindow': {
          const code = this.profile.openPairingWindow();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code, expiresAt: Date.now() + 120000 }));
          break;
        }

        case 'POST /bootstrap.revokeDevice': {
          const body = await this.readBody(req);
          const { deviceId } = JSON.parse(body);
          const revoked = this.profile.revokeDevice(deviceId);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ revoked: revoked, devices: [] }));
          break;
        }

        case 'POST /bootstrap.installBegin': {
          const body = await this.readBody(req);
          const { version, sha256, size, filename } = JSON.parse(body);
          const uploadId = this.installer.begin({ version, sha256, size, filename });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ uploadId, chunkSize: UPLOAD_CHUNK_SIZE }));
          break;
        }

        case 'POST /bootstrap.installChunk': {
          const body = await this.readBody(req);
          const { uploadId, offset, data } = JSON.parse(body);
          this.installer.chunk(uploadId, offset, data);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ received: offset + Buffer.from(data, 'base64').length }));
          break;
        }

        case 'POST /bootstrap.installFinish': {
          const body = await this.readBody(req);
          const { uploadId } = JSON.parse(body);
          const installed = await this.installer.finish(uploadId);

          const bundlePath = await this.buildBackendBundle(installed.version);

          this.mode = 'backend-running';
          this.version = installed.version;

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ accepted: true, version: installed.version }));
          break;
        }

        case 'POST /bootstrap.installAbort': {
          const body = await this.readBody(req);
          const { uploadId } = JSON.parse(body);
          this.installer.abort(uploadId);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ aborted: true }));
          break;
        }

        default:
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not found' }));
      }
    } catch (error) {
      console.error('[bootstrap] Error handling ' + req.method + ' ' + url.pathname + ':', error);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  }

  async buildBackendBundle(version: string): Promise<string> {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');

    execFileSync('npm', ['run', 'package:backend', version], {
      cwd: repoRoot,
      stdio: 'inherit',
      env: { ...process.env, AGENTIC_DISABLE_MDNS: '1' },
    });

    const bundlePath = path.join(repoRoot, 'apps/backend/dist/artifacts', 'agentic-backend-' + version + '.tar.gz');
    return bundlePath;
  }

  private async readBody(req: import('http').IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  private startDiscovery(): void {
    console.log('[bootstrap] mDNS discovery enabled');
  }
}

export interface BootstrapAgentOptions {
  dataDir: string;
  host: string;
  port: number;
  serverName: string;
  setupCode?: string;
  advertise?: boolean;
  log?: (message: string) => void;
  nodePath?: string;
}
