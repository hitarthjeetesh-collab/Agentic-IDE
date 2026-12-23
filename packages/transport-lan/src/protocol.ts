import { randomInt } from 'node:crypto';
import { z } from 'zod';

export const LAN_PROTOCOL_VERSION = 1;
export const PAIRING_CODE_TTL_MS = 2 * 60 * 1000;
export const PAIRING_MAX_ATTEMPTS = 5;
export const PAIRING_CODE_DIGITS = 8;

export const authHelloSchema = z
  .object({
    type: z.literal('auth/hello'),
    v: z.literal(LAN_PROTOCOL_VERSION),
    deviceId: z.string().min(8).max(128),
  })
  .strict();

export const authResponseSchema = z
  .object({
    type: z.literal('auth/response'),
    v: z.literal(LAN_PROTOCOL_VERSION),
    signature: z.string().min(16).max(1024),
  })
  .strict();

export const authChallengeSchema = z
  .object({
    type: z.literal('auth/challenge'),
    v: z.literal(LAN_PROTOCOL_VERSION),
    nonce: z.string(),
  })
  .strict();

export const authOkSchema = z
  .object({ type: z.literal('auth/ok'), v: z.literal(LAN_PROTOCOL_VERSION) })
  .strict();

export const errorResponseSchema = z
  .object({
    type: z.literal('error'),
    v: z.literal(LAN_PROTOCOL_VERSION),
    code: z.string(),
    message: z.string(),
  })
  .strict();

export const authServerSchema = z.discriminatedUnion('type', [
  authChallengeSchema,
  authOkSchema,
  errorResponseSchema,
]);

export type AuthServerMessage = z.infer<typeof authServerSchema>;

export interface PairedDesktop {
  deviceId: string;
  name: string;
  publicKey: string;
  pairedAt: string;
}

export interface PairedDeviceStore {
  getDevice(deviceId: string): PairedDesktop | undefined;
  listDevices(): PairedDesktop[];
  addDevice(device: PairedDesktop): void;
  removeDevice(deviceId: string): void;
}

export interface TrustedBackend {
  backendId: string;
  name: string;
  fingerprint: string;
  certPem: string;
  host: string;
  port: number;
  pairedAt: string;
}

export class LanError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'LanError';
  }
}

export function generatePairingCode(): string {
  return randomInt(0, 10 ** PAIRING_CODE_DIGITS).toString().padStart(PAIRING_CODE_DIGITS, '0');
}

export function isPairingCodeFormat(code: string): boolean {
  const digits = code.replace(/[^0-9]/g, '');
  return digits.length === PAIRING_CODE_DIGITS;
}

export function decodeAuthServerMessage(raw: string): Exclude<AuthServerMessage, { type: 'error' }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new LanError('PROTOCOL_ERROR', 'AI Box sent an invalid handshake message');
  }
  const result = authServerSchema.safeParse(parsed);
  if (!result.success) {
    throw new LanError('PROTOCOL_ERROR', 'AI Box sent an unsupported handshake message');
  }
  if (result.data.type === 'error') {
    throw new LanError(result.data.code, result.data.message);
  }
  return result.data;
}
