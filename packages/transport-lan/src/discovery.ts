import { Bonjour, type Service } from 'bonjour-service';
import type {
  DiscoveredBackend,
  TransportChannel,
  TransportProvider,
} from '@agentic-ide/contracts';
import { connectTrusted } from './client';
import type { DesktopKeyMaterial } from './crypto';
import { LanError, type TrustedBackend } from './protocol';

export const LAN_SERVICE_TYPE = 'agentic-ide';

export interface LanEndpointPayload {
  host: string;
  port: number;
  fingerprint: string;
  mode?: 'bootstrap' | 'backend';
}

function txtValue(service: Service, key: string): string | undefined {
  const value = service.txt?.[key];
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value === undefined || value === null) return undefined;
  return String(value);
}

function isIPv4(value: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(value);
}

function serviceToBackend(service: Service): DiscoveredBackend | null {
  const backendId = txtValue(service, 'id');
  const fingerprint = txtValue(service, 'fp');
  const versions = txtValue(service, 'v');
  const mode = txtValue(service, 'mode');
  if (!backendId || !fingerprint || !versions) return null;
  const address = (service.addresses ?? []).find(isIPv4);
  if (!address) return null;
  const payload: LanEndpointPayload = {
    host: address,
    port: service.port,
    fingerprint,
    ...(mode === 'bootstrap' || mode === 'backend' ? { mode } : {}),
  };
  return {
    backendId,
    name: service.name.replace(/\s+\[[0-9a-f]+\]$/i, ''),
    protocolVersions: versions
      .split(',')
      .map((value) => Number.parseInt(value, 10))
      .filter((value) => Number.isInteger(value) && value > 0),
    endpoint: JSON.stringify(payload),
    transportId: 'lan',
  };
}

/** Advertises an AI Box on the local network using DNS-SD/mDNS. */
export class LanAnnouncer {
  private bonjour: Bonjour | undefined;
  private published: Service | undefined;

  constructor(
    private readonly options: {
      name: string;
      backendId: string;
      fingerprint: string;
      port: number;
      protocolVersions: number[];
      mode?: 'bootstrap' | 'backend';
    },
  ) {}

  start(): void {
    if (this.bonjour) return;
    this.bonjour = new Bonjour();
    const shortName = this.options.backendId.slice(0, 8);
    this.published = this.bonjour.publish({
      name: `${this.options.name} [${shortName}]`,
      type: LAN_SERVICE_TYPE,
      protocol: 'tcp',
      port: this.options.port,
      txt: {
        id: this.options.backendId,
        fp: this.options.fingerprint,
        v: this.options.protocolVersions.join(','),
        mode: this.options.mode ?? 'backend',
      },
      probe: true,
    });
  }

  stop(): void {
    this.bonjour?.unpublishAll();
    this.bonjour?.destroy();
    this.bonjour = undefined;
    this.published = undefined;
  }
}

/** Discovers AI Boxes on the local network and tracks changes. */
export class LanDiscovery {
  private bonjour: Bonjour | undefined;
  private browser: ReturnType<Bonjour['find']> | undefined;
  private readonly services = new Map<string, DiscoveredBackend>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly serviceType = LAN_SERVICE_TYPE) {}

  start(): void {
    if (this.bonjour) return;
    this.bonjour = new Bonjour();
    this.browser = this.bonjour.find({ type: this.serviceType, protocol: 'tcp' });
    const onUp = (service: Service) => this.upsert(service);
    const onDown = (service: Service) => this.remove(service);
    this.browser.on('up', onUp);
    this.browser.on('down', onDown);
    this.browser.on('txt-update', (_next, existing) => this.upsert(existing));
    this.browser.on('srv-update', (_next, existing) => this.upsert(existing));
    this.browser.start();
  }

  stop(): void {
    this.browser?.stop();
    this.bonjour?.destroy();
    this.browser = undefined;
    this.bonjour = undefined;
    this.services.clear();
    this.emit();
  }

  refresh(): void {
    this.browser?.update();
  }

  discover(): DiscoveredBackend[] {
    return [...this.services.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private upsert(service: Service): void {
    const backend = serviceToBackend(service);
    if (!backend) return;
    const previous = this.services.get(backend.backendId);
    if (
      previous &&
      previous.name === backend.name &&
      previous.endpoint === backend.endpoint &&
      previous.protocolVersions.join(',') === backend.protocolVersions.join(',')
    ) {
      return;
    }
    this.services.set(backend.backendId, backend);
    this.emit();
  }

  private remove(service: Service): void {
    const backend = serviceToBackend(service);
    if (!backend) return;
    if (this.services.delete(backend.backendId)) this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

function parseEndpoint(endpoint: string): LanEndpointPayload {
  try {
    const parsed = JSON.parse(endpoint) as Partial<LanEndpointPayload>;
    if (typeof parsed.host !== 'string' || typeof parsed.port !== 'number' || typeof parsed.fingerprint !== 'string') {
      throw new Error('bad endpoint');
    }
    return { host: parsed.host, port: parsed.port, fingerprint: parsed.fingerprint };
  } catch {
    throw new LanError('INVALID_ENDPOINT', 'The discovered AI Box address is invalid');
  }
}

/**
 * LAN implementation of the shared TransportProvider contract. Durable pairing
 * and trust storage remain outside the transport; this class only discovers and
 * opens authenticated channels to already-trusted backends.
 */
export class LanTransportProvider implements TransportProvider {
  readonly id = 'lan';
  readonly kind = 'lan' as const;
  private readonly options: {
    identity: Pick<DesktopKeyMaterial, 'deviceId' | 'privateKey'>;
    getTrusted: (backendId: string) => TrustedBackend | undefined;
    discovery?: LanDiscovery;
  };
  private readonly discovery: LanDiscovery;

  constructor(options: LanTransportProvider['options']) {
    this.options = options;
    this.discovery = options.discovery ?? new LanDiscovery();
  }

  async start(): Promise<void> {
    this.discovery.start();
  }

  async stop(): Promise<void> {
    this.discovery.stop();
  }

  async discover(): Promise<DiscoveredBackend[]> {
    return this.discovery.discover();
  }

  async connect(backend: DiscoveredBackend): Promise<TransportChannel> {
    const endpoint = parseEndpoint(backend.endpoint);
    const trusted = this.options.getTrusted(backend.backendId);
    if (!trusted) {
      throw new LanError('UNTRUSTED_BACKEND', 'This AI Box is not paired with this desktop');
    }
    if (trusted.fingerprint !== endpoint.fingerprint) {
      throw new LanError('UNTRUSTED_BACKEND', 'The AI Box identity does not match the paired certificate');
    }
    return connectTrusted(
      { ...trusted, host: endpoint.host, port: endpoint.port },
      this.options.identity,
    );
  }

  onChange(listener: () => void): () => void {
    return this.discovery.onChange(listener);
  }

  refresh(): void {
    this.discovery.refresh();
  }
}
