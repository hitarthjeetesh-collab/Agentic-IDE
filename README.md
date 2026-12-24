# Agentic IDE

An agentic development environment designed around local inference, durable execution and clear authority boundaries. The initial deployment targets Windows 11 x64 desktops and a headless NVIDIA Jetson Orin NX running Ubuntu 22.04 / JetPack 6, with Ollama planned as the first inference provider.

This repository is under active construction. Local editing, Git-backed history, the headless AI Box setup path, AI orchestration (Coder, read-only Helper, Ollama, approvals, verification) and transactional desktop updates served by the connected AI Box are implemented and verified on Linux aarch64. Off-LAN transport, installers/code signing and Windows verification remain in progress.

## Current implementation status

Implemented and tested:

- **Desktop IDE** (`apps/desktop`): Electron 45 + React 19 + CodeMirror 6.
  - Explorer with multiple projects, tabs, syntax highlighting for common languages, save (`Ctrl+S`), conflict detection and reload, offline-safe editing.
  - Git-backed history panel with save/baseline entries, diff viewing and snapshots.
  - AI Box panel: local-network discovery, 8-digit PAKE pairing with retry, built-in backend bundle upload with progress, trusted desktop listing, pairing windows, revocation and reconnect status.
  - AI panel: Coder tasks (clarify → plan → implement → verify → repair), read-only Helper orb/bubble with project-aware explanations, separate Helper history/settings and global search with “Ask Helper”.
  - Transactional desktop updates from the connected AI Box: non-intrusive “Update Available” banner with versions/progress/restart notice, signed manifest and SHA-256 package verification, staged install, health checks including AI Box connectivity, automatic rollback with preserved diagnostics, and restart/redirect into the active version.
  - Obsidian (dark) and Frost (light) themes generated from the design-system tokens.
  - Sandboxed preload; the renderer has no Node or filesystem access.
- **Workspace Host** (`apps/workspace-host`):
  - Owner of project files, with traversal and symlink-escape protection.
  - Serialized writes with optimistic concurrency and a flushed intent/commit journal.
  - Git-backed IDE history using isolated temporary indexes and hidden `refs/agentic/*` refs. User branches, HEAD and index are untouched.
  - Baseline, manual-save, Coder-change and immutable snapshot records with diffs.
  - Per-user NDJSON daemon over a mode-0600 Unix socket (named pipe on Windows), authenticated with a random owner-only token and single-instance lock.
  - Desktop identity (Ed25519), durable trust store, pairing orchestration, bootstrap upload and automatic reconnect.
- **Encrypted LAN transport** (`packages/transport-lan`):
  - TLS 1.3 with a persistent self-signed EC P-256 AI Box certificate pinned by SHA-256 fingerprint.
  - SPAKE2 P-256 claim handshake with PBKDF2-stretched 8-digit codes; the code never crosses the wire.
  - Confirmation MACs, AES-256-GCM encrypted backend identity record bound to the transcript, Ed25519 transcript signature.
  - Setup-code and pairing-window grants, per-session attempt cap, global throttle, session TTL and revocation.
  - mDNS discovery (`_agentic-ide._tcp`) with `bootstrap`/`backend` mode.
  - Signed-nonce challenge-response for trusted reconnects.
- **Headless bootstrap agent** (`apps/bootstrap`):
  - Minimal provisioning service independent of the full backend; persists certificate/identity, setup code and trusted desktops.
  - Restricted RPC surface (`system.hello`, `bootstrap.status`, `bootstrap.openPairingWindow`, `bootstrap.revokeDevice`, chunked `bootstrap.install*`).
  - Chunked upload with size limits, SHA-256 verification, tar inspection (regular files/directories only, no traversal/symlinks), strict manifest validation and atomic versioned install.
  - Handoff: provisions the backend data directory with the same identity and trusted devices, stops the bootstrap listener, starts the installed backend on the same port, probes readiness, and restores the bootstrap listener if the backend exits or fails to start.
- **AI Backend** (`apps/backend`):
  - SQLite WAL persistence with `synchronous=FULL`, idempotent project registry, durable replayable sequenced events.
  - RPC server with verified connection identities, host-only project registration, capability checks and reverse workspace calls.
  - Pairing windows, trusted device listing/revocation and setup code persistence.
  - Explicit `UNAVAILABLE` errors when the desktop Host is offline.
  - Signed desktop update feed (`updates.feed.v1`): `updates.manifest` and bounded `updates.packageChunk` serving from `<AGENTIC_UPDATE_FEED_DIR>/<product>/<platform>/`, plus `system.health` for post-update connectivity checks. The backend only transports signed bytes; verification happens on the desktop.
