import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import { HostDaemonClient, readDaemonInfo } from '@agentic-ide/workspace-host';
import { readPersistedActiveInstallDir } from '@agentic-ide/updater';
import type { DaemonMethod, DaemonNotification, DaemonParams } from '@agentic-ide/workspace-host';

function readOwnVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync(path.join(__dirname, 'version.json'), 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(parsed.version)) {
      return parsed.version;
    }
  } catch {
    // The development dist without version metadata reports the package baseline.
  }
  return '0.1.0';
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const desktopVersion = readOwnVersion();
const profileRoot = process.env.AGENTIC_IDE_HOME ?? path.join(os.homedir(), '.agentic-ide', 'desktop');
const hostLogPath = path.join(profileRoot, 'host.log');
const client = new HostDaemonClient(profileRoot);
let mainWindow: BrowserWindow | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function relaunchArgs(installDir: string): string[] {
  const currentAppDir = path.resolve(__dirname);
  const currentMain = path.join(currentAppDir, 'main.cjs');
  const preserved: string[] = [];
  const argv = process.argv.slice(1);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith('-')) continue;
    preserved.push(arg);
    const next = argv[index + 1];
    if (
      !arg.includes('=') &&
      next !== undefined &&
      !next.startsWith('-') &&
      !samePath(next, currentAppDir) &&
      !samePath(next, currentMain)
    ) {
      preserved.push(next);
      index += 1;
    }
  }
  return [installDir, ...preserved];
}

/**
 * Relaunches Electron into a staged version directory without touching the
 * working install. The old Host daemon stays alive to confirm the new version
 * starts and to roll back automatically if it does not.
 *
 * Development/dist builds run the Electron binary with an app directory, so
 * passing the version directory as the app path works. Packaged installers use
 * a fixed app bundle and need installer-level swap support (not implemented).
 */
function relaunchInto(installDir: string): void {
  if (app.isPackaged) {
    throw new Error('This packaged build cannot switch versions in place yet.');
  }
  const mainEntry = path.join(installDir, 'main.cjs');
  if (!existsSync(mainEntry)) throw new Error(`Installed update is incomplete: ${mainEntry} is missing`);
  app.relaunch({ execPath: process.execPath, args: relaunchArgs(installDir) });
  app.exit(0);
}

let rendererReadySeen = false;

async function confirmStartup(version: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await client.request('updates.confirmStartup', { version }, 10_000);
      return;
    } catch {
      if (attempt < 9) await sleep(500);
    }
  }
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The Host daemon survives UI restarts, so after a desktop update the old
 * daemon may still be running. Ask it to shut down and start the matching
 * daemon bundle from the current (new) install directory. The persisted
 * updater state is picked up by the new daemon, which keeps the startup grace
 * timer running until the renderer confirms it mounted.
 */
async function handoffHostDaemonIfNeeded(): Promise<void> {
  let status;
  try {
    status = await client.request('host.status', {}, 5000);
  } catch {
    return;
  }
  if (status.hostVersion === desktopVersion) return;
  const oldInfo = readDaemonInfo(profileRoot);
  try {
    await client.request('host.shutdown', {}, 5000);
  } catch {
    // The running daemon predates host.shutdown; leaving it in place is safer
    // than killing an unknown process.
    return;
  }
  const deadline = Date.now() + 5000;
  while (oldInfo && processAlive(oldInfo.pid) && Date.now() < deadline) {
    await sleep(50);
  }
  if (oldInfo && processAlive(oldInfo.pid)) return;
  client.close();
  await ensureHostDaemon();
}

