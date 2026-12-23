# ADR 0004: Desktop shell talks to the background Host over an authenticated local socket

## Context

ADR 0001 makes the Workspace Host a background per-user process that owns project files, Git history, pairing state and the AI Box connection. The Electron window is presentation only and must not access the filesystem or Node APIs directly.

## Decision

- **Electron main** connects to the Host daemon, starts it on demand, and exposes a narrow IPC surface to the renderer through a sandboxed preload with `contextIsolation: true` and `nodeIntegration: false`.
- **Host daemon transport** is NDJSON over a per-user Unix domain socket (mode `0600`) or a Windows named pipe. A random token in owner-only `host.json` authenticates every connection; the daemon verifies it in constant time before accepting requests. A lock file prevents two daemons for the same profile. The Electron main process spawns a bundled `host.cjs` with `ELECTRON_RUN_AS_NODE=1`, detached, logging to `host.log`. If a daemon is already running it is reused.
- **Contract** is typed in `apps/workspace-host/src/daemon-protocol.ts` and validated with Zod at the daemon boundary. Notifications use the same NDJSON stream.
- **Renderer requests** go through `window.agentic.rawRequest(method, params)`, which returns a plain envelope `{ ok, result, error }`. Electron's context bridge strips custom properties from thrown Error objects, so the renderer converts the envelope into a `HostError` carrying the daemon error code (for example `PAIRING_CODE_INVALID`).
- **UI** uses React 19 + CodeMirror 6, bundled with Vite; main/preload/host are bundled with esbuild. Styling consumes CSS custom properties generated from the design-system tokens. The UI has no authoritative business state: projects, open tabs' saved content, trust, pairing and installation are all Host-authoritative and refreshed from `host.status` notifications.
- **Offline behavior**: the renderer works against the local Host when the AI Box is unavailable. The connection pill and AI Box panel clearly show offline/unavailable AI features while editing, saving, history, snapshots and diffs continue.

## Alternatives

- **Renderer talks directly to the AI Box.** Would put pairing keys and filesystem authority in a browser context and lose work when the window closes.
- **Electron main owns the workspace.** Rejected in ADR 0001.
- **HTTP on localhost.** Exposes an unauthenticated local endpoint to other users/processes on the machine; a per-user socket with an owner-only token is narrower.
- **Send custom error objects through `ipcRenderer.invoke` throws.** Electron's context bridge does not preserve extra Error fields; the explicit envelope keeps error codes intact.

## Consequences

- While the window is closed the Host keeps the AI Box connection and trusted state alive; local saves still require an open editor window.
- Packaging the desktop app must ship `main.cjs`, `preload.cjs`, `host.cjs`, renderer assets and the backend bundle artifact; code signing, installers and auto-update are not yet implemented.
- The renderer's CSP forbids remote content and restricts scripts/styles to bundled resources.
