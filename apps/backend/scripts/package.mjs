import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { build as esbuild } from 'esbuild';

const backendRoot = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(backendRoot, '../..');
const pkg = JSON.parse(readFileSync(path.join(backendRoot, 'package.json'), 'utf8'));
const version = process.argv[2] ?? pkg.version;
if (!/^[0-9A-Za-z._-]+$/.test(version)) {
  console.error(`Invalid bundle version: ${version}`);
  process.exit(1);
}

const dist = path.join(backendRoot, 'dist');
const staging = path.join(dist, 'staging');
const artifactDir = path.join(dist, 'artifacts');
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });
mkdirSync(artifactDir, { recursive: true });

// 1. Bundle all TypeScript/JavaScript into one ESM file. Native modules stay external.
const external = ['better-sqlite3', 'bufferutil', 'utf-8-validate'];
await esbuild({
  absWorkingDir: repoRoot,
  entryPoints: [path.join(backendRoot, 'src/main.ts')],
  outfile: path.join(staging, 'backend.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  sourcemap: false,
  external,
  logLevel: 'warning',
  banner: {
    js: [
      "import { createRequire as __agenticCreateRequire } from 'node:module';",
      'const require = __agenticCreateRequire(import.meta.url);',
      // __filename is not defined in ESM scope; derive it from import.meta.url
      // so bundled packages (such as TypeScript) that reference it at runtime
      // do not crash.
      'const __filename = new URL(import.meta.url).pathname;',
    ].join('\n'),
  },
});

writeFileSync(
  path.join(staging, 'manifest.json'),
  `${JSON.stringify({ name: 'agentic-backend', version, entry: 'backend.mjs' }, null, 2)}\n`,
);

// 2. Ship the native SQLite addon and its tiny loader dependencies beside the bundle.
const nativeModules = ['better-sqlite3', 'bindings', 'file-uri-to-path'];
for (const name of nativeModules) {
  const source = path.join(repoRoot, 'node_modules', name);
  if (!existsSync(source)) {
    console.error(`Missing native module "${name}" in node_modules. Run npm install first.`);
    process.exit(1);
  }
  const destination = path.join(staging, 'node_modules', name);
  mkdirSync(destination, { recursive: true });
  cpSync(source, destination, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      const relative = path.relative(source, src).split(path.sep).join('/');
      if (!relative) return true;
      // Strip sources, tests and docs that are not needed at runtime. The compiled
      // addon and JS bindings are kept.
      if (relative === 'src' || relative.startsWith('src/')) return false;
      if (relative === 'deps' || relative.startsWith('deps/')) return false;
      if (relative === 'build/Release/obj' || relative.startsWith('build/Release/obj/')) return false;
      if (relative.endsWith('.md') || relative.startsWith('test/')) return false;
      return true;
    },
  });
}

const addonPath = path.join(staging, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node');
if (!existsSync(addonPath)) {
  console.error(
    `Native SQLite addon missing at ${path.relative(repoRoot, addonPath)}. Build it with "npm rebuild better-sqlite3" for the target architecture.`,
  );
  process.exit(1);
}

// 3. Validate the bundle entry can at least be parsed by Node before sealing it.
execFileSync(process.execPath, ['--check', path.join(staging, 'backend.mjs')], { stdio: 'inherit' });
if (readFileSync(path.join(staging, 'backend.mjs'), 'utf8').length < 100) {
  console.error('Bundled backend entry looks unexpectedly small.');
  process.exit(1);
}

// 4. Create the installable tarball. Keep entries flat and regular.
const artifactName = `agentic-backend-${version}.tar.gz`;
const artifactPath = path.join(artifactDir, artifactName);
rmSync(artifactPath, { force: true });
execFileSync('tar', ['-czf', artifactPath, '-C', staging, 'manifest.json', 'backend.mjs', 'node_modules']);

console.log(
  JSON.stringify(
    {
      artifact: path.relative(repoRoot, artifactPath),
      version,
      sizeBytes: (await import('node:fs')).statSync(artifactPath).size,
    },
    null,
    2,
  ),
);
