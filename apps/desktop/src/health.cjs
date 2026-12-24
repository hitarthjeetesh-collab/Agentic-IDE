'use strict';
// Verifies that a staged Agentic IDE release is complete and loadable before
// activation. Executed by the updater as: <electron/node> health.cjs --agentic-health-check
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fail(message) {
  process.stderr.write('health check failed: ' + message + '\n');
  process.exit(1);
}

try {
  const root = __dirname;
  const requiredFiles = [
    'main.cjs',
    'preload.cjs',
    'host.cjs',
    'health.cjs',
    'version.json',
    'package.json',
    'renderer/index.html',
  ];
  for (const relative of requiredFiles) {
    const full = path.join(root, relative);
    let info;
    try {
      info = fs.statSync(full);
    } catch {
      fail('missing required file ' + relative);
    }
    if (!info.isFile() || info.size === 0) fail('required file is empty or not regular: ' + relative);
  }
  for (const bundle of ['main.cjs', 'preload.cjs', 'host.cjs']) {
    const source = fs.readFileSync(path.join(root, bundle), 'utf8');
    try {
      new vm.Script(source, { filename: bundle });
    } catch (error) {
      fail('bundle ' + bundle + ' failed to compile: ' + (error && error.message ? error.message : String(error)));
    }
  }
  const versionInfo = JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (typeof versionInfo.version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(versionInfo.version)) {
    fail('version.json has an invalid version');
  }
  if (pkg.main !== 'main.cjs' || pkg.version !== versionInfo.version) {
    fail('package.json is inconsistent with version.json');
  }
  const html = fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8');
  if (!/<script[^>]+src=/.test(html) || !/<div id="root">/.test(html)) {
    fail('renderer/index.html is incomplete');
  }
  const assetPattern = /(?:src|href)="\.\/([^"#?]+)"/g;
  let match;
  while ((match = assetPattern.exec(html))) {
    const asset = path.join(root, 'renderer', match[1]);
    if (!fs.existsSync(asset)) fail('renderer asset is missing: ' + match[1]);
  }
  process.stdout.write(JSON.stringify({ ok: true, version: versionInfo.version, files: requiredFiles.length }) + '\n');
} catch (error) {
  fail(error && error.message ? error.message : String(error));
}
