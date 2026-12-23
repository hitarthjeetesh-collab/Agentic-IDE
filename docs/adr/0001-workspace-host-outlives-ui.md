# ADR 0001: A background Workspace Host owns project data

## Context

The requirements say the desktop owns files, terminals and project execution, while AI work must continue when the desktop frontend closes or disconnects. If the Electron window process owned those capabilities, closing the window would stop tool execution even though the requirements say the backend must keep working.

## Decision

Install the desktop side as two processes:

- A headless, per-user **Workspace Host** that owns project files, Git, terminals, test execution and project watching.
- An **Electron UI** that presents state and sends intents.

The Host opens the authenticated connection to the AI backend and proxies backend tool calls. Closing the UI does not close the Host. An explicit quit stops it. If the desktop machine actually sleeps or shuts down, tool execution cannot continue; the backend checkpoints and waits for reconnection instead of failing the task.

The backend never gets direct filesystem access. Every workspace operation crosses the `WorkspaceProvider` RPC contract.

## Alternatives

- **Electron main process owns the workspace.** Simpler, but stops work when the app exits and mixes window lifecycle with durable execution.
- **AI Box mounts desktop files.** Requires inbound connectivity and broad file-sharing permissions, violates the authoritative-owner boundary, and does not work naturally across remote connections.

## Consequences

- The desktop installer manages a background process and its startup registration.
- Local edit, Git and file workflows can continue while the AI Box is disconnected.
- A future AI Box-hosted workspace can implement the same provider contract without changing the orchestrator.
