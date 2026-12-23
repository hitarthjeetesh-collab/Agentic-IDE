import { pbkdf2Sync, randomBytes, createHash } from 'node:crypto';
import { p256 } from '@noble/curves/nist.js';

// The default export of @noble/curves exposes P-256 Point arithmetic without a
// hash-to-curve helper; SPAKE2 needs fixed generators M and N whose discrete
// logs are unknown. They are derived with try-and-increment hash-to-curve.
const Point = p256.Point;
const CURVE = Point.CURVE();
const FnOrder = Point.Fn.ORDER;
const FIELD_P = CURVE.p;
const FIELD_A = CURVE.a;
const FIELD_B = CURVE.b;

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let b = base % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

function bigIntToBytes(value: bigint, length: number): Uint8Array {
  const result = new Uint8Array(length);
  let v = value;
  for (let i = length - 1; i >= 0; i -= 1) {
    result[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return result;
}

function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(data).digest());
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Deterministic hash-to-curve point; nobody knows its discrete log. */
function hashToPoint(label: string): InstanceType<typeof Point> {
  for (let counter = 0; counter < 256; counter += 1) {
    const digest = sha256(new TextEncoder().encode(`${label}:${counter}`));
    const x = bytesToBigInt(digest) % FIELD_P;
    const rhs = (((x * x) % FIELD_P) * x + FIELD_A * x + FIELD_B) % FIELD_P;
    // P-256 prime satisfies p ≡ 3 (mod 4).
    const y = modPow(rhs, (FIELD_P + 1n) / 4n, FIELD_P);
    if ((y * y) % FIELD_P !== rhs) continue;
    try {
      const point = Point.fromAffine({ x, y });
      point.assertValidity();
      return point;
    } catch {
      // Try the next counter if the candidate is invalid.
    }
  }
  throw new Error('Unable to hash to P-256 point');
}

const M = hashToPoint('agentic-ide:spake2:p256:M:v1');
const N = hashToPoint('agentic-ide:spake2:p256:N:v1');

export function normalizePairingCode(code: string): string {
  return code.replace(/[^0-9]/g, '');
}

/** Maps the human verification code and session salt to a non-zero scalar. */
export function passwordScalar(code: string, salt: Uint8Array): bigint {
  const normalized = normalizePairingCode(code);
  if (normalized.length < 6) throw new Error('Pairing code is too short');
  const stretched = pbkdf2Sync(normalized, Buffer.from(salt), 20_000, 32, 'sha256');
  let scalar = bytesToBigInt(new Uint8Array(stretched)) % FnOrder;
  if (scalar === 0n) scalar = 1n;
  return scalar;
}

export type SpakeRole = 'client' | 'server';

export interface SpakeState {
  role: SpakeRole;
  scalar: bigint;
  password: bigint;
}

function randomScalar(): bigint {
  for (;;) {
    const candidate = bytesToBigInt(new Uint8Array(randomBytes(40))) % FnOrder;
    if (candidate !== 0n) return candidate;
  }
}

/**
 * SPAKE2 first message: A = x*G + w*M for the desktop, B = y*G + w*N for the
 * AI Box. Both encode the password scalar w so that only a peer knowing the
 * same code can compute the shared point.
 */
export function spakeStart(password: bigint, role: SpakeRole): { state: SpakeState; message: Uint8Array } {
  const scalar = randomScalar();
  const base = Point.BASE.multiply(scalar);
  const mask = (role === 'client' ? M : N).multiply(password);
  const message = base.add(mask).toBytes(true);
  return { state: { role, scalar, password }, message };
}

/**
 * Completes SPAKE2 from the peer's message and returns the compressed shared
 * point (the PAKE secret input to the key schedule).
 */
export function spakeFinish(state: SpakeState, peerMessage: Uint8Array): Uint8Array {
  let peer: InstanceType<typeof Point>;
  try {
    peer = Point.fromBytes(peerMessage);
    peer.assertValidity();
  } catch {
    throw new Error('Invalid SPAKE2 message');
  }
  const unmasked =
    state.role === 'client'
      ? peer.subtract(N.multiply(state.password))
      : peer.subtract(M.multiply(state.password));
  const shared = unmasked.multiply(state.scalar);
  if (shared.equals(Point.ZERO)) throw new Error('Invalid SPAKE2 shared point');
  return shared.toBytes(true);
}

export { concat as concatBytes, sha256 as sha256Bytes, bigIntToBytes };
