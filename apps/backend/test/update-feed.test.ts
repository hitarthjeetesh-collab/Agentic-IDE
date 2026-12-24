import { afterEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PROTOCOL_VERSION,
  UPDATE_CHUNK_BYTES,
  signedReleaseManifestSchema,
  type HelloParams,
  type SignedReleaseManifest,
} from '@agentic-ide/contracts';
import { RpcPeer, connectWebSocket } from '@agentic-ide/rpc';
import { createReleaseSigningKey, signReleaseManifest } from '@agentic-ide/updater';
import { BackendServer, BackendStore, UpdateFeed, WebSocketGateway, type Authenticator } from '../src';

const tempRoots: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of tempRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

interface FeedFixture {
  root: string;
  feedDir: string;
  platform: string;
  packageBytes: Buffer;
  signed: SignedReleaseManifest;
  packagePath: string;
  manifestPath: string;
}

async function createFeed(options: { platform?: string; product?: 'desktop' | 'ai-box' } = {}): Promise<FeedFixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-update-feed-'));
  tempRoots.push(root);
  const feedDir = path.join(root, 'feed');
  const platform = options.platform ?? 'linux-test';
  const product = options.product ?? 'desktop';
  const version = '0.2.0';
  const packageBytes = randomBytes(70_000);
  const filename = `agentic-${product}-${version}-${platform}.tar.gz`;
  const key = createReleaseSigningKey();
  const payload = {
    manifestVersion: 1 as const,
    product,
    version,
    platform,
    releasedAt: new Date().toISOString(),
    notes: 'Feed test release',
    package: { filename, size: packageBytes.length, sha256: sha256(packageBytes) },
    files: [
      { path: 'main.cjs', size: 10, sha256: sha256(Buffer.from('0123456789')) },
      { path: 'health.cjs', size: 8, sha256: sha256(Buffer.from('health.cjs'.slice(0, 8))) },
    ],
    entry: 'main.cjs',
    healthCheck: 'health.cjs',
    buildId: `${version}-${platform}`,
  };
  const signed = signReleaseManifest(payload, key);
  const directory = path.join(feedDir, product, platform);
  await mkdir(directory, { recursive: true });
  const manifestPath = path.join(directory, 'manifest.json');
  const packagePath = path.join(directory, filename);
  await writeFile(manifestPath, `${JSON.stringify(signed, null, 2)}\n`);
  await writeFile(packagePath, packageBytes);
  return { root, feedDir, platform, packageBytes, signed, packagePath, manifestPath };
}

const testAuthenticator: Authenticator = {
  authenticate(context) {
    const id = Array.isArray(context.headers['x-test-device'])
      ? context.headers['x-test-device'][0]
      : context.headers['x-test-device'];
    if (!id) return null;
    return { deviceId: id, kind: 'desktop', name: `Device ${id}` };
  },
};

