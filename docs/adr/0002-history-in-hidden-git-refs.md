# ADR 0002: Capture IDE history and snapshots in hidden Git refs

## Context

History and verification snapshots must use real Git, preserve user branches and uncommitted changes, and retain earlier diffs after newer edits.

## Decision

Capture each history entry or snapshot as a Git commit built from a temporary index:

1. `git read-tree --empty` initializes an index outside the worktree.
2. `git add -A` captures the current non-ignored worktree into that index.
3. `git write-tree` and `git commit-tree` create the commit.
4. The commit advances either `refs/agentic/history` or `refs/agentic/snapshots`.

Trailers record kind, actor and optional task. User branches, `HEAD` and the real index are not touched. Because commits stay reachable from these refs and from parent chains, diffs can always reference an older state even after later edits.

## Consequences

- History capture works on repositories with uncommitted user changes and on repositories with no commits.
- Auto-initializing a repository does not create or switch a branch.
- Ignored files are not captured by this mechanism. Snapshot-bound verification must materialise from the captured tree and report unsupported ignored inputs explicitly until the recovery layer covers them.
- History capture uses Git's object database and does not create a second version-control system.
