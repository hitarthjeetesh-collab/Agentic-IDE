import os from 'node:os';
import path from 'node:path';
import { HostDaemonServer } from './daemon-server';
import { DaemonAlreadyRunningError } from './daemon-server';
import { DesktopHostRuntime } from './desktop-runtime';

async function main(): Promise<void> {
  const profileRoot = process.env.AGENTIC_IDE_HOME ?? path.join(os.homedir(), '.agentic-ide', 'desktop');
  const name = process.env.AGENTIC_IDE_DEVICE_NAME;
  const runtime = await DesktopHostRuntime.start({
    profileRoot,
    ...(name ? { name } : {}),
    discoveryEnabled: process.env.AGENTIC_IDE_DISABLE_MDNS !== '1',
  });
  const server = new HostDaemonServer(runtime, profileRoot);
  try {
    const { socketPath } = await server.start();
    process.stdout.write(`[workspace-host] ready pid=${process.pid} socket=${socketPath} device=${runtime.deviceId}\n`);
  } catch (error) {
    await runtime.stop();
    if (error instanceof DaemonAlreadyRunningError) {
      process.stdout.write(`[workspace-host] already running pid=${error.pid ?? 'unknown'}\n`);
      process.exit(0);
    }
    throw error;
  }

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    process.stdout.write(`[workspace-host] ${signal} received, shutting down\n`);
    await server.stop();
    await runtime.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGHUP', () => void shutdown('SIGHUP'));
}

main().catch((error) => {
  process.stderr.write(
    `[workspace-host] failed to start: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
  );
  process.exit(1);
});
