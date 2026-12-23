# ADR 0005: Ship the backend as a versioned, verified bundle from the desktop app

## Context

First-time setup of a headless AI Box must work from the desktop app without terminal commands. The bootstrap agent is deliberately minimal and has no compiler, package manager or network access to a registry. The full AI backend needs SQLite (a native addon) and the RPC/transport code.

## Decision

- `npm run package:backend` bundles `apps/backend` into a single ESM `backend.mjs` with esbuild. Native modules (`better-sqlite3`) and optional `ws` native accelerators stay external.
- The bundle ships `node_modules/better-sqlite3` (including the compiled `better_sqlite3.node`), `bindings` and `file-uri-to-path` beside the entry point. Source, tests and docs are stripped. `manifest.json` declares `{ name: "agentic-backend", version, entry }`.
- The artifact is a tar.gz written to `apps/backend/dist/artifacts/agentic-backend-<version>.tar.gz`. The packaging script validates the JS entry with `node --check` and checks that the native addon exists.
- `npm run build:desktop` copies the newest available artifact into `apps/desktop/dist/backend/agentic-backend.tar.gz` with `bundle.json` metadata. Electron main exposes it to the renderer through `app:info`; the AI Box setup panel pre-fills the built-in bundle and its version, while still allowing the user to choose another local bundle file.
- Bundles are architecture- and ABI-specific. A bundle built on/for the AI Box target (Jetson aarch64 Linux, Node 20 ABI for the current Jetpack image) must be used. Building bundles for other targets requires building `better-sqlite3` for that target (`npm rebuild better-sqlite3` in a matching environment or cross-compilation) or adding prebuilt binaries in the future. Cross-target packaging, signing and Electron installers are not yet implemented.

## Consequences

- A desktop build with a bundled artifact can set up a headless AI Box in one click, with no file picker and no terminal.
- The desktop app's packaged size grows by the backend bundle (currently ~1.3 MB compressed).
- Native ABI mismatches fail loudly at backend startup; the bootstrap agent restores its listener if the backend does not become ready, so the operator can retry with a matching bundle.
