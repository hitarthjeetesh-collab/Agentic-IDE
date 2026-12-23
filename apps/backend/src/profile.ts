import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  createServerCertificate,
  generatePairingCode,
  type PairedDesktop,
  type PairedDeviceStore,
  type ServerCertificate,
} from '@agentic-ide/transport-lan';

function readJson<T>(filePath: string): T | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function writeJsonAtomic(filePath: string, value: unknown, mode?: number): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: mode ?? 0o600 });
  renameSync(temporary, filePath);
  try {
    chmodSync(filePath, mode ?? 0o600);
  } catch {
    // chmod is a no-op on Windows; profile files remain per-user.
  }
}

/** Durable AI Box identity: TLS certificate/key and paired desktop public keys. */
export class BackendProfile implements PairedDeviceStore {
  readonly dataDir: string;
  private certificate: ServerCertificate | undefined;
  private setupCodeValue = '';
  private readonly devices = new Map<string, PairedDesktop>();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  private get certificatePath(): string {
    return path.join(this.dataDir, 'server-identity.json');
  }

  private get devicesPath(): string {
    return path.join(this.dataDir, 'paired-desktops.json');
  }

  private get setupPath(): string {
    return path.join(this.dataDir, 'setup.json');
  }

  /** Factory setup code, normally provisioned by the bootstrap agent. */
  get setupCode(): string {
    return this.setupCodeValue;
  }

  async load(): Promise<{ certificate: ServerCertificate; backendId: string }> {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const savedCert = readJson<ServerCertificate>(this.certificatePath);
    if (savedCert?.certPem && savedCert.keyPem && savedCert.fingerprint && savedCert.backendId) {
      this.certificate = savedCert;
    } else {
      this.certificate = await createServerCertificate();
      writeJsonAtomic(this.certificatePath, this.certificate, 0o600);
    }
    const savedSetup = readJson<{ v: 1; setupCode?: string }>(this.setupPath);
    const existingSetup = savedSetup?.setupCode?.replace(/[^0-9]/g, '');
    if (existingSetup && existingSetup.length === 8) {
      this.setupCodeValue = existingSetup;
    } else {
      this.setupCodeValue = generatePairingCode();
      writeJsonAtomic(this.setupPath, { v: 1, setupCode: this.setupCodeValue }, 0o600);
    }
    const savedDevices = readJson<{ v: 1; devices: PairedDesktop[] }>(this.devicesPath);
    this.devices.clear();
    for (const device of savedDevices?.devices ?? []) this.devices.set(device.deviceId, device);
    return { certificate: this.certificate, backendId: this.certificate.backendId };
  }

  getCertificate(): ServerCertificate {
    if (!this.certificate) throw new Error('Backend profile is not loaded');
    return this.certificate;
  }

  getDevice(deviceId: string): PairedDesktop | undefined {
    return this.devices.get(deviceId);
  }

  listDevices(): PairedDesktop[] {
    return [...this.devices.values()];
  }

  addDevice(device: PairedDesktop): void {
    this.devices.set(device.deviceId, device);
    writeJsonAtomic(this.devicesPath, { v: 1, devices: [...this.devices.values()] });
  }

  removeDevice(deviceId: string): void {
    this.devices.delete(deviceId);
    writeJsonAtomic(this.devicesPath, { v: 1, devices: [...this.devices.values()] });
  }
}