describe('UpdateFeed', () => {
  it('serves the signed manifest and byte-exact package chunks', async () => {
    const fixture = await createFeed();
    const feed = new UpdateFeed(fixture.feedDir);

    const manifest = await feed.manifest({ product: 'desktop', platform: fixture.platform, currentVersion: '0.1.0' });
    expect(signedReleaseManifestSchema.parse(manifest)).toEqual(fixture.signed);

    const first = await feed.packageChunk({
      product: 'desktop',
      platform: fixture.platform,
      version: '0.2.0',
      offset: 0,
      length: 1000,
    });
    expect(first).toMatchObject({
      product: 'desktop',
      platform: fixture.platform,
      version: '0.2.0',
      offset: 0,
      eof: false,
      size: fixture.packageBytes.length,
      sha256: fixture.signed.payload.package.sha256,
    });
    expect(Buffer.from(first.data, 'base64').equals(fixture.packageBytes.subarray(0, 1000))).toBe(true);

    const lastOffset = fixture.packageBytes.length - 500;
    const last = await feed.packageChunk({
      product: 'desktop',
      platform: fixture.platform,
      version: '0.2.0',
      offset: lastOffset,
      length: UPDATE_CHUNK_BYTES,
    });
    expect(last.eof).toBe(true);
    expect(Buffer.from(last.data, 'base64').equals(fixture.packageBytes.subarray(lastOffset))).toBe(true);
  });

  it('returns null when the feed has no manifest and rejects inconsistent feeds', async () => {
    const fixture = await createFeed();
    const feed = new UpdateFeed(fixture.feedDir);
    expect(await feed.manifest({ product: 'desktop', platform: 'win32-x64' })).toBeNull();

    await expect(
      feed.packageChunk({
        product: 'desktop',
        platform: 'win32-x64',
        version: '0.2.0',
        offset: 0,
        length: 10,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      feed.packageChunk({
        product: 'desktop',
        platform: fixture.platform,
        version: '0.9.0',
        offset: 0,
        length: 10,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      feed.packageChunk({
        product: 'desktop',
        platform: fixture.platform,
        version: '0.2.0',
        offset: fixture.packageBytes.length,
        length: 10,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(
      feed.packageChunk({
        product: 'desktop',
        platform: fixture.platform,
        version: '0.2.0',
        offset: 0,
        length: UPDATE_CHUNK_BYTES + 1,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

    await writeFile(fixture.manifestPath, '{ not json');
    await expect(feed.manifest({ product: 'desktop', platform: fixture.platform })).rejects.toMatchObject({
      code: 'INTERNAL',
    });

    const wrongPlatform = await createFeed({ platform: 'win32-x64' });
    // Move the manifest into another platform directory without re-signing it.
    const otherDir = path.join(wrongPlatform.feedDir, 'desktop', 'linux-test');
    await mkdir(otherDir, { recursive: true });
    await writeFile(path.join(otherDir, 'manifest.json'), JSON.stringify(wrongPlatform.signed));
    const wrongFeed = new UpdateFeed(wrongPlatform.feedDir);
    await expect(wrongFeed.manifest({ product: 'desktop', platform: 'linux-test' })).rejects.toMatchObject({
      code: 'INTERNAL',
    });

    await writeFile(fixture.packagePath, Buffer.alloc(fixture.packageBytes.length - 1));
    await expect(
      feed.packageChunk({
        product: 'desktop',
        platform: fixture.platform,
        version: '0.2.0',
        offset: 0,
        length: 10,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL' }); // the manifest was broken above, so it is unreadable
  });
});

describe('backend update feed RPCs', () => {
  it('serves system.health, updates.manifest and updates.packageChunk over an authenticated session', async () => {
    const fixture = await createFeed();
    const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'agentic-update-backend-'));
    tempRoots.push(fixtureRoot);
    const store = new BackendStore(path.join(fixtureRoot, 'state.db'));
    const backend = new BackendServer({
      store,
      updateFeedDir: fixture.feedDir,
      serverName: 'Test AI Box',
      serverVersion: '1.2.3',
    });
    const gateway = new WebSocketGateway({
      port: 0,
      backend,
      authenticator: testAuthenticator,
    });
    const { port } = await gateway.start();
    closers.push(async () => {
      await gateway.stop();
      backend.stop();
      store.close();
    });

    const url = `ws://127.0.0.1:${port}`;
    const channel = await connectWebSocket(url, { 'x-test-device': 'desktop-1' });
    const peer = new RpcPeer(channel);
    closers.push(() => peer.close());

    // Unauthenticated sessions cannot read the feed.
    await expect(
      peer.request('updates.manifest', { product: 'desktop', platform: fixture.platform }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    const hello: HelloParams = {
      protocolVersions: [PROTOCOL_VERSION],
      client: { id: 'desktop-1', name: 'Test Desktop', kind: 'ui', version: '0.1.0' },
      capabilities: [],
    };
    const helloResult = await peer.request('system.hello', hello);
    expect(helloResult.capabilities).toEqual(
      expect.arrayContaining(['workspace.rpc.v1', 'events.sequenced', 'system.health.v1', 'updates.feed.v1']),
    );

    const health = await peer.request('system.health', {});
    expect(health).toMatchObject({ ok: true, name: 'Test AI Box', version: '1.2.3' });
    expect(Number.isNaN(Date.parse(health.time))).toBe(false);

    const { manifest } = await peer.request('updates.manifest', {
      product: 'desktop',
      platform: fixture.platform,
      currentVersion: '0.1.0',
    });
    expect(manifest).toEqual(fixture.signed);
    expect(await peer.request('updates.manifest', { product: 'desktop', platform: 'win32-x64' })).toEqual({
      manifest: null,
    });

    const chunk = await peer.request('updates.packageChunk', {
      product: 'desktop',
      platform: fixture.platform,
      version: '0.2.0',
      offset: 0,
      length: 2048,
    });
    expect(Buffer.from(chunk.data, 'base64').equals(fixture.packageBytes.subarray(0, 2048))).toBe(true);
    expect(chunk.size).toBe(fixture.packageBytes.length);
    expect(chunk.eof).toBe(false);

    await expect(
      peer.request('updates.packageChunk', {
        product: 'desktop',
        platform: fixture.platform,
        version: '0.2.0',
        offset: 0,
        length: UPDATE_CHUNK_BYTES + 1,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });

  it('reports no feed when the backend has no update directory configured', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-update-backend-empty-'));
    tempRoots.push(root);
    const store = new BackendStore(path.join(root, 'state.db'));
    const backend = new BackendServer({ store });
    const gateway = new WebSocketGateway({ port: 0, backend, authenticator: testAuthenticator });
    const { port } = await gateway.start();
    closers.push(async () => {
      await gateway.stop();
      backend.stop();
      store.close();
    });
    const channel = await connectWebSocket(`ws://127.0.0.1:${port}`, { 'x-test-device': 'desktop-1' });
    const peer = new RpcPeer(channel);
    closers.push(() => peer.close());
    await peer.request('system.hello', {
      protocolVersions: [PROTOCOL_VERSION],
      client: { id: 'desktop-1', name: 'Test Desktop', kind: 'ui', version: '0.1.0' },
      capabilities: [],
    } satisfies HelloParams);
    expect(
      await peer.request('updates.manifest', { product: 'desktop', platform: 'linux-test' }),
    ).toEqual({ manifest: null });
    await expect(
      peer.request('updates.packageChunk', {
        product: 'desktop',
        platform: 'linux-test',
        version: '0.2.0',
        offset: 0,
        length: 10,
      }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});
