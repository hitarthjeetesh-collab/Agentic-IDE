export type DeviceKind = 'desktop' | 'backend';

/**
 * Stable public identity for a paired device. Private keys and pairing secrets
 * are deliberately absent from every wire DTO.
 */
export interface DeviceDescriptor {
  id: string;
  kind: DeviceKind;
  name: string;
  protocolVersion: number;
  appVersion: string;
}

export const PAIRING_CODE_LENGTH = 6;
export const PAIRING_SESSION_TTL_MS = 2 * 60 * 1000;
