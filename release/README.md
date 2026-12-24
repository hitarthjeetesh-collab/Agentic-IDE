# Desktop release signing

`dev-signing-key.json` is a **development-only** Ed25519 release key. Its public
half is pinned in `apps/workspace-host/src/release-keys.ts` so locally built
desktop apps can verify release manifests produced by `npm run release:desktop`.

**Before distributing installers, replace this development key pair with a
production key kept offline**, update the pinned public key in
`apps/workspace-host/src/release-keys.ts`, and rebuild the desktop app. The
desktop updater fails closed: manifests signed by any key not pinned in the
build are rejected.

Create a feed for the connected AI Box with:

```bash
npm run build:desktop
npm run release:desktop -- --version 0.2.0 --platform linux-arm64
# or on Windows: --platform win32-x64
```

By default the signed feed is written to `release-feed/desktop/<platform>/`.
Copy that directory to the AI Box's update feed directory (default
`~/.agentic-ide/backend/update-feed/desktop/<platform>/` or the directory in
`AGENTIC_UPDATE_FEED_DIR`). The backend serves `manifest.json` and the
package in chunks over the authenticated LAN session; the desktop verifies the
Ed25519 signature, package SHA-256, every extracted file hash and a staged
health check before activating anything.
