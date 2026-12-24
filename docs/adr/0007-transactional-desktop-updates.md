# ADR 0007: Transactional desktop updates served by the connected AI Box

## Context

The desktop app must be updatable from the connected AI Box without overwriting the working install or user data, without leaving the app unable to start after an interrupted or unhealthy update, and without trusting unsigned bytes. The same discovery, integrity, progress and history foundations should later support an AI Box self-updater, but implementing AI Box self-update is out of scope.

The update path must separate discovery, download, verification, installation, activation and rollback, surface clear non-intrusive UI, prevent concurrent updates, and preserve diagnostics when something fails.

## Decision

We split update responsibilities between the AI Box backend and the desktop Workspace Host:

- **Contracts** (`packages/contracts/src/update.ts`): shared Zod schemas for signed release manifests, update status/progress/ready/failure/history/health, persisted ready/failure records and the exact user-facing failure message. `UPDATE_CHUNK_BYTES` bounds package transfers.
- **AI Box feed** (`apps/backend/src/update-feed.ts`): the backend serves `updates.manifest` and `updates.packageChunk` (`updates.feed.v1`) from `<AGENTIC_UPDATE_FEED_DIR>/<product>/<platform>/`, plus `system.health`. It transports signed metadata and package bytes only; it never verifies or executes them. Chunk offsets and lengths are validated and responses must match the requested product/platform/version/package.
- **Shared updater engine** (`packages/updater`): canonical JSON + Ed25519 signing/verification, safe tar inspection/extraction and hashing, and the transactional `UpdateManager`.
- **Workspace Host ownership**: `DesktopHostRuntime` owns `UpdateManager`, exposes `updates.*` daemon methods and `update` notifications, and performs update checks when the AI Box backend becomes online. It bridges `fetchManifest`/`fetchChunk` and `checkAiBox` through the authenticated backend session.
- **Electron main and renderer**: `UpdateBanner` renders the non-intrusive update strip (available version, size, notes, progress, restart notice, exact rollback message, diagnostics location). `main.ts` reports its build version, performs daemon handoff when the active version differs, relaunches into the staged version directory (dev/dist builds) while preserving Electron switches, redirects old-shortcut launches to the persisted active install, and reports startup confirmation/failure from the renderer.

### Transactional model

`UpdateManager` stores all mutable state under `<profileRoot>/updates/`:

- `state.json`: active version/dir, previous version/dir, dismissed version, last failure, pending restart/restart request. Writes are atomic and schema-validated; corrupt state is quarantined.
- `versions/<version>-<build>/`: immutable staged installs. Active/previous/pending directories must be inside the managed versions root; persisted paths outside it are rejected.
- `downloads/`, `staging/`, `history.jsonl`, `diagnostics/<transactionId>.json`, a lock file and a crash-recovery journal.

An install transaction:

1. Verifies the signed manifest against pinned Ed25519 keys (fail-closed when no key matches), checks version/platform/product and non-newer rules.
2. Checks free disk space and downloads chunks into a new temporary package file while hashing; cancellation is supported.
3. Verifies package SHA-256, safely extracts regular files only to a fresh staging directory, validates every manifest file hash/size and the health-check entry.
4. Runs the staged `health.cjs` with `ELECTRON_RUN_AS_NODE=1` under a timeout and checks AI Box communication via `checkAiBox`.
5. Atomically commits the new active version, moves the prior install to previous for rollback, writes pending-restart metadata and state, then preserves history/diagnostics. Post-commit bookkeeping failures never undo a committed install.
6. On restart, Electron main hands the daemon over (`host.shutdown`), launches the staged install directory, and the renderer calls `updates.confirmStartup`. Startup failures or missing files/timeout trigger rollback. Uncommitted/interrupted transactions and committed pending restarts are recovered on daemon startup.

Rollback restores the prior active version (or keeps a previously updated install intact when rolling back a failed second update), clears pending restart, records `rolled-back` history and diagnostics, and reports the exact message: “Oops, the update didn't work. We've restored your previous version. Would you like to try again?”.

Concurrency is controlled with an inter-process lock created atomically (fully written temp file + hard link, with an exclusive-create fallback) and in-process mutual exclusion: checks and installs cannot overlap, stale locks are handled carefully, unreadable fresh locks are treated as held for a grace period, and `dismiss` only accepts the currently available newer version while idle.

### Release signing and feed generation

`npm run release:desktop` packages the desktop build and signs the manifest. The development key in `release/dev-signing-key.json` is clearly marked development-only and its public key is pinned in `apps/workspace-host/src/release-keys.ts`. Production releases must replace both with an offline key before distribution. Generated feed directories default to `release-feed/` (gitignored) and are copied to the AI Box feed directory or configured via `AGENTIC_UPDATE_FEED_DIR`.

## Alternatives

- **Overwrite the active install in place**: rejected — a failed or interrupted update would leave no working version and risks user data.
- **Trust a version string or unsigned manifest**: rejected — the AI Box is reachable over LAN and the update executes code; fail-closed Ed25519 pinning, SHA-256 and tar path validation are required.
- **Let Electron download from the internet**: rejected — the connected AI Box is the trusted update source and often the only reachable network path.
- **Updater inside the renderer or Electron main directly**: rejected — closing the window must not interrupt updates or rollback, and the Host already owns durable per-user state and local IPC.
- **Implement AI Box self-update now**: rejected for scope; the shared discovery/signed-manifest/integrity/progress/history infrastructure is reusable later.

## Consequences

- Desktop updates are isolated, verifiable, recoverable and observable without affecting local editing or user data.
- Failure paths (invalid hash/signature, interrupted download, insufficient disk, failed install, health/AI Box check failure, crash, power loss) are covered by unit tests and live validation on Linux aarch64; rollback UI shows the exact required message and preserves diagnostics.
- Packaged Electron builds use a fixed app bundle and still need installer-level version swapping; current relaunch/redirect support targets the dist/dev launch model and must be verified on Windows.
- The AI Box backend only needs read access to a feed directory; the same contracts can serve future AI Box updates without redesigning trust or progress reporting.