- **Transactional desktop updater** (`packages/updater`):
  - Discovery, download, verification, staging, health checking, activation, restart confirmation and rollback are separate phases owned by the Workspace Host.
  - Ed25519 release keys are pinned fail-closed in `apps/workspace-host/src/release-keys.ts`; manifests, package SHA-256, extracted file hashes and safe tar entries are verified before activation.
  - Managed version directories under `<profile>/updates/versions` never overwrite the active install or user data. State, history, diagnostics and startup journal are written atomically; locks prevent concurrent updates; startup recovery rolls back interrupted or unhealthy updates and reuses the same infrastructure intended for a future AI Box self-updater.
- **AI Orchestration** (`apps/backend`):
  - **Ollama provider** (`ollama.ts`): `isAvailable()`, `listModels()`, `chat()` — HTTP client for a local Ollama instance with graceful degradation when unavailable.
  - **Sequential scheduler** (`scheduler.ts`): FIFO task queue per project (queued → running → terminal), SQLite-persisted, in-flight tasks marked failed on restart.
  - **Capability/approval gateway** (`approvals.ts`): persistent pending approvals for `write-file`/`run-command`/`delete-file` actions with user approve/reject decisions and stale expiry.
  - **Coder service** (`coder-service.ts`): five-stage pipeline — clarify (ambiguity detection + questions), plan (implementation plan), implement (file changes as approvals), verify (typecheck/lint/test/build via Runtime Bridge), repair (bounded fix attempts). Model selection: smaller models for analysis/planning, larger coding models for implementation.
  - **Project intelligence** (`symbol-index.ts`, `intelligence.ts`): AST-based indexer (TypeScript compiler API) extracting classes, functions, methods, interfaces, types, variables, imports, exports; file dependency graph, file roles, architectural boundaries; incremental indexing (mtime + content hash).
  - **Orchestrator** (`orchestrator.ts`): composes all sub-components, shares the backend SQLite database, wires the change applier to the Workspace Host via reverse RPC.
- **Backend bundle packaging** (`npm run package:backend`): esbuild ESM bundle + manifest + packaged `better-sqlite3` native addon, tar.gz artifact copied into the desktop build. `__filename` ESM compatibility shim for bundled TypeScript.
- **Design tokens** (`packages/design-system`): validated schema for colours, typography, spacing, radii, borders, shadows, materials, motion and component values; Obsidian/Frost themes and CSS custom properties.

Not implemented yet (scope, not hidden behind placeholders):

- **Off-LAN transport** (relay/NAT traversal without manual networking): only the `TransportProvider` abstraction exists.
- **Cross-platform installers and code signing** for the desktop app; the packaged Electron app currently runs from `dist/` in development, and packaged builds still need installer-level version swapping. The update flow was verified live on Linux aarch64 (including rollback, daemon handoff and old-shortcut redirect); Windows still needs verification.
- **AI Box self-update**: the shared updater/integrity/progress/history infrastructure is designed to be reusable, but the bootstrap agent does not self-update yet.
- **Windows/macOS build verification**: code is written portably (named pipe, path handling), but only Linux aarch64 was exercised in this environment.
- **Helper adaptations beyond package scripts**: additional Node/Python run/build/lint/test adapters for the Runtime Bridge.

## Commands

Requires Node.js 20+, npm 10+, Git and `tar`. Building the desktop shell also needs the Electron binary installed by its postinstall step.

```bash
npm install
npm run typecheck
npm test

# Backend bundle + desktop build (includes the newest backend artifact)
npm run package:backend
npm run build:desktop

# Sign a desktop update feed for the connected AI Box (default: release-feed/)
npm run release:desktop -- --version 0.2.0 --platform linux-arm64

# Run the Electron app (host daemon starts automatically)
npm run start:desktop
```

`npm run release:desktop` signs the feed with the development key in `release/` (see `release/README.md`; replace it with an offline production key before distributing). Copy the generated `<product>/<platform>/` directory into the AI Box update feed directory, or point the backend at it with `AGENTIC_UPDATE_FEED_DIR`.

On Linux without a display, Electron can be exercised with `--ozone-platform=headless --disable-gpu` and remote debugging; this is how the UI flows were verified during development.

### Running a headless bootstrap agent

The bootstrap agent needs a provisioned 8-digit setup code (printed on the device label; override for development with `AGENTIC_SETUP_CODE`). It is the only process that runs on a fresh, unconfigured AI Box.

