import type { Duplex } from 'node:stream';
import type { TransportChannel } from '@agentic-ide/contracts';

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const HEADER_BYTES = 4;

/**
 * Length-prefixed JSON message channel over TLS. The channel queues messages
 * until a consumer attaches so a handshake reply cannot be lost between
 * protocol phases (for example between authentication and RPC start).
 */
export class FrameChannel implements TransportChannel {
  private readonly messageListeners = new Set<(data: string) => void>();
  private readonly closeListeners = new Set<(reason?: string) => void>();
  private readonly queued: string[] = [];
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;

  constructor(
    private readonly socket: Duplex,
    private readonly maxFrameBytes = MAX_FRAME_BYTES,
  ) {
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (error) => this.finish(error.message));
    socket.on('close', () => this.finish('closed'));
    socket.on('end', () => this.finish('ended'));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  send(data: string): void {
    if (this.closed || this.socket.destroyed || !this.socket.writable) {
      throw new Error('Channel is not open');
    }
    const payload = Buffer.from(data, 'utf8');
    if (payload.length > this.maxFrameBytes) throw new Error('Message exceeds transport frame limit');
    const header = Buffer.alloc(HEADER_BYTES);
    header.writeUInt32BE(payload.length, 0);
    this.socket.write(Buffer.concat([header, payload]));
  }

  onMessage(listener: (data: string) => void): () => void {
    this.messageListeners.add(listener);
    // Hand a queued message to exactly one consumer.
    while (this.queued.length > 0 && this.messageListeners.size > 0) {
      const message = this.queued.shift()!;
      listener(message);
    }
    return () => this.messageListeners.delete(listener);
  }

  onClose(listener: (reason?: string) => void): () => void {
    this.closeListeners.add(listener);
    if (this.closed) listener();
    return () => this.closeListeners.delete(listener);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
    this.notifyClose('closed');
  }

  destroy(): void {
    this.socket.destroy();
    this.finish('destroyed');
  }

  /** Reads the next message; used only during the pairing/authentication handshake. */
  nextMessage(timeoutMs = 10_000): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error('Channel closed'));
        return;
      }
      if (this.queued.length > 0) {
        resolve(this.queued.shift()!);
        return;
      }
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        offMessage();
        offClose();
      };
      const onMessage = (data: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(data);
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Channel closed'));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Handshake timed out'));
      }, timeoutMs);
      timer.unref?.();
      const offMessage = this.onMessage(onMessage);
      const offClose = this.onClose(onClose);
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < HEADER_BYTES) return;
      const length = this.buffer.readUInt32BE(0);
      if (length > this.maxFrameBytes) {
        this.destroy();
        return;
      }
      if (this.buffer.length < HEADER_BYTES + length) return;
      const payload = this.buffer.subarray(HEADER_BYTES, HEADER_BYTES + length);
      this.buffer = this.buffer.subarray(HEADER_BYTES + length);
      const message = payload.toString('utf8');
      if (this.messageListeners.size === 0) {
        this.queued.push(message);
      } else {
        for (const listener of [...this.messageListeners]) listener(message);
      }
    }
  }

  private finish(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.notifyClose(reason);
  }

  private notifyClose(reason: string): void {
    for (const listener of this.closeListeners) listener(reason);
    this.closeListeners.clear();
    this.messageListeners.clear();
  }
}
