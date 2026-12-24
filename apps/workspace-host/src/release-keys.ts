import type { TrustedReleaseKey } from '@agentic-ide/updater';

/**
 * Release signing keys pinned into every Desktop build. The matching private
 * key is only used by release tooling (never shipped in an install).
 */
export const DESKTOP_RELEASE_KEYS: TrustedReleaseKey[] = [
  {
    keyId: 'f042e5d1bf0687cd',
    publicKey: 'MCowBQYDK2VwAyEA2G9IIUiMk/7fh5Cb8r2dx3E8h98NjK8QKpywkgdR/IM=',
  },
];
