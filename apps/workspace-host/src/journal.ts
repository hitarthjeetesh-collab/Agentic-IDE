import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Actor } from '@agentic-ide/contracts';

export type JournalRecord =
  | {
      v: 1;
      id: string;
      time: string;
      type: 'operation.intent';
      operationId: string;
      actor: Actor;
      path: string;
      beforeRevision: string | null;
      beforeContent?: string;
    }
  | {
      v: 1;
      id: string;
      time: string;
      type: 'operation.commit';
      operationId: string;
      actor: Actor;
      path: string;
      beforeRevision: string | null;
      afterRevision: string;
    }
  | {
      v: 1;
      id: string;
      time: string;
      type: 'operation.abort';
      operationId: string;
      reason: string;
    };

type WithoutVersioning<T> = T extends unknown ? Omit<T, 'v' | 'id' | 'time'> : never;

export type JournalInput = WithoutVersioning<JournalRecord> & { id?: string; time?: string };

export interface JournalReadResult {
  records: JournalRecord[];
  /** True when the final line was incomplete, as expected after a crash during append. */
  truncatedTail: boolean;
  invalidLines: number;
}

/**
 * Append-only, flushed-before-return operation log. Writes are serialized so
 * intents and commits from concurrent operations cannot interleave mid-line.
 */
export class DurableJournal {
  readonly filePath: string;
  private tail: Promise<void> = Promise.resolve();

  constructor(readonly directory: string) {
    this.filePath = path.join(directory, 'operations.jsonl');
  }

  async init(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
  }

  append(record: JournalInput): Promise<JournalRecord> {
    const complete = {
      ...record,
      v: 1,
      id: record.id ?? randomUUID(),
      time: record.time ?? new Date().toISOString(),
    } as JournalRecord;
    const line = `${JSON.stringify(complete)}\n`;
    const next = this.tail.then(async () => {
      const handle = await open(this.filePath, 'a');
      try {
        await handle.write(line, null, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
    });
    this.tail = next.catch(() => undefined);
    return next.then(() => complete);
  }

  async read(): Promise<JournalReadResult> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { records: [], truncatedTail: false, invalidLines: 0 };
      }
      throw error;
    }

    const records: JournalRecord[] = [];
    let invalidLines = 0;
    let truncatedTail = false;
    const lines = raw.split('\n');
    const hasTrailingNewline = raw.endsWith('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line) continue;
      const isLast = index === lines.length - 1 || (index === lines.length - 2 && hasTrailingNewline);
      try {
        const parsed = JSON.parse(line) as JournalRecord;
        if (parsed.v !== 1) throw new Error('unsupported journal version');
        records.push(parsed);
      } catch {
        if (isLast && !hasTrailingNewline) truncatedTail = true;
        else invalidLines += 1;
      }
    }
    return { records, truncatedTail, invalidLines };
  }
}
