import { afterEach, describe, expect, it } from 'vitest';
import tls from 'node:tls';
import { RpcPeer } from '@agentic-ide/rpc';
import { FrameChannel } from '../src/channel';
import {
  createDesktopKeyMaterial,
  createServerCertificate,
  deviceIdFromPublicKey,
  type DesktopKeyMaterial,
} from '../src/crypto';
import { beginClaim, type ClaimSession } from '../src/claim';
import { connectTrusted, openUnverifiedChannel } from '../src/client';
import {
  LAN_PROTOCOL_VERSION,
  generatePairingCode,
  type PairedDesktop,
  type PairedDeviceStore,
  type TrustedBackend,
} from '../src/protocol';
import { LanBackendServer } from '../src/server';
import { passwordScalar, spakeFinish, spakeStart } from '../src/spake2';

class MemoryDevices implements PairedDeviceStore {
  readonly devices = new Map<string, PairedDesktop>();
  getDevice(deviceId: string): PairedDesktop | undefined {
    return this.devices.get(deviceId);
  }
  listDevices(): PairedDesktop[] {
    return [...this.devices.values()];
  }
  addDevice(device: PairedDesktop): void {
    this.devices.set(device.deviceId, device);
  }
  removeDevice(deviceId: string): void {
    this.devices.delete(deviceId);
  }
}

interface Running {
  server: LanBackendServer;
  devices: MemoryDevices;
  endpoint: { host: string; port: number };
  peers: RpcPeer[];
  setPairingCode(code: string | null): void;
  pairingCode(): string | null;
}

const running: Running[] = [];
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const entry of running.splice(0)) {
    for (const peer of entry.peers) peer.close();
    await entry.server.stop();
  }
  for (const fn of cleanup.splice(0)) await fn();
});

async function startBackend(
  options: { pairingCode?: string | null; serverName?: string } = {},
): Promise<Running> {
  const certificate = await createServerCertificate();
  const devices = new MemoryDevices();
  const peers: RpcPeer[] = [];
  let pairingCode: string | null = options.pairingCode === undefined ? generatePairingCode() : options.pairingCode;
  const server = new LanBackendServer({
    certificate,
    serverName: options.serverName ?? 'Test AI Box',
    devices,
    getPairingCode: () => pairingCode,
    host: '127.0.0.1',
    port: 0,
    handshakeTimeoutMs: 3000,
    log: () => undefined,
    onAuthenticated(channel, peer) {
      const rpc = new RpcPeer(channel);
      rpc.register('test.echo', (params) => ({ echoed: params, deviceId: peer.deviceId }));
      peers.push(rpc);
    },
  });
  const { port } = await server.start();
  const entry: Running = {
    server,
    devices,
    endpoint: { host: '127.0.0.1', port },
    peers,
    setPairingCode: (code) => {
      pairingCode = code;
    },
    pairingCode: () => pairingCode,
  };
  running.push(entry);
  return entry;
}

async function startClaim(
  backend: Running,
  keys: DesktopKeyMaterial,
  options: { expectedBackendId?: string; name?: string } = {},
): Promise<ClaimSession> {
  return beginClaim(
    {
      deviceId: keys.deviceId,
      name: options.name ?? 'My PC',
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
    },
    {
      ...(options.expectedBackendId ? { expectedBackendId: options.expectedBackendId } : {}),
      openChannel: () => openUnverifiedChannel(backend.endpoint),
      handshakeTimeoutMs: 3000,
    },
  );
}

async function pairWithFreshCode(
  backend: Running,
  keys: DesktopKeyMaterial,
  options: { expectedBackendId?: string; name?: string } = {},
): Promise<TrustedBackend> {
  const code = generatePairingCode();
  backend.setPairingCode(code);
  const session = await startClaim(backend, keys, options);
  const { trusted } = await session.confirm(code);
  return { ...trusted, host: backend.endpoint.host, port: backend.endpoint.port };
}

