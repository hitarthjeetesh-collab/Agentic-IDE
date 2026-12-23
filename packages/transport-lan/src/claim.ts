import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { FrameChannel } from './channel';
import { deviceIdFromPublicKey, fingerprintOfPem, signTranscript, verifyTranscriptSignature } from './crypto';
import {
  LAN_PROTOCOL_VERSION,
  LanError,
  PAIRING_CODE_TTL_MS,
  PAIRING_MAX_ATTEMPTS,
  errorResponseSchema,
  type PairedDesktop,
  type PairedDeviceStore,
  type TrustedBackend,
} from './protocol';
import { concatBytes, passwordScalar, spakeFinish, spakeStart, type SpakeState } from './spake2';

export type ClaimMode = 'bootstrap' | 'backend';

export interface ClaimBackendRecord {
  v: 1;
  backendId: string;
  name: string;
  fingerprint: string;
  certPem: string;
  protocolVersions: number[];
  mode: ClaimMode;
}

export interface ClaimCodeGrant {
  code: string;
  source: 'setup-code' | 'pairing-window';
}

export interface ClaimThrottleLike {
  isThrottled(): boolean;
  recordFailure(): void;
}

export class ClaimThrottle implements ClaimThrottleLike {
  private failures: number[] = [];
  private throttledUntil = 0;

  constructor(
    private readonly limit = 15,
    private readonly windowMs = 60_000,
    private readonly throttleMs = 30_000,
  ) {}

  isThrottled(now = Date.now()): boolean {
    return now < this.throttledUntil;
  }

  recordFailure(now = Date.now()): void {
    this.failures = this.failures.filter((at) => now - at < this.windowMs);
    this.failures.push(now);
    if (this.failures.length >= this.limit) {
      this.throttledUntil = now + this.throttleMs;
      this.failures = [];
    }
  }
}

const vLiteral = z.literal(LAN_PROTOCOL_VERSION);

export const desktopHelloSchema = z
  .object({
    deviceId: z.string().min(8).max(128),
    name: z.string().min(1).max(128),
    publicKey: z.string().min(32).max(1024),
  })
  .strict();

export type DesktopHello = z.infer<typeof desktopHelloSchema>;

