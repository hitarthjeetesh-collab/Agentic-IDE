import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { ArchiveError, collectRegularFiles, inspectReleaseArchive } from '../src/tar';
import {
  canonicalJson,
  createReleaseSigningKey,
  keyIdForPublicKey,
  parseTrustedKeys,
  signReleaseManifest,
  verifyReleaseManifest,
} from '../src/canonical';

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'agentic-updater-security-'));
  tempRoots.push(directory);
  return directory;
}

describe('release signing', () => {
  const payload = {
    manifestVersion: 1 as const,
    product: 'desktop' as const,
    version: '0.2.0',
    platform: 'linux-test',
    releasedAt: '2026-01-01T00:00:00.000Z',
    notes: 'Test release',
    package: { filename: 'agentic-desktop-0.2.0-linux-test.tar.gz', size: 123, sha256: 'a'.repeat(64) },
    files: [{ path: 'main.cjs', size: 10, sha256: 'b'.repeat(64) }],
    entry: 'main.cjs',
    healthCheck: 'main.cjs',
    buildId: 'test-build',
  };

  it('signs canonical JSON and verifies only pinned keys', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}',
    );
    const key = createReleaseSigningKey();
    const other = createReleaseSigningKey();
    expect(key.keyId).toBe(keyIdForPublicKey(key.publicKey));

    const signed = signReleaseManifest(payload, key);
    expect(verifyReleaseManifest(signed, [{ keyId: key.keyId, publicKey: key.publicKey }])).toEqual({
      ok: true,
      keyId: key.keyId,
    });
    expect(
      verifyReleaseManifest(signed, [{ keyId: other.keyId, publicKey: other.publicKey }]).ok,
    ).toBe(false);
    expect(verifyReleaseManifest(signed, []).ok).toBe(false);

    const tampered = {
      ...signed,
      payload: { ...signed.payload, notes: 'changed after signing' },
    };
    const tamperedResult = verifyReleaseManifest(tampered, [{ keyId: key.keyId, publicKey: key.publicKey }]);
    expect(tamperedResult.ok).toBe(false);
    const forgedSignature = {
      ...signed,
      signature: { ...signed.signature, value: Buffer.from('not a real signature').toString('base64') },
    };
    expect(verifyReleaseManifest(forgedSignature, [{ keyId: key.keyId, publicKey: key.publicKey }]).ok).toBe(false);
  });

  it('parses pinned key lists and rejects malformed keys', () => {
    const key = createReleaseSigningKey();
    expect(parseTrustedKeys({ v: 1, keys: [{ keyId: key.keyId, publicKey: key.publicKey }] })).toEqual([
      { keyId: key.keyId, publicKey: key.publicKey },
    ]);
    expect(() => parseTrustedKeys({ v: 1, keys: [{ keyId: 'bad', publicKey: 'not-a-key' }] })).toThrow();
    expect(() => parseTrustedKeys({ v: 1, keys: [] })).toThrow();
  });
});

describe('archive safety', () => {
  it('rejects traversal, absolute, drive-letter and non-POSIX paths in manifests', async () => {
    const { validateRelativeFilePath } = await import('../src/tar');
    expect(validateRelativeFilePath('renderer/index.html')).toBe(true);
    expect(validateRelativeFilePath('main.cjs')).toBe(true);
    for (const unsafe of [
      '',
      '/etc/passwd',
      'C:\\Windows\\system.ini',
      '..\\evil',
      'a/../../evil',
      './main.cjs',
      'a//b',
      'a/\n',
      'a\\b',
    ]) {
      expect(validateRelativeFilePath(unsafe), unsafe).toBe(false);
    }
  });

  it('lists a safe archive and rejects symlink entries before extraction', async () => {
    const root = tempDir();
    const staging = path.join(root, 'staging');
    mkdirSync(path.join(staging, 'renderer'), { recursive: true });
    writeFileSync(path.join(staging, 'main.cjs'), 'console.log("ok");\n');
    writeFileSync(path.join(staging, 'renderer', 'index.html'), '<div id="root"></div>\n');
    const safeArchive = path.join(root, 'safe.tar.gz');
    execFileSync('tar', ['-czf', safeArchive, '-C', staging, 'main.cjs', 'renderer/index.html'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const entries = await inspectReleaseArchive(safeArchive);
    expect(entries.sort()).toEqual(['main.cjs', 'renderer/index.html']);

    const linkStaging = path.join(root, 'link-staging');
    mkdirSync(linkStaging, { recursive: true });
    writeFileSync(path.join(linkStaging, 'main.cjs'), 'console.log("ok");\n');
    symlinkSync('main.cjs', path.join(linkStaging, 'alias.cjs'));
    const linkArchive = path.join(root, 'link.tar.gz');
    // Directory recursion is avoided by naming entries; tar records the symlink
    // as a link entry which the updater must reject.
    execFileSync('tar', ['-czf', linkArchive, '-C', linkStaging, 'main.cjs', 'alias.cjs'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await expect(inspectReleaseArchive(linkArchive)).rejects.toMatchObject({ code: 'UNSAFE_ARCHIVE' });

    const extracted = path.join(root, 'extracted');
    mkdirSync(extracted, { recursive: true });
    writeFileSync(path.join(extracted, 'main.cjs'), 'ok');
    symlinkSync('main.cjs', path.join(extracted, 'alias.cjs'));
    try {
      collectRegularFiles(extracted);
      expect.unreachable('collectRegularFiles should reject symlinks');
    } catch (error) {
      expect(error).toBeInstanceOf(ArchiveError);
      expect((error as ArchiveError).code).toBe('UNSAFE_ARCHIVE');
    }
  });
});
