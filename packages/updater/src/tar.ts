import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';

export class ArchiveError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ArchiveError';
  }
}

export function runTar(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => reject(error));
    child.on('close', (code) => {
      const out = Buffer.concat(stdout).toString('utf8');
      const err = Buffer.concat(stderr).toString('utf8');
      if (code === 0) resolve({ stdout: out, stderr: err });
      else reject(new ArchiveError('TAR_FAILED', err.trim() || `tar exited with ${code ?? 1}`));
    });
  });
}

function normalizedEntryName(name: string): string {
  return name.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

export function validateArchiveEntry(name: string): boolean {
  const normalized = normalizedEntryName(name);
  if (!normalized || normalized === '.') return false;
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false;
  const segments = normalized.split('/');
  return !segments.includes('..') && !segments.includes('');
}

export function validateRelativeFilePath(value: string): boolean {
  if (!value || value.startsWith('/') || value.includes('\\') || /^[a-zA-Z]:/.test(value)) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  const segments = value.split('/');
  return !segments.includes('..') && !segments.includes('.') && !segments.includes('');
}

/**
 * Lists and validates an update archive before extraction. Only regular files
 * and directories with relative, traversal-free paths are permitted.
 */
export async function inspectReleaseArchive(archivePath: string): Promise<string[]> {
  const listed = await runTar(['-tzf', archivePath]);
  const names = listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (names.length === 0) throw new ArchiveError('EMPTY_ARCHIVE', 'Update package is empty');
  if (names.length > 20_000) throw new ArchiveError('TOO_MANY_FILES', 'Update package contains too many entries');
  for (const name of names) {
    if (!validateArchiveEntry(name)) {
      throw new ArchiveError('UNSAFE_ARCHIVE', 'Update package contains an unsafe path');
    }
  }
  const verbose = await runTar(['-tvzf', archivePath]);
  let count = 0;
  for (const line of verbose.stdout.split('\n')) {
    if (!line.trim()) continue;
    count += 1;
    const kind = line[0];
    if (kind !== '-' && kind !== 'd') {
      throw new ArchiveError('UNSAFE_ARCHIVE', 'Update package may contain only regular files and directories');
    }
  }
  if (count !== names.length) {
    throw new ArchiveError('ARCHIVE_INVALID', 'Update package listing could not be validated');
  }
  return names;
}

export async function extractReleaseArchive(archivePath: string, destination: string): Promise<string[]> {
  const names = await inspectReleaseArchive(archivePath);
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  try {
    await runTar(['-xzf', archivePath, '-C', destination]);
  } catch (error) {
    rmSync(destination, { recursive: true, force: true });
    if (error instanceof ArchiveError) throw error;
    throw new ArchiveError('EXTRACT_FAILED', `Could not unpack update package: ${error instanceof Error ? error.message : String(error)}`);
  }
  return names;
}

/** Recursively lists regular files under root as sorted POSIX-relative paths. */
export function collectRegularFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const info = lstatSync(full);
      if (info.isSymbolicLink()) {
        throw new ArchiveError('UNSAFE_ARCHIVE', `Extracted release contains a symbolic link: ${relative}`);
      }
      if (info.isDirectory()) {
        walk(full, relative);
      } else if (info.isFile()) {
        files.push(relative);
      } else {
        throw new ArchiveError('UNSAFE_ARCHIVE', `Extracted release contains a non-regular file: ${relative}`);
      }
    }
  };
  walk(root, '');
  return files.sort();
}

export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}