export const claimHelloSchema = z
  .object({
    type: z.literal('claim/hello'),
    v: vLiteral,
    desktop: desktopHelloSchema,
    backendId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const claimChallengeSchema = z
  .object({
    type: z.literal('claim/challenge'),
    v: vLiteral,
    sessionId: z.string().min(1).max(128),
    salt: z.string().min(16).max(128),
    pake: z.string().min(16).max(256),
    expiresAt: z.string(),
    source: z.enum(['setup-code', 'pairing-window']),
    backend: z.object({ id: z.string(), name: z.string(), fingerprint: z.string() }).strict(),
  })
  .strict();

export const claimProofSchema = z
  .object({
    type: z.literal('claim/proof'),
    v: vLiteral,
    sessionId: z.string().min(1).max(128),
    pake: z.string().min(16).max(256),
    confirm: z.string().min(16).max(256),
  })
  .strict();

const encryptedRecordSchema = z
  .object({
    iv: z.string().min(8).max(128),
    data: z.string().min(16).max(64 * 1024),
    tag: z.string().min(16).max(128),
  })
  .strict();

export const claimAcceptSchema = z
  .object({
    type: z.literal('claim/accept'),
    v: vLiteral,
    confirm: z.string().min(16).max(256),
    record: encryptedRecordSchema,
  })
  .strict();

export const claimFinishSchema = z
  .object({
    type: z.literal('claim/finish'),
    v: vLiteral,
    sessionId: z.string().min(1).max(128),
    signature: z.string().min(16).max(1024),
  })
  .strict();

export const claimCompleteSchema = z
  .object({ type: z.literal('claim/complete'), v: vLiteral })
  .strict();

export type ClaimHello = z.infer<typeof claimHelloSchema>;
export type ClaimChallenge = z.infer<typeof claimChallengeSchema>;
export type ClaimProof = z.infer<typeof claimProofSchema>;
export type ClaimAccept = z.infer<typeof claimAcceptSchema>;
export type ClaimFinish = z.infer<typeof claimFinishSchema>;

const claimServerSchema = z.discriminatedUnion('type', [
  claimChallengeSchema,
  claimAcceptSchema,
  claimCompleteSchema,
  errorResponseSchema,
]);

export type ClaimServerMessage = z.infer<typeof claimServerSchema>;

export function firstHandshakeKind(raw: string): 'claim' | 'auth' | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const shape = z.object({ type: z.string() }).safeParse(parsed);
  if (!shape.success) return null;
  if (shape.data.type === 'claim/hello') return 'claim';
  if (shape.data.type === 'auth/hello') return 'auth';
  return null;
}

export function parseClaimHello(raw: string): ClaimHello | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = claimHelloSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

function lengthPrefixed(parts: string[]): Buffer {
  const buffers: Buffer[] = [];
  for (const part of parts) {
    const data = Buffer.from(part, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    buffers.push(length, data);
  }
  return Buffer.concat(buffers);
}

export interface ClaimTranscriptInput {
  sessionId: string;
  salt: string;
  backendId: string;
  backendFingerprint: string;
  desktop: DesktopHello;
  serverPake: string;
  clientPake: string;
}

export function claimTranscriptHash(input: ClaimTranscriptInput): Buffer {
  const encoded = lengthPrefixed([
    'agentic-ide:claim:v1',
    input.sessionId,
    input.salt,
    input.backendId,
    input.backendFingerprint,
    input.desktop.deviceId,
    input.desktop.name,
    input.desktop.publicKey,
    input.serverPake,
    input.clientPake,
  ]);
  return createHash('sha256').update(encoded).digest();
}

interface ClaimKeys {
  clientConfirmKey: Buffer;
  serverConfirmKey: Buffer;
  encryptionKey: Buffer;
}

function deriveClaimKeys(shared: Uint8Array, salt: Buffer, transcript: Buffer): ClaimKeys {
  const info = Buffer.concat([Buffer.from('agentic-ide:claim:v1:keys', 'utf8'), transcript]);
  const okm = Buffer.from(hkdfSync('sha256', Buffer.from(shared), salt, info, 96));
  return {
    clientConfirmKey: okm.subarray(0, 32),
    serverConfirmKey: okm.subarray(32, 64),
    encryptionKey: okm.subarray(64, 96),
  };
}

function confirmationMac(key: Buffer, label: string, transcript: Buffer): string {
  return createHmac('sha256', key)
    .update(Buffer.concat([Buffer.from(label, 'utf8'), transcript]))
    .digest('base64');
}

function macsEqual(expected: string, actual: string): boolean {
  const left = Buffer.from(expected, 'base64');
  const right = Buffer.from(actual, 'base64');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

function encryptRecord(record: ClaimBackendRecord, key: Buffer, transcript: Buffer): { iv: string; data: string; tag: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(transcript);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(record), 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), data: encrypted.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

function decryptRecord(
  encrypted: { iv: string; data: string; tag: string },
  key: Buffer,
  transcript: Buffer,
): ClaimBackendRecord {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encrypted.iv, 'base64'));
    decipher.setAAD(transcript);
    decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(encrypted.data, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(plaintext) as ClaimBackendRecord;
    if (
      parsed?.v !== 1 ||
      typeof parsed.backendId !== 'string' ||
      typeof parsed.fingerprint !== 'string' ||
      typeof parsed.certPem !== 'string' ||
      (parsed.mode !== 'bootstrap' && parsed.mode !== 'backend')
    ) {
      throw new Error('Malformed record');
    }
    return parsed;
  } catch {
    throw new LanError('CLAIM_FAILED', 'Could not verify the AI Box pairing response');
  }
}

function sendJson(channel: FrameChannel, message: Record<string, unknown>): void {
  if (!channel.isClosed) channel.send(JSON.stringify(message));
}

function sendError(channel: FrameChannel, code: string, message: string): void {
  sendJson(channel, { type: 'error', v: LAN_PROTOCOL_VERSION, code, message });
}

function parseClaimServer(raw: string): ClaimServerMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new LanError('PROTOCOL_ERROR', 'AI Box sent an invalid pairing message');
  }
  const result = claimServerSchema.safeParse(parsed);
  if (!result.success) throw new LanError('PROTOCOL_ERROR', 'AI Box sent an unsupported pairing message');
  return result.data;
}

// ------------------------------------------------------------------ server

export interface ClaimContext {
  backend: Omit<ClaimBackendRecord, 'v'>;
  devices: PairedDeviceStore;
  /** Returns the code the operator must enter, or null when pairing is closed. */
  getCode(hello: DesktopHello): ClaimCodeGrant | null;
  onPaired?(desktop: PairedDesktop, source: ClaimCodeGrant['source']): void;
  throttle?: ClaimThrottleLike;
  closeOnPaired?: boolean;
  handshakeTimeoutMs?: number;
  /** How long the server waits for the next message in a pairing attempt (typo retry window). */
  claimStepTimeoutMs?: number;
  log?: (message: string) => void;
}

