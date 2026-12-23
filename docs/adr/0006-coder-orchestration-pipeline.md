# ADR 0006: Coder orchestration pipeline (clarify → plan → implement → verify → repair)

## Context

The AI orchestration foundation (ADR 0003) provides Ollama inference, task scheduling, approval gating, and project intelligence. The next step is to turn this into a genuinely useful, project-aware coding agent (Coder) that can take a natural-language goal and produce verified code changes.

The Coder must:
- Never mutate files directly; all changes flow through the approval gateway and Workspace Host.
- Determine whether a request is clear enough to implement, and ask clarification questions when it is not.
- Generate an implementation plan before making changes.
- Retrieve targeted code context (not the entire repository).
- Verify changes using project tooling (typecheck, lint, test, build).
- Perform bounded repairs when verification fails.
- Integrate with the existing Diff and History systems so AI changes are distinguishable from manual edits.

## Decision

### Pipeline stages

The Coder service (`apps/backend/src/coder-service.ts`) implements five sequential stages:

1. **Clarify** (`coder.clarify`): Analyses the user goal against project intelligence (symbols, imports, file structure) and determines whether clarification is needed. If so, returns a set of multiple-choice or text questions, with optional questions skippable and suggested answers derived from project context. Implementation is paused until answers are provided.

2. **Plan** (`coder.plan`): Generates an `ImplementationPlan` with a summary, detailed description, complexity rating, ordered steps (each with files and operations), and expected operations. The plan is stored durably and can be re-fetched.

3. **Implement** (`coder.implement`): For each plan step, asks the coding model to generate concrete file changes (create/modify/delete) with original and proposed content. Each change is validated (file existence, size limits) and turned into a pending approval. The task transitions to `awaiting-approval`.

4. **Verify** (`coder.verify`): Runs project verification checks (typecheck, lint, test, build) through the Runtime Bridge. Records pass/fail status with output and duration.

5. **Repair** (`coder.repair`): When verification fails, asks the model to propose fixes, creates approvals for them, and re-verifies. Bounded by `maxAttempts` (default 3, capped at 3). Stops on repeated failures.

### Model selection

Uses smaller models for analysis/planning (e.g. `qwen2.5:0.5b`) and larger coding-capable models for implementation (e.g. `qwen2.5-coder:3b`, `qwen3:latest`). Model availability is checked before every call; Ollama unavailability produces explicit `UNAVAILABLE` errors.

### Project intelligence

Uses the AST-based `SymbolIndex` (`apps/backend/src/symbol-index.ts`) built on the TypeScript compiler API. Extracts classes, functions, methods, interfaces, types, variables, imports, and exports. Builds file dependency graphs, classifies file roles (source/test/config/entry), and detects architectural boundaries. Indexing is incremental (mtime + content hash) and deterministic.

### Approvals and change application

Every file mutation is an `Approval` (`write-file`, `run-command`, `delete-file`) persisted via `ApprovalGateway`. The `applyApprovedChange` method routes approved changes through the `ChangeApplier` callback (wired to `BackendServer.applyWorkspaceChange` → `WorkspaceHostService` via reverse RPC). The backend never touches project files directly.

### Diff and history integration

Approved changes are recorded as `workspace.filesChanged` events with `actor: 'coder'`, which flow into the Workspace Host's Git-backed history (`refs/agentic/history`) as `ai-change` entries. These are visible in the existing DiffViewer and HistoryPanel, distinguishable from manual edits by actor attribution.

### RPC methods

New backend methods (advertised via `orchestration.v1` capability):

- `coder.clarify` — generate clarification questions
- `coder.respondToClarification` — submit clarification answers
- `coder.plan` — generate implementation plan
- `coder.implement` — generate change proposals (as approvals)
- `coder.applyApprovedChange` — apply an approved change
- `coder.verify` — run verification checks
- `coder.repair` — bounded repair of failed verification

These are exposed to the desktop through `orchestration.coder.*` daemon methods (pass-through to the backend).

## Alternatives

- **Sending the entire repository to the model**: Rejected — violates the targeted-context principle and exceeds context windows for large projects.
- **Direct file mutation by the model**: Rejected — bypasses the approval gateway and Workspace Host authority.
- **Unbounded repair loops**: Rejected — risks infinite loops; bounded with `maxAttempts` and repeated-failure detection.
- **Single model for all stages**: Rejected — smaller models are cheaper and faster for analysis/planning; larger models are needed for code generation.

## Consequences

- The Coder pipeline is fully testable through the desktop-to-AI-Box communication path (unit + E2E tests in `apps/backend/test/coder.test.ts`).
- AI changes are first-class citizens in the Git-backed history system with `actor: 'coder'` attribution.
- Model availability is a hard prerequisite; the UI shows explicit offline state when Ollama is unreachable.
- The `__filename` ESM compatibility fix (`apps/backend/scripts/package.mjs`) ensures bundled TypeScript and other CommonJS-dependent packages run correctly in the ESM backend bundle.