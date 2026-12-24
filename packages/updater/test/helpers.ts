import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type ReleaseFile,
  type ReleaseManifestPayload,
  type SignedReleaseManifest,
  type UpdatePackageChunkParams,
  type UpdatePackageChunkResult,
  type UpdateProduct,
} from '@agentic-ide/contracts';
import {
  createReleaseSigningKey,
  signReleaseManifest,
  type ReleaseSigningKey,
  type TrustedReleaseKey,
} from '../src';

export const TEST_PLATFORM = 'linux-test';

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function tempDir(prefix = 'agentic-updater-'): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition');
    await sleep(10);
  }
}

export function defaultReleaseFiles(version: string): Record<string, string> {
  return {
    'main.cjs': `console.log('Agentic IDE ${version}');\n`,
    'preload.cjs': `console.log('preload ${version}');\n`,
    'renderer/index.html': `<!doctype html><div id="root"></div><script src="./assets/app.js"></script>\n`,
    'renderer/assets/app.js': `console.log('renderer ${version}');\n`,
    'health.cjs': 'process.exit(0);\n',
    'version.json': `${JSON.stringify({ version }, null, 2)}\n`,
  };
}

export function makeArchive(files: Record<string, string | Buffer>): Buffer {
  const staging = tempDir('agentic-release-staging-');
  const archiveDir = tempDir('agentic-release-archive-');
  try {
    const names = Object.keys(files).sort();
    for (const name of names) {
      const full = path.join(staging, name);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, files[name]!);
    }
    const archivePath = path.join(archiveDir, 'package.tar.gz');
    execFileSync('tar', ['-czf', archivePath, '-C', staging, ...names], { stdio: ['ignore', 'pipe', 'pipe'] });
    return readFileSync(archivePath);
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(archiveDir, { recursive: true, force: true });
  }
}

export function buildSignedManifest(options: {
  version: string;
  archive: Buffer;
  files: Record<string, string | Buffer>;
  key: ReleaseSigningKey;
  platform?: string;
  product?: UpdateProduct;
  notes?: string;
}): SignedReleaseManifest {
  const platform = options.platform ?? TEST_PLATFORM;
  const product = options.product ?? 'desktop';
  const archive = options.archive;
  const fileEntries: ReleaseFile[] = Object.keys(options.files)
    .sort()
    .map((filePath) => {
      const content = options.files[filePath]!;
      const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      return { path: filePath, size: buffer.length, sha256: sha256(buffer) };
    });
  const payload: ReleaseManifestPayload = {
    manifestVersion: 1,
    product,
    version: options.version,
    platform,
    releasedAt: new Date().toISOString(),
    notes: options.notes ?? `Agentic IDE ${options.version}`,
    package: {
      filename: `agentic-${product}-${options.version}-${platform}.tar.gz`,
      size: archive.length,
      sha256: sha256(archive),
    },
    files: fileEntries,
    entry: 'main.cjs',
    healthCheck: 'health.cjs',
    buildId: `${options.version}-${platform}-${sha256(archive).slice(0, 12)}`,
  };
  return signReleaseManifest(payload, options.key);
}

export interface ReleaseFixture {
  key: ReleaseSigningKey;
  trustedKey: TrustedReleaseKey;
  archive: Buffer;
  manifest: SignedReleaseManifest;
  files: Record<string, string>;
}

export function makeRelease(options: {
  version?: string;
  files?: Record<string, string>;
  key?: ReleaseSigningKey;
  platform?: string;
  large?: boolean;
  notes?: string;
} = {}): ReleaseFixture {
  const version = options.version ?? '0.2.0';
  const platform = options.platform ?? TEST_PLATFORM;
  const key = options.key ?? createReleaseSigningKey();
  const files = { ...defaultReleaseFiles(version), ...(options.files ?? {}) };
  if (options.large) {
    // Random base64 does not compress well, ensuring multi-chunk downloads.
    files['assets/payload.bin'] = randomBytes(24_000).toString('base64');
  }
  const archive = makeArchive(files);
  const manifest = buildSignedManifest({
    version,
    archive,
    files,
    key,
    platform,
    ...(options.notes !== undefined ? { notes: options.notes } : {}),
  });
  return {
    key,
    trustedKey: { keyId: key.keyId, publicKey: key.publicKey },
    archive,
    manifest,
    files,
  };
}

export function chunkResult(
  params: UpdatePackageChunkParams,
  archive: Buffer,
  manifest: SignedReleaseManifest,
): UpdatePackageChunkResult {
  const slice = archive.subarray(params.offset, Math.min(archive.length, params.offset + params.length));
  return {
    product: params.product,
    platform: params.platform,
    version: params.version,
    offset: params.offset,
    data: slice.toString('base64'),
    eof: params.offset + slice.length >= archive.length,
    size: archive.length,
    sha256: manifest.payload.package.sha256,
  };
}