/**
 * Runs the server side of the PAKE claim handshake. The verification code is
 * never sent over the wire: both sides use it to compute SPAKE2 messages, and
 * a peer without the code cannot produce a valid confirmation or decrypt the
 * backend identity record.
 */
export async function serveClaimHandshake(channel: FrameChannel, hello: ClaimHello, context: ClaimContext): Promise<void> {
  const desktop = hello.desktop;
  if (desktop.deviceId !== deviceIdFromPublicKey(desktop.publicKey)) {
    sendError(channel, 'INVALID_IDENTITY', 'Desktop identity does not match its public key');
    channel.close();
    return;
  }
  if (hello.backendId && hello.backendId !== context.backend.backendId) {
    sendError(channel, 'WRONG_BACKEND', 'This pairing request is for a different AI Box');
    channel.close();
    return;
  }
  if (context.throttle?.isThrottled()) {
    sendError(channel, 'PAIRING_THROTTLED', 'Too many failed attempts. Try again shortly.');
    channel.close();
    return;
  }
  const grant = context.getCode(desktop);
  if (!grant) {
    sendError(channel, 'PAIRING_DISABLED', 'This AI Box is not accepting new pairings');
    channel.close();
    return;
  }

  const sessionId = randomUUID();
  const salt = randomBytes(16);
  const expiresAt = Date.now() + PAIRING_CODE_TTL_MS;
  const timeoutMs = context.claimStepTimeoutMs ?? 30_000;
  let password: bigint;
  let serverState: SpakeState;
  let serverMessage: Uint8Array;
  try {
    password = passwordScalar(grant.code, salt);
    const started = spakeStart(password, 'server');
    serverState = started.state;
    serverMessage = started.message;
    serverState.password = password;
  } catch {
    sendError(channel, 'PAIRING_DISABLED', 'Pairing is not configured on this AI Box');
    channel.close();
    return;
  }
  const serverPake = Buffer.from(serverMessage).toString('base64');
  sendJson(channel, {
    type: 'claim/challenge',
    v: LAN_PROTOCOL_VERSION,
    sessionId,
    salt: salt.toString('base64'),
    pake: serverPake,
    expiresAt: new Date(expiresAt).toISOString(),
    source: grant.source,
    backend: {
      id: context.backend.backendId,
      name: context.backend.name,
      fingerprint: context.backend.fingerprint,
    },
  });

  let attempts = 0;
  for (;;) {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      sendError(channel, 'PAIRING_EXPIRED', 'The pairing session expired');
      channel.close();
      return;
    }
    let raw: string;
    try {
      raw = await channel.nextMessage(Math.min(timeoutMs, remaining));
    } catch {
      sendError(channel, 'PAIRING_EXPIRED', 'The pairing session expired');
      channel.close();
      return;
    }
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(raw);
    } catch {
      parsedRaw = null;
    }
    const proof = claimProofSchema.safeParse(parsedRaw);
    if (!proof.success || proof.data.sessionId !== sessionId) {
      sendError(channel, 'PROTOCOL_ERROR', 'Expected pairing proof');
      channel.close();
      return;
    }

    const clientPakeBytes = Buffer.from(proof.data.pake, 'base64');
    let shared: Uint8Array | undefined;
    try {
      shared = spakeFinish(serverState, new Uint8Array(clientPakeBytes));
    } catch {
      shared = undefined;
    }
    if (!shared) {
      sendsProofFailure(channel, context, ++attempts);
      if (attempts >= PAIRING_MAX_ATTEMPTS) return;
      continue;
    }
    const transcript = claimTranscriptHash({
      sessionId,
      salt: salt.toString('base64'),
      backendId: context.backend.backendId,
      backendFingerprint: context.backend.fingerprint,
      desktop,
      serverPake,
      clientPake: proof.data.pake,
    });
    const keys = deriveClaimKeys(shared, salt, transcript);
    const expectedConfirm = confirmationMac(keys.clientConfirmKey, 'client-confirm', transcript);
    if (!macsEqual(expectedConfirm, proof.data.confirm)) {
      sendsProofFailure(channel, context, ++attempts);
      if (attempts >= PAIRING_MAX_ATTEMPTS) return;
      continue;
    }

    const record: ClaimBackendRecord = { v: 1, ...context.backend };
    sendJson(channel, {
      type: 'claim/accept',
      v: LAN_PROTOCOL_VERSION,
      confirm: confirmationMac(keys.serverConfirmKey, 'server-confirm', transcript),
      record: encryptRecord(record, keys.encryptionKey, transcript),
    });

    let finishRaw: string;
    try {
      finishRaw = await channel.nextMessage(Math.min(timeoutMs, Math.max(1000, expiresAt - Date.now())));
    } catch {
      sendError(channel, 'PAIRING_EXPIRED', 'The pairing session expired');
      channel.close();
      return;
    }
    let finishParsed: unknown;
    try {
      finishParsed = JSON.parse(finishRaw);
    } catch {
      finishParsed = null;
    }
    const finish = claimFinishSchema.safeParse(finishParsed);
    if (
      !finish.success ||
      finish.data.sessionId !== sessionId ||
      !verifyTranscriptSignature(desktop.publicKey, transcript, finish.data.signature)
    ) {
      sendsProofFailure(channel, context, ++attempts);
      if (attempts >= PAIRING_MAX_ATTEMPTS) return;
      continue;
    }

    const paired: PairedDesktop = {
      deviceId: desktop.deviceId,
      name: desktop.name,
      publicKey: desktop.publicKey,
      pairedAt: new Date().toISOString(),
    };
    context.devices.addDevice(paired);
    context.onPaired?.(paired, grant.source);
    context.log?.(`Paired desktop "${desktop.name}" (${desktop.deviceId.slice(0, 8)}) via ${grant.source}`);
    sendJson(channel, { type: 'claim/complete', v: LAN_PROTOCOL_VERSION });
    if (context.closeOnPaired !== false) channel.close();
    return;
  }
}