describe('PAKE claim pairing', () => {
  it('derives the same secret on both sides and different secrets for different codes', () => {
    const salt = Buffer.from('0123456789abcdef');
    const alice = spakeStart(passwordScalar('12345678', salt), 'client');
    const bob = spakeStart(passwordScalar('12345678', salt), 'server');
    const aliceSecret = spakeFinish(alice.state, bob.message);
    const bobSecret = spakeFinish(bob.state, alice.message);
    expect(Buffer.from(aliceSecret).equals(Buffer.from(bobSecret))).toBe(true);

    const evil = spakeStart(passwordScalar('12345679', salt), 'server');
    const evilSecret = spakeFinish(evil.state, alice.message);
    expect(Buffer.from(evilSecret).equals(Buffer.from(aliceSecret))).toBe(false);
  });
});

describe('paired LAN transport', () => {
  it('pairs a desktop using the verification code and pins the backend certificate', async () => {
    const backend = await startBackend();
    const keys = createDesktopKeyMaterial();
    const trust = await pairWithFreshCode(backend, keys, { expectedBackendId: backend.server.backendId });
    expect(trust.backendId).toBe(backend.server.backendId);
    expect(trust.fingerprint).toBe(backend.server.fingerprint);
    expect(trust.certPem).toContain('BEGIN CERTIFICATE');
    expect(backend.devices.getDevice(keys.deviceId)).toMatchObject({
      name: 'My PC',
      publicKey: keys.publicKey,
    });
  });

  it('never transmits the verification code and hides the backend record until authenticated', async () => {
    const backend = await startBackend({ pairingCode: '48219037' });
    const keys = createDesktopKeyMaterial();
    const raw = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const socket = tls.connect(
        {
          host: backend.endpoint.host,
          port: backend.endpoint.port,
          rejectUnauthorized: false,
          minVersion: 'TLSv1.3',
        },
        () => resolve(socket),
      );
      socket.once('error', reject);
    });
    cleanup.push(() => {
      raw.destroy();
    });
    const channel = new FrameChannel(raw);
    channel.send(
      JSON.stringify({
        type: 'claim/hello',
        v: LAN_PROTOCOL_VERSION,
        desktop: { deviceId: keys.deviceId, name: 'My PC', publicKey: keys.publicKey },
      }),
    );
    const challengeRaw = await channel.nextMessage();
    expect(challengeRaw).not.toContain('48219037');
    const challenge = JSON.parse(challengeRaw) as { type: string; source: string; backend: { name: string } };
    expect(challenge.type).toBe('claim/challenge');
    expect(challenge.source).toBe('pairing-window');
    expect(challenge.backend.name).toBe('Test AI Box');
  });

  it('authenticates a paired desktop and carries RPC over the encrypted channel', async () => {
    const backend = await startBackend();
    const keys = createDesktopKeyMaterial();
    const trust = await pairWithFreshCode(backend, keys);
    const channel = await connectTrusted(trust, keys);
    try {
      const rpc = new RpcPeer(channel);
      const result = await rpc.rawRequest('test.echo', { hello: 'box' });
      expect(result).toEqual({ echoed: { hello: 'box' }, deviceId: keys.deviceId });
    } finally {
      channel.close();
    }
  });

  it('rejects an unpaired desktop identity before RPC starts', async () => {
    const backend = await startBackend();
    const paired = createDesktopKeyMaterial();
    const trust = await pairWithFreshCode(backend, paired);
    const stranger = createDesktopKeyMaterial();
    await expect(connectTrusted(trust, stranger)).rejects.toMatchObject({ code: 'DEVICE_NOT_PAIRED' });
  });

  it('refuses a backend whose pinned certificate no longer matches', async () => {
    const backend = await startBackend();
    const other = await startBackend();
    const keys = createDesktopKeyMaterial();
    const trust = await pairWithFreshCode(backend, keys);
    const forged = { ...trust, host: other.endpoint.host, port: other.endpoint.port };
    await expect(connectTrusted(forged, keys)).rejects.toMatchObject({ code: 'UNTRUSTED_BACKEND' });
  });

  it('closes pairing unless an already-trusted admin opens a window', async () => {
    const backend = await startBackend({ pairingCode: null });
    const keys = createDesktopKeyMaterial();
    await expect(startClaim(backend, keys)).rejects.toMatchObject({ code: 'PAIRING_DISABLED' });
  });

  it('allows retrying the verification code on the same session', async () => {
    const backend = await startBackend();
    const keys = createDesktopKeyMaterial();
    const code = '24681357';
    backend.setPairingCode(code);
    const session = await startClaim(backend, keys);
    const wrong = '11112222';
    await expect(session.confirm(wrong)).rejects.toMatchObject({ code: 'PAIRING_CODE_INVALID' });
    expect(backend.devices.listDevices()).toHaveLength(0);
    const { trusted } = await session.confirm(code);
    expect(trusted.backendId).toBe(backend.server.backendId);
    expect(backend.devices.listDevices()).toHaveLength(1);
  });

  it('locks out a session after repeated wrong codes and records no pairing', async () => {
    const backend = await startBackend();
    const keys = createDesktopKeyMaterial();
    const code = '13572468';
    backend.setPairingCode(code);
    const session = await startClaim(backend, keys);
    const wrong = '00000000';
    const errors: string[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await session.confirm(wrong);
      } catch (error) {
        errors.push((error as { code: string }).code);
      }
    }
    expect(errors.slice(0, 4)).toEqual(Array(4).fill('PAIRING_CODE_INVALID'));
    expect(errors[4]).toBe('PAIRING_ATTEMPTS_EXCEEDED');
    expect(backend.devices.listDevices()).toHaveLength(0);
  });

  it('rejects a hello whose device id does not match its public key', async () => {
    const backend = await startBackend();
    const keys = createDesktopKeyMaterial();
    const other = createDesktopKeyMaterial();
    backend.setPairingCode(generatePairingCode());
    const raw = await openUnverifiedChannel(backend.endpoint);
    cleanup.push(() => {
      raw.close();
    });
    raw.send(
      JSON.stringify({
        type: 'claim/hello',
        v: LAN_PROTOCOL_VERSION,
        desktop: { deviceId: keys.deviceId, name: 'Spoof', publicKey: other.publicKey },
      }),
    );
    const reply = JSON.parse(await raw.nextMessage()) as { type: string; code?: string };
    expect(reply).toMatchObject({ type: 'error', code: 'INVALID_IDENTITY' });
    expect(deviceIdFromPublicKey(other.publicKey)).toBe(other.deviceId);
  });

  it('rejects a claim addressed to a different backend identity', async () => {
    const backend = await startBackend();
    const keys = createDesktopKeyMaterial();
    backend.setPairingCode(generatePairingCode());
    const raw = await openUnverifiedChannel(backend.endpoint);
    cleanup.push(() => {
      raw.close();
    });
    raw.send(
      JSON.stringify({
        type: 'claim/hello',
        v: LAN_PROTOCOL_VERSION,
        backendId: 'some-other-box',
        desktop: { deviceId: keys.deviceId, name: 'Spoof', publicKey: keys.publicKey },
      }),
    );
    const reply = JSON.parse(await raw.nextMessage()) as { type: string; code?: string };
    expect(reply).toMatchObject({ type: 'error', code: 'WRONG_BACKEND' });
  });

  it('rejects malformed handshake messages without crashing', async () => {
    const backend = await startBackend();
    const raw = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const socket = tls.connect(
        {
          host: backend.endpoint.host,
          port: backend.endpoint.port,
          rejectUnauthorized: false,
          minVersion: 'TLSv1.3',
        },
        () => resolve(socket),
      );
      socket.once('error', reject);
    });
    cleanup.push(() => {
      raw.destroy();
    });
    const channel = new FrameChannel(raw);
    channel.send('{"type":"something-else"}');
    const response = JSON.parse(await channel.nextMessage()) as { code: string };
    expect(response.code).toBe('PROTOCOL_ERROR');
    expect(backend.server.backendId).toHaveLength(32);
  });
});
