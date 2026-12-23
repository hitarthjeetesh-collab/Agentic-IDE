import type { IncomingHttpHeaders } from 'node:http';
import type { DeviceKind } from '@agentic-ide/contracts';

export interface ConnectionContext {
  headers: IncomingHttpHeaders;
  remoteAddress?: string;
  url?: string;
}

/**
 * A transport handshake's verified result. Implementations must derive this
 * from cryptography (paired device identity), never from client-supplied
 * metadata in the RPC payload.
 */
export interface AuthenticatedConnection {
  deviceId: string;
  kind: DeviceKind;
  name: string;
}

export interface Authenticator {
  authenticate(context: ConnectionContext): Promise<AuthenticatedConnection | null> | AuthenticatedConnection | null;
}
