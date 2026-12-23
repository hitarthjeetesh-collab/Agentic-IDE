import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, execSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { InstalledBackend } from './profile';

export const UPLOAD_CHUNK_SIZE = 256 * 1024;
const MAX_ACTIVE_UPLOADS = 2;

const manifestSchema = z
  .object({
    name: z.literal('agentic-backend'),
    version: z.string().min(1).max(64),
    entry: z.string().min(1).max(200),
  })
  .strict();

interface Upload {
  id: string;
  filePath: string;
  version: string;
  filename: string;
  sha256: string;
  size: number;
  received: number;
  createdAt: number;
}

export class InstallerError extends Error {
  constructor(
    readonly code: 'INVALID_PARAMS' | 'NOT_FOUND' | 'FAILED' | 'CONFLICT',
    message: string,
  ) {
    super(message);
    this.name = 'InstallerError';
  }
}

export class BootstrapInstaller {
  readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(path.join(dataDir, 'installs'), { recursive: true });
    mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
  }

  begin(params: {
    version: string;
    sha256: string;
    size: number;
    filename: string;
  }): { uploadId: string; chunkSize: number } {
    const uploadId = randomUUID();
    const filePath = path.join(this.dataDir, 'uploads', `${uploadId}.part`);
    writeFileSync(filePath, '');
    this.activeUploads.set(uploadId, {
      id: uploadId,
      filePath,
      version: params.version,
      sha256: params.sha256,
      size: params.size,
      filename: params.filename,
      received: 0,
      createdAt: Date.now(),
    });
    return { uploadId, chunkSize: UPLOAD_CHUNK_SIZE };
  }

  chunk(uploadId: string, offset: number, data: string): void {
    const upload = this.activeUploads.get(uploadId);
    if (!upload) throw new InstallerError('NOT_FOUND', 'Unknown or expired upload');

    const expectedOffset = upload.received;
    if (offset !== expectedOffset) {
      throw new InstallerError('INVALID_PARAMS', `Expected offset ${expectedOffset}, got ${offset}`);
    }

    const bytes = Buffer.from(data, 'base64');
    if (upload.received + bytes.length > upload.size) {
      throw new InstallerError('FAILED', 'Chunk exceeds declared size');
    }

    appendFileSync(upload.filePath, bytes);
    upload.received += bytes.length;
  }

  async finish(uploadId: string): Promise<{ v: number; version: string; entry: string; sha256: string }> {
    const upload = this.activeUploads.get(uploadId);
    if (!upload) throw new InstallerError('NOT_FOUND', 'Unknown upload');

    // Verify checksum
    const actualHash = this.computeHash(upload.filePath);
    if (actualHash !== upload.sha256) {
      throw new InstallerError('FAILED', 'Checksum mismatch');
    }

    // Validate tar contents
    const stagingDir = path.join(this.dataDir, 'staging', uploadId);
    mkdirSync(stagingDir, { recursive: true });
    execFileSync('tar', ['-xzf', upload.filePath, '-C', stagingDir]);

    // Validate manifest
    const manifestPath = path.join(stagingDir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest.name !== 'agentic-backend') {
      throw new InstallerError('FAILED', 'Manifest name must be agentic-backend');
    }
    if (manifest.version !== upload.version) {
      throw new InstallerError('FAILED', 'Manifest version does not match upload version');
    }
    if (!manifest.entry) {
      throw new InstallerError('FAILED', 'Entry point is missing');
    }
    if (manifest.entry.startsWith('..') || manifest.entry.startsWith('/')) {
      throw new InstallerError('FAILED', 'Entry point path is unsafe');
    }

    // Check entry point exists
    const entryPath = path.join(stagingDir, manifest.entry);
    if (!existsSync(entryPath)) {
      throw new InstallerError('FAILED', 'Entry point not found in bundle');
    }

    // Install to versioned directory
    const installDir = path.join(this.dataDir, 'installs', upload.version);
    mkdirSync(installDir, { recursive: true });
    copyFileSync(upload.filePath, path.join(installDir, 'artifact.tar.gz'));
    execSync(`cp -r ${stagingDir}/* ${installDir}/`);

    return {
      v: 1,
      version: upload.version,
      entry: manifest.entry,
      sha256: upload.sha256,
    };
  }

  async abort(uploadId: string): Promise<void> {
    const upload = this.activeUploads.get(uploadId);
    if (!upload) return;
    try { unlinkSync(upload.filePath); } catch {}
    this.activeUploads.delete(uploadId);
  }

  async stop(): Promise<void> {
    // No active resources to clean up for now
  }

  private computeHash(filePath: string): string {
    const hash = createHash('sha256');
    hash.update(readFileSync(filePath));
    return hash.digest('hex');
  }

  private activeUploads = new Map<string, Upload>();
}