function sendsProofFailure(channel: FrameChannel, context: ClaimContext, attempts: number): void {
  context.throttle?.recordFailure();
  if (attempts >= PAIRING_MAX_ATTEMPTS) {
    sendError(channel, 'PAIRING_ATTEMPTS_EXCEEDED', 'Too many incorrect pairing attempts');
    channel.close();
    return;
  }
  sendError(channel, 'PAIRING_CODE_INVALID', 'The pairing code is incorrect');
}

// ------------------------------------------------------------------ client

export interface ClaimClientIdentity {
  deviceId: string;
  name: string;
  publicKey: string;
  privateKey: string;
}

export interface ClaimSession {
  readonly sessionId: string;
  readonly expiresAt: string;
  readonly source: 'setup-code' | 'pairing-window';
  readonly backend: { id: string; name: string; fingerprint: string };
  /** Submits the verification code; invalid codes leave the session open for retry. */
  confirm(code: string): Promise<{ trusted: TrustedBackend; mode: ClaimMode }>;
  cancel(): void;
}

export interface BeginClaimOptions {
  expectedBackendId?: string;
  openChannel: () => Promise<FrameChannel>;
  handshakeTimeoutMs?: number;
}

export async function beginClaim(
  identity: ClaimClientIdentity,
  options: BeginClaimOptions,
): Promise<ClaimSession> {
  const channel = await options.openChannel();
  const timeoutMs = options.handshakeTimeoutMs ?? 10_000;
  const desktop: DesktopHello = {
    deviceId: identity.deviceId,
    name: identity.name,
    publicKey: identity.publicKey,
  };
  try {
    sendJson(channel, {
      type: 'claim/hello',
      v: LAN_PROTOCOL_VERSION,
      desktop,
      ...(options.expectedBackendId ? { backendId: options.expectedBackendId } : {}),
    });
    const first = parseClaimServer(await channel.nextMessage(timeoutMs));
    if (first.type === 'error') throw new LanError(first.code, first.message);
    if (first.type !== 'claim/challenge') throw new LanError('PROTOCOL_ERROR', 'AI Box did not start a pairing challenge');
    if (options.expectedBackendId && first.backend.id !== options.expectedBackendId) {
      throw new LanError('UNTRUSTED_BACKEND', 'The AI Box identity did not match the discovered device');
    }
    return new ClaimSessionImpl(channel, identity, desktop, first, timeoutMs);
  } catch (error) {
    channel.close();
    throw error;
  }
}

class ClaimSessionImpl implements ClaimSession {
  private closed = false;
  private busy = false;
  private readonly salt: Buffer;
  private readonly serverPake: string;
  private readonly serverPakeBytes: Uint8Array;
  private readonly expiresAtMs: number;

  constructor(
    private readonly channel: FrameChannel,
    private readonly identity: ClaimClientIdentity,
    private readonly desktop: DesktopHello,
    private readonly challenge: ClaimChallenge,
    private readonly handshakeTimeoutMs: number,
  ) {
    this.salt = Buffer.from(challenge.salt, 'base64');
    this.serverPake = challenge.pake;
    this.serverPakeBytes = new Uint8Array(Buffer.from(challenge.pake, 'base64'));
    this.expiresAtMs = Date.parse(challenge.expiresAt);
  }

  get sessionId(): string {
    return this.challenge.sessionId;
  }

