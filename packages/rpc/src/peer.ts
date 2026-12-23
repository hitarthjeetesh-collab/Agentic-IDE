import {
  PROTOCOL_VERSION,
  envelopeSchema,
  errorCodes,
  type RpcError,
  type RpcMethods,
  type TransportChannel,
} from '@agentic-ide/contracts';

export class RpcFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcFailure';
  }

  toRpcError(): RpcError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.data !== undefined ? { data: this.data } : {}),
    };
  }
}

export type RpcHandler = (params: unknown) => unknown | Promise<unknown>;
export type RpcMethod = keyof RpcMethods;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface RpcPeerOptions {
  requestTimeoutMs?: number;
  onProtocolViolation?: (reason: string) => void;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * One RPC endpoint. The same class runs on both sides of a channel: each side
 * can call methods on the other and register handlers for calls in the other
 * direction. All envelopes are validated on receipt.
 */
export class RpcPeer {
  private readonly pending = new Map<string, PendingCall>();
  private readonly handlers = new Map<string, RpcHandler>();
  private readonly notificationListeners = new Set<(method: string, params: unknown) => void>();
  private readonly closeListeners = new Set<(reason?: string) => void>();
  private readonly timeoutMs: number;
  private nextRequestId = 1;
  private closed = false;

  constructor(
    private readonly channel: TransportChannel,
    private readonly options: RpcPeerOptions = {},
  ) {
    this.timeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    channel.onMessage((data) => {
      void this.handleMessage(data);
    });
    channel.onClose((reason) => this.handleClose(reason));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  register(method: RpcMethod | (string & {}), handler: RpcHandler): () => void {
    this.handlers.set(method, handler);
    return () => {
      if (this.handlers.get(method) === handler) this.handlers.delete(method);
    };
  }

  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  onClose(listener: (reason?: string) => void): () => void {
    this.closeListeners.add(listener);
    if (this.closed) listener();
    return () => this.closeListeners.delete(listener);
  }

  request<M extends RpcMethod>(
    method: M,
    params: RpcMethods[M]['params'],
    timeoutMs?: number,
  ): Promise<RpcMethods[M]['result']> {
    return this.rawRequest(method, params, timeoutMs) as Promise<RpcMethods[M]['result']>;
  }

  rawRequest(method: string, params?: unknown, timeoutMs = this.timeoutMs): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new RpcFailure(errorCodes.unavailable, 'Connection is closed', true));
    }
    const id = String(this.nextRequestId++);
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcFailure(errorCodes.unavailable, `Request timed out: ${method}`, true));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.channel.send(
          JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'request',
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          }),
        );
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new RpcFailure(errorCodes.unavailable, error instanceof Error ? error.message : 'Send failed', true));
      }
    });
    return promise;
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.channel.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'notification',
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    );
  }

  close(reason = 'closed'): void {
    if (this.closed) return;
    this.channel.close();
    this.handleClose(reason);
  }

  private async handleMessage(raw: string): Promise<void> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      this.violation('Message is not valid JSON');
      return;
    }
    const parsed = envelopeSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.violation(`Invalid envelope: ${parsed.error.issues[0]?.message ?? 'unknown'}`);
      return;
    }
    const envelope = parsed.data;

    if (envelope.kind === 'response') {
      const pending = this.pending.get(envelope.id);
      if (!pending) return;
      this.pending.delete(envelope.id);
      clearTimeout(pending.timer);
      if (envelope.ok) {
        pending.resolve(envelope.result);
      } else {
        const error = envelope.error!;
        pending.reject(new RpcFailure(error.code, error.message, error.retryable, error.data));
      }
      return;
    }

    if (envelope.kind === 'notification') {
      for (const listener of this.notificationListeners) listener(envelope.method, envelope.params);
      return;
    }

    // Request from the other side.
    const handler = this.handlers.get(envelope.method);
    if (!handler) {
      this.sendResponse({
        v: PROTOCOL_VERSION,
        kind: 'response',
        id: envelope.id,
        ok: false,
        error: { code: errorCodes.methodNotFound, message: `Unknown method: ${envelope.method}`, retryable: false },
      });
      return;
    }

    try {
      const result = await handler(envelope.params);
      this.sendResponse({
        v: PROTOCOL_VERSION,
        kind: 'response',
        id: envelope.id,
        ok: true,
        ...(result !== undefined ? { result } : {}),
      });
    } catch (error) {
      const rpcError =
        error instanceof RpcFailure
          ? error.toRpcError()
          : {
              code: errorCodes.internal,
              message: 'Internal error',
              retryable: false,
            };
      if (!(error instanceof RpcFailure)) {
        this.options.onProtocolViolation?.(`Handler ${envelope.method} failed: ${String(error)}`);
      }
      this.sendResponse({
        v: PROTOCOL_VERSION,
        kind: 'response',
        id: envelope.id,
        ok: false,
        error: rpcError,
      });
    }
  }

  private sendResponse(response: unknown): void {
    if (this.closed) return;
    try {
      this.channel.send(JSON.stringify(response));
    } catch {
      // The channel is going away; pending calls on the other side will time
      // out or observe the close. Nothing useful can be sent now.
    }
  }

  private violation(reason: string): void {
    this.options.onProtocolViolation?.(reason);
  }

  private handleClose(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new RpcFailure(errorCodes.unavailable, 'Connection closed', true));
    }
    this.pending.clear();
    for (const listener of this.closeListeners) listener(reason);
  }
}
