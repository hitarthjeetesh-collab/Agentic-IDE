import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import {
  signedReleaseManifestSchema,
  type ReleaseManifestPayload,
  type SignedReleaseManifest,
} from '@agentic-ide/contracts';
import { z } from 'zod';

export interface TrustedReleaseKey {
  keyId: string;
  /** Base64 SPKI DER Ed25519 public key. */
  publicKey: string;
}

export interface ReleaseSigningKey {
  keyId: string;
  /** Base64 PKCS#8 DER Ed25519 private key. */
  privateKey: string;
  /** Base64 SPKI DER Ed25519 public key. */
  publicKey: string;
}

export type ManifestVerification =
  | { ok: true; keyId: string }
  | { ok: false; reason: string };

/**
 * Deterministic JSON encoding used as the signing input. Keys are sorted
 * recursively so a manifest produces the same bytes on every platform.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

function rawPublicKeyFromSpki(spkiBase64: string): Buffer {
  const keyObject = createPublicKey({
    key: Buffer.from(spkiBase64, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const der = keyObject.export({ format: 'der', type: 'spki' });
  return der.subarray(der.length - 32);
}

export function keyIdForPublicKey(publicKeySpkiBase64: string): string {
  return createHash('sha256').update(rawPublicKeyFromSpki(publicKeySpkiBase64)).digest('hex').slice(0, 16);
}

/** Generates an Ed25519 release signing key pair (used by tooling and tests). */
export function createReleaseSigningKey(): ReleaseSigningKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  return {
    keyId: keyIdForPublicKey(spki),
    publicKey: spki,
    privateKey: pkcs8,
  };
}

export function signReleaseManifest(payload: ReleaseManifestPayload, key: ReleaseSigningKey): SignedReleaseManifest {
  const parsed = signedReleaseManifestSchema.shape.payload.parse(payload);
  const privateKey = createPrivateKey({
    key: Buffer.from(key.privateKey, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const signature = sign(null, Buffer.from(canonicalJson(parsed), 'utf8'), privateKey).toString('base64');
  return {
    payload: parsed,
    signature: {
      algorithm: 'ed25519',
      keyId: key.keyId,
      value: signature,
    },
  };
}

/**
 * Verifies both the schema and the Ed25519 signature of a release manifest
 * against the desktop's pinned release keys. Fails closed on any mismatch.
 */
export function verifyReleaseManifest(
  candidate: unknown,
  trustedKeys: TrustedReleaseKey[],
): ManifestVerification {
  const parsed = signedReleaseManifestSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, reason: parsed.error.issues[0]?.message ?? 'Release manifest is malformed' };
  }
  const manifest = parsed.data;
  if (manifest.signature.algorithm !== 'ed25519') {
    return { ok: false, reason: `Unsupported signature algorithm: ${String(manifest.signature.algorithm)}` };
  }
  const matchingKeys = trustedKeys.filter((key) => key.keyId === manifest.signature.keyId);
  if (matchingKeys.length === 0) {
    return { ok: false, reason: `Manifest was signed by untrusted key ${manifest.signature.keyId}` };
  }
  const signedBytes = Buffer.from(canonicalJson(manifest.payload), 'utf8');
  const signature = Buffer.from(manifest.signature.value, 'base64');
  for (const key of matchingKeys) {
    try {
      const publicKey = createPublicKey({
        key: Buffer.from(key.publicKey, 'base64'),
        format: 'der',
        type: 'spki',
      });
      if (verify(null, signedBytes, publicKey, signature)) {
        return { ok: true, keyId: key.keyId };
      }
    } catch {
      // Try the next matching key; a malformed key never verifies anything.
    }
  }
  return { ok: false, reason: 'Release manifest signature does not match the manifest contents' };
}

const trustedKeysFileSchema = z
  .object({
    v: z.literal(1),
    keys: z
      .array(
        z
          .object({
            keyId: z.string().min(1).max(128),
            publicKey: z.string().min(1).max(4096),
          })
          .strict(),
      )
      .min(1)
      .max(32),
  })
  .strict();

export function parseTrustedKeys(value: unknown): TrustedReleaseKey[] {
  const parsed = trustedKeysFileSchema.parse(value);
  for (const key of parsed.keys) {
    // Fail closed if a pinned public key is malformed.
    createPublicKey({ key: Buffer.from(key.publicKey, 'base64'), format: 'der', type: 'spki' });
  }
  return parsed.keys.map((key) => ({ keyId: key.keyId, publicKey: key.publicKey }));
}

export function trustedKeysFile(keys: TrustedReleaseKey[]): { v: 1; keys: TrustedReleaseKey[] } {
  return { v: 1, keys };
}
