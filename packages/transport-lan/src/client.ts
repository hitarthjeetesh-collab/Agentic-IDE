import tls, { type ConnectionOptions, type TLSSocket } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { FrameChannel } from './channel';
import {
  fingerprintOfPem,
  signAuthChallenge,
  type DesktopKeyMaterial,
} from './crypto';
import {
  LAN_PROTOCOL_VERSION,
  LanError,
  decodeAuthServerMessage,
  type TrustedBackend,
} from './protocol';

export interface LanEndpoint {
  host: string;
  port: number;
}

export type PeerChannel = FrameChannel;

function openTls(options: ConnectionOptions): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ minVersion: 'TLSv1.3', ...options });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new LanError('CONNECTION_FAILED', 'Timed out connecting to the AI Box'));
    }, 10_000);
    timer.unref?.();
    const onError = (error: Error) => {
      clearTimeout(timer);
      reject(new LanError('CONNECTION_FAILED', error.message));
    };
    socket.once('error', onError);
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      socket.off('error', onError);
      resolve(socket);
    });
  });
}

function peerCertificate(socket: TLSSocket): { certPem: string; fingerprint: string } {
  const raw = socket.getPeerCertificate(true)?.raw;
  if (!raw) throw new LanError('UNTRUSTED_BACKEND', 'AI Box did not present a certificate');
  const certPem = new X509Certificate(raw).toString();
  return { certPem, fingerprint: fingerprintOfPem(certPem) };
}

/**
 * Opens an encrypted but not-yet-pinned connection. Used for the PAKE claim
 * exchange, which authenticates the real backend TLS certificate from inside
 * the code-derived encrypted channel before anything is trusted.
 */
export async function openUnverifiedChannel(endpoint: LanEndpoint): Promise<FrameChannel> {
  const socket = await openTls({
    host: endpoint.host,
    port: endpoint.port,
    rejectUnauthorized: false,
  });
  if (!socket.getPeerCertificate(true)?.raw) {
    socket.destroy();
    throw new LanError('UNTRUSTED_BACKEND', 'AI Box did not present a certificate');
  }
  return new FrameChannel(socket);
}

/**
 * Connects to a paired AI Box. TLS verifies the pinned certificate, then the
 * desktop proves possession of its private key against a fresh nonce. The
 * returned channel is ready for the versioned RPC layer.
 */
export async function connectTrusted(
  trusted: TrustedBackend,
  identity: Pick<DesktopKeyMaterial, 'deviceId' | 'privateKey'>,
): Promise<FrameChannel> {
  let socket: TLSSocket;
  try {
    // The AI Box uses a persistent self-signed certificate pinned by SHA-256
    // fingerprint during PAKE pairing. Chain validation against a system CA is
    // intentionally skipped (a leaf cert with CA:FALSE is rejected as a trust
    // anchor by newer OpenSSL versions); the fingerprint comparison below is
    // the trust check, before any RPC or auth data is sent.
    socket = await openTls({
      host: trusted.host,
      port: trusted.port,
      rejectUnauthorized: false,
    });
  } catch (error) {
    if (error instanceof LanError) throw new LanError('UNTRUSTED_BACKEND', error.message);
    throw error;
  }
  const peer = peerCertificate(socket);
  if (peer.fingerprint !== trusted.fingerprint) {
    socket.destroy();
    throw new LanError('UNTRUSTED_BACKEND', 'AI Box certificate does not match the trusted identity');
  }
  const channel = new FrameChannel(socket);
  try {
    const readAuth = async () => {
      let raw: string;
      try {
        raw = await channel.nextMessage(10_000);
      } catch {
        throw new LanError('CONNECTION_CLOSED', 'The AI Box closed the connection');
      }
      return decodeAuthServerMessage(raw);
    };
    channel.send(
      JSON.stringify({ type: 'auth/hello', v: LAN_PROTOCOL_VERSION, deviceId: identity.deviceId }),
    );
    const challenge = await readAuth();
    if (challenge.type !== 'auth/challenge') {
      throw new LanError('PROTOCOL_ERROR', 'AI Box did not issue an authentication challenge');
    }
    const signature = signAuthChallenge(identity.privateKey, identity.deviceId, challenge.nonce);
    channel.send(JSON.stringify({ type: 'auth/response', v: LAN_PROTOCOL_VERSION, signature }));
    const ok = await readAuth();
    if (ok.type !== 'auth/ok') throw new LanError('PROTOCOL_ERROR', 'AI Box did not confirm authentication');
    return channel;
  } catch (error) {
    channel.close();
    throw error;
  }
}
