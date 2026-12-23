import { createHash, createPublicKey, generateKeyPairSync, sign, verify, X509Certificate } from 'node:crypto';
import { generate } from 'selfsigned';

export interface DesktopKeyMaterial {
  deviceId: string;
  publicKey: string;
  privateKey: string;
}

export interface ServerCertificate {
  certPem: string;
  keyPem: string;
  fingerprint: string;
  backendId: string;
}

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function normalizeFingerprint(value: string): string {
  return value.replace(/:/g, '').toLowerCase();
}

export function fingerprintOfPem(certPem: string): string {
  return sha256Hex(new X509Certificate(certPem).raw);
}

export function backendIdFromCertificate(certPem: string): string {
  const raw = new X509Certificate(certPem).raw;
  return sha256Hex(Buffer.concat([Buffer.from('agentic-ide-backend:v1:'), raw])).slice(0, 32);
}

export function deviceIdFromPublicKey(publicKeySpki: string): string {
  try {
    const raw = Buffer.from(publicKeySpki, 'base64');
    return sha256Hex(Buffer.concat([Buffer.from('agentic-ide-desktop:v1:'), raw])).slice(0, 32);
  } catch {
    return '';
  }
}

/** Creates a desktop identity. The device id is derived from the public key. */
export function createDesktopKeyMaterial(): DesktopKeyMaterial {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicSpki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    deviceId: deviceIdFromPublicKey(publicSpki),
    publicKey: publicSpki,
    privateKey: privatePem,
  };
}

export function createServerCertificate(): Promise<ServerCertificate> {
  return generate(
    [{ name: 'commonName', value: 'Agentic IDE Backend' }],
    {
      keyType: 'ec',
      curve: 'P-256',
      algorithm: 'sha256',
      notBeforeDate: new Date(Date.now() - 5 * 60 * 1000),
      notAfterDate: new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000),
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }] },
      ],
    },
  ).then((pems) => ({
    certPem: pems.cert,
    keyPem: pems.private,
    fingerprint: fingerprintOfPem(pems.cert),
    backendId: backendIdFromCertificate(pems.cert),
  }));
}

export function authTranscript(deviceId: string, nonce: string): string {
  return `agentic-ide:auth:v1:${deviceId}:${nonce}`;
}

export function signAuthChallenge(privateKeyPem: string, deviceId: string, nonce: string): string {
  return sign(null, Buffer.from(authTranscript(deviceId, nonce)), privateKeyPem).toString('base64');
}

export function verifyAuthChallenge(publicKeySpki: string, deviceId: string, nonce: string, signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeySpki, 'base64'), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(authTranscript(deviceId, nonce)), key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

export function signTranscript(privateKeyPem: string, transcriptHash: Buffer): string {
  return sign(
    null,
    Buffer.concat([Buffer.from('agentic-ide:claim-finish:v1'), transcriptHash]),
    privateKeyPem,
  ).toString('base64');
}

export function verifyTranscriptSignature(publicKeySpki: string, transcriptHash: Buffer, signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeySpki, 'base64'), format: 'der', type: 'spki' });
    return verify(
      null,
      Buffer.concat([Buffer.from('agentic-ide:claim-finish:v1'), transcriptHash]),
      key,
      Buffer.from(signature, 'base64'),
    );
  } catch {
    return false;
  }
}
