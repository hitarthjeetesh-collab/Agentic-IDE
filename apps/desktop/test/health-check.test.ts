import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const healthSource = path.resolve(import.meta.dirname, '../src/health.cjs');
const tempDirs: string[] = [];

function makeInstall(overrides: { version?: string; packageVersion?: string } = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentic-health-test-'));
  tempDirs.push(dir);
  copyFileSync(healthSource, path.join(dir, 'health.cjs'));
  for (const bundle of ['main.cjs', 'preload.cjs', 'host.cjs']) {
    writeFileSync(path.join(dir, bundle), 'process.exit(0);\n');
  }
  const version = overrides.version ?? '1.2.3';
  writeFileSync(path.join(dir, 'version.json'), JSON.stringify({ version }));
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'agentic-ide-desktop',
      version: overrides.packageVersion ?? version,
      main: 'main.cjs',
    }),
  );
  mkdirSync(path.join(dir, 'renderer', 'assets'), { recursive: true });
  writeFileSync(
    path.join(dir, 'renderer', 'index.html'),
    '<div id="root"></div><script type="module" src="./assets/app.js"></script>\n',
  );
  writeFileSync(path.join(dir, 'renderer', 'assets', 'app.js'), 'console.log("ok");\n');
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('desktop health check script', () => {
  it('is syntactically valid JavaScript', () => {
    const result = spawnSync(process.execPath, ['--check', healthSource], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  });

  it('accepts a complete staged install', () => {
    const dir = makeInstall();
    const output = execFileSync(process.execPath, [path.join(dir, 'health.cjs'), '--agentic-health-check'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(JSON.parse(output)).toEqual({ ok: true, version: '1.2.3', files: 7 });
  });

  it('rejects an incomplete or inconsistent install', () => {
    const inconsistent = makeInstall({ version: '1.2.3', packageVersion: '1.2.4' });
    const result = spawnSync(process.execPath, [path.join(inconsistent, 'health.cjs')], {
      cwd: inconsistent,
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('package.json is inconsistent with version.json');

    const missing = makeInstall();
    rmSync(path.join(missing, 'renderer', 'assets', 'app.js'));
    const missingResult = spawnSync(process.execPath, [path.join(missing, 'health.cjs')], {
      cwd: missing,
      encoding: 'utf8',
    });
    expect(missingResult.status).toBe(1);
    expect(missingResult.stderr).toContain('renderer asset is missing');
  });
});