  get expiresAt(): string {
    return this.challenge.expiresAt;
  }

  get source(): 'setup-code' | 'pairing-window' {
    return this.challenge.source;
  }

  get backend(): { id: string; name: string; fingerprint: string } {
    return this.challenge.backend;
  }

  private remaining(): number {
    return Math.max(1000, this.expiresAtMs - Date.now());
  }

  async confirm(code: string): Promise<{ trusted: TrustedBackend; mode: ClaimMode }> {
    if (this.closed || this.channel.isClosed) throw new LanError('PAIRING_CLOSED', 'Pairing session is closed');
    if (this.busy) throw new LanError('PAIRING_BUSY', 'A pairing attempt is already in progress');
    const digits = code.replace(/[^0-9]/g, '');
    if (digits.length !== 8) throw new LanError('PAIRING_CODE_INVALID', 'Enter the 8-digit pairing code');
    this.busy = true;
    try {
      const password = passwordScalar(digits, this.salt);
      const { state, message: clientMessage } = spakeStart(password, 'client');
      const clientPake = Buffer.from(clientMessage).toString('base64');
      const shared = spakeFinish(state, this.serverPakeBytes);
      const transcriptInput: ClaimTranscriptInput = {
        sessionId: this.challenge.sessionId,
        salt: this.challenge.salt,
        backendId: this.challenge.backend.id,
        backendFingerprint: this.challenge.backend.fingerprint,
        desktop: this.desktop,
        serverPake: this.serverPake,
        clientPake,
      };
      const transcript = claimTranscriptHash(transcriptInput);
      const keys = deriveClaimKeys(shared, this.salt, transcript);
      sendJson(this.channel, {
        type: 'claim/proof',
        v: LAN_PROTOCOL_VERSION,
        sessionId: this.challenge.sessionId,
        pake: clientPake,
        confirm: confirmationMac(keys.clientConfirmKey, 'client-confirm', transcript),
      });
      const response = parseClaimServer(await this.channel.nextMessage(Math.min(this.handshakeTimeoutMs, this.remaining())));
      if (response.type === 'error') {
        if (response.code === 'PAIRING_CODE_INVALID') throw new LanError(response.code, response.message);
        this.close();
        // Avoid leaking the code through a generic protocol error.
        if (response.code === 'PAIRING_ATTEMPTS_EXCEEDED') throw new LanError(response.code, response.message);
        throw new LanError('CLAIM_FAILED', 'Pairing could not be completed');
      }
      if (response.type !== 'claim/accept') {
        this.close();
        throw new LanError('CLAIM_FAILED', 'AI Box did not accept pairing');
      }
      const expectedServerConfirm = confirmationMac(keys.serverConfirmKey, 'server-confirm', transcript);
      if (!macsEqual(expectedServerConfirm, response.confirm)) {
        // Wrong code results in a different shared secret; surface as an invalid code.
        throw new LanError('PAIRING_CODE_INVALID', 'The pairing code is incorrect');
      }
      const record = decryptRecord(response.record, keys.encryptionKey, transcript);
      if (
        record.backendId !== this.challenge.backend.id ||
        record.fingerprint !== this.challenge.backend.fingerprint ||
        fingerprintOfPem(record.certPem) !== record.fingerprint
      ) {
        this.close();
        throw new LanError('UNTRUSTED_BACKEND', 'AI Box identity could not be verified');
      }
      sendJson(this.channel, {
        type: 'claim/finish',
        v: LAN_PROTOCOL_VERSION,
        sessionId: this.challenge.sessionId,
        signature: signTranscript(this.identity.privateKey, transcript),
      });
      const complete = parseClaimServer(await this.channel.nextMessage(Math.min(this.handshakeTimeoutMs, this.remaining())));
      if (complete.type !== 'claim/complete') {
        this.close();
        throw new LanError('CLAIM_FAILED', 'AI Box did not confirm pairing');
      }
      this.close();
      return {
        trusted: {
          backendId: record.backendId,
          name: record.name,
          fingerprint: record.fingerprint,
          certPem: record.certPem,
          host: '',
          port: 0,
          pairedAt: new Date().toISOString(),
        },
        mode: record.mode,
      };
    } catch (error) {
      if (error instanceof LanError && error.code === 'PAIRING_CODE_INVALID') throw error;
      if (error instanceof LanError) throw error;
      this.close();
      throw new LanError('CLAIM_FAILED', 'Connection to the AI Box was interrupted during pairing');
    } finally {
      this.busy = false;
    }
  }

  cancel(): void {
    this.close();
  }

  private close(): void {
    this.closed = true;
    this.channel.close();
  }
}
