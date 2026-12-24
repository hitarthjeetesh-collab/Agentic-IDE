import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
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

function run(command: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      const out = Buffer.concat(stdout).toString('utf8');
      const err = Buffer.concat(stderr).toString('utf8');
      if (code === 0) resolve({ stdout: out, stderr: err });
      else reject(new Error(err.trim() || `${command} exited with ${code ?? 1}`));
    });
  });
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function validateArchiveEntry(name: string): boolean {
  const normalized = name.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normalized || normalized === '.') return false;
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false;
  const segments = normalized.split('/');
  return !segments.includes('..');
}

function validateEntryPath(entry: string): boolean {
  if (!entry || entry.startsWith('/') || entry.startsWith('\\') || /^[a-zA-Z]:/.test(entry)) return false;
  const segments = entry.split(/[\\/]/);
  return !segments.includes('..') && !segments.includes('');
}

/**
 * Handles chunked uploads of a signed/hashed backend bundle and installs it
 * into a versioned directory. Extraction is restricted to regular files and
 * directories inside a temporary folder; symlinks, hardlinks and path traversal
 * entries are rejected before tar runs.
 */
export class BootstrapInstaller {
  private readonly uploads = new Map<string, Upload>();

  constructor(private readonly dataDir: string) {}

  private get uploadsDir(): string {
    return path.join(this.dataDir, 'uploads');
  }

  private get installsDir(): string {
    return path.join(this.dataDir, 'installs');
  }

  begin(params: { version: string; sha256: string; size: number; filename: string }): {
    uploadId: string;
    chunkSize: number;
  } {
    if (this.uploads.size >= MAX_ACTIVE_UPLOADS) {
      throw new InstallerError('CONFLICT', 'Too many backend uploads are in progress');
    }
    mkdirSync(this.uploadsDir, { recursive: true, mode: 0o700 });
    const uploadId = randomUUID();
    const filePath = path.join(this.uploadsDir, `${uploadId}.part`);
    writeFileSync(filePath, Buffer.alloc(0), { mode: 0o600 });
    this.uploads.set(uploadId, {
      id: uploadId,
      filePath,
      version: params.version,
      filename: params.filename,
      sha256: params.sha256,
      size: params.size,
      received: 0,
      createdAt: Date.now(),
    });
    return { uploadId, chunkSize: UPLOAD_CHUNK_SIZE };
  }

  chunk(uploadId: string, offset: number, base64: string): { received: number } {
    const upload = this.requireUpload(uploadId);
    if (offset !== upload.received) {
      throw new InstallerError('INVALID_PARAMS', 'Upload offset does not match the received length');
    }
    const data = Buffer.from(base64, 'base64');
    if (data.length === 0) throw new InstallerError('INVALID_PARAMS', 'Empty upload chunk');
    if (upload.received + data.length > upload.size) {
      throw new InstallerError('INVALID_PARAMS', 'Upload exceeds the declared artifact size');
    }
    appendFileSync(upload.filePath, data);
    upload.received += data.length;
    return { received: upload.received };
  }

  abort(uploadId: string): void {
    const upload = this.uploads.get(uploadId);
    if (!upload) return;
    this.uploads.delete(uploadId);
    try {
      unlinkSync(upload.filePath);
    } catch {
      // Ignore missing temp file.
    }
  }

  async finish(uploadId: string): Promise<InstalledBackend> {
    const upload = this.requireUpload(uploadId);
    try {
      if (upload.received !== upload.size) {
        throw new InstallerError('FAILED', `Upload incomplete: received ${upload.received} of ${upload.size} bytes`);
      }
      const actualHash = await sha256File(upload.filePath);
      if (actualHash !== upload.sha256) {
        throw new InstallerError('FAILED', 'Artifact checksum did not match the uploaded backend bundle');
      }

      const listed = await run('tar', ['-tzf', upload.filePath]);
      const names = listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
      if (names.length === 0) throw new InstallerError('FAILED', 'Backend bundle is empty');
      if (names.length > 20_000) throw new InstallerError('FAILED', 'Backend bundle contains too many files');
      for (const name of names) {
        if (!validateArchiveEntry(name)) {
          throw new InstallerError('FAILED', 'Backend bundle contains an unsafe path');
        }
      }
      const verbose = await run('tar', ['-tvzf', upload.filePath]);
      for (const line of verbose.stdout.split('\n')) {
        if (!line.trim()) continue;
        const kind = line[0];
        if (kind !== '-' && kind !== 'd') {
          throw new InstallerError('FAILED', 'Backend bundle may contain only regular files and directories');
        }
      }

      mkdirSync(this.installsDir, { recursive: true, mode: 0o700 });
      const temporary = mkdtempSync(path.join(this.installsDir, '.extract-'));
      try {
        await run('tar', ['-xzf', upload.filePath, '-C', temporary]);
        const manifestPath = path.join(temporary, 'manifest.json');
        if (!existsSync(manifestPath)) throw new InstallerError('FAILED', 'Backend bundle is missing manifest.json');
        const manifest = manifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')));
        if (!manifest.success) throw new InstallerError('FAILED', 'Backend bundle manifest is invalid');
        if (manifest.data.version !== upload.version) {
          throw new InstallerError('FAILED', 'Backend bundle version does not match the requested version');
        }
        if (!validateEntryPath(manifest.data.entry)) {
          throw new InstallerError('FAILED', 'Backend entry point path is unsafe');
        }
        const entryPath = path.join(temporary, manifest.data.entry);
        if (!existsSync(entryPath) || !statSync(entryPath).isFile()) {
          throw new InstallerError('FAILED', 'Backend entry point is missing from the bundle');
        }
        const realEntry = realpathSync(entryPath);
        if (!realEntry.startsWith(`${realpathSync(temporary)}${path.sep}`)) {
          throw new InstallerError('FAILED', 'Backend entry point escapes the bundle');
        }

        const target = path.join(this.installsDir, upload.version);
        rmSync(target, { recursive: true, force: true });
        renameSync(temporary, target);
        copyFileSync(upload.filePath, path.join(target, 'artifact.tar.gz'));
        return {
          v: 1,
          version: upload.version,
          sha256: upload.sha256,
          entry: manifest.data.entry,
          installedAt: new Date().toISOString(),
        };
      } catch (error) {
        rmSync(temporary, { recursive: true, force: true });
        if (error instanceof InstallerError) throw error;
        throw new InstallerError('FAILED', `Could not unpack backend bundle: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    } finally {
      this.abort(uploadId);
    }
  }

  private requireUpload(uploadId: string): Upload {
    const upload = this.uploads.get(uploadId);
    if (!upload) throw new InstallerError('NOT_FOUND', 'Unknown or expired upload');
    return upload;
  }
}
