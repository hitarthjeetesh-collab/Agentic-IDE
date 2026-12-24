import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signReleaseManifest } from '@agentic-ide/updater';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (!value) {
    console.error(`Missing value for --${name}`);
    process.exit(1);
  }
  return value;
}

const desktopRoot = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(desktopRoot, '../..');
const dist = path.join(desktopRoot, 'dist');
if (!existsSync(path.join(dist, 'main.cjs'))) {
  console.error('Desktop dist is missing. Run "npm run build:desktop" first.');
  process.exit(1);
}

const desktopPkg = JSON.parse(readFileSync(path.join(desktopRoot, 'package.json'), 'utf8'));
const version = arg('version', desktopPkg.version);
const platform = arg('platform', `${process.platform}-${process.arch}`);
const outRoot = path.resolve(arg('out', path.join(repoRoot, 'release-feed')));
const keyPath = path.resolve(arg('key', path.join(repoRoot, 'release', 'dev-signing-key.json')));
const notes = arg('notes', `Agentic IDE ${version}`);

if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`Invalid release version: ${version}`);
  process.exit(1);
}
if (!/^[a-z0-9]+-[a-z0-9_]+$/.test(platform)) {
  console.error(`Invalid platform tag: ${platform}. Use e.g. win32-x64 or linux-arm64.`);
  process.exit(1);
}

const key = JSON.parse(readFileSync(keyPath, 'utf8'));
if (!key.keyId || !key.privateKey || !key.publicKey) {
  console.error(`Release key file ${keyPath} is incomplete.`);
  process.exit(1);
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function collectFiles(root, prefix = '') {
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(root, entry.name);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...collectFiles(full, relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

// Only desktop application files belong in a desktop update. The AI Box
// backend bundle in dist/backend is provisioned separately by bootstrap.
const releaseEntries = ['main.cjs', 'preload.cjs', 'host.cjs', 'health.cjs', 'renderer'];
// The desktop ships the AI Box bootstrap backend bundle when it was built; keep
// it in desktop updates so first-time provisioning still works after updating.
if (existsSync(path.join(dist, 'backend'))) releaseEntries.push('backend');
const staging = mkdtempSync(path.join(os.tmpdir(), 'agentic-desktop-release-'));
const archiveDir = mkdtempSync(path.join(os.tmpdir(), 'agentic-desktop-archive-'));
try {
  for (const entry of releaseEntries) {
    const source = path.join(dist, entry);
    if (!existsSync(source)) {
      console.error(`Desktop dist is missing ${entry}. Run "npm run build:desktop" first.`);
      process.exit(1);
    }
    cpSync(source, path.join(staging, entry), { recursive: true });
  }
  // Release metadata always matches the requested release version, even when
  // building a newer update from an older development dist.
  writeFileSync(path.join(staging, 'version.json'), `${JSON.stringify({ version }, null, 2)}\n`);
  writeFileSync(
    path.join(staging, 'package.json'),
    `${JSON.stringify(
      {
        name: 'agentic-ide-desktop',
        version,
        private: true,
        type: 'commonjs',
        main: 'main.cjs',
      },
      null,
      2,
    )}\n`,
  );

  const relativeFiles = collectFiles(staging).sort();
  const manifestFiles = relativeFiles.map((relative) => {
    const content = readFileSync(path.join(staging, relative));
    return { path: relative, size: content.length, sha256: sha256(content) };
  });

  const filename = `agentic-desktop-${version}-${platform}.tar.gz`;
  const archivePath = path.join(archiveDir, filename);
  // Pass explicit entries (no "." or "./" prefix) so the updater's archive
  // safety checks work consistently on GNU tar and Windows bsdtar.
  execFileSync('tar', ['-czf', archivePath, '-C', staging, ...relativeFiles], { stdio: ['ignore', 'pipe', 'pipe'] });
  const archive = readFileSync(archivePath);
  const packageSha = sha256(archive);

  const manifest = {
    manifestVersion: 1,
    product: 'desktop',
    version,
    platform,
    releasedAt: new Date().toISOString(),
    notes,
    package: {
      filename,
      size: archive.length,
      sha256: packageSha,
    },
    files: manifestFiles,
    entry: 'main.cjs',
    healthCheck: 'health.cjs',
    buildId: `${version}-${platform}-${packageSha.slice(0, 12)}`,
  };
  const signed = signReleaseManifest(manifest, key);

  const feedDir = path.join(outRoot, 'desktop', platform);
  mkdirSync(feedDir, { recursive: true, mode: 0o755 });
  writeFileSync(path.join(feedDir, 'manifest.json'), `${JSON.stringify(signed, null, 2)}\n`);
  cpSync(archivePath, path.join(feedDir, filename));

  console.log(`Signed desktop release ${version} (${platform})`);
  console.log(`  key:     ${key.keyId}`);
  console.log(`  package: ${path.join(feedDir, filename)} (${archive.length} bytes)`);
  console.log(`  sha256:  ${packageSha}`);
  console.log(`  files:   ${manifestFiles.length}`);
  console.log(`  feed:    ${path.join(feedDir, 'manifest.json')}`);
} finally {
  rmSync(staging, { recursive: true, force: true });
  rmSync(archiveDir, { recursive: true, force: true });
}
