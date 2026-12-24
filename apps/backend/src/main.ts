import os from 'node:os';
import path from 'node:path';
import { LanBackendRuntime } from './lan-runtime';

function envFlag(name: string): boolean {
  const value = process.env[name];
  return value === '1' || value === 'true';
}

async function main(): Promise<void> {
  const dataDir = process.env.AGENTIC_BACKEND_DATA ?? path.join(os.homedir(), '.agentic-ide', 'backend');
  const port = Number.parseInt(process.env.AGENTIC_BACKEND_PORT ?? '47821', 10);
  const host = process.env.AGENTIC_BACKEND_HOST ?? '0.0.0.0';
  const serverName = process.env.AGENTIC_BACKEND_NAME ?? 'Agentic AI Box';
  const serverVersion = process.env.AGENTIC_BACKEND_VERSION ?? '0.1.0';
  const updateFeedDir = process.env.AGENTIC_UPDATE_FEED_DIR ?? path.join(dataDir, 'update-feed');
  const runtime = await LanBackendRuntime.start({
    dataDir,
    serverName,
    serverVersion,
    updateFeedDir,
    host,
    port: Number.isInteger(port) ? port : 47821,
    advertise: !envFlag('AGENTIC_DISABLE_MDNS'),
    log: (message) => process.stdout.write(`[ai-box] ${message}\n`),
  });
  process.stdout.write(
    [
      `[ai-box] ${serverName} is ready`,
      `[ai-box] port=${runtime.port} backendId=${runtime.backendId} fingerprint=${runtime.fingerprint}`,
      `[ai-box] data=${dataDir}`,
      `[ai-box] update feed=${updateFeedDir}`,
      `[ai-box] paired desktops=${runtime.profile.listDevices().length}`,
      '',
    ].join('\n'),
  );

  const shutdown = async (signal: string) => {
    process.stdout.write(`[ai-box] ${signal} received, shutting down\n`);
    await runtime.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  process.stderr.write(`[ai-box] failed to start: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
