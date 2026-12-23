import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BootstrapInstaller, InstallerError, UPLOAD_CHUNK_SIZE } from '../src/installer';

const roots: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function sha256(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function makeTar(files: Record<string, string>, options?: { symlinks?: Record<string, string>; transform?: string }): string {
  const staging = tempDir('agentic-tar-stage-');
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(staging, name);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  for (const [name, target] of Object.entries(options?.symlinks ?? {})) {
    const full = path.join(staging, name);
    mkdirSync(path.dirname(full), { recursive: true });
    symlinkSync(target, full);
  }
  const archive = path.join(tempDir('agentic-tar-'), 'bundle.tar.gz');
  const args = ['-czf', archive, '-C', staging];
  if (options?.transform) args.push(`--transform=${options.transform}`);
  args.push(...readdirSync(staging));
  execFileSync('tar', args);
  return archive;
}

function goodBundle(version = '1.2.3', extra: Record<string, string> = {}): string {
  return makeTar({
    'manifest.json': JSON.stringify({ name: 'agentic-backend', version, entry: 'backend.mjs' }, null, 2),
    'backend.mjs': 'console.log("backend");\n',
    ...extra,
  });
}

function upload(installer: BootstrapInstaller, archive: string, version: string, declaredHash?: string) {
  const bytes = readFileSync(archive);
  const begun = installer.begin({
    version,
    sha256: declaredHash ?? sha256(archive),
    size: bytes.length,
    filename: path.basename(archive),
  });
  for (let offset = 0; offset < bytes.length; offset += UPLOAD_CHUNK_SIZE) {
    installer.chunk(begun.uploadId, offset, bytes.subarray(offset, offset + UPLOAD_CHUNK_SIZE).toString('base64'));
  }
  return begun.uploadId;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('bootstrap backend installer', () => {
  it('verifies, extracts and installs a valid bundle into a versioned directory', async () => {
    const dataDir = tempDir('agentic-install-');
    const installer = new BootstrapInstaller(dataDir);
    const archive = goodBundle('1.2.3', { 'node_modules/dep/index.js': 'module.exports = 1;\n' });
    const uploadId = upload(installer, archive, '1.2.3');
    const installed = await installer.finish(uploadId);
    expect(installed).toMatchObject({ v: 1, version: '1.2.3', entry: 'backend.mjs', sha256: sha256(archive) });
    const installDir = path.join(dataDir, 'installs', '1.2.3');
    expect(readFileSync(path.join(installDir, 'backend.mjs'), 'utf8')).toContain('backend');
    expect(readFileSync(path.join(installDir, 'node_modules/dep/index.js'), 'utf8')).toContain('module.exports');
    expect(existsSync(path.join(installDir, 'artifact.tar.gz'))).toBe(true);
    expect(existsSync(path.join(dataDir, 'uploads', `${uploadId}.part`))).toBe(false);
  });

  it('rejects a checksum mismatch and leaves no installed version', async () => {
    const dataDir = tempDir('agentic-install-');
    const installer = new BootstrapInstaller(dataDir);
    const archive = goodBundle('1.0.0');
    const uploadId = upload(installer, archive, '1.0.0', '0'.repeat(64));
    await expect(installer.finish(uploadId)).rejects.toMatchObject({
      code: 'FAILED',
      message: expect.stringContaining('checksum'),
    });
    expect(existsSync(path.join(dataDir, 'installs', '1.0.0'))).toBe(false);
    expect(() => installer.chunk(uploadId, 0, 'AAAA')).toThrow(InstallerError);
  });

  it('rejects path traversal entries before extraction', async () => {
    const dataDir = tempDir('agentic-install-');
    const installer = new BootstrapInstaller(dataDir);
    const archive = makeTar(
      {
        'manifest.json': JSON.stringify({ name: 'agentic-backend', version: '2.0.0', entry: 'backend.mjs' }),
        'backend.mjs': 'console.log(1);\n',
      },
      { transform: 's#^#../#' },
    );
    const uploadId = upload(installer, archive, '2.0.0');
    await expect(installer.finish(uploadId)).rejects.toMatchObject({
      code: 'FAILED',
      message: expect.stringContaining('unsafe path'),
    });
    expect(existsSync(path.join(dataDir, 'installs', '2.0.0'))).toBe(false);
  });

  it('rejects symlinks in the archive', async () => {
    const dataDir = tempDir('agentic-install-');
    const installer = new BootstrapInstaller(dataDir);
    const archive = makeTar(
      {
        'manifest.json': JSON.stringify({ name: 'agentic-backend', version: '2.1.0', entry: 'backend.mjs' }),
        'backend.mjs': 'console.log(1);\n',
      },
      { symlinks: { escape: '/etc/passwd' } },
    );
    const uploadId = upload(installer, archive, '2.1.0');
    await expect(installer.finish(uploadId)).rejects.toMatchObject({
      code: 'FAILED',
      message: expect.stringContaining('regular files and directories'),
    });
  });

  it('enforces manifest identity, version and entry point', async () => {
    const dataDir = tempDir('agentic-install-');
    const installer = new BootstrapInstaller(dataDir);

    const wrongVersion = upload(installer, goodBundle('1.0.0'), '9.9.9');
    await expect(installer.finish(wrongVersion)).rejects.toMatchObject({
      code: 'FAILED',
      message: expect.stringContaining('version does not match'),
    });

    const wrongName = makeTar({
      'manifest.json': JSON.stringify({ name: 'something-else', version: '1.0.0', entry: 'backend.mjs' }),
      'backend.mjs': 'console.log(1);\n',
    });
    await expect(installer.finish(upload(installer, wrongName, '1.0.0'))).rejects.toMatchObject({
      code: 'FAILED',
      message: expect.stringContaining('manifest is invalid'),
    });

    const missingEntry = makeTar({
      'manifest.json': JSON.stringify({ name: 'agentic-backend', version: '1.0.0', entry: 'missing.mjs' }),
      'backend.mjs': 'console.log(1);\n',
    });
    await expect(installer.finish(upload(installer, missingEntry, '1.0.0'))).rejects.toMatchObject({
      code: 'FAILED',
      message: expect.stringContaining('entry point is missing'),
    });

    const unsafeEntry = makeTar({
      'manifest.json': JSON.stringify({ name: 'agentic-backend', version: '1.0.0', entry: '../outside.mjs' }),
      'backend.mjs': 'console.log(1);\n',
    });
    await expect(installer.finish(upload(installer, unsafeEntry, '1.0.0'))).rejects.toMatchObject({
      code: 'FAILED',
      message: expect.stringContaining('entry point path is unsafe'),
    });
  });

  it('rejects out-of-order chunks, oversized uploads and incomplete uploads', async () => {
    const dataDir = tempDir('agentic-install-');
    const installer = new BootstrapInstaller(dataDir);
    const begun = installer.begin({
      version: '3.0.0',
      sha256: 'a'.repeat(64),
      size: 2,
      filename: 'bundle.tar.gz',
    });
    expect(() => installer.chunk(begun.uploadId, 5, 'AAAA')).toThrow(/offset/i);
    expect(() => installer.chunk(begun.uploadId, 0, Buffer.alloc(2).toString('base64'))).not.toThrow();
    expect(() => installer.chunk(begun.uploadId, 2, 'AAAA')).toThrow(/exceeds/i);

    const incomplete = installer.begin({
      version: '3.0.2',
      sha256: 'c'.repeat(64),
      size: 100,
      filename: 'bundle.tar.gz',
    });
    installer.chunk(incomplete.uploadId, 0, Buffer.alloc(10).toString('base64'));
    await expect(installer.finish(incomplete.uploadId)).rejects.toMatchObject({
      code: 'FAILED',
      message: expect.stringContaining('incomplete'),
    });
    // An upload cannot be resumed or finished after abort.
    const again = installer.begin({ version: '3.0.1', sha256: 'b'.repeat(64), size: 10, filename: 'x.tar.gz' });
    installer.abort(again.uploadId);
    expect(() => installer.chunk(again.uploadId, 0, 'AAAA')).toThrow(/Unknown or expired/);
  });
});
