import type { DeviceDescriptor } from './device';

/**
 * A byte-message channel. Transport providers own discovery, reachability and
 * encryption; the RPC layer only sees ordered messages and close events.
 */
export interface TransportChannel {
  send(data: string): void;
  onMessage(listener: (data: string) => void): () => void;
  onClose(listener: (reason?: string) => void): () => void;
  close(): void;
}

export interface DiscoveredBackend {
  backendId: string;
  name: string;
  /** Advertised wire protocol versions, newest first. */
  protocolVersions: number[];
  /** Transport-specific, opaque to callers. Examples: a LAN address or relay handle. */
  endpoint: string;
  transportId: string;
}

/**
 * Every connectivity implementation (LAN discovery, relay, VPN-backed) supplies
 * the same two operations: find backends and open a channel to one. Remote
 * providers do not need to expose connection addresses to the rest of the app.
 */
export interface TransportProvider {
  readonly id: string;
  readonly kind: 'lan' | 'remote' | 'local';
  /** Begins advertising/listening where applicable. Must be idempotent. */
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Current set of backends visible through this transport. */
  discover(): Promise<DiscoveredBackend[]>;
  connect(backend: DiscoveredBackend): Promise<TransportChannel>;
}

export interface TrustedPeerRecord {
  device: DeviceDescriptor;
  pairedAt: string;
  /** Transport-specific public identity, verified during pairing. */
  identity: string;
}
