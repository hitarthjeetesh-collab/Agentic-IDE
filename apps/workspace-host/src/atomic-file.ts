import { randomUUID } from 'node:crypto';
import { open, rename, rm, stat, chmod } from 'node:fs/promises';
import path from 'node:path';

/**
 * Writes a complete file beside its destination, flushes it, then atomically
 * renames it into place. A crash can leave an orphaned `.tmp` file but never a
 * half-written destination file.
 */
export async function atomicWriteFile(destination: string, data: Buffer): Promise<void> {
  const directory = path.dirname(destination);
  const temporary = path.join(directory, `.agentic-${randomUUID()}.tmp`);
  let mode: number | undefined;
  try {
    mode = (await stat(destination)).mode & 0o777;
  } catch {
    mode = undefined;
  }

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporary, 'wx', mode ?? 0o666);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (mode !== undefined) await chmod(temporary, mode);
    await rename(temporary, destination);
    await syncDirectory(directory);
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    // Directory fsync is unsupported on Windows. The file itself was synced
    // before rename; NTFS still preserves atomic rename semantics.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EISDIR' && code !== 'EPERM' && code !== 'EINVAL' && code !== 'EBADF') throw error;
  }
}