async function ensureHostDaemon(): Promise<void> {
  try {
    await client.connect();
    return;
  } catch {
    // Start the detached per-user Host daemon below.
  }
  mkdirSync(profileRoot, { recursive: true, mode: 0o700 });
  const hostBundle = path.join(__dirname, 'host.cjs');
  const logFd = openSync(hostLogPath, 'a', 0o600);
  try {
    const child = spawn(process.execPath, [hostBundle], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        AGENTIC_IDE_HOME: profileRoot,
        AGENTIC_IDE_DESKTOP_VERSION: desktopVersion,
      },
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await sleep(100);
    try {
      await client.connect();
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `The Agentic IDE workspace host did not start. See ${hostLogPath}${lastError instanceof Error ? ` (${lastError.message})` : ''}`,
  );
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 980,
    minHeight: 620,
    show: false,
    backgroundColor: '#080a0d',
    title: 'Agentic IDE',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  const rendererUrl = process.env.AGENTIC_IDE_RENDERER_URL;
  if (rendererUrl) {
    void mainWindow.loadURL(rendererUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  }
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function findBundledBackend(): { path: string; version: string } | null {
  const roots = [
    path.join(__dirname, 'backend'),
    process.resourcesPath ? path.join(process.resourcesPath, 'backend') : '',
  ].filter(Boolean);
  for (const root of roots) {
    const bundlePath = path.join(root, 'agentic-backend.tar.gz');
    const metaPath = path.join(root, 'bundle.json');
    if (!existsSync(bundlePath) || !existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { version?: unknown };
      if (typeof meta.version === 'string' && /^[0-9A-Za-z._-]+$/.test(meta.version)) {
        return { path: bundlePath, version: meta.version };
      }
    } catch {
      // Ignore malformed bundle metadata and fall through.
    }
  }
  return null;
}

function registerIpc(): void {
  ipcMain.handle('host:request', async (_event, method: unknown, params: unknown) => {
    if (typeof method !== 'string' || method.length === 0 || method.length > 128) {
      return { ok: false, error: { code: 'INVALID_PARAMS', message: 'Invalid host method' } };
    }
    try {
      const result = await client.request(method as DaemonMethod, (params ?? {}) as DaemonParams<DaemonMethod>);
      return { ok: true, result };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      return {
        ok: false,
        error: {
          code: typeof code === 'string' ? code : 'INTERNAL',
          message: error instanceof Error ? error.message : 'Host request failed',
        },
      };
    }
  });

  ipcMain.handle('dialog:openDirectory', async () => {
    const window = mainWindow;
    if (!window) return null;
    const result = await dialog.showOpenDialog(window, {
      title: 'Open Project Folder',
      properties: ['openDirectory'],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });

  ipcMain.handle('dialog:openFile', async () => {
    const window = mainWindow;
    if (!window) return null;
    const result = await dialog.showOpenDialog(window, {
      title: 'Choose AI Backend Bundle',
      properties: ['openFile'],
      filters: [
        { name: 'Agentic backend bundle', extensions: ['gz', 'tgz'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });

  ipcMain.handle('clipboard:write', (_event, text: unknown) => {
    if (typeof text === 'string') clipboard.writeText(text);
  });

  ipcMain.on('app:rendererReady', (event) => {
    if (mainWindow && event.sender !== mainWindow.webContents) return;
    if (rendererReadySeen) return;
    rendererReadySeen = true;
    void confirmStartup(desktopVersion);
  });

  ipcMain.handle('update:restart', async (_event, requestedVersion: unknown) => {
    try {
      const status = await client.request('updates.status', {});
      const ready = status.ready;
      if (!ready) return { ok: false, error: 'No installed update is waiting for a restart.' };
      if (typeof requestedVersion === 'string' && requestedVersion !== ready.version) {
        return { ok: false, error: 'That update is no longer waiting for a restart.' };
      }
      const prepared = await client.request('updates.beginRestart', { version: ready.version });
      if (!prepared.ready) {
        return { ok: false, error: 'The update could not be prepared for restart.' };
      }
      const installDir = prepared.ready.installDir;
      if (!existsSync(path.join(installDir, 'main.cjs'))) {
        return { ok: false, error: 'The installed update files are missing; the previous version stays active.' };
      }
      setTimeout(() => {
        try {
          relaunchInto(installDir);
        } catch (error) {
          dialog.showErrorBox(
            'Agentic IDE could not restart into the update',
            error instanceof Error ? error.message : String(error),
          );
        }
      }, 150);
      return { ok: true };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Could not restart into the update',
        code: typeof code === 'string' ? code : 'INTERNAL',
      };
    }
  });

  ipcMain.handle('app:info', () => ({
    platform: process.platform,
    version: desktopVersion,
    profileRoot,
    hostLogPath,
    bundledBackend: findBundledBackend(),
  }));
}

client.onNotification((notification: DaemonNotification) => {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('host:notification', notification);
  }
});

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(async () => {
    registerIpc();
    // An old shortcut/CLI launch is redirected to the active version directory
    // before any daemon or window is started, so the previous version is never
    // run by accident after an update.
    if (process.env.AGENTIC_IDE_NO_REDIRECT !== '1') {
      const activeDir = readPersistedActiveInstallDir(profileRoot);
      if (activeDir && !samePath(activeDir, __dirname) && existsSync(path.join(activeDir, 'main.cjs'))) {
        try {
          relaunchInto(activeDir);
          return;
        } catch {
          // Fall through to open the current version if the handoff cannot start.
        }
      }
    }
    try {
      await ensureHostDaemon();
    } catch (error) {
      dialog.showErrorBox(
        'Agentic IDE could not start its workspace host',
        error instanceof Error ? error.message : String(error),
      );
    }
    try {
      await handoffHostDaemonIfNeeded();
    } catch (error) {
      // A daemon handoff failure must not prevent the IDE from opening; the
      // fallback path below still redirects when the host is reachable.
      process.stderr.write(
        `[desktop] workspace host handoff failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    try {
      const updateStatus = await client.request('updates.status', {}, 5000);
      const ready = updateStatus.ready;
      if (ready) {
        if (!existsSync(path.join(ready.installDir, 'main.cjs'))) {
          await client.request(
            'updates.reportStartupFailure',
            { reason: 'The installed update files are missing during launch' },
            5000,
          );
        } else if (!samePath(ready.installDir, __dirname)) {
          await client.request('updates.beginRestart', { version: ready.version }, 5000);
          relaunchInto(ready.installDir);
          return;
        } else {
          // This process is the staged version: begin the startup grace timer
          // now. The renderer confirms once it has mounted; if Electron or the
          // renderer crashes before that, the daemon restores the previous version.
          await client.request('updates.beginRestart', { version: ready.version }, 5000);
        }
      } else {
        const activeDir = updateStatus.activeInstallDir;
        if (
          process.env.AGENTIC_IDE_NO_REDIRECT !== '1' &&
          activeDir &&
          !samePath(activeDir, __dirname) &&
          existsSync(path.join(activeDir, 'main.cjs'))
        ) {
          relaunchInto(activeDir);
          return;
        }
      }
    } catch {
      // Update metadata problems never prevent the IDE from opening normally.
    }
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    client.close();
  });
}
