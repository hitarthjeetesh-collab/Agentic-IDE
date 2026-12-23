import WebSocket, { type RawData } from 'ws';
import type { TransportChannel } from '@agentic-ide/contracts';

export function createWebSocketChannel(socket: WebSocket): TransportChannel {
  let closed = false;
  return {
    send(data) {
      if (socket.readyState !== WebSocket.OPEN) throw new Error('WebSocket is not open');
      socket.send(data);
    },
    onMessage(listener) {
      const handler = (data: RawData) => {
        if (Array.isArray(data)) listener(Buffer.concat(data).toString('utf8'));
        else if (data instanceof ArrayBuffer) listener(Buffer.from(data).toString('utf8'));
        else listener(Buffer.from(data as Buffer).toString('utf8'));
      };
      socket.on('message', handler);
      return () => socket.off('message', handler);
    },
    onClose(listener) {
      let notified = false;
      const notify = (reason?: string) => {
        if (notified) return;
        notified = true;
        closed = true;
        listener(reason);
      };
      socket.once('close', (code: number, reason: Buffer) => notify(reason.toString('utf8') || `code ${code}`));
      socket.once('error', (error: Error) => notify(error.message));
      return () => undefined;
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        socket.close();
      } catch {
        socket.terminate();
      }
    },
  };
}

export function connectWebSocket(url: string, headers?: Record<string, string>): Promise<TransportChannel> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers, handshakeTimeout: 10_000 });
    const onError = (error: Error) => {
      socket.off('open', onOpen);
      reject(error);
    };
    const onOpen = () => {
      socket.off('error', onError);
      resolve(createWebSocketChannel(socket));
    };
    socket.once('error', onError);
    socket.once('open', onOpen);
  });
}
