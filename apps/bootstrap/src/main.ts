import os from 'node:os';
import path from 'node:path';
import { BootstrapAgent } from './agent';

async function main(): Promise<void> {
  const dataDir = process.env.AGENTIC_BOOTSTRAP_DATA ?? path.join(os.homedir(), '.agentic-ide', 'bootstrap');
  const port = Number.parseInt(process.env.AGENTIC_BOOTSTRAP_PORT ?? '47821', 10);
  const host = process.env.AGENTIC_BOOTSTRAP_HOST ?? '0.0.0.0';
  const serverName = process.env.AGENTIC_BOOTSTRAP_NAME ?? 'Agentic AI Box';
  const agent = new BootstrapAgent({
    dataDir,
    host,
    port: Number.isInteger(port) ? port : 47821,
    serverName,
    advertise: process.env.AGENTIC_DISABLE_MDNS !== '1',
    ...(process.env.AGENTIC_SETUP_CODE ? { setupCode: process.env.AGENTIC_SETUP_CODE } : {}),
    ...(process.env.AGENTIC_NODE_PATH ? { nodePath: process.env.AGENTIC_NODE_PATH } : {}),
    log: (message) => process.stdout.write(`[bootstrap] ${message}\n`),
  });
  await agent.start();
  process.stdout.write(
    [
      `[bootstrap] state=${agent.state} port=${agent.port} backendId=${agent.backendId}`,
      `[bootstrap] setup code is provisioned in ${path.join(dataDir, 'setup-code.txt')} (print on device label before shipping)`,
      '',
    ].join('\n'),
  );

  const shutdown = async (signal: string) => {
    process.stdout.write(`[bootstrap] ${signal} received, shutting down\n`);
    await agent.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  process.stderr.write(
    `[bootstrap] failed to start: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
  );
  process.exit(1);
});