```bash
AGENTIC_BOOTSTRAP_DATA=/var/lib/agentic-ide/bootstrap \
AGENTIC_BOOTSTRAP_HOST=0.0.0.0 \
AGENTIC_BOOTSTRAP_PORT=47821 \
AGENTIC_BOOTSTRAP_NAME="Jetson AI Box" \
AGENTIC_SETUP_CODE=48219037 \
npm run dev:bootstrap
```

On first start, `setup-code.txt` is written to the data directory. After a desktop pairs and installs a backend bundle, the bootstrap agent keeps supervising the installed backend and restarts it on boot; a desktop can reconnect with no re-pairing. `AGENTIC_DISABLE_MDNS=1` disables mDNS advertisement for tests.

After installation the backend runs from `<bootstrap data>/installs/<version>/` using plain `node` (or `AGENTIC_NODE_PATH` if set). Its environment uses `AGENTIC_BACKEND_DATA`, `AGENTIC_BACKEND_HOST`, `AGENTIC_BACKEND_PORT`, `AGENTIC_BACKEND_NAME` and inherits `AGENTIC_DISABLE_MDNS`.

### Running desktop pieces separately

```bash
npm run dev:backend        # Standalone installed backend (needs its own data dir)
npm run dev:host           # Workspace Host daemon (Electron normally starts it)
npm run dev:bootstrap      # Headless provisioning agent
```

`npm run dev:host` uses `AGENTIC_IDE_HOME` (default `~/.agentic-ide/desktop`), `AGENTIC_IDE_DEVICE_NAME` and `AGENTIC_IDE_DISABLE_MDNS`.

## Headless setup flow

1. Power on the AI Box with the bootstrap agent running and the setup code printed on its label.
2. In the desktop IDE open **AI Box**, find the box under *AI Boxes on this network* (or use *Connect by address instead* if mDNS is blocked), and choose **Set up**.
3. Enter the 8-digit setup code. The IDE runs the SPAKE2 claim handshake; wrong codes can be retried in the same session. The AI Box certificate fingerprint and identity are pinned; the box records the desktop's public key.
4. The panel shows *Finish setting up this AI Box* with the built-in backend bundle pre-selected. Choose **Install backend on AI Box**. The Host reads and hashes the bundle, uploads it in chunks over the authenticated LAN channel, reports progress, and the bootstrap agent verifies, unpacks and switches over to the backend on the same port and identity.
5. The desktop reconnects automatically in backend mode. All local editing, history, diffs and snapshots remain available offline if the AI Box later disconnects.
6. To authorize an additional desktop, open a pairing window from a trusted desktop and enter its one-time 8-digit code on the new desktop. Trusted desktops can be revoked from the AI Box panel.

## Security model

- Discovery data is unauthenticated and advisory; identity is proven during PAKE pairing and by pinned fingerprint + signed nonce on every reconnect.
- The setup code is never sent over the network; it is only accepted while no desktop is paired, or for re-pairing the same trusted device identity. Additional desktops require a pairing window opened by a trusted desktop.
- Pairing attempts are rate-limited (5 per session, 15 failures per 60 s triggers a 30 s cooldown). Sessions expire after two minutes.
- Backend bundles are verified (size, SHA-256, tar entry types and paths, manifest, entry point) before extraction into a versioned directory.
- The backend never touches project files directly; workspace authority stays with the desktop Host across the reverse RPC boundary.

## Repository layout

```text
apps/
  desktop/          Electron main, preload and React/CodeMirror renderer
  workspace-host/   Desktop daemon: files, Git history, trust, pairing, AI Box session
  bootstrap/        Headless AI Box provisioning agent and installer
  backend/          AI Box service: durable state, events, workspace RPC proxy, LAN runtime
packages/
  contracts/        Wire schemas and domain contracts
  rpc/              Transport-neutral RPC peer and WebSocket channel (test/dev gateway)
  transport-lan/    TLS + PAKE pairing, trusted connections, mDNS discovery
  design-system/    Theme schema, tokens and CSS variable generation
  updater/          Transactional desktop update engine, signing and archive verification
release/            Development release signing key and feed workflow documentation
docs/
  architecture.md   Target architecture and ownership map
  adr/              Architecture decision records
```

The Electron UI, Workspace Host and backend are separate processes. The Host owns project data and outlives the UI window. The backend owns AI work and never reads project files directly; every workspace operation crosses the `WorkspaceProvider` RPC boundary. The bootstrap agent is a temporary, minimal provisioning service that hands its identity and trust to the installed backend. See `docs/architecture.md` and `docs/adr/` for details.
