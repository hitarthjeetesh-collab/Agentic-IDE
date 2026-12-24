import { build as esbuild } from 'esbuild';
import { build as viteBuild } from 'vite';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const desktopRoot = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(desktopRoot, '../..');
const dist = path.join(desktopRoot, 'dist');

rmSync(dist, { recursive: true, force: true });

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: true,
  logLevel: 'info',
  absWorkingDir: repoRoot,
};

await esbuild({
  ...common,
  entryPoints: [path.join(desktopRoot, 'src/main/main.ts')],
  outfile: path.join(dist, 'main.cjs'),
  external: ['electron'],
});

await esbuild({
  ...common,
  entryPoints: [path.join(desktopRoot, 'src/main/preload.ts')],
  outfile: path.join(dist, 'preload.cjs'),
  external: ['electron'],
});

await esbuild({
  ...common,
  entryPoints: [path.join(repoRoot, 'apps/workspace-host/src/main.ts')],
  outfile: path.join(dist, 'host.cjs'),
});

await viteBuild({
  configFile: path.join(desktopRoot, 'vite.config.ts'),
  logLevel: 'info',
});

// Version metadata and a small health-check entry point are part of every
// desktop build and release package. The updater runs health.cjs against a
// staged release before activating it.
const desktopPackage = JSON.parse(readFileSync(path.join(desktopRoot, 'package.json'), 'utf8'));
writeFileSync(path.join(dist, 'version.json'), `${JSON.stringify({ version: desktopPackage.version }, null, 2)}\n`);
writeFileSync(
  path.join(dist, 'package.json'),
  `${JSON.stringify(
    {
      name: 'agentic-ide-desktop',
      version: desktopPackage.version,
      private: true,
      type: 'commonjs',
      main: 'main.cjs',
    },
    null,
    2,
  )}\n`,
);
// Keep health.cjs as a real source file so escape sequences (newlines, regex
// escapes) are not mangled by an outer template literal.
copyFileSync(path.join(desktopRoot, 'src/health.cjs'), path.join(dist, 'health.cjs'));

// Bundle the newest built AI backend artifact so first-time AI Box setup works
// from the desktop app without asking the user to build anything.
const artifactsDir = path.join(repoRoot, 'apps/backend/dist/artifacts');
if (existsSync(artifactsDir)) {
  const candidates = readdirSync(artifactsDir)
    .map((name) => {
      const match = /^agentic-backend-(.+)\.tar\.gz$/.exec(name);
      if (!match) return null;
      const full = path.join(artifactsDir, name);
      return { name, version: match[1], full, mtime: statSync(full).mtimeMs };
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
  const newest = candidates[0];
  if (newest) {
    const targetDir = path.join(dist, 'backend');
    mkdirSync(targetDir, { recursive: true });
    copyFileSync(newest.full, path.join(targetDir, 'agentic-backend.tar.gz'));
    writeFileSync(
      path.join(targetDir, 'bundle.json'),
      `${JSON.stringify({ version: newest.version }, null, 2)}\n`,
    );
    console.log(`Bundled backend artifact: ${newest.name}`);
  }
} else {
  console.warn('No backend artifact directory found; run "npm run package:backend" before building the desktop app.');
}

console.log('Desktop build complete.');
