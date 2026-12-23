import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createDesktopKeyMaterial,
  type DesktopKeyMaterial,
  type TrustedBackend,
} from '@agentic-ide/transport-lan';

export interface DesktopIdentity extends DesktopKeyMaterial {
  name: string;
  createdAt: string;
}

interface TrustedFile {
  v: 1;
  activeBackendId: string | null;
  backends: TrustedBackend[];
}

interface IdentityFile extends DesktopKeyMaterial {
  v: 1;
  name: string;
  createdAt: string;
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
    // chmod is not meaningful on Windows; files stay within the per-user profile.
  }
}

/**
 * Durable desktop profile: the machine's Ed25519 identity, AI Boxes the user
 * has paired with, and the list of projects that were open at last shutdown.
 * Lives in a per-user directory, never inside a repository.
 */
export class DesktopProfile {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private get identityPath(): string {
    return path.join(this.root, 'desktop-identity.json');
  }

  private get trustedPath(): string {
    return path.join(this.root, 'trusted-backends.json');
  }

  private get openProjectsPath(): string {
    return path.join(this.root, 'open-projects.json');
  }

  async loadIdentity(defaultName = os.hostname() || 'Desktop'): Promise<DesktopIdentity> {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const saved = readJson<IdentityFile>(this.identityPath);
    if (saved?.deviceId && saved.publicKey && saved.privateKey) {
      return {
        deviceId: saved.deviceId,
        publicKey: saved.publicKey,
        privateKey: saved.privateKey,
        name: saved.name || defaultName,
        createdAt: saved.createdAt ?? new Date().toISOString(),
      };
    }
    const keys = createDesktopKeyMaterial();
    const identity: DesktopIdentity = {
      ...keys,
      name: defaultName,
      createdAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.identityPath, {
      v: 1,
      deviceId: identity.deviceId,
      publicKey: identity.publicKey,
      privateKey: identity.privateKey,
      name: identity.name,
      createdAt: identity.createdAt,
    });
    return identity;
  }

  renameIdentity(identity: DesktopIdentity, name: string): DesktopIdentity {
    const updated: DesktopIdentity = { ...identity, name };
    writeJsonAtomic(this.identityPath, {
      v: 1,
      deviceId: updated.deviceId,
      publicKey: updated.publicKey,
      privateKey: updated.privateKey,
      name: updated.name,
      createdAt: updated.createdAt,
    });
    return updated;
  }

  loadTrusted(): { backends: TrustedBackend[]; activeBackendId: string | null } {
    const saved = readJson<TrustedFile>(this.trustedPath);
    if (!saved || saved.v !== 1 || !Array.isArray(saved.backends)) {
      return { backends: [], activeBackendId: null };
    }
    const backends = saved.backends.filter(
      (entry): entry is TrustedBackend =>
        typeof entry?.backendId === 'string' &&
        typeof entry?.fingerprint === 'string' &&
        typeof entry?.certPem === 'string' &&
        typeof entry?.host === 'string' &&
        typeof entry?.port === 'number',
    );
    const active = backends.some((entry) => entry.backendId === saved.activeBackendId)
      ? saved.activeBackendId
      : backends[0]?.backendId ?? null;
    return { backends, activeBackendId: active };
  }

  saveTrusted(backends: TrustedBackend[], activeBackendId: string | null): void {
    writeJsonAtomic(this.trustedPath, { v: 1, activeBackendId, backends } satisfies TrustedFile);
  }

  loadOpenProjects(): string[] {
    const saved = readJson<{ v: 1; roots: string[] }>(this.openProjectsPath);
    if (!saved || saved.v !== 1 || !Array.isArray(saved.roots)) return [];
    return saved.roots.filter((root) => typeof root === 'string');
  }

  saveOpenProjects(roots: string[]): void {
    writeJsonAtomic(this.openProjectsPath, { v: 1, roots }, 0o600);
  }
}
