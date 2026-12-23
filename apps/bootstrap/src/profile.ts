import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  createServerCertificate,
  generatePairingCode,
  isPairingCodeFormat,
  type PairedDesktop,
  type PairedDeviceStore,
  type ServerCertificate,
} from '@agentic-ide/transport-lan';

export interface InstalledBackend {
  v: 1;
  version: string;
  sha256: string;
  /** Entry file relative to installs/<version>. */
  entry: string;
  installedAt: string;
}

interface DevicesFile {
  v: 1;
  devices: PairedDesktop[];
}

function readJson<T>(filePath: string): T | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function writeJsonAtomic(filePath: string, value: unknown, mode = 0o600): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode });
  renameSync(temporary, filePath);
  try {
    chmodSync(filePath, mode);
  } catch {
    // Ignore on filesystems without POSIX chmod.
  }
}

/**
 * Durable state of the minimal bootstrap agent:
 * - long-term TLS identity (shared with the installed backend so pairing survives handoff),
 * - factory setup code used for the first PAKE pairing,
 * - trusted desktop public keys,
 * - metadata for the installed backend bundle.
 *
 * Nothing here depends on the full backend, Node native modules or SQLite.
 */
export class BootstrapProfile implements PairedDeviceStore {
  readonly dataDir: string;
  readonly backendDataDir: string;
  private certificateValue: ServerCertificate | undefined;
  private setupCodeValue = '';
  private readonly devices = new Map<string, PairedDesktop>();
  private installedValue: InstalledBackend | null = null;
  private lastInstalledSha = new Map<string, InstalledBackend>();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.backendDataDir = path.join(dataDir, 'backend');
  }

  private get identityPath(): string {
    return path.join(this.dataDir, 'server-identity.json');
  }

  private get devicesPath(): string {
    return path.join(this.dataDir, 'devices.json');
  }

  private get setupPath(): string {
    return path.join(this.dataDir, 'setup.json');
  }

  private get installedPath(): string {
    return path.join(this.dataDir, 'installed.json');
  }

  async load(options: { setupCode?: string } = {}): Promise<{ certificate: ServerCertificate; setupCode: string }> {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(path.join(this.dataDir, 'installs'), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(this.dataDir, 'uploads'), { recursive: true, mode: 0o700 });

    const savedCert = readJson<ServerCertificate & { v?: number }>(this.identityPath);
    if (savedCert?.certPem && savedCert.keyPem && savedCert.fingerprint && savedCert.backendId) {
      this.certificateValue = {
        certPem: savedCert.certPem,
        keyPem: savedCert.keyPem,
        fingerprint: savedCert.fingerprint,
        backendId: savedCert.backendId,
      };
    } else {
      this.certificateValue = await createServerCertificate();
      writeJsonAtomic(this.identityPath, this.certificateValue);
    }

    const override = options.setupCode ?? process.env.AGENTIC_SETUP_CODE;
    if (override !== undefined) {
      if (!isPairingCodeFormat(override) || override.replace(/[^0-9]/g, '').length !== 8) {
        throw new Error('AGENTIC_SETUP_CODE must be exactly 8 digits');
      }
      this.setupCodeValue = override.replace(/[^0-9]/g, '');
      if (!readJson<{ setupCode?: string }>(this.setupPath)) {
        writeJsonAtomic(this.setupPath, { v: 1, setupCode: this.setupCodeValue, createdAt: new Date().toISOString() });
      }
    } else {
      const savedSetup = readJson<{ v: 1; setupCode: string }>(this.setupPath);
      if (savedSetup?.setupCode && savedSetup.setupCode.replace(/[^0-9]/g, '').length === 8) {
        this.setupCodeValue = savedSetup.setupCode.replace(/[^0-9]/g, '');
      } else {
        this.setupCodeValue = generatePairingCode();
        writeJsonAtomic(this.setupPath, { v: 1, setupCode: this.setupCodeValue, createdAt: new Date().toISOString() });
      }
    }
    // Human-readable copy for provisioning the printed device label (mode 0600).
    try {
      const labelPath = path.join(this.dataDir, 'setup-code.txt');
      writeFileSync(labelPath, `${this.setupCodeValue}\n`, { encoding: 'utf8', mode: 0o600 });
      chmodSync(labelPath, 0o600);
    } catch {
      // Label file is a convenience; setup.json remains authoritative.
    }

    const savedDevices = readJson<DevicesFile>(this.devicesPath);
    this.devices.clear();
    for (const device of savedDevices?.devices ?? []) {
      if (device?.deviceId && device.publicKey) this.devices.set(device.deviceId, device);
    }

    const installed = readJson<InstalledBackend>(this.installedPath);
    this.installedValue = installed?.v === 1 && installed.version && installed.entry ? installed : null;
    return { certificate: this.certificateValue, setupCode: this.setupCodeValue };
  }

  getCertificate(): ServerCertificate {
    if (!this.certificateValue) throw new Error('Bootstrap profile is not loaded');
    return this.certificateValue;
  }

  get backendId(): string {
    return this.getCertificate().backendId;
  }

  get setupCode(): string {
    if (!this.setupCodeValue) throw new Error('Bootstrap setup code is not loaded');
    return this.setupCodeValue;
  }

  getDevice(deviceId: string): PairedDesktop | undefined {
    return this.devices.get(deviceId);
  }

  listDevices(): PairedDesktop[] {
    return [...this.devices.values()];
  }

  addDevice(device: PairedDesktop): void {
    this.devices.set(device.deviceId, device);
    this.persistDevices();
    this.syncBackendDeviceFile();
  }

  removeDevice(deviceId: string): void {
    if (this.devices.delete(deviceId)) {
      this.persistDevices();
      this.syncBackendDeviceFile();
    }
  }

  revokeDevice(deviceId: string): void {
    this.removeDevice(deviceId);
  }

  async openPairingWindow(): Promise<{ code: string; expiresAt: string }> {
    const code = generatePairingCode();
    const expiresAt = Date.now() + 120000; // 2 minutes
    this.pairingWindow = { code, expiresAt };
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  replaceDevices(devices: PairedDesktop[]): void {
    this.devices.clear();
    for (const device of devices) this.devices.set(device.deviceId, device);
    this.persistDevices();
  }

  private persistDevices(): void {
    writeJsonAtomic(this.devicesPath, { v: 1, devices: this.listDevices() } satisfies DevicesFile);
  }

  /** Writes the backend profile's device list when an installed backend exists. */
  private syncBackendDeviceFile(): void {
    if (!this.installedValue) return;
    try {
      writeJsonAtomic(path.join(this.backendDataDir, 'paired-desktops.json'), {
        v: 1,
        devices: this.listDevices(),
      });
    } catch {
      // The backend directory may not exist yet; it is provisioned at install time.
    }
  }

  /** Reads devices paired through the full backend (e.g. after a crash fallback). */
  syncDevicesFromBackend(): void {
    const saved = readJson<DevicesFile>(path.join(this.backendDataDir, 'paired-desktops.json'));
    if (!saved || saved.v !== 1 || !Array.isArray(saved.devices)) return;
    this.replaceDevices(
      saved.devices.filter((device) => typeof device?.deviceId === 'string' && typeof device?.publicKey === 'string'),
    );
  }

  /** Writes identity and trusted devices into the full backend's data directory. */
  provisionBackendData(): void {
    mkdirSync(this.backendDataDir, { recursive: true, mode: 0o700 });
    const certificate = this.getCertificate();
    writeJsonAtomic(path.join(this.backendDataDir, 'server-identity.json'), {
      certPem: certificate.certPem,
      keyPem: certificate.keyPem,
      fingerprint: certificate.fingerprint,
      backendId: certificate.backendId,
    });
    writeJsonAtomic(path.join(this.backendDataDir, 'paired-desktops.json'), {
      v: 1,
      devices: this.listDevices(),
    });
    writeJsonAtomic(path.join(this.backendDataDir, 'setup.json'), {
      v: 1,
      setupCode: this.setupCode,
    });
  }

  get installed(): InstalledBackend | null {
    return this.installedValue;
  }

  setInstalled(installed: InstalledBackend): void {
    this.installedValue = installed;
    writeJsonAtomic(this.installedPath, installed);
  }

  clearInstalled(): void {
    this.installedValue = null;
    try {
      rmSync(this.installedPath, { force: true });
    } catch {
      // Best effort.
    }
  }

  installDirectory(version: string): string {
    return path.join(this.dataDir, 'installs', version);
  }
}
