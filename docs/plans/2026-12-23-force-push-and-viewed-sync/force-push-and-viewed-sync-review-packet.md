# Review packet: 2026-12-23-force-push-and-viewed-sync — feature review

Base: 8ab2d4ef25a71519b65bca44cf1bd171562e5158

Head: f5a86072f760b0ce5c2f3fadd025419642e0ee29

## Commits

f5a8607 fix(review): tighten viewed-state completeness, race guards, and review coverage
a21bd2f feat(review): sync GitHub viewerViewedState inbound and outbound with race guards
3fcc088 feat(github): fetch per-file viewerViewedState with headRefOid and completeness checks
c4533d8 feat(store): preserve unchanged reviewed files across force-pushes via fingerprints
b2186f1 feat(diff): capture blobSha and patchHash fingerprints on PR files

## Changed files

 src/core/diff.ts                             |  16 ++-
 src/core/githubClient.ts                     |  79 ++++++++++
 src/core/reviewStore.ts                      | 207 +++++++++++++++++++++++++--
 src/core/types.ts                            |  18 +++
 src/vscode/commentWorkflow.ts                |   4 +-
 src/vscode/prLoader.ts                       | 133 ++++++++++++++---
 src/vscode/prSession.ts                      |  10 +-
 src/vscode/reviewMarking.ts                  |  39 +++--
 src/vscode/reviewSession.ts                  | 105 +++++++++++++-
 tests/e2e-force-push-and-viewed-sync.test.ts | 202 ++++++++++++++++++++++++--
 tests/e2e-repos-auth-and-branches.test.ts    |  23 ++-
 tests/e2e-treeview-and-settings.test.ts      |  11 +-
 tests/pr-cache.test.ts                       |  92 ++++++++++++
 tests/r2-github-and-auth.test.ts             | 143 ++++++++++++++++++
 tests/r3-range-and-store.test.ts             | 125 ++++++++++++++++
 15 files changed, 1132 insertions(+), 75 deletions(-)

## Acceptance criteria (verbatim from the design doc)

### R1: Capture file blob and patch fingerprints on PR files
Each `PrFileDiff` loaded from GitHub's PR files endpoint carries its optional git blob SHA (`blobSha`) and a deterministic short content fingerprint (`patchHash`), and `PrCache` preserves both fields without breaking older cached entries.

**Acceptance criteria**
- Given a GitHub PR file payload where `file.patch !== undefined` (including empty string `""`), When the file is classified into `PrFileDiff`, Then `blobSha` equals `sha` (when present) and `patchHash` is a deterministic non-empty hash of `file.patch`.
- Given a PR file payload where `file.patch === undefined` (such as pure rename, binary, removed, or omitted patch), When it is classified into `PrFileDiff`, Then `blobSha` is captured when present and `patchHash` is derived from non-patch identity fields (`status`, `previousPath`, `additions`, `deletions`, `changes`).
- Given a `PrContext` whose files include `blobSha` and `patchHash`, When it is saved and read back from `PrCache`, Then both fields round-trip intact.
- Given an older `PrCache` entry lacking `blobSha` or `patchHash`, When it is read back, Then it loads with those fields `undefined` without error. (edge case)

### Checkpoints: none
### Review: skip

### R2: Preserve unchanged reviewed files across force-pushes
When a PR's head changes and `compareHeads` cannot return a complete fast-forward diff (`404`, non-`ahead` status such as `diverged`, or `300+` files), `ReviewStore` keeps reviewed marks for files whose stored non-empty `blobSha` matches the new PR head instead of clearing every mark, while keeping `pendingComments` intact.

**Acceptance criteria**
- Given a PR state with a reviewed file whose stored fingerprint records `{ blobSha, patchHash, wasFullyReviewed: false }` (non-empty `blobSha`) and a new PR head where the file has the same `blobSha` and `patchHash`, When `syncPrHead` runs without `changes`, Then the file's exact `reviewedByFile` ranges (or `wholeFileReviewed` flag) are preserved and the file is counted in `preservedCount` and `preservedExactPaths`.
- Given a PR state with a reviewed file whose stored fingerprint has `{ blobSha, patchHash: 'old', wasFullyReviewed: true }` (non-empty `blobSha`) and a new PR head where the file has the same `blobSha` and a different `patchHash`, When `syncPrHead` runs without `changes`, Then the file remains reviewed across the new file's `changedLines` (deleting `wholeFileReviewed`) or with `wholeFileReviewed: true` (deleting `reviewedByFile`) if it has zero changed lines, and is counted in `preservedCount`.
- Given a PR state with a **partially** reviewed file whose stored fingerprint has `wasFullyReviewed: false` and a new PR head where `blobSha` matches but `patchHash` differs, When `syncPrHead` runs without `changes`, Then the file's partial `reviewedByFile` ranges and fingerprint are dropped so highlights never land on shifted lines. (edge case)
- Given a reviewed file whose `blobSha` changed, was removed from the new PR head, or lacks a non-empty `blobSha` on either the stored fingerprint or new `PrFileDiff`, When `syncPrHead` runs without `changes`, Then that file's reviewed marks and fingerprint are removed while `pendingComments` remain preserved (two missing `blobSha` values never match). (edge case)
- Given existing reviewed marks on the same `headSha` without stored fingerprints (upgraded state), When `syncPrHead` runs with `nextFiles`, Then `fileFingerprints` are backfilled from `nextFiles` with `wasFullyReviewed` computed from the current reviewed state and `nextFiles.get(filePath)`. (edge case)
- Given a fast-forward head change (`changes` present), When `syncPrHead` runs, Then existing carry-over behavior runs unchanged, `fileFingerprints` keys move from `previousPath` to `filePath` (dropping old `previousPath` keys on rename), and `wasFullyReviewed` is **recomputed** from the post-sync state and `nextFiles.get(filePath)` (so added lines on a previously full file downgrade it to `false`, and removed unreviewed lines on a partial file upgrade it to `true`).
- Given a force-push where `preservedCount > 0`, When the head-sync notification is displayed, Then it reports how many unchanged files were kept rather than stating that all reviewed markers were reset.
- Given a PR file (never `local:<branch>`) is marked reviewed, fully completed, or cleared via `toggleFileRange`, `setFilesReviewed`, or `resetReviewedState`, When the mutation completes, Then `fileFingerprints` is shallow-copied before mutation (preserving `getStateView` immutability), updated with `{ blobSha, patchHash, wasFullyReviewed }` when the file has a non-empty `blobSha` and remaining marks, and deleted/cleared when marks are removed.

### Checkpoints: none
### Review: skip

### R3: Fetch GitHub per-file viewed state with pagination and head safety
`GitHubClient` queries GitHub GraphQL `pullRequest.headRefOid` and `pullRequest.files` for `viewerViewedState`, paginates safely up to the 3,000-file PR cap, separates `VIEWED` from `DISMISSED`, and enforces strict completeness checks so malformed or inconsistent responses never clear local marks.

**Acceptance criteria**
- Given a PR whose GraphQL `files` connection contains `VIEWED`, `UNVIEWED`, and `DISMISSED` nodes across multiple pages with a consistent `headRefOid`, When `fetchViewedFilePaths(owner, repo, pullNumber)` runs, Then it returns `{ headSha, viewedPaths, dismissedPaths, complete: true }` with normalized POSIX paths (`viewedPaths` for `VIEWED`, `dismissedPaths` for `DISMISSED`; `UNVIEWED` omitted).
- Given a PR whose `files` connection still has `hasNextPage: true` after reaching the 3,000-file cap (30 pages of 100), or whose `pageInfo.hasNextPage` is `true` with a missing/null `endCursor`, When `fetchViewedFilePaths` returns, Then it contains every path fetched so far and sets `complete: false`. (edge case)
- Given a GraphQL response where `repository.pullRequest` or `files` is missing/null, or where `headRefOid` changes between pages during pagination, When `fetchViewedFilePaths` runs, Then it returns `complete: false` (or throws) so callers never treat it as an authoritative empty list. (error case)
- Given a GraphQL or network error during `fetchViewedFilePaths`, When the PR is loaded or refreshed, Then the PR load still succeeds without clearing any local reviewed state and a warning is logged for retry on the next refresh. (error case)

### Checkpoints: none
### Review: skip

### Production-risk notes
- External GitHub GraphQL API calls and pagination: capped at 30 pages (3,000 files), tracks `headRefOid` consistency across pages, treats missing/null GraphQL nodes or missing `endCursor` with `hasNextPage: true` as incomplete/error, and fails open without blocking PR load or clearing local state.

### R4: Sync GitHub viewed state inbound and outbound
GitHub's `viewerViewedState` is prefetched in parallel with `loadPrContext` on every PR load path and applied inbound without echoing mutations back; explicit manual refresh and 422 "Reload PR" (never Submit Review's internal reload) additionally clear locally **fully reviewed** files reported as `UNVIEWED` or unpreserved `DISMISSED` (never partial files), and explicit unreview actions (`markFileUnreviewed`, `resetPrState`) keep GitHub in sync.

**Acceptance criteria**
- Given a PR with files marked `VIEWED` on GitHub that are unreviewed or partially reviewed locally, When the PR is loaded (`detectPr`, `selectPr`, `revalidate` including `reloadIfStillOpen`, or `refresh`) and `snapshot.headSha === pr.headSha`, Then those files have `reviewedByFile[filePath]` replaced with `rangesOfLines(changedLines)` (deleting `wholeFileReviewed`) or `wholeFileReviewed: true` (deleting `reviewedByFile`) for zero-line files with updated `fileFingerprints`, the UI updates via `refreshMarksAndTree()` only if state changed, and no outbound `markFileAsViewed` mutation is sent.
- Given a `viewedFilesPromise` whose `snapshot.headSha !== pr.headSha`, When it resolves, Then the entire snapshot is ignored and no local marks are added or cleared. (edge case)
- Given a locally **fully reviewed** file whose status on GitHub is `UNVIEWED` or `DISMISSED`, When `detectPr`, `selectPr`, background `revalidate`, or Submit Review's internal reload completes, Then the file remains reviewed locally.
- Given a locally **fully reviewed** file whose status on GitHub is `UNVIEWED`, When an explicit `refresh()` or 422 "Reload PR" completes with `complete: true` and matching `headSha`, Then that file's local reviewed marks and fingerprint are cleared without sending `unmarkFileAsViewed`.
- Given a locally **fully reviewed** file whose status on GitHub is `DISMISSED`, When an explicit `refresh()` detects a force-push and `syncPrHead` preserved that file via exact `blobSha + patchHash` match (`preservedExactPaths`), Then the file stays reviewed locally; otherwise, when `complete: true` and matching `headSha`, it is cleared. (edge case)
- Given a locally **partially reviewed** file whose status on GitHub is `UNVIEWED` or `DISMISSED`, When an explicit `refresh()` or 422 "Reload PR" completes, Then its partial reviewed ranges remain untouched. (edge case)
- Given an explicit `refresh()` or 422 "Reload PR" where `fetchViewedFilePaths` fails or returns `complete: false`, When it finishes, Then no locally reviewed files are cleared. (error case)
- Given a user edits a file locally (mark, unmark, or toggle) while `viewedFilesPromise` is in flight on **any** load path, When that older snapshot arrives, Then the locally edited file is skipped in **both** the additive `VIEWED` branch and the clearing branch; if the user confirms `resetPrState`, the active `viewedLoadSeq` is invalidated so the in-flight snapshot is discarded. (edge case)
- Given a partially reviewed PR file (or a target containing files with local marks or present in `lastKnownViewedPaths`), When the user runs `prReview.markFileUnreviewed`, Then local marks and fingerprint are cleared and an outbound `unmarkFileAsViewed` mutation is sent only for targeted `pr.files` that had local marks or were in `lastKnownViewedPaths` (best effort).
- Given a PR whose last fetched `viewedPaths` includes files not marked reviewed locally, When the user confirms `prReview.resetPrState`, Then outbound `unmarkFileAsViewed` sends the union of locally reviewed PR files and `lastKnownViewedPaths ∩ pr.files`, and then clears those entries from `lastKnownViewedPaths` so a repeat reset does not re-send them.
- Given a user switches PRs or branches while `viewedFilesPromise` is in flight, When the stale response resolves, Then it is discarded without modifying the newly active PR. (edge case)

### Checkpoints: none
### Review: skip

### Production-risk notes
- Concurrency between in-flight inbound GitHub viewed snapshots and local user toggles: guarded by `viewedLoadSeq` (invalidated on `reset()`), active `reviewKey` check, `snapshot.headSha === pr.headSha` check, and monotonic `editSeq` per-file tracking skipping edited files in both additive and clearing branches.
- Outbound `unmarkFileAsViewed` batching on `markFileUnreviewed` and `resetPrState`: scoped to files with local marks or in `lastKnownViewedPaths ∩ pr.files`, reused through existing serialized `viewedUpdatesInOrder` queue and 50-file mutation batching; best-effort failure handling does not block local state updates.

## Production-risk areas

- **External API, head consistency & pagination limits (`R3`):** GraphQL `pullRequest.files` pagination is bounded at 30 pages (3,000 files, matching `GITHUB_PR_MAX_LISTED_FILES`); `headRefOid` must match across pages and equal `pr.headSha`, null/missing GraphQL nodes or missing `endCursor` with `hasNextPage: true` yield `complete: false` (or throw), and errors fail open without blocking PR load or clearing local state.
- **Concurrency / stale snapshot races (`R4`):** Inbound `viewedFilesPromise` responses are guarded by `viewedLoadSeq` (invalidated on `reset()`), active `reviewKey`, and `snapshot.headSha === pr.headSha`; files edited after the fetch started (`editSeq`) are skipped in both additive `VIEWED` marking and `UNVIEWED`/`DISMISSED` clearing so an older snapshot cannot revert a newer user toggle.
- **Outbound mutation volume (`R4`):** `markFileUnreviewed` only unmarks targeted PR files that had local marks or were in `lastKnownViewedPaths`; `resetPrState` unmarks only locally reviewed PR files unioned with `lastKnownViewedPaths ∩ pr.files` and clears `lastKnownViewedPaths` afterward, sent through the existing serialized 50-file GraphQL batch queue.

## Setup

No new dependencies, schema migrations, or seed data are required. Uses the existing GitHub REST/GraphQL endpoints and Node's built-in `node:crypto` module (available in Node 16 / VS Code `1.82`).

## Approaches considered

1. **File-blob fingerprints + additive/refresh-aware GitHub `viewerViewedState` sync (chosen):** Two low-cost layers with zero extra serial load latency and no risky three-dot diffing on diverged history. Preserves exact partial ranges on untouched files, upgrades whole-file reviewed files safely when only base line numbers shifted, distinguishes `DISMISSED` on fingerprint-preserved force-push files from explicit `UNVIEWED`, and keeps GitHub and extension aligned.
2. **GitHub `viewerViewedState` sync only (rejected):** Minimal diff, but loses partial marks on untouched files after force-push and loses files reviewed locally when `markFileAsViewed` didn't land or when GitHub marks them `DISMISSED` on rebase.
3. **Approach 1 + Myers line-level carry-over for edited files across force-pushes (rejected):** Requires fetching old file text (often missing locally per ADR 0002) and adds API/latency cost. Better deferred unless Approach 1 proves insufficient in practice.
4. **Strict `DISMISSED` clearing on explicit refresh (rejected):** Because manual Refresh is the primary way users discover a force-push/rebase, clearing `DISMISSED` files whose `blobSha + patchHash` matched would immediately undo fingerprint preservation and contradict the head-sync notification.

## Architecture

- **`PrFileDiff` & `PrCache`:** Carry optional `blobSha` and `patchHash` from REST `/pulls/{n}/files`. No cache version bump is required because `PrCache` already spreads file properties.
- **`PrReviewState`:** Adds optional `fileFingerprints` storing `{ blobSha, patchHash, wasFullyReviewed }` only for PR files that currently have reviewed marks (`reviewedByFile` or `wholeFileReviewed`). Always shallow-copied in `copyOrCreateState` to preserve `ReviewStore.getStateView` immutability.
- **Parallel prefetch:** `prSession.ts` (`loadSession`), `prLoader.ts` (`reload`), and `reloadIfStillOpen` start `fetchViewedFilePaths` alongside `loadPrContext` and `fetchPrComments`, passing `viewedFilesPromise` and the captured `viewedEditSeq` on `PrSessionResult`. `adoptInBackground` forwards `viewedFilesPromise`.
- **Two-phase apply in `PrLoader.adopt`:**
  1. Synchronous-before-activate `syncPrHead(reviewKey, pr.headSha, { changes, nextFiles: pr.files })` handles fast-forward carry-over (recomputing `wasFullyReviewed` and moving rename keys) or force-push fingerprint preservation (returning `preservedCount` and `preservedExactPaths`) and backfills missing fingerprints on the same `headSha`.
  2. Async post-activate `applyViewedFilesFor(pr, ...)` checks `viewedLoadSeq`, active `reviewKey`, and `snapshot.headSha === pr.headSha`, saves `lastKnownViewedPaths`, computes `skipPaths` from files edited after `viewedEditSeq`, and applies `syncGitHubViewedFiles(...)` with `syncViewedClear` true **only** for explicit `refresh()` and 422 "Reload PR" (never Submit Review's internal reload).
- **ADR impact note:** This supersedes the "compare 404 or non-ahead → full reset" clause in `docs/adr/0002-carry-review-over-to-a-new-pr-head.md` (to be updated by the user after execution, since `docs/adr/` is outside the brainstorm writable boundary).

## Components

- `src/core/types.ts` — `PrFileFingerprint`, `ViewedFilesSnapshot` (`headSha`, `viewedPaths`, `dismissedPaths`, `complete`), optional fields on `PrFileDiff` and `PrReviewState`.
- `src/core/diff.ts` — `sha?: string` on `GitHubPullFileDto`; compute `blobSha` and `patchHash` in `classifyPrFile` (`file.patch !== undefined` hashes `file.patch`; `file.patch === undefined` hashes identity fields).
- `src/core/prCache.ts` — round-trips optional `blobSha` / `patchHash` cleanly with no key bump.
- `src/core/githubClient.ts` — `fetchViewedFilePaths(owner, repo, pullNumber): Promise<ViewedFilesSnapshot>` with `headRefOid` consistency checks, 30-page cap, and strict null/cursor completeness guards.
- `src/core/reviewStore.ts` — `copyOrCreateState` clones `fileFingerprints`; `clearReviewMarks` clears `fileFingerprints`; `syncPrHead` accepts `{ changes?, nextFiles? }` and returns `{ headChanged, carriedOver?, preservedCount?, preservedExactPaths?, previousSha? }`; `toggleFileRange` / `setFilesReviewed` accept optional fingerprint context (skipped for local mode and files without non-empty `blobSha`); `syncGitHubViewedFiles(key, snapshot, files, { clearMissingFullyReviewed, preservedExactPaths?, skipPaths? })` replaces `reviewedByFile[path]` cleanly with `rangesOfLines(changedLines)` and deletes the unused map entry.
- `src/vscode/prSession.ts` — prefetch `viewedFilesPromise` inside `loadSession`.
- `src/vscode/prLoader.ts` — prefetch in `reload` and `reloadIfStillOpen`, forward in `adoptInBackground`, pass explicit `syncViewedClear` only from `refresh()` and 422 "Reload PR", enforce `viewedLoadSeq`, `reviewKey`, `snapshot.headSha === pr.headSha`, and `viewedEditSeq` guards, update `announceHeadSync` copy using `preservedCount`, and refresh UI with `refreshMarksAndTree()` only when state changed.
- `src/vscode/reviewSession.ts` — track `lastKnownViewedPaths` per `reviewKey` (cleared on PR switch/local mode) and monotonic `editSeq` + per-file `lastEditedSeq` map; helper to bump `editSeq` on local mark/unmark/reset.
- `src/vscode/reviewMarking.ts` — pass file fingerprints (and computed completeness) on local marks; invalidate `viewedLoadSeq` on `reset()`; scope `markFileUnreviewed` outbound `unmarkFileAsViewed` to targeted `pr.files` with local marks or in `lastKnownViewedPaths`; union `lastKnownViewedPaths ∩ pr.files` in `reset()` and clear them afterward.

## Data flow

1. **Initial load / select / background revalidate / Submit Review reload:**
   Record `viewedEditSeq` → `loadPrContext` ∥ `fetchPrComments` ∥ `fetchViewedFilePaths` → `syncPrHead` → `activatePr` → `prCache.set` → when `viewedFilesPromise` resolves: verify `viewedLoadSeq`, active `reviewKey`, and `snapshot.headSha === pr.headSha`; save `lastKnownViewedPaths`; run `syncGitHubViewedFiles({ clearMissingFullyReviewed: false, skipPaths })`; call `refreshMarksAndTree()` if changed.
2. **Explicit manual `refresh()` / 422 "Reload PR":**
   Record `viewedEditSeq` → same parallel fetch → `syncPrHead` (captures `preservedExactPaths` and `preservedCount`) → `activatePr` → when `viewedFilesPromise` resolves: verify guards; save `lastKnownViewedPaths`; run `syncGitHubViewedFiles({ clearMissingFullyReviewed: snapshot.complete, preservedExactPaths, skipPaths })` (clearing `UNVIEWED` and unpreserved `DISMISSED` fully reviewed files, never partial files); call `refreshMarksAndTree()` if changed.
3. **Force-push / rebase:**
   `compareHeads` returns `undefined` → `syncPrHead` keeps files matching stored non-empty `blobSha` (exact ranges if `patchHash` also matches → added to `preservedExactPaths`; full new `changedLines` if `wasFullyReviewed` is true and only `patchHash` differs) and drops changed/removed/unfingerprinted files → `pendingComments` preserved → `viewedFilesPromise` adds any files GitHub still marks `VIEWED` without wiping `preservedExactPaths` marked `DISMISSED`.
4. **Partial file → Mark File as Not Reviewed:**
   Bumps `editSeq` for targeted file(s); clears local ranges, whole-file flag, and fingerprint; sends `unmarkFileAsViewed` via `viewedUpdatesInOrder` for targeted `pr.files` that had local marks or were in `lastKnownViewedPaths`.

## Error handling

- `fetchViewedFilePaths` rejects (network, rate limit, GraphQL error, missing token) → log warning, leave local state unchanged, retry on next refresh.
- `fetchViewedFilePaths` encounters null `repository.pullRequest`/`files`, `headRefOid` mismatch across pages, missing `endCursor` with `hasNextPage: true`, or hits the 3,000-file pagination cap → return `complete: false` (or reject) and skip clearing missing files.
- `snapshot.headSha !== pr.headSha` → discard snapshot completely so old-head `VIEWED` state never marks new-head changes.
- `compareHeads` throws transient non-404 error → unchanged existing behavior (keep previous `headSha` and marks, retry next refresh).
- Outbound `markFileAsViewed` / `unmarkFileAsViewed` fails → existing `warnViewedFailureOnce`; local marks stay.
- Missing `blobSha` on older cached PR files or stored entries → skip fingerprint matching cleanly (never match `undefined === undefined`); still covered by `viewerViewedState` on refresh.


## Feature acceptance (verbatim)

## Feature acceptance

- Given a PR with file A fully reviewed, file B partially reviewed, file C unreviewed, and a pending comment on file A, When the branch is force-pushed (`compareHeads` returns `404` or `diverged`) such that A and B are unchanged (`blobSha` + `patchHash` match) while GitHub marks A as `DISMISSED` and file D (modified) as `VIEWED`, and the user runs an explicit refresh, Then A stays fully reviewed, B keeps its exact partial ranges, D becomes fully reviewed without echoing `markFileAsViewed`, and the pending comment is preserved.
- Given a PR where file A is fully reviewed locally and file B is partially reviewed locally, When GitHub reports both as `UNVIEWED` (with matching `headSha` and `complete: true`) and the user runs an explicit refresh, Then file A becomes unreviewed locally while file B keeps its partial reviewed ranges, and no outbound `unmarkFileAsViewed` is sent.
- Given a PR where file A is fully reviewed locally and GitHub reports `UNVIEWED`, When the PR is loaded via initial detection, background revalidation, or Submit Review's internal reload, Then file A remains reviewed locally.
- Given a partially reviewed PR file, When the user runs **Mark File as Not Reviewed** (`prReview.markFileUnreviewed`), Then its local marks are cleared and GitHub receives an `unmarkFileAsViewed` mutation for that file.
- Given a PR where file A was marked reviewed while offline (failed outbound `markFileAsViewed`) and the user explicitly refreshes while GitHub reports `UNVIEWED`, When the refresh completes with `complete: true` and matching `headSha`, Then file A is cleared locally to match GitHub.
- Given an explicit refresh whose `fetchViewedFilePaths` fails, returns `complete: false`, or returns a mismatched `headSha`, When the refresh finishes, Then no locally reviewed file is added or cleared.
- Given a user unmarks a file or confirms **Reset** while a `viewedFilesPromise` is in flight, When that older snapshot resolves with the file marked `VIEWED`, Then the file stays unreviewed locally.


## Production-risk notes (verbatim, if any)

### Production-risk notes
- External GitHub GraphQL API calls and pagination: capped at 30 pages (3,000 files), tracks `headRefOid` consistency across pages, treats missing/null GraphQL nodes or missing `endCursor` with `hasNextPage: true` as incomplete/error, and fails open without blocking PR load or clearing local state.

### Production-risk notes
- Concurrency between in-flight inbound GitHub viewed snapshots and local user toggles: guarded by `viewedLoadSeq` (invalidated on `reset()`), active `reviewKey` check, `snapshot.headSha === pr.headSha` check, and monotonic `editSeq` per-file tracking skipping edited files in both additive and clearing branches.
- Outbound `unmarkFileAsViewed` batching on `markFileUnreviewed` and `resetPrState`: scoped to files with local marks or in `lastKnownViewedPaths ∩ pr.files`, reused through existing serialized `viewedUpdatesInOrder` queue and 50-file mutation batching; best-effort failure handling does not block local state updates.

## Production-risk areas

- **External API, head consistency & pagination limits (`R3`):** GraphQL `pullRequest.files` pagination is bounded at 30 pages (3,000 files, matching `GITHUB_PR_MAX_LISTED_FILES`); `headRefOid` must match across pages and equal `pr.headSha`, null/missing GraphQL nodes or missing `endCursor` with `hasNextPage: true` yield `complete: false` (or throw), and errors fail open without blocking PR load or clearing local state.
- **Concurrency / stale snapshot races (`R4`):** Inbound `viewedFilesPromise` responses are guarded by `viewedLoadSeq` (invalidated on `reset()`), active `reviewKey`, and `snapshot.headSha === pr.headSha`; files edited after the fetch started (`editSeq`) are skipped in both additive `VIEWED` marking and `UNVIEWED`/`DISMISSED` clearing so an older snapshot cannot revert a newer user toggle.
- **Outbound mutation volume (`R4`):** `markFileUnreviewed` only unmarks targeted PR files that had local marks or were in `lastKnownViewedPaths`; `resetPrState` unmarks only locally reviewed PR files unioned with `lastKnownViewedPaths ∩ pr.files` and clears `lastKnownViewedPaths` afterward, sent through the existing serialized 50-file GraphQL batch queue.


## Repo Rules Digest

### Lessons Learned

- **Assign single-flight promises synchronously before any `await`.** Never set a completion flag before `await`, and never `await` pre-checks (e.g., `warmRepo`, token probes) before storing `inFlightPromise`. Otherwise concurrent callers enter before the guard exists, duplicating network calls or returning premature empty fallbacks.
- **Read-modify-write persistence must not lose or wait.** Either queue async `workspaceState.update` calls behind a promise chain, or (faster, for hot paths) make an in-memory copy the source of truth: apply each change to it synchronously, then start full-state saves in order without awaiting them. Redraw from memory; report a failed save, and let the next full save repair it.
- **Do not fire redundant `onDidChangeTreeData` during startup or item-click handlers.** If `getChildren()` already awaits initialization, firing an extra `refresh()` mid-flight cancels or races the initial render. Clicking a tree item should update editor decorations only, never rebuild the tree.
- **Short-circuit `onDidChangeActiveTextEditor` on same-repo switches.** Cache directory-to-repo mappings so switching tabs within the same repository performs zero `git` / CLI subprocesses and zero tree refreshes.
- **Assign deterministic `TreeItem.id`s and refresh the exact element that changed.** Update the shown `TreeItem` object in place and fire `onDidChangeTreeData(thatItem)`; `fire` matches by object identity. Do not fire a parent to redraw its descendants: some forks (RSCode) re-ask for the parent's children but keep drawing the old descendant rows. Fall back to a full `refresh()` when an item must move between parents.
- **Keep `TreeItem.command.arguments` `O(1)`.** Never embed a parent file's full `O(K)` range array inside every child `RangeNode` (which produces `O(K²)` IPC serialization); resolve details lazily inside the command handler.
- **Track per-editor render revisions and isolate unrelated UI layers.** Use a `WeakMap<TextEditor, string>` keyed by `(file, revision, overlayFlags)` to skip redundant `setDecorations` calls on tab switches, update only editors displaying the modified file, and avoid syncing comment threads during reviewed-range toggles.
- **Avoid full-state cloning and `O(lines)` allocations on hot paths.** Provide zero-clone read accessors for decoration/tree reads, compute contiguous file summaries in `O(ranges)` via interval subtraction, and count closed-file lines via raw `Buffer` `0x0a` scans instead of `.split(/\r?\n/)`.
- **Filter at the API before full pagination, and cache CLI token probes.** Query filtered endpoints (`?state=open&head=owner:branch`) before falling back to full repository PR scans, parallelize `rel="last"` multi-page fetches in bounded batches, cache `gh auth token` subprocess results until `401`, and use stale-while-revalidate cached PR metadata for instant sidebar startup.
- **Latest call wins when following the active editor.** Repo lookups for an editor the user already left must not switch the context back; tag each lookup with a sequence number and only the newest may apply. Share in-flight lookups per folder.
- **Every repo/branch change goes through one function, and it drops the old branch's PR.** A background lookup that sees a new branch after a `git checkout` must not keep the previous PR attached.
- **Re-check "still the same repo/branch" after every await before applying a fetched PR.**
- **Resolve the repo from the active repo, never from the workspace folder.** Nested repos and submodules live inside a folder of another repo.
- **Watch the file a tool rewrites instead of running the tool per action.** A per-command `git rev-parse` cost more than everything else in a mark; stat `.git/HEAD` (rewritten on every checkout) and run git only when it changed. Values HEAD's file does not track (the HEAD commit itself) are re-read per lookup, not cached for the session.
- **An item whose anchor cannot be mapped is flagged, never kept silently at its old coordinates.** Old line numbers in a change
[Truncated: Repo rules digest exceeded cap]
## Diff

diff --git a/src/core/diff.ts b/src/core/diff.ts
index 4ce2edc..1529792 100644
--- a/src/core/diff.ts
+++ b/src/core/diff.ts
@@ -1,9 +1,11 @@
+import { createHash } from 'node:crypto';
 import type { PrFileClassification, PrFileDiff } from './types';
 
 export interface GitHubPullFileDto {
   filename: string;
   previous_filename?: string;
   status: string;
+  sha?: string;
   patch?: string;
   additions?: number;
   deletions?: number;
@@ -19,6 +21,7 @@ export interface DiffHunk {
 }
 
 const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
+const PATCH_HASH_LENGTH = 12;
 
 export function toPosixPath(filePath: string): string {
   return filePath.replace(/\\/g, '/').replace(/^\/+/, '');
@@ -81,14 +84,25 @@ function classify(file: GitHubPullFileDto, changedLineCount: number): PrFileClas
   return 'binary';
 }
 
+function computePatchHash(file: GitHubPullFileDto, previousPath?: string): string {
+  const material =
+    file.patch !== undefined
+      ? `patch:${file.patch}`
+      : `meta:${file.status}:${previousPath ?? ''}:${file.additions ?? 0}:${file.deletions ?? 0}:${file.changes ?? 0}`;
+  return createHash('sha1').update(material).digest('hex').slice(0, PATCH_HASH_LENGTH);
+}
+
 export function classifyPrFile(file: GitHubPullFileDto): PrFileDiff {
   const { changedLines, commentableLines } = parsePatchLineSets(file.patch);
+  const previousPath = file.previous_filename ? toPosixPath(file.previous_filename) : undefined;
   return {
     filePath: toPosixPath(file.filename),
     status: file.status,
     classification: classify(file, changedLines.size),
     changedLines,
     commentableLines,
-    ...(file.previous_filename ? { previousPath: toPosixPath(file.previous_filename) } : {}),
+    ...(previousPath ? { previousPath } : {}),
+    ...(file.sha ? { blobSha: file.sha } : {}),
+    patchHash: computePatchHash(file, previousPath),
   };
 }
diff --git a/src/core/githubClient.ts b/src/core/githubClient.ts
index 9ec226f..a1c9317 100644
--- a/src/core/githubClient.ts
+++ b/src/core/githubClient.ts
@@ -10,6 +10,7 @@ import type {
   PrReviewThread,
   PrSummary,
   ReviewEvent,
+  ViewedFilesSnapshot,
 } from './types';
 
 const GITHUB_API_ORIGIN = 'https://api.github.com';
@@ -18,6 +19,8 @@ const GITHUB_COMPARE_MAX_LISTED_FILES = 300;
 export const GITHUB_PR_MAX_LISTED_FILES = 3000;
 // One request per batch instead of per file, kept small enough for GraphQL limits.
 const FILES_PER_VIEWED_MUTATION = 50;
+const VIEWED_FILES_PER_PAGE = 100;
+const VIEWED_FILES_MAX_PAGES = GITHUB_PR_MAX_LISTED_FILES / VIEWED_FILES_PER_PAGE;
 const PAGES_FETCHED_IN_PARALLEL = 4;
 const PRS_PER_PAGE = 100;
 // Looking for a fork PR pages through every open PR: past 1,000 it costs too much of the rate limit per branch.
@@ -110,6 +113,33 @@ interface GraphQlPullCommentsData {
   } | null;
 }
 
+interface GraphQlPullFileNode {
+  path?: string | null;
+  viewerViewedState?: string | null;
+}
+
+interface GraphQlPullViewedFilesData {
+  repository?: {
+    pullRequest?: {
+      headRefOid?: string | null;
+      files?: GraphQlConnection<GraphQlPullFileNode> | null;
+    } | null;
+  } | null;
+}
+
+const PR_VIEWED_FILES_QUERY = `
+query($owner: String!, $repo: String!, $number: Int!, $after: String) {
+  repository(owner: $owner, name: $repo) {
+    pullRequest(number: $number) {
+      headRefOid
+      files(first: ${VIEWED_FILES_PER_PAGE}, after: $after) {
+        pageInfo { hasNextPage endCursor }
+        nodes { path viewerViewedState }
+      }
+    }
+  }
+}`.trim();
+
 const PR_COMMENTS_INITIAL_QUERY = `
 query($owner: String!, $repo: String!, $number: Int!) {
   viewer { login }
@@ -653,6 +683,55 @@ export class GitHubClient {
     }
   }
 
+  async fetchViewedFilePaths(owner: string, repo: string, pullNumber: number): Promise<ViewedFilesSnapshot> {
+    const viewedPaths = new Set<string>();
+    const dismissedPaths = new Set<string>();
+    let headSha: string | undefined;
+    let cursor: string | undefined;
+    const snapshot = (complete: boolean): ViewedFilesSnapshot => ({
+      ...(headSha ? { headSha } : {}),
+      viewedPaths,
+      dismissedPaths,
+      complete,
+    });
+
+    for (let page = 0; page < VIEWED_FILES_MAX_PAGES; page++) {
+      const data = await this.runGraphQl<GraphQlPullViewedFilesData>({
+        query: PR_VIEWED_FILES_QUERY,
+        variables: { owner, repo, number: pullNumber, ...(cursor ? { after: cursor } : {}) },
+      });
+      const prData = data.repository?.pullRequest;
+      const filesConnection = prData?.files;
+      const pageInfo = filesConnection?.pageInfo;
+      if (
+        !prData ||
+        !filesConnection ||
+        !Array.isArray(filesConnection.nodes) ||
+        !pageInfo ||
+        typeof pageInfo.hasNextPage !== 'boolean'
+      ) {
+        return snapshot(false);
+      }
+      const pageHeadSha = prData.headRefOid ?? undefined;
+      if (!pageHeadSha) return snapshot(false);
+      if (headSha === undefined) headSha = pageHeadSha;
+      else if (pageHeadSha !== headSha) return snapshot(false);
+
+      for (const node of presentNodes(filesConnection)) {
+        if (!node.path) continue;
+        const normalized = toPosixPath(node.path);
+        if (node.viewerViewedState === 'VIEWED') viewedPaths.add(normalized);
+        else if (node.viewerViewedState === 'DISMISSED') dismissedPaths.add(normalized);
+      }
+
+      if (!pageInfo.hasNextPage) return snapshot(true);
+      if (!pageInfo.endCursor || pageInfo.endCursor === cursor) return snapshot(false);
+      cursor = pageInfo.endCursor;
+    }
+
+    return snapshot(false);
+  }
+
   async fetchPrComments(owner: string, repo: string, pullNumber: number): Promise<PrCommentsSnapshot> {
     const baseVars = { owner, repo, number: pullNumber };
     const data = await this.runGraphQl<GraphQlPullCommentsData>({
diff --git a/src/core/reviewStore.ts b/src/core/reviewStore.ts
index 13ff9dc..0762fa8 100644
--- a/src/core/reviewStore.ts
+++ b/src/core/reviewStore.ts
@@ -1,6 +1,13 @@
-import { mergeRanges, toggleReviewedRange } from './rangeMath';
+import { computeFileSummary, mergeRanges, rangesOfLines, toggleReviewedRange } from './rangeMath';
 import { carryOverReviewed, type HeadChangeFile } from './reviewCarryOver';
-import type { LineRange, PendingComment, PrReviewState } from './types';
+import type {
+  LineRange,
+  PendingComment,
+  PrFileDiff,
+  PrFileFingerprint,
+  PrReviewState,
+  ViewedFilesSnapshot,
+} from './types';
 
 const STATE_KEY = 'prReview.state.v1';
 const DEFAULT_MAX_ENTRIES = 50;
@@ -30,6 +37,7 @@ function copyOrCreateState(stored?: PrReviewState): PrReviewState {
       headSha: undefined,
       reviewedByFile: {},
       wholeFileReviewed: {},
+      fileFingerprints: {},
       pendingComments: [],
     };
   }
@@ -37,6 +45,7 @@ function copyOrCreateState(stored?: PrReviewState): PrReviewState {
     headSha: stored.headSha,
     reviewedByFile: { ...(stored.reviewedByFile ?? {}) },
     wholeFileReviewed: { ...(stored.wholeFileReviewed ?? {}) },
+    fileFingerprints: { ...(stored.fileFingerprints ?? {}) },
     pendingComments: [...(stored.pendingComments ?? [])],
   };
 }
@@ -48,11 +57,112 @@ function hasPendingComments(state: PrReviewState): boolean {
 function clearReviewMarks(state: PrReviewState): void {
   state.reviewedByFile = {};
   state.wholeFileReviewed = {};
+  state.fileFingerprints = {};
 }
 
 function clearFileReviewMarks(state: PrReviewState, filePath: string): void {
   delete state.reviewedByFile[filePath];
   delete state.wholeFileReviewed[filePath];
+  if (state.fileFingerprints) delete state.fileFingerprints[filePath];
+}
+
+function reviewedFilePaths(state: Readonly<PrReviewState>): string[] {
+  return [...new Set([...Object.keys(state.reviewedByFile), ...Object.keys(state.wholeFileReviewed)])];
+}
+
+type ReviewMarkMaps = Pick<PrReviewState, 'reviewedByFile' | 'wholeFileReviewed'>;
+
+export function hasAnyMarksForFile(state: Readonly<ReviewMarkMaps>, filePath: string): boolean {
+  return Boolean(state.wholeFileReviewed[filePath] || (state.reviewedByFile[filePath]?.length ?? 0) > 0);
+}
+
+function isFileFullyReviewed(state: Readonly<ReviewMarkMaps>, filePath: string, file: PrFileDiff): boolean {
+  if (file.changedLines.size === 0) return Boolean(state.wholeFileReviewed[filePath]);
+  return computeFileSummary(filePath, state.reviewedByFile[filePath] ?? [], file.changedLines).status === 'reviewed';
+}
+
+function buildFingerprint(state: Readonly<ReviewMarkMaps>, filePath: string, file: PrFileDiff): PrFileFingerprint | undefined {
+  if (!file.blobSha) return undefined;
+  return {
+    blobSha: file.blobSha,
+    ...(file.patchHash !== undefined ? { patchHash: file.patchHash } : {}),
+    wasFullyReviewed: isFileFullyReviewed(state, filePath, file),
+  };
+}
+
+function setFileFingerprint(state: PrReviewState, filePath: string, file: PrFileDiff | undefined): void {
+  state.fileFingerprints ??= {};
+  if (!file?.blobSha || !hasAnyMarksForFile(state, filePath)) {
+    delete state.fileFingerprints[filePath];
+    return;
+  }
+  const fp = buildFingerprint(state, filePath, file);
+  if (fp) state.fileFingerprints[filePath] = fp;
+  else delete state.fileFingerprints[filePath];
+}
+
+function rebuildFingerprints(state: PrReviewState, nextFiles: ReadonlyMap<string, PrFileDiff>): void {
+  const next: Record<string, PrFileFingerprint> = {};
+  for (const filePath of reviewedFilePaths(state)) {
+    if (!hasAnyMarksForFile(state, filePath)) continue;
+    const file = nextFiles.get(filePath);
+    if (!file) continue;
+    const fp = buildFingerprint(state, filePath, file);
+    if (fp) next[filePath] = fp;
+  }
+  state.fileFingerprints = next;
+}
+
+function markFileFullyReviewedFromDiff(state: ReviewMarkMaps, filePath: string, file: PrFileDiff): void {
+  if (file.changedLines.size === 0) {
+    state.wholeFileReviewed[filePath] = true;
+    delete state.reviewedByFile[filePath];
+    return;
+  }
+  state.reviewedByFile[filePath] = [...rangesOfLines(file.changedLines)];
+  delete state.wholeFileReviewed[filePath];
+}
+
+function preserveMatchingFingerprints(
+  state: PrReviewState,
+  nextFiles: ReadonlyMap<string, PrFileDiff>
+): { preservedCount: number; preservedExactPaths: Set<string> } {
+  const nextMarks: ReviewMarkMaps = { reviewedByFile: {}, wholeFileReviewed: {} };
+  const nextFingerprints: Record<string, PrFileFingerprint> = {};
+  const preservedExactPaths = new Set<string>();
+  let preservedCount = 0;
+
+  for (const filePath of reviewedFilePaths(state)) {
+    if (!hasAnyMarksForFile(state, filePath)) continue;
+    const stored = state.fileFingerprints?.[filePath];
+    const nextFile = nextFiles.get(filePath);
+    if (!stored?.blobSha || !nextFile?.blobSha || stored.blobSha !== nextFile.blobSha) continue;
+
+    const exactPatchMatch =
+      stored.patchHash !== undefined && nextFile.patchHash !== undefined && stored.patchHash === nextFile.patchHash;
+    if (exactPatchMatch) {
+      const ranges = state.reviewedByFile[filePath];
+      if (ranges && ranges.length > 0) nextMarks.reviewedByFile[filePath] = ranges;
+      if (state.wholeFileReviewed[filePath]) nextMarks.wholeFileReviewed[filePath] = true;
+      const fp = buildFingerprint(nextMarks, filePath, nextFile);
+      if (fp) nextFingerprints[filePath] = fp;
+      preservedExactPaths.add(filePath);
+      preservedCount++;
+      continue;
+    }
+
+    if (stored.wasFullyReviewed) {
+      markFileFullyReviewedFromDiff(nextMarks, filePath, nextFile);
+      const fp = buildFingerprint(nextMarks, filePath, nextFile);
+      if (fp) nextFingerprints[filePath] = fp;
+      preservedCount++;
+    }
+  }
+
+  state.reviewedByFile = nextMarks.reviewedByFile;
+  state.wholeFileReviewed = nextMarks.wholeFileReviewed;
+  state.fileFingerprints = nextFingerprints;
+  return { preservedCount, preservedExactPaths };
 }
 
 function markFileReviewed(state: PrReviewState, filePath: string, ranges: readonly LineRange[] | undefined): void {
@@ -175,29 +285,54 @@ export class ReviewStore {
   syncPrHead(
     key: string,
     headSha: string,
-    changes?: { fromSha: string; files: readonly HeadChangeFile[] }
-  ): Promise<{ headChanged: boolean; carriedOver?: boolean; previousSha?: string }> {
+    changes?: { fromSha: string; files: readonly HeadChangeFile[] },
+    nextFiles?: ReadonlyMap<string, PrFileDiff>
+  ): Promise<{
+    headChanged: boolean;
+    carriedOver?: boolean;
+    preservedCount?: number;
+    preservedExactPaths?: Set<string>;
+    previousSha?: string;
+  }> {
     return this.mutateState(key, (state) => {
       const previousSha = state.headSha;
       if (!previousSha) {
         state.headSha = headSha;
         return { headChanged: false };
       }
-      if (previousSha === headSha) return { headChanged: false };
+      if (previousSha === headSha) {
+        if (nextFiles) {
+          state.fileFingerprints ??= {};
+          for (const filePath of reviewedFilePaths(state)) {
+            if (!state.fileFingerprints[filePath]) {
+              setFileFingerprint(state, filePath, nextFiles.get(filePath));
+            }
+          }
+        }
+        return { headChanged: false };
+      }
       state.headSha = headSha;
       if (changes?.fromSha === previousSha) {
         Object.assign(state, carryOverReviewed(state, changes.files));
+        if (nextFiles) rebuildFingerprints(state, nextFiles);
+        else state.fileFingerprints = {};
         return { headChanged: true, carriedOver: true, previousSha };
       }
+      if (nextFiles) {
+        const { preservedCount, preservedExactPaths } = preserveMatchingFingerprints(state, nextFiles);
+        return { headChanged: true, carriedOver: false, preservedCount, preservedExactPaths, previousSha };
+      }
       clearReviewMarks(state);
-      return { headChanged: true, carriedOver: false, previousSha };
+      return { headChanged: true, carriedOver: false, preservedCount: 0, previousSha };
     });
   }
 
-  toggleFileRange(key: string, filePath: string, selection: LineRange): Promise<LineRange[]> {
+  toggleFileRange(key: string, filePath: string, selection: LineRange, file?: PrFileDiff): Promise<LineRange[]> {
     return this.mutateState(key, (state) => {
       const updated = toggleReviewedRange(state.reviewedByFile[filePath] ?? [], selection);
       setFileRanges(state, filePath, updated);
+      if (file) setFileFingerprint(state, filePath, file);
+      else if (updated.length === 0 && state.fileFingerprints) delete state.fileFingerprints[filePath];
       return updated;
     });
   }
@@ -205,12 +340,16 @@ export class ReviewStore {
   setFilesReviewed(
     key: string,
     reviewed: boolean,
-    files: ReadonlyArray<{ filePath: string; ranges?: readonly LineRange[] }>
+    files: ReadonlyArray<{ filePath: string; ranges?: readonly LineRange[]; file?: PrFileDiff }>
   ): Promise<void> {
     return this.mutateState(key, (state) => {
-      for (const { filePath, ranges } of files) {
-        if (reviewed) markFileReviewed(state, filePath, ranges);
-        else clearFileReviewMarks(state, filePath);
+      for (const { filePath, ranges, file } of files) {
+        if (reviewed) {
+          markFileReviewed(state, filePath, ranges);
+          if (file) setFileFingerprint(state, filePath, file);
+        } else {
+          clearFileReviewMarks(state, filePath);
+        }
       }
     });
   }
@@ -219,6 +358,52 @@ export class ReviewStore {
     return this.mutateState(key, clearReviewMarks);
   }
 
+  async syncGitHubViewedFiles(
+    key: string,
+    snapshot: ViewedFilesSnapshot,
+    files: ReadonlyMap<string, PrFileDiff>,
+    options: {
+      clearMissingFullyReviewed: boolean;
+      preservedExactPaths?: ReadonlySet<string>;
+      skipPaths?: ReadonlySet<string>;
+    }
+  ): Promise<{ added: string[]; cleared: string[] }> {
+    const current = this.readAll()[key] ?? EMPTY_STATE;
+    const added: string[] = [];
+    const cleared: string[] = [];
+
+    for (const filePath of snapshot.viewedPaths) {
+      if (options.skipPaths?.has(filePath)) continue;
+      const file = files.get(filePath);
+      if (!file) continue;
+      if (!isFileFullyReviewed(current, filePath, file)) added.push(filePath);
+    }
+
+    if (options.clearMissingFullyReviewed && snapshot.complete) {
+      for (const [filePath, file] of files) {
+        if (options.skipPaths?.has(filePath)) continue;
+        if (snapshot.viewedPaths.has(filePath)) continue;
+        if (snapshot.dismissedPaths.has(filePath) && options.preservedExactPaths?.has(filePath)) continue;
+        if (isFileFullyReviewed(current, filePath, file)) cleared.push(filePath);
+      }
+    }
+
+    if (added.length === 0 && cleared.length === 0) return { added, cleared };
+
+    await this.mutateState(key, (state) => {
+      for (const filePath of added) {
+        const file = files.get(filePath);
+        if (!file) continue;
+        markFileFullyReviewedFromDiff(state, filePath, file);
+        setFileFingerprint(state, filePath, file);
+      }
+      for (const filePath of cleared) {
+        clearFileReviewMarks(state, filePath);
+      }
+    });
+    return { added, cleared };
+  }
+
   addPendingComment(key: string, comment: PendingComment): Promise<void> {
     return this.mutateState(key, (state) => {
       state.pendingComments.push(comment);
diff --git a/src/core/types.ts b/src/core/types.ts
index 1eb74ff..34650a7 100644
--- a/src/core/types.ts
+++ b/src/core/types.ts
@@ -32,6 +32,10 @@ export interface PrFileDiff {
   /** RIGHT-side `+` and context lines: the only lines GitHub accepts comments on. */
   commentableLines: Set<number>;
   previousPath?: string;
+  /** Git blob SHA from REST /pulls/{n}/files, used to recognize unchanged files across force-pushes. */
+  blobSha?: string;
+  /** Short hash of patch (when present) or non-patch identity fields, distinguishing shifted line numbers. */
+  patchHash?: string;
 }
 
 export interface PrSummary {
@@ -66,10 +70,24 @@ export interface FileReviewSummary {
   classification: PrFileClassification | 'offline';
 }
 
+export interface PrFileFingerprint {
+  blobSha: string;
+  patchHash?: string;
+  wasFullyReviewed?: boolean;
+}
+
+export interface ViewedFilesSnapshot {
+  headSha?: string;
+  viewedPaths: Set<string>;
+  dismissedPaths: Set<string>;
+  complete: boolean;
+}
+
 export interface PrReviewState {
   headSha?: string;
   reviewedByFile: Record<string, LineRange[]>;
   wholeFileReviewed: Record<string, boolean>;
+  fileFingerprints?: Record<string, PrFileFingerprint>;
   pendingComments: PendingComment[];
 }
 
diff --git a/src/vscode/commentWorkflow.ts b/src/vscode/commentWorkflow.ts
index 7466e2e..55702b3 100644
--- a/src/vscode/commentWorkflow.ts
+++ b/src/vscode/commentWorkflow.ts
@@ -249,7 +249,9 @@ export class CommentWorkflow implements vscode.Disposable {
       'Reload PR'
     );
     if (choice !== 'Reload PR') return;
-    await this.loader.reload().catch((reloadError) => vscode.window.showErrorMessage(errorMessage(reloadError)));
+    await this.loader
+      .reload({ syncViewedClear: true })
+      .catch((reloadError) => vscode.window.showErrorMessage(errorMessage(reloadError)));
   }
 }
 
diff --git a/src/vscode/prLoader.ts b/src/vscode/prLoader.ts
index ee7599e..3cbc5f4 100644
--- a/src/vscode/prLoader.ts
+++ b/src/vscode/prLoader.ts
@@ -2,7 +2,7 @@ import * as vscode from 'vscode';
 import { errorMessage } from '../core/errors';
 import type { HeadChangeFile } from '../core/reviewCarryOver';
 import { prReviewKey, localReviewKey } from '../core/reviewStore';
-import type { PrCommentsSnapshot, PrContext } from '../core/types';
+import type { PrCommentsSnapshot, PrContext, ViewedFilesSnapshot } from '../core/types';
 import { detectPrSession, type PrSessionResult, selectPrInteractively } from './prSession';
 import { branchKeyOf } from './repoTracker';
 import type { RepoContext } from '../core/gitCli';
@@ -18,6 +18,8 @@ export interface HeadChanges {
 interface HeadSync {
   headChanged: boolean;
   carriedOver?: boolean;
+  preservedCount?: number;
+  preservedExactPaths?: Set<string>;
 }
 
 const GITHUB_FILE_LIST_LIMIT = GITHUB_PR_MAX_LISTED_FILES.toLocaleString('en-US');
@@ -39,13 +41,20 @@ export class PrLoader {
   private runningLookup: Promise<void> | undefined;
   private runningCommentsLoad: { key: string; promise: Promise<void> } | undefined;
   private commentsLoadSeq = 0;
+  private viewedLoadSeq = 0;
   private readonly announcedDrafts = new Set<string>();
   private readonly announcedTruncation = new Set<string>();
 
   constructor(
     private readonly session: ReviewSession,
     private readonly ui: ReviewUi
-  ) {}
+  ) {
+    this.session.setOnPrCleared(() => this.invalidateViewedLoad());
+  }
+
+  invalidateViewedLoad(): void {
+    this.viewedLoadSeq++;
+  }
 
   async ensureDetected(options: { allowInteractiveAuth: boolean }): Promise<void> {
     if (this.runningLookup) return this.waitForRunningLookup(options);
@@ -67,19 +76,27 @@ export class PrLoader {
     this.ui.refreshAll();
   }
 
-  async reload(options?: { refreshComments?: boolean }): Promise<void> {
+  async reload(options?: { refreshComments?: boolean; syncViewedClear?: boolean }): Promise<void> {
     const pr = this.session.pr;
     const githubRepo = await this.session.repo.githubContext();
     if (!pr || !githubRepo) return;
     const refreshComments = options?.refreshComments ?? true;
+    const viewedEditSeq = this.session.currentEditSeq();
     const commentsPromise = refreshComments
       ? this.session.github.fetchPrComments(pr.owner, pr.repo, pr.pullNumber)
       : undefined;
+    const viewedFilesPromise = this.session.github.fetchViewedFilePaths(pr.owner, pr.repo, pr.pullNumber);
     commentsPromise?.catch(() => undefined);
+    viewedFilesPromise.catch(() => undefined);
     const refreshed = await this.session.github.loadPrContext(pr.owner, pr.repo, pr.pullNumber);
     await this.adopt(
-      { repo: githubRepo, pr: refreshed, commentsPromise },
-      { forceComments: refreshComments, skipComments: !refreshComments }
+      { repo: githubRepo, pr: refreshed, commentsPromise, viewedFilesPromise },
+      {
+        forceComments: refreshComments,
+        skipComments: !refreshComments,
+        viewedEditSeq,
+        syncViewedClear: options?.syncViewedClear,
+      }
     );
     this.ui.refreshAll();
   }
@@ -93,7 +110,7 @@ export class PrLoader {
   async refresh(): Promise<void> {
     if (!this.session.pr) return this.lookUpAgain();
     try {
-      await this.reload();
+      await this.reload({ syncViewedClear: true });
     } catch (error) {
       vscode.window.showWarningMessage(`Could not refresh PR from GitHub (${errorMessage(error)}).`);
       this.ui.refreshAll();
@@ -151,12 +168,13 @@ export class PrLoader {
 
   private async detectPr(branchKey: string): Promise<void> {
     const githubRepo = await this.session.repo.githubContext();
+    const viewedEditSeq = this.session.currentEditSeq();
     const detected = githubRepo ? await detectPrSession(this.session.github, githubRepo) : undefined;
     if (this.session.repo.branchKey() !== branchKey) return;
     this.session.markLookedUp(branchKey);
     if (!detected) return;
     try {
-      await this.adopt(detected);
+      await this.adopt(detected, { viewedEditSeq });
     } catch (error) {
       vscode.window.showWarningMessage(
         `Could not load PR #${detected.pr?.pullNumber} (${errorMessage(error)}). Your review marks are kept; refresh to try again.`
@@ -174,22 +192,33 @@ export class PrLoader {
     const previous = this.session.pr;
     const githubRepo = await this.session.repo.githubContext();
     if (!githubRepo) return;
+    const viewedEditSeq = this.session.currentEditSeq();
     const detected = await detectPrSession(this.session.github, githubRepo, { quiet: true });
     if (!this.isStillActiveSession(branchKey, previous?.pullNumber) || !detected) return;
     // The branch leading to no PR does not mean it closed: it may have been picked from another branch.
     const branchFoundNoPr = !detected.pr && !detected.lookupFailed;
-    const pr = branchFoundNoPr ? await this.reloadIfStillOpen(previous, branchKey) : detected.pr;
+    const reloaded = branchFoundNoPr ? await this.reloadIfStillOpen(previous, branchKey) : undefined;
+    const pr = branchFoundNoPr ? reloaded?.pr : detected.pr;
+    const viewedFilesPromise = branchFoundNoPr ? reloaded?.viewedFilesPromise : detected.viewedFilesPromise;
     if (pr && this.isStillActiveSession(branchKey, previous?.pullNumber)) {
-      await this.adoptInBackground(detected.repo, pr, previous, detected.commentsPromise);
+      await this.adoptInBackground(detected.repo, pr, previous, detected.commentsPromise, viewedFilesPromise, viewedEditSeq);
     }
   }
 
-  private async reloadIfStillOpen(previous: PrContext | undefined, branchKey: string): Promise<PrContext | undefined> {
+  private async reloadIfStillOpen(
+    previous: PrContext | undefined,
+    branchKey: string
+  ): Promise<{ pr: PrContext; viewedFilesPromise?: Promise<ViewedFilesSnapshot> } | undefined> {
     if (!previous) return undefined;
     const { github } = this.session;
     const openPr = await github.getOpenPr(previous.owner, previous.repo, previous.pullNumber);
     if (!this.isStillActiveSession(branchKey, previous.pullNumber)) return undefined;
-    if (openPr) return github.loadPrContext(previous.owner, previous.repo, openPr);
+    if (openPr) {
+      const viewedFilesPromise = github.fetchViewedFilePaths(previous.owner, previous.repo, previous.pullNumber);
+      viewedFilesPromise.catch(() => undefined);
+      const pr = await github.loadPrContext(previous.owner, previous.repo, openPr);
+      return { pr, viewedFilesPromise };
+    }
     await this.forgetClosedPr(previous, branchKey);
     return undefined;
   }
@@ -197,6 +226,7 @@ export class PrLoader {
   // Unsent comments are kept even when the PR is gone.
   private async forgetClosedPr(closedPr: PrContext, branchKey: string): Promise<void> {
     const reviewKey = prReviewKey(closedPr);
+    this.invalidateViewedLoad();
     this.session.clearPr({ keepLookup: true });
     this.session.clearPostedComments(reviewKey);
     await this.session.prCache.delete(branchKey);
@@ -208,10 +238,12 @@ export class PrLoader {
     repo: RepoContext,
     pr: PrContext,
     previous: PrContext | undefined,
-    commentsPromise?: Promise<PrCommentsSnapshot>
+    commentsPromise?: Promise<PrCommentsSnapshot>,
+    viewedFilesPromise?: Promise<ViewedFilesSnapshot>,
+    viewedEditSeq?: number
   ): Promise<void> {
     const changed = pr.headSha !== previous?.headSha || pr.files.size !== previous?.files.size;
-    await this.adopt({ repo, pr, commentsPromise });
+    await this.adopt({ repo, pr, commentsPromise, viewedFilesPromise }, { viewedEditSeq });
     if (changed) this.ui.refreshAll();
   }
 
@@ -221,9 +253,10 @@ export class PrLoader {
       vscode.window.showErrorMessage(`${this.session.repo.root} has no GitHub origin remote to list PRs from.`);
       return;
     }
+    const viewedEditSeq = this.session.currentEditSeq();
     const selected = await selectPrInteractively(this.session.github, githubRepo);
     if (!selected) return;
-    await this.adopt(selected);
+    await this.adopt(selected, { viewedEditSeq });
     this.ui.refreshAll();
     if (selected.pr) {
       const { pullNumber, owner, repo } = selected.pr;
@@ -232,10 +265,16 @@ export class PrLoader {
   }
 
   private async adopt(
-    { repo, pr, commentsPromise }: PrSessionResult,
-    options?: { forceComments?: boolean; skipComments?: boolean }
+    { repo, pr, commentsPromise, viewedFilesPromise }: PrSessionResult,
+    options?: {
+      forceComments?: boolean;
+      skipComments?: boolean;
+      viewedEditSeq?: number;
+      syncViewedClear?: boolean;
+    }
   ): Promise<void> {
     if (!pr) {
+      this.invalidateViewedLoad();
       this.session.activateLocalMode(repo);
       return;
     }
@@ -243,18 +282,59 @@ export class PrLoader {
     // failed compare throws here and changes nothing: the marks wait for the next refresh instead of resetting.
     const reviewKey = prReviewKey(pr);
     const changes = await this.changesSinceReviewedHead(reviewKey, pr);
-    const headSync = await this.session.store.syncPrHead(reviewKey, pr.headSha, changes);
+    const headSync = await this.session.store.syncPrHead(reviewKey, pr.headSha, changes, pr.files);
     if (headSync.carriedOver && changes) this.session.movePostedComments(reviewKey, changes.files);
     this.session.activatePr(repo, pr);
     await this.session.prCache.set(branchKeyOf(repo.repoRoot, repo.branch), pr);
     if (!options?.skipComments) {
       void this.loadCommentsFor(pr, { force: options?.forceComments, prefetched: commentsPromise });
     }
+    if (viewedFilesPromise) {
+      void this.applyViewedFilesFor(pr, {
+        prefetched: viewedFilesPromise,
+        editSeq: options?.viewedEditSeq ?? this.session.currentEditSeq(),
+        clearMissingFullyReviewed: Boolean(options?.syncViewedClear),
+        preservedExactPaths: headSync.preservedExactPaths,
+      });
+    }
     this.announceHeadSync(pr, headSync);
     this.announceTruncatedFileList(pr, reviewKey);
     this.announceOfflineDrafts(repo.branch);
   }
 
+  private applyViewedFilesFor(
+    pr: PrContext,
+    options: {
+      prefetched: Promise<ViewedFilesSnapshot>;
+      editSeq: number;
+      clearMissingFullyReviewed: boolean;
+      preservedExactPaths?: ReadonlySet<string>;
+    }
+  ): Promise<void> {
+    const reviewKey = prReviewKey(pr);
+    const seq = ++this.viewedLoadSeq;
+    return options.prefetched
+      .then(async (snapshot) => {
+        if (seq !== this.viewedLoadSeq) return;
+        if (!this.session.pr || prReviewKey(this.session.pr) !== reviewKey) return;
+        if (!snapshot.headSha || snapshot.headSha !== pr.headSha) return;
+        const skipPaths = this.session.filesEditedSince(reviewKey, options.editSeq);
+        this.session.mergeLastKnownViewedPaths(reviewKey, snapshot, skipPaths);
+        const { added, cleared } = await this.session.store.syncGitHubViewedFiles(reviewKey, snapshot, pr.files, {
+          clearMissingFullyReviewed: options.clearMissingFullyReviewed && snapshot.complete,
+          preservedExactPaths: options.preservedExactPaths,
+          skipPaths,
+        });
+        if (seq !== this.viewedLoadSeq) return;
+        if (added.length > 0 || cleared.length > 0) {
+          this.ui.refreshMarksAndTree();
+        }
+      })
+      .catch((error) => {
+        console.warn(`PR Review: could not load viewed state for PR #${pr.pullNumber}: ${errorMessage(error)}`);
+      });
+  }
+
   private loadCommentsFor(
     pr: PrContext,
     options?: { force?: boolean; prefetched?: Promise<PrCommentsSnapshot> }
@@ -295,13 +375,20 @@ export class PrLoader {
     return files && { fromSha: reviewedSha, files };
   }
 
-  private announceHeadSync(pr: PrContext, { headChanged, carriedOver }: HeadSync): void {
+  private announceHeadSync(pr: PrContext, { headChanged, carriedOver, preservedCount }: HeadSync): void {
     if (!headChanged) return;
-    vscode.window.showInformationMessage(
-      carriedOver
-        ? `PR #${pr.pullNumber} has new commits — review marks and pending comments moved with unchanged code; changed lines need review again.`
-        : `PR #${pr.pullNumber} history was rewritten (or its new commits could not be compared) — reviewed markers were reset; pending comments were preserved.`
-    );
+    if (carriedOver) {
+      vscode.window.showInformationMessage(
+        `PR #${pr.pullNumber} has new commits — review marks and pending comments moved with unchanged code; changed lines need review again.`
+      );
+      return;
+    }
+    const preserved = preservedCount ?? 0;
+    const message =
+      preserved > 0
+        ? `PR #${pr.pullNumber} history was rewritten — kept marks for ${preserved} unchanged file(s); changed files were reset and pending comments were preserved.`
+        : `PR #${pr.pullNumber} history was rewritten (or its new commits could not be compared) — reviewed markers were reset; pending comments were preserved.`;
+    vscode.window.showInformationMessage(message);
   }
 
   private announceTruncatedFileList(pr: PrContext, reviewKey: string): void {
diff --git a/src/vscode/prSession.ts b/src/vscode/prSession.ts
index 5419f05..ee78f2e 100644
--- a/src/vscode/prSession.ts
+++ b/src/vscode/prSession.ts
@@ -2,7 +2,7 @@ import * as path from 'node:path';
 import * as vscode from 'vscode';
 import { checkoutPrBranch, getRepoContext, type RepoContext } from '../core/gitCli';
 import { GitHubClient, matchOpenPr } from '../core/githubClient';
-import type { PrCommentsSnapshot, PrContext, PrSummary } from '../core/types';
+import type { PrCommentsSnapshot, PrContext, PrSummary, ViewedFilesSnapshot } from '../core/types';
 import { errorMessage } from '../core/errors';
 
 const FETCH_AND_CHECKOUT = 'Fetch & Checkout PR';
@@ -24,6 +24,8 @@ export interface PrSessionResult {
   pr?: PrContext;
   /** Prefetched in parallel with the PR file list so comments do not wait for pagination. */
   commentsPromise?: Promise<PrCommentsSnapshot>;
+  /** Prefetched in parallel with the PR file list to sync GitHub viewerViewedState. */
+  viewedFilesPromise?: Promise<ViewedFilesSnapshot>;
   /** GitHub was unreachable, or a quiet lookup could not decide: a missing `pr` does not mean the PR is gone. */
   lookupFailed?: boolean;
 }
@@ -64,10 +66,12 @@ async function resolveRepoOrShowError(knownRepo?: RepoContext): Promise<RepoCont
 
 async function loadSession(client: GitHubClient, repo: RepoContext, summary: PrSummary): Promise<PrSessionResult> {
   const commentsPromise = client.fetchPrComments(repo.owner, repo.repo, summary.pullNumber);
-  // Prevent an unhandled rejection if loadPrContext throws or the caller discards this prefetch.
+  const viewedFilesPromise = client.fetchViewedFilePaths(repo.owner, repo.repo, summary.pullNumber);
+  // Prevent unhandled rejections if loadPrContext throws or the caller discards either prefetch.
   commentsPromise.catch(() => undefined);
+  viewedFilesPromise.catch(() => undefined);
   const pr = await client.loadPrContext(repo.owner, repo.repo, summary);
-  return { repo, pr, commentsPromise };
+  return { repo, pr, commentsPromise, viewedFilesPromise };
 }
 
 export async function detectPrSession(
diff --git a/src/vscode/reviewMarking.ts b/src/vscode/reviewMarking.ts
index 44a97bd..2982a3e 100644
--- a/src/vscode/reviewMarking.ts
+++ b/src/vscode/reviewMarking.ts
@@ -1,8 +1,9 @@
 import * as vscode from 'vscode';
 import { errorMessage } from '../core/errors';
 import { normalizeSelectionToOneBased } from '../core/rangeMath';
+import { hasAnyMarksForFile } from '../core/reviewStore';
 import { createSerialQueue } from '../core/serialQueue';
-import type { LineRange, PrReviewState } from '../core/types';
+import type { LineRange, PrFileDiff, PrReviewState } from '../core/types';
 import type { PrLoader } from './prLoader';
 import type { ReviewProgress } from './reviewProgress';
 import type { ReviewSession, ReviewUi } from './reviewSession';
@@ -14,6 +15,7 @@ interface FileToggle {
   filePath: string;
   ranges: readonly LineRange[] | undefined;
   isReviewed: boolean;
+  file?: PrFileDiff;
 }
 
 export class ReviewMarking {
@@ -42,7 +44,9 @@ export class ReviewMarking {
       return;
     }
     const reviewKey = this.session.reviewKey();
-    await this.applyChange([filePath], () => this.session.store.toggleFileRange(reviewKey, filePath, prLines));
+    this.session.recordFileEdit(filePath);
+    const prFile = this.session.pr?.files.get(filePath);
+    await this.applyChange([filePath], () => this.session.store.toggleFileRange(reviewKey, filePath, prLines, prFile));
   }
 
   async toggleFiles(clicked?: ReviewTarget, selected?: readonly ReviewTarget[]): Promise<void> {
@@ -66,12 +70,19 @@ export class ReviewMarking {
     const filePaths = [...new Set(targets.flatMap((target) => this.filePathsOf(target)))];
     if (filePaths.length === 0) return;
     const reviewKey = this.session.reviewKey();
+    this.session.recordFilesEdited(filePaths);
     const state = this.session.store.getStateView(reviewKey);
     const toggles = filePaths.map((filePath) => this.toggleOf(filePath, state));
     const markAsReviewed = forcedReviewed ?? !toggles.every((toggle) => toggle.isReviewed);
+    const knownViewed = this.session.getLastKnownViewedPaths(reviewKey);
     const reviewedBefore = new Set(
       toggles
-        .filter((toggle) => toggle.isReviewed && Boolean(this.session.pr?.files.has(toggle.filePath)))
+        .filter((toggle) => {
+          if (!this.session.pr?.files.has(toggle.filePath)) return false;
+          if (toggle.isReviewed) return true;
+          if (forcedReviewed !== false) return false;
+          return hasAnyMarksForFile(state, toggle.filePath) || Boolean(knownViewed?.has(toggle.filePath));
+        })
         .map((toggle) => toggle.filePath)
     );
     await this.applyChange(filePaths, () => this.session.store.setFilesReviewed(reviewKey, markAsReviewed, toggles), {
@@ -87,21 +98,30 @@ export class ReviewMarking {
     );
     if (confirm !== 'Reset') return;
     const reviewKey = this.session.reviewKey();
-    const prFiles = this.session.pr?.nodeId ? [...this.session.pr.files.keys()] : [];
-    const previouslyReviewed = prFiles.filter((filePath) => this.progress.isFullyReviewedPrFile(filePath));
+    const pr = this.session.pr;
+    const allPrFiles = pr ? [...pr.files.keys()] : [];
+    const prFilesWithNodeId = pr?.nodeId ? allPrFiles : [];
+    const knownViewed = this.session.getLastKnownViewedPaths(reviewKey);
+    const previouslyReviewed = prFilesWithNodeId.filter(
+      (filePath) => this.progress.isFullyReviewedPrFile(filePath) || Boolean(knownViewed?.has(filePath))
+    );
+    this.loader.invalidateViewedLoad();
+    this.session.recordFilesEdited(allPrFiles, reviewKey);
     await this.session.store.resetReviewedState(reviewKey);
+    this.session.clearLastKnownViewedPaths(reviewKey);
     this.ui.refreshMarksAndTree();
     await this.setViewedOnGitHub(previouslyReviewed, false);
   }
 
   private toggleOf(filePath: string, state: Readonly<PrReviewState>): FileToggle {
-    const hasNoChangedLines = this.session.pr?.files.get(filePath)?.changedLines.size === 0;
+    const file = this.session.pr?.files.get(filePath);
+    const hasNoChangedLines = file?.changedLines.size === 0;
     const summary = hasNoChangedLines ? undefined : this.progress.summaryFor(filePath);
     // Files with no lines to mark are reviewed as a whole.
     if (!summary || summary.totalLines === 0) {
-      return { filePath, ranges: undefined, isReviewed: Boolean(state.wholeFileReviewed[filePath]) };
+      return { filePath, ranges: undefined, isReviewed: Boolean(state.wholeFileReviewed[filePath]), file };
     }
-    return { filePath, ranges: summary.unreviewedRanges, isReviewed: summary.status === 'reviewed' };
+    return { filePath, ranges: summary.unreviewedRanges, isReviewed: summary.status === 'reviewed', file };
   }
 
   private filePathsOf(target: ReviewTarget | undefined): string[] {
@@ -138,6 +158,9 @@ export class ReviewMarking {
     const reviewedNow = this.reviewedPrFilesIn(filePaths);
     const newlyReviewed = filePaths.filter((filePath) => reviewedNow.has(filePath) && !reviewedBefore.has(filePath));
     const noLongerReviewed = filePaths.filter((filePath) => !reviewedNow.has(filePath) && reviewedBefore.has(filePath));
+    if (noLongerReviewed.length > 0) {
+      this.session.removeLastKnownViewedPaths(this.session.reviewKey(), noLongerReviewed);
+    }
     await Promise.all([this.setViewedOnGitHub(newlyReviewed, true), this.setViewedOnGitHub(noLongerReviewed, false)]);
   }
 
diff --git a/src/vscode/reviewSession.ts b/src/vscode/reviewSession.ts
index 526ea66..8df3759 100644
--- a/src/vscode/reviewSession.ts
+++ b/src/vscode/reviewSession.ts
@@ -35,6 +35,12 @@ export class ReviewSession {
   private fetchedUrls: Set<string> = new Set();
   // Comments posted this session before the next GitHub comments refresh catches up.
   private readonly postedThisSession = new Map<string, PendingComment[]>();
+  // Last-known GitHub viewerViewedState === 'VIEWED' paths for active PR (used by Reset & markFileUnreviewed).
+  private readonly lastKnownViewedPaths = new Map<string, Set<string>>();
+  // Monotonic edit sequence per reviewKey/file so stale inbound viewed snapshots never overwrite newer local toggles.
+  private editSeq = 0;
+  private readonly lastEditedSeqByKey = new Map<string, Map<string, number>>();
+  private onPrCleared: (() => void) | undefined;
   private _pr: PrContext | undefined;
   private _lookedUpBranchKey: string | undefined;
 
@@ -75,14 +81,18 @@ export class ReviewSession {
     this._lookedUpBranchKey = branchKey;
   }
 
+  setOnPrCleared(listener: () => void): void {
+    this.onPrCleared = listener;
+  }
+
   activateCachedPr(branchKey: string, pr: PrContext): void {
-    this.dropCommentsIfDifferentPr(pr);
+    this.dropIfDifferentPr(pr);
     this._pr = pr;
     this._lookedUpBranchKey = branchKey;
   }
 
   activatePr(repo: RepoContext, pr: PrContext): void {
-    this.dropCommentsIfDifferentPr(pr);
+    this.dropIfDifferentPr(pr);
     this.repo.setActive(repo.repoRoot, repo.branch, repo);
     this._pr = pr;
     this._lookedUpBranchKey = branchKeyOf(repo.repoRoot, repo.branch);
@@ -91,13 +101,13 @@ export class ReviewSession {
   activateLocalMode(repo: RepoContext): void {
     this.repo.setActive(repo.repoRoot, repo.branch, repo);
     this._pr = undefined;
-    this.clearPrComments();
+    this.clearActivePrData();
     this._lookedUpBranchKey = branchKeyOf(repo.repoRoot, repo.branch);
   }
 
   clearPr({ keepLookup = false } = {}): void {
     this._pr = undefined;
-    this.clearPrComments();
+    this.clearActivePrData();
     if (!keepLookup) this._lookedUpBranchKey = undefined;
   }
 
@@ -119,8 +129,91 @@ export class ReviewSession {
     this.fetchedUrls.clear();
   }
 
-  private dropCommentsIfDifferentPr(pr: PrContext): void {
-    if (this.prCommentsKey !== prReviewKey(pr)) this.clearPrComments();
+  private clearActivePrData(): void {
+    this.clearPrComments();
+    this.lastKnownViewedPaths.clear();
+    this.lastEditedSeqByKey.clear();
+    this.onPrCleared?.();
+  }
+
+  private dropIfDifferentPr(pr: PrContext): void {
+    const nextKey = prReviewKey(pr);
+    const activeKey = this._pr ? prReviewKey(this._pr) : undefined;
+    if (this.prCommentsKey && this.prCommentsKey !== nextKey) this.clearPrComments();
+    if (activeKey && activeKey !== nextKey) this.clearActivePrData();
+  }
+
+  getLastKnownViewedPaths(reviewKey: string): ReadonlySet<string> | undefined {
+    return this.lastKnownViewedPaths.get(reviewKey);
+  }
+
+  setLastKnownViewedPaths(reviewKey: string, viewedPaths: ReadonlySet<string>): void {
+    if (!this._pr || prReviewKey(this._pr) !== reviewKey) return;
+    this.lastKnownViewedPaths.set(reviewKey, new Set(viewedPaths));
+  }
+
+  mergeLastKnownViewedPaths(
+    reviewKey: string,
+    snapshot: { viewedPaths: ReadonlySet<string>; complete: boolean },
+    skipPaths: ReadonlySet<string>
+  ): void {
+    if (!this._pr || prReviewKey(this._pr) !== reviewKey) return;
+    const previous = this.lastKnownViewedPaths.get(reviewKey);
+    if (snapshot.complete) {
+      const next = new Set<string>();
+      for (const filePath of snapshot.viewedPaths) {
+        if (!skipPaths.has(filePath)) next.add(filePath);
+      }
+      if (previous) {
+        for (const filePath of previous) {
+          if (skipPaths.has(filePath)) next.add(filePath);
+        }
+      }
+      this.lastKnownViewedPaths.set(reviewKey, next);
+      return;
+    }
+    const merged = new Set(previous);
+    for (const filePath of snapshot.viewedPaths) {
+      if (!skipPaths.has(filePath)) merged.add(filePath);
+    }
+    this.lastKnownViewedPaths.set(reviewKey, merged);
+  }
+
+  removeLastKnownViewedPaths(reviewKey: string, filePaths: Iterable<string>): void {
+    const known = this.lastKnownViewedPaths.get(reviewKey);
+    if (!known) return;
+    for (const filePath of filePaths) known.delete(filePath);
+  }
+
+  clearLastKnownViewedPaths(reviewKey: string): void {
+    this.lastKnownViewedPaths.delete(reviewKey);
+  }
+
+  currentEditSeq(): number {
+    return this.editSeq;
+  }
+
+  recordFileEdit(filePath: string, reviewKey = this.reviewKey()): void {
+    let map = this.lastEditedSeqByKey.get(reviewKey);
+    if (!map) {
+      map = new Map();
+      this.lastEditedSeqByKey.set(reviewKey, map);
+    }
+    map.set(filePath, ++this.editSeq);
+  }
+
+  recordFilesEdited(filePaths: Iterable<string>, reviewKey = this.reviewKey()): void {
+    for (const filePath of filePaths) this.recordFileEdit(filePath, reviewKey);
+  }
+
+  filesEditedSince(reviewKey: string, seq: number): Set<string> {
+    const edited = new Set<string>();
+    const map = this.lastEditedSeqByKey.get(reviewKey);
+    if (!map) return edited;
+    for (const [filePath, fileSeq] of map) {
+      if (fileSeq > seq) edited.add(filePath);
+    }
+    return edited;
   }
 
   reviewKey(): string {
diff --git a/tests/e2e-force-push-and-viewed-sync.test.ts b/tests/e2e-force-push-and-viewed-sync.test.ts
index ce47c7c..1c5457c 100644
--- a/tests/e2e-force-push-and-viewed-sync.test.ts
+++ b/tests/e2e-force-push-and-viewed-sync.test.ts
@@ -72,22 +72,26 @@ describe('Feature acceptance: preserve review marks across force-pushes and sync
       graphql,
       getPrFiles: () => currentFiles,
       viewedFilesData: (sha: string) => viewedResponse(sha, viewedEntries),
+      initialWorkspaceState: {
+        'prReview.state.v1': {
+          'acme/widget#42': {
+            headSha,
+            reviewedByFile: {
+              [FILE_B]: [{ startLine: 2, endLine: 3 }],
+            },
+            wholeFileReviewed: {},
+            pendingComments: [{ id: 'c1', filePath: FILE_A, line: 2, body: 'keep me across force-push' }],
+          },
+        },
+      },
     };
     const { vscodeMock, state, workspaceStore } = await openPrFile(subWorkspace, headSha, opts);
     await vscodeMock.commands.executeCommand('prReview.selectPr');
+    await tick(50);
     const tree = state.treeProviders.get('prReview.reviewTree');
 
-    // Mark A fully reviewed, B partially reviewed (lines 2-3 of 2-4), and queue a pending comment on A.
+    // Mark A fully reviewed (and reflect that VIEWED state on GitHub).
     await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', await nodeFor(tree, FILE_A));
-    const currentState = workspaceStore.get('prReview.state.v1');
-    currentState['acme/widget#42'].reviewedByFile[FILE_B] = [{ startLine: 2, endLine: 3 }];
-    currentState['acme/widget#42'].pendingComments = [
-      { id: 'c1', filePath: FILE_A, line: 2, body: 'keep me across force-push' },
-    ];
-    workspaceStore.set('prReview.state.v1', currentState);
-    // Refresh once on same head to ensure B's fingerprint is backfilled if needed.
-    await vscodeMock.commands.executeCommand('prReview.refreshTree');
-    await tick(50);
     graphql.length = 0;
 
     // Simulate force-push: compare returns 404, A and B unchanged, D modified but marked VIEWED on GitHub, A marked DISMISSED.
@@ -119,6 +123,8 @@ describe('Feature acceptance: preserve review marks across force-pushes and sync
     ]);
     // Inbound VIEWED sync must not echo markFileAsViewed back to GitHub.
     expect(graphql).toHaveLength(0);
+    // Head-sync notice reports how many unchanged files were kept instead of claiming all marks were reset.
+    expect(state.infoMessages.some((m: string) => m.includes('kept marks for 2 unchanged file(s)'))).toBe(true);
   });
 
   test('explicit refresh clears locally fully reviewed UNVIEWED file but keeps partial file untouched', async () => {
@@ -161,6 +167,7 @@ describe('Feature acceptance: preserve review marks across force-pushes and sync
     await tick(50);
 
     expect(await statusOf(tree, FILE_A)).toBe('unreviewed');
+    expect(pr42(workspaceStore).fileFingerprints?.[FILE_A]).toBeUndefined();
     expect(await statusOf(tree, FILE_B)).toBe('partial');
     expect(pr42(workspaceStore).reviewedByFile[FILE_B]).toEqual([{ startLine: 2, endLine: 3 }]);
     expect(graphql).toHaveLength(0);
@@ -231,11 +238,12 @@ describe('Feature acceptance: preserve review marks across force-pushes and sync
     await tick(50);
     expect(await statusOf(tree, FILE_A)).toBe('reviewed');
 
-    // Mismatched headSha
-    opts.viewedFilesData = viewedResponse('different-head-sha', [], false, null);
+    // Mismatched headSha with a VIEWED file must NOT add or clear marks.
+    opts.viewedFilesData = viewedResponse('different-head-sha', [{ path: FILE_B, viewerViewedState: 'VIEWED' }], false, null);
     await vscodeMock.commands.executeCommand('prReview.refreshTree');
     await tick(50);
     expect(await statusOf(tree, FILE_A)).toBe('reviewed');
+    expect(await statusOf(tree, FILE_B)).toBeUndefined();
   });
 
   test('unmarking a file or confirming reset while viewed fetch is in flight prevents stale VIEWED from re-marking it', async () => {
@@ -272,4 +280,174 @@ describe('Feature acceptance: preserve review marks across force-pushes and sync
     await tick(60);
     expect(await statusOf(tree, FILE_A)).toBe('unreviewed');
   });
+
+  test('resetPrState unmarks locally reviewed and last-known VIEWED files once and invalidates in-flight viewed snapshots', async () => {
+    const { subWorkspace, headSha } = createTrackedTempRepo();
+    let releaseViewed!: () => void;
+    const viewedFilesGate = new Promise<void>((resolve) => {
+      releaseViewed = resolve;
+    });
+    const graphql: any[] = [];
+    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, {
+      graphql,
+      prFiles: [
+        { filename: FILE_A, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-a' },
+        { filename: FILE_B, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-b' },
+      ],
+      viewedFilesData: () =>
+        viewedResponse(headSha, [
+          { path: FILE_A, viewerViewedState: 'VIEWED' },
+          { path: FILE_B, viewerViewedState: 'VIEWED' },
+        ]),
+      initialWorkspaceState: {
+        'prReview.state.v1': {
+          'acme/widget#42': {
+            headSha,
+            reviewedByFile: { [FILE_A]: [{ startLine: 2, endLine: 4 }] },
+            wholeFileReviewed: {},
+            pendingComments: [],
+          },
+        },
+      },
+    });
+    await vscodeMock.commands.executeCommand('prReview.selectPr');
+    await tick(50);
+
+    // Confirm Reset: both A (locally reviewed) and B (last-known VIEWED) are unmarked on GitHub once.
+    state.nextWarningButton = 'Reset';
+    await vscodeMock.commands.executeCommand('prReview.resetPrState');
+    expect(graphql).toHaveLength(1);
+    expect(graphql[0].query).toContain('unmarkFileAsViewed');
+    expect(viewedPaths(graphql[0]).sort()).toEqual([FILE_A, FILE_B]);
+
+    // A second Reset does not re-send the already-cleared lastKnownViewedPaths.
+    graphql.length = 0;
+    state.nextWarningButton = 'Reset';
+    await vscodeMock.commands.executeCommand('prReview.resetPrState');
+    expect(graphql).toHaveLength(0);
+
+    // Verify reset invalidates an in-flight viewedFilesPromise so it cannot re-mark A.
+    const gated = createTrackedTempRepo();
+    const gatedGraphql: any[] = [];
+    const second = await openPrFile(gated.subWorkspace, gated.headSha, {
+      graphql: gatedGraphql,
+      viewedFilesGate,
+      prFiles: [{ filename: FILE_A, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-a' }],
+      viewedFilesData: viewedResponse(gated.headSha, [{ path: FILE_A, viewerViewedState: 'VIEWED' }]),
+      initialWorkspaceState: {
+        'prReview.state.v1': {
+          'acme/widget#42': {
+            headSha: gated.headSha,
+            reviewedByFile: { [FILE_A]: [{ startLine: 2, endLine: 4 }] },
+            wholeFileReviewed: {},
+            pendingComments: [],
+          },
+        },
+      },
+    });
+    await second.vscodeMock.commands.executeCommand('prReview.selectPr');
+    second.state.nextWarningButton = 'Reset';
+    await second.vscodeMock.commands.executeCommand('prReview.resetPrState');
+    releaseViewed();
+    await tick(60);
+    expect(await statusOf(second.state.treeProviders.get('prReview.reviewTree'), FILE_A)).toBe('unreviewed');
+  });
+
+  test('explicit refresh clears unpreserved DISMISSED file, upgrades partial and zero-line VIEWED files, and skips clearing locally marked file during refresh', async () => {
+    const { subWorkspace, headSha } = createTrackedTempRepo();
+    const ZERO_FILE = 'packages/app/src/renamed.ts';
+    let releaseViewed!: () => void;
+    let viewedFilesGate: Promise<void> | undefined;
+    let viewedEntries: Array<{ path: string; viewerViewedState: 'VIEWED' | 'UNVIEWED' | 'DISMISSED' }> = [
+      { path: FILE_A, viewerViewedState: 'DISMISSED' },
+      { path: FILE_B, viewerViewedState: 'VIEWED' },
+      { path: ZERO_FILE, viewerViewedState: 'VIEWED' },
+      { path: FILE_C, viewerViewedState: 'UNVIEWED' },
+    ];
+    const opts: any = {
+      get viewedFilesGate() {
+        return viewedFilesGate;
+      },
+      prFiles: [
+        { filename: FILE_A, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-a' },
+        { filename: FILE_B, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-b' },
+        { filename: FILE_C, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-c' },
+        { filename: ZERO_FILE, status: 'renamed', previous_filename: 'old.ts', sha: 'blob-z' },
+      ],
+      viewedFilesData: () => viewedResponse(headSha, viewedEntries),
+      initialWorkspaceState: {
+        'prReview.state.v1': {
+          'acme/widget#42': {
+            headSha,
+            reviewedByFile: {
+              [FILE_A]: [{ startLine: 2, endLine: 4 }],
+              [FILE_B]: [{ startLine: 2, endLine: 3 }],
+            },
+            wholeFileReviewed: {},
+            pendingComments: [],
+          },
+        },
+      },
+    };
+    const { vscodeMock, state, workspaceStore } = await openPrFile(subWorkspace, headSha, opts);
+    await vscodeMock.commands.executeCommand('prReview.selectPr');
+    await tick(50);
+    const tree = state.treeProviders.get('prReview.reviewTree');
+
+    // Inbound VIEWED upgrades partial B to full changedLines and marks zero-line file wholeFileReviewed.
+    expect(await statusOf(tree, FILE_B)).toBe('reviewed');
+    expect(pr42(workspaceStore).reviewedByFile[FILE_B]).toEqual([{ startLine: 2, endLine: 4 }]);
+    expect(await statusOf(tree, ZERO_FILE)).toBe('reviewed');
+    expect(pr42(workspaceStore).wholeFileReviewed[ZERO_FILE]).toBe(true);
+    expect(pr42(workspaceStore).reviewedByFile[ZERO_FILE]).toBeUndefined();
+    // Initial selectPr is additive: A (DISMISSED) stays reviewed.
+    expect(await statusOf(tree, FILE_A)).toBe('reviewed');
+
+    // Explicit refresh clears unpreserved DISMISSED A.
+    await vscodeMock.commands.executeCommand('prReview.refreshTree');
+    await tick(50);
+    expect(await statusOf(tree, FILE_A)).toBe('unreviewed');
+
+    // Start a gated explicit refresh returning C = UNVIEWED while user marks C reviewed locally.
+    viewedFilesGate = new Promise<void>((resolve) => {
+      releaseViewed = resolve;
+    });
+    const refreshPromise = vscodeMock.commands.executeCommand('prReview.refreshTree');
+    await tick(20);
+    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', await nodeFor(tree, FILE_C));
+    expect(await statusOf(tree, FILE_C)).toBe('reviewed');
+    releaseViewed();
+    await refreshPromise;
+    await tick(50);
+    expect(await statusOf(tree, FILE_C)).toBe('reviewed');
+  });
+
+  test('markFileUnreviewed sends unmarkFileAsViewed only for unreviewed files present in lastKnownViewedPaths', async () => {
+    const { subWorkspace, headSha } = createTrackedTempRepo();
+    const graphql: any[] = [];
+    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, {
+      graphql,
+      prFiles: [
+        { filename: FILE_A, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-a' },
+        { filename: FILE_B, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-b' },
+      ],
+      viewedFilesData: viewedResponse(headSha, [
+        { path: FILE_A, viewerViewedState: 'VIEWED' },
+        { path: FILE_B, viewerViewedState: 'UNVIEWED' },
+      ]),
+    });
+    await vscodeMock.commands.executeCommand('prReview.selectPr');
+    await tick(50);
+    const tree = state.treeProviders.get('prReview.reviewTree');
+
+    // B is unreviewed and NOT in lastKnownViewedPaths -> no mutation sent.
+    await vscodeMock.commands.executeCommand('prReview.markFileUnreviewed', await nodeFor(tree, FILE_B));
+    expect(graphql).toHaveLength(0);
+
+    // A is in lastKnownViewedPaths -> unmarkFileAsViewed sent.
+    await vscodeMock.commands.executeCommand('prReview.markFileUnreviewed', await nodeFor(tree, FILE_A));
+    expect(graphql).toHaveLength(1);
+    expect(graphql[0].query).toContain('unmarkFileAsViewed');
+    expect(viewedPaths(graphql[0])).toEqual([FILE_A]);
+  });
 });
diff --git a/tests/e2e-repos-auth-and-branches.test.ts b/tests/e2e-repos-auth-and-branches.test.ts
index e9ad116..5ddb29a 100644
--- a/tests/e2e-repos-auth-and-branches.test.ts
+++ b/tests/e2e-repos-auth-and-branches.test.ts
@@ -399,8 +399,10 @@ describe('E2E: repo tracking, branch changes, auth, and PR selection', () => {
       filesStartedResolve = resolve;
     });
     let filesFinished = false;
-    let graphqlRequests = 0;
+    let commentsRequests = 0;
+    let viewedRequests = 0;
     let commentsStartedBeforeFilesFinished = false;
+    let viewedStartedBeforeFilesFinished = false;
 
     globalThis.fetch = (async (input: any, init?: any) => {
       const url = typeof input === 'string' ? input : input.url;
@@ -412,8 +414,14 @@ describe('E2E: repo tracking, branch changes, auth, and PR selection', () => {
         return response;
       }
       if (url.endsWith('/graphql')) {
-        graphqlRequests++;
-        if (!filesFinished) commentsStartedBeforeFilesFinished = true;
+        const body = init?.body ? JSON.parse(init.body) : {};
+        if (typeof body.query === 'string' && body.query.includes('viewerViewedState')) {
+          viewedRequests++;
+          if (!filesFinished) viewedStartedBeforeFilesFinished = true;
+        } else {
+          commentsRequests++;
+          if (!filesFinished) commentsStartedBeforeFilesFinished = true;
+        }
       }
       return baseFetch(input, init);
     }) as typeof fetch;
@@ -428,14 +436,17 @@ describe('E2E: repo tracking, branch changes, auth, and PR selection', () => {
     await filesStarted;
     await tick();
     expect(commentsStartedBeforeFilesFinished).toBe(true);
-    expect(graphqlRequests).toBe(1);
+    expect(viewedStartedBeforeFilesFinished).toBe(true);
+    expect(commentsRequests).toBe(1);
+    expect(viewedRequests).toBe(1);
 
     releaseFiles();
     await refreshPromise;
     await tick();
 
-    // Still only one GraphQL request: adopt() reused the prefetched promise.
-    expect(graphqlRequests).toBe(1);
+    // Still only one comments and one viewed GraphQL request: adopt() reused both prefetched promises.
+    expect(commentsRequests).toBe(1);
+    expect(viewedRequests).toBe(1);
     const branchReads = gitSpawns.filter((args) => args.join(' ') === 'rev-parse --abbrev-ref HEAD').length;
     expect(branchReads).toBe(1);
     await state.treeProviders.get('prReview.reviewTree').getChildren();
diff --git a/tests/e2e-treeview-and-settings.test.ts b/tests/e2e-treeview-and-settings.test.ts
index c66f1e6..4d42ab8 100644
--- a/tests/e2e-treeview-and-settings.test.ts
+++ b/tests/e2e-treeview-and-settings.test.ts
@@ -132,11 +132,13 @@ describe('E2E: TreeView grouping, batch toggles, and settings', () => {
     const partialNode = await nodeFor(prFile);
     expect(partialNode.contextValue).toBe('reviewFilePartial');
 
-    // Mark File as Not Reviewed clears the partial marks without sending an unmark mutation to GitHub.
+    // Mark File as Not Reviewed clears the partial marks and sends unmarkFileAsViewed so GitHub matches.
     await vscodeMock.commands.executeCommand('prReview.markFileUnreviewed', partialNode);
     expect((await nodeFor(prFile)).contextValue).toBe('reviewFileUnreviewed');
     expect(workspaceStore.get('prReview.state.v1')['acme/widget#42'].reviewedByFile[prFile]).toBeUndefined();
-    expect(graphql).toHaveLength(0);
+    expect(graphql).toHaveLength(1);
+    expect(graphql[0].query).toContain('unmarkFileAsViewed');
+    expect(viewedPaths(graphql[0])).toEqual([prFile]);
 
     // Move back to partial, then Mark File as Reviewed completes it and marks Viewed on GitHub.
     await vscodeMock.commands.executeCommand('prReview.markReviewed');
@@ -148,8 +150,9 @@ describe('E2E: TreeView grouping, batch toggles, and settings', () => {
     expect(workspaceStore.get('prReview.state.v1')['acme/widget#42'].reviewedByFile[prFile]).toEqual([
       { startLine: 3, endLine: 5 },
     ]);
-    expect(graphql).toHaveLength(1);
-    expect(viewedPaths(graphql[0])).toEqual([prFile]);
+    expect(graphql).toHaveLength(2);
+    expect(graphql[1].query).toContain('markFileAsViewed');
+    expect(viewedPaths(graphql[1])).toEqual([prFile]);
   });
 
   test('sidebar title button opens the loaded PR in the system browser', async () => {
diff --git a/tests/pr-cache.test.ts b/tests/pr-cache.test.ts
index dc919fe..7086ca7 100644
--- a/tests/pr-cache.test.ts
+++ b/tests/pr-cache.test.ts
@@ -1,4 +1,5 @@
 import { describe, expect, test } from 'bun:test';
+import { classifyPrFile } from '../src/core/diff';
 import { PrCache } from '../src/core/prCache';
 import type { PrContext } from '../src/core/types';
 import { createMemoryMemento } from './helpers/vscodeMock';
@@ -70,4 +71,95 @@ describe('PrCache', () => {
     await new PrCache(storage).removeLegacyVersions();
     expect(storage.data.has('prReview.prCache.v1')).toBe(false);
   });
+
+  test('R1: classifyPrFile captures blobSha and deterministic patchHash, and PrCache round-trips them cleanly', async () => {
+    const patched = classifyPrFile({
+      filename: 'src/a.ts',
+      status: 'modified',
+      sha: 'abc123blob',
+      patch: '@@ -1,1 +1,2 @@\n line\n+added',
+    });
+    const patchedSame = classifyPrFile({
+      filename: 'src/a.ts',
+      status: 'modified',
+      sha: 'abc123blob',
+      patch: '@@ -1,1 +1,2 @@\n line\n+added',
+    });
+    const patchedChanged = classifyPrFile({
+      filename: 'src/a.ts',
+      status: 'modified',
+      sha: 'def456blob',
+      patch: '@@ -1,1 +1,2 @@\n line\n+different',
+    });
+    const emptyPatch = classifyPrFile({
+      filename: 'src/empty.ts',
+      status: 'modified',
+      sha: 'emptyblob',
+      patch: '',
+    });
+    const patchless = classifyPrFile({
+      filename: 'src/renamed.ts',
+      previous_filename: 'src/old.ts',
+      status: 'renamed',
+      sha: 'sameblob',
+      additions: 0,
+      deletions: 0,
+      changes: 0,
+    });
+    const patchlessChanged = classifyPrFile({
+      filename: 'src/renamed.ts',
+      previous_filename: 'src/other.ts',
+      status: 'renamed',
+      sha: 'sameblob',
+      additions: 0,
+      deletions: 0,
+      changes: 0,
+    });
+
+    expect(patched.blobSha).toBe('abc123blob');
+    expect(typeof patched.patchHash).toBe('string');
+    expect(patched.patchHash!.length).toBeGreaterThan(0);
+    expect(patched.patchHash).toBe(patchedSame.patchHash);
+    expect(patched.patchHash).not.toBe(patchedChanged.patchHash);
+    expect(emptyPatch.blobSha).toBe('emptyblob');
+    expect(emptyPatch.patchHash).toBeTruthy();
+    expect(emptyPatch.patchHash).not.toBe(patchless.patchHash);
+    expect(patchless.blobSha).toBe('sameblob');
+    expect(patchless.patchHash).toBeTruthy();
+    expect(patchless.patchHash).not.toBe(patchlessChanged.patchHash);
+
+    const storage = mementoWithAsyncWrites();
+    const cache = new PrCache(storage);
+    const context = pr(7);
+    context.files.set('src/a.ts', patched);
+    await cache.set('r:fp', context);
+    const loaded = cache.get('r:fp');
+    expect(loaded?.files.get('src/a.ts')?.blobSha).toBe('abc123blob');
+    expect(loaded?.files.get('src/a.ts')?.patchHash).toBe(patched.patchHash);
+    // Pre-seeded legacy cache entry lacking blobSha/patchHash loads without error.
+    storage.data.set('prReview.prCache.v2', {
+      'r:legacy': {
+        owner: 'acme',
+        repo: 'widget',
+        pullNumber: 9,
+        title: 'Legacy PR',
+        headRef: 'old',
+        headSha: 'oldsha',
+        baseRef: 'main',
+        files: [
+          {
+            filePath: 'legacy.ts',
+            status: 'modified',
+            classification: 'diff',
+            changedLines: [1],
+            commentableLines: [1],
+          },
+        ],
+      },
+    });
+    const legacyFile = cache.get('r:legacy')?.files.get('legacy.ts');
+    expect(legacyFile?.changedLines).toEqual(new Set([1]));
+    expect(legacyFile?.blobSha).toBeUndefined();
+    expect(legacyFile?.patchHash).toBeUndefined();
+  });
 });
diff --git a/tests/r2-github-and-auth.test.ts b/tests/r2-github-and-auth.test.ts
index eca140a..0cd6aea 100644
--- a/tests/r2-github-and-auth.test.ts
+++ b/tests/r2-github-and-auth.test.ts
@@ -583,4 +583,147 @@ describe('R2: git remote/root, diff parsing, PR matching, and token resolution',
     );
     expect(await readFileAtGitRef('/repo', ['missing'], 'src/a.ts', runner)).toBeUndefined();
   });
+
+  test('R3: fetchViewedFilePaths paginates, separates VIEWED and DISMISSED, checks headRefOid consistency, and guards incomplete responses', async () => {
+    const page = (
+      headRefOid: string | undefined,
+      nodes: Array<{ path: string; viewerViewedState: string }>,
+      hasNextPage: boolean,
+      endCursor: string | null
+    ) => ({
+      data: {
+        repository: {
+          pullRequest: {
+            headRefOid,
+            files: { pageInfo: { hasNextPage, endCursor }, nodes },
+          },
+        },
+      },
+    });
+
+    // Multi-page happy path
+    const client = makeClient(async (_url, init) => {
+      const body = JSON.parse(init.body);
+      if (!body.variables.after) {
+        return new Response(
+          JSON.stringify(
+            page(
+              'sha-1',
+              [
+                { path: '/src\\a.ts', viewerViewedState: 'VIEWED' },
+                { path: 'src/b.ts', viewerViewedState: 'UNVIEWED' },
+              ],
+              true,
+              'cursor-1'
+            )
+          ),
+          { status: 200 }
+        );
+      }
+      return new Response(
+        JSON.stringify(page('sha-1', [{ path: 'src/c.ts', viewerViewedState: 'DISMISSED' }], false, null)),
+        { status: 200 }
+      );
+    });
+
+    const ok = await client.fetchViewedFilePaths('acme', 'repo', 42);
+    expect(ok.headSha).toBe('sha-1');
+    expect([...ok.viewedPaths]).toEqual(['src/a.ts']);
+    expect([...ok.dismissedPaths]).toEqual(['src/c.ts']);
+    expect(ok.complete).toBe(true);
+
+    // hasNextPage: true with null endCursor => incomplete
+    const missingCursorClient = makeClient(
+      async () =>
+        new Response(
+          JSON.stringify(page('sha-1', [{ path: 'src/a.ts', viewerViewedState: 'VIEWED' }], true, null)),
+          { status: 200 }
+        )
+    );
+    const missingCursor = await missingCursorClient.fetchViewedFilePaths('acme', 'repo', 42);
+    expect(missingCursor.complete).toBe(false);
+    expect([...missingCursor.viewedPaths]).toEqual(['src/a.ts']);
+
+    // Null pullRequest => incomplete
+    const nullPrClient = makeClient(async () => new Response(JSON.stringify({ data: {} }), { status: 200 }));
+    const nullPr = await nullPrClient.fetchViewedFilePaths('acme', 'repo', 42);
+    expect(nullPr.complete).toBe(false);
+    expect(nullPr.viewedPaths.size).toBe(0);
+
+    // Explicit files: null => incomplete
+    const nullFilesClient = makeClient(
+      async () =>
+        new Response(JSON.stringify({ data: { repository: { pullRequest: { headRefOid: 'sha-1', files: null } } } }), {
+          status: 200,
+        })
+    );
+    expect((await nullFilesClient.fetchViewedFilePaths('acme', 'repo', 42)).complete).toBe(false);
+
+    // Missing pageInfo or non-array nodes => incomplete
+    const badPageInfoClient = makeClient(
+      async () =>
+        new Response(
+          JSON.stringify({
+            data: { repository: { pullRequest: { headRefOid: 'sha-1', files: { nodes: [] } } } },
+          }),
+          { status: 200 }
+        )
+    );
+    expect((await badPageInfoClient.fetchViewedFilePaths('acme', 'repo', 42)).complete).toBe(false);
+
+    // Missing headRefOid on page 0 followed by SHA on page 1 => incomplete
+    const nullHeadClient = makeClient(
+      async () =>
+        new Response(
+          JSON.stringify(page(undefined, [{ path: 'src/a.ts', viewerViewedState: 'VIEWED' }], false, null)),
+          { status: 200 }
+        )
+    );
+    expect((await nullHeadClient.fetchViewedFilePaths('acme', 'repo', 42)).complete).toBe(false);
+
+    // Stuck cursor (endCursor === previous cursor) => stops immediately as incomplete
+    let stuckCalls = 0;
+    const stuckCursorClient = makeClient(async () => {
+      stuckCalls++;
+      return new Response(
+        JSON.stringify(page('sha-1', [{ path: 'src/a.ts', viewerViewedState: 'VIEWED' }], true, 'same')),
+        { status: 200 }
+      );
+    });
+    const stuck = await stuckCursorClient.fetchViewedFilePaths('acme', 'repo', 42);
+    expect(stuck.complete).toBe(false);
+    expect(stuckCalls).toBe(2);
+
+    // headRefOid changed mid-pagination => incomplete
+    let call = 0;
+    const headChangedClient = makeClient(async () => {
+      call++;
+      return new Response(
+        JSON.stringify(
+          call === 1
+            ? page('sha-1', [{ path: 'src/a.ts', viewerViewedState: 'VIEWED' }], true, 'c1')
+            : page('sha-2', [{ path: 'src/b.ts', viewerViewedState: 'VIEWED' }], false, null)
+        ),
+        { status: 200 }
+      );
+    });
+    const headChanged = await headChangedClient.fetchViewedFilePaths('acme', 'repo', 42);
+    expect(headChanged.complete).toBe(false);
+
+    // Cap at 30 pages (3,000 files)
+    let pageCalls = 0;
+    const cappedClient = makeClient(async () => {
+      pageCalls++;
+      return new Response(
+        JSON.stringify(
+          page('sha-1', [{ path: `src/f${pageCalls}.ts`, viewerViewedState: 'VIEWED' }], true, `c${pageCalls}`)
+        ),
+        { status: 200 }
+      );
+    });
+    const capped = await cappedClient.fetchViewedFilePaths('acme', 'repo', 42);
+    expect(pageCalls).toBe(30);
+    expect(capped.complete).toBe(false);
+    expect(capped.viewedPaths.size).toBe(30);
+  });
 });
diff --git a/tests/r3-range-and-store.test.ts b/tests/r3-range-and-store.test.ts
index b895da1..b369c5b 100644
--- a/tests/r3-range-and-store.test.ts
+++ b/tests/r3-range-and-store.test.ts
@@ -324,5 +324,130 @@ describe('R3: 1-based range math, selection normalization, and PR-scoped state',
     expect(store.getReviewedRanges('old-clean', 'a.ts')).toEqual([]);
     expect(store.getReviewedRanges('new-clean', 'a.ts')).toEqual([{ startLine: 1, endLine: 1 }]);
   });
+
+  test('R2: syncPrHead preserves unchanged files on force-push, handles shifted blobs safely, backfills fingerprints, and recomputes wasFullyReviewed on fast-forward', async () => {
+    const file = (
+      filePath: string,
+      lines: number[],
+      blobSha?: string,
+      patchHash?: string,
+      status = 'modified'
+    ) => ({
+      filePath,
+      status,
+      classification: lines.length === 0 ? ('renamed' as const) : ('diff' as const),
+      changedLines: new Set(lines),
+      commentableLines: new Set(lines),
+      ...(blobSha !== undefined ? { blobSha } : {}),
+      ...(patchHash !== undefined ? { patchHash } : {}),
+    });
+
+    const store = new ReviewStore(createMemoryStorage());
+    const v1Files = new Map([
+      ['exact-partial.ts', file('exact-partial.ts', [1, 2, 3], 'blob-ep', 'p-ep')],
+      ['full-shifted.ts', file('full-shifted.ts', [1, 2], 'blob-fs', 'p-fs-1')],
+      ['full-to-zero.ts', file('full-to-zero.ts', [1, 2], 'blob-fz', 'p-fz-1')],
+      ['partial-shifted.ts', file('partial-shifted.ts', [1, 2, 3], 'blob-ps', 'p-ps-1')],
+      ['changed.ts', file('changed.ts', [1, 2], 'blob-ch-1', 'p-ch-1')],
+      ['missing-sha.ts', file('missing-sha.ts', [1, 2], undefined, 'p-ms')],
+      ['removed.ts', file('removed.ts', [1, 2], 'blob-rm', 'p-rm')],
+    ]);
+
+    await store.syncPrHead('pr', 'sha1', undefined, v1Files);
+    await store.toggleFileRange('pr', 'exact-partial.ts', { startLine: 1, endLine: 2 }, v1Files.get('exact-partial.ts'));
+    await store.setFilesReviewed('pr', true, [
+      { filePath: 'full-shifted.ts', ranges: [{ startLine: 1, endLine: 2 }], file: v1Files.get('full-shifted.ts') },
+      { filePath: 'full-to-zero.ts', ranges: [{ startLine: 1, endLine: 2 }], file: v1Files.get('full-to-zero.ts') },
+      { filePath: 'changed.ts', ranges: [{ startLine: 1, endLine: 2 }], file: v1Files.get('changed.ts') },
+      { filePath: 'missing-sha.ts', ranges: [{ startLine: 1, endLine: 2 }], file: v1Files.get('missing-sha.ts') },
+      { filePath: 'removed.ts', ranges: [{ startLine: 1, endLine: 2 }], file: v1Files.get('removed.ts') },
+    ]);
+    await store.toggleFileRange('pr', 'partial-shifted.ts', { startLine: 1, endLine: 2 }, v1Files.get('partial-shifted.ts'));
+    await store.addPendingComment('pr', { id: 'c1', filePath: 'changed.ts', line: 1, body: 'keep comment' });
+
+    const v2Files = new Map([
+      ['exact-partial.ts', file('exact-partial.ts', [1, 2, 3], 'blob-ep', 'p-ep')],
+      ['full-shifted.ts', file('full-shifted.ts', [5, 6, 7], 'blob-fs', 'p-fs-2')],
+      ['full-to-zero.ts', file('full-to-zero.ts', [], 'blob-fz', 'p-fz-2')],
+      ['partial-shifted.ts', file('partial-shifted.ts', [5, 6, 7], 'blob-ps', 'p-ps-2')],
+      ['changed.ts', file('changed.ts', [1, 2], 'blob-ch-2', 'p-ch-2')],
+      ['missing-sha.ts', file('missing-sha.ts', [1, 2], undefined, 'p-ms')],
+    ]);
+
+    const res = await store.syncPrHead('pr', 'sha2', undefined, v2Files);
+    expect(res.headChanged).toBe(true);
+    expect(res.carriedOver).toBe(false);
+    expect(res.preservedCount).toBe(3);
+    expect([...(res.preservedExactPaths ?? [])]).toEqual(['exact-partial.ts']);
+
+    const afterForce = store.getStateView('pr');
+    expect(afterForce.reviewedByFile['exact-partial.ts']).toEqual([{ startLine: 1, endLine: 2 }]);
+    expect(afterForce.reviewedByFile['full-shifted.ts']).toEqual([{ startLine: 5, endLine: 7 }]);
+    expect(afterForce.wholeFileReviewed['full-shifted.ts']).toBeUndefined();
+    expect(afterForce.wholeFileReviewed['full-to-zero.ts']).toBe(true);
+    expect(afterForce.reviewedByFile['full-to-zero.ts']).toBeUndefined();
+    expect(afterForce.reviewedByFile['partial-shifted.ts']).toBeUndefined();
+    expect(afterForce.fileFingerprints?.['partial-shifted.ts']).toBeUndefined();
+    expect(afterForce.reviewedByFile['changed.ts']).toBeUndefined();
+    expect(afterForce.reviewedByFile['missing-sha.ts']).toBeUndefined();
+    expect(afterForce.reviewedByFile['removed.ts']).toBeUndefined();
+    expect(afterForce.fileFingerprints?.['removed.ts']).toBeUndefined();
+    expect(afterForce.pendingComments).toHaveLength(1);
+
+    // Fast-forward adding a line to full-shifted.ts downgrades wasFullyReviewed to false, and renames move fingerprint keys.
+    const v3Files = new Map([
+      ['full-shifted.ts', file('full-shifted.ts', [5, 6, 7, 8], 'blob-fs-new', 'p-fs-3')],
+      ['renamed-ep.ts', file('renamed-ep.ts', [1, 2, 3], 'blob-ep', 'p-ep', 'renamed')],
+    ]);
+    await store.syncPrHead(
+      'pr',
+      'sha3',
+      {
+        fromSha: 'sha2',
+        files: [
+          { filePath: 'renamed-ep.ts', previousPath: 'exact-partial.ts', status: 'renamed' },
+        ],
+      },
+      v3Files
+    );
+    const afterFf = store.getStateView('pr');
+    expect(afterFf.fileFingerprints?.['full-shifted.ts']?.wasFullyReviewed).toBe(false);
+    expect(afterFf.fileFingerprints?.['exact-partial.ts']).toBeUndefined();
+    expect(afterFf.fileFingerprints?.['renamed-ep.ts']?.blobSha).toBe('blob-ep');
+
+    // Removing the unreviewed line on fast-forward upgrades wasFullyReviewed from false -> true.
+    const v4Files = new Map([
+      ['full-shifted.ts', file('full-shifted.ts', [5, 6, 7], 'blob-fs-trimmed', 'p-fs-4')],
+    ]);
+    await store.syncPrHead(
+      'pr',
+      'sha4',
+      {
+        fromSha: 'sha3',
+        files: [{ filePath: 'full-shifted.ts', status: 'modified', patch: '@@ -7,2 +7,1 @@\n line 7\n-line 8' }],
+      },
+      v4Files
+    );
+    expect(store.getStateView('pr').fileFingerprints?.['full-shifted.ts']?.wasFullyReviewed).toBe(true);
+
+    // Shallow-copy immutability: mutating again does not alter a previously read view's fileFingerprints.
+    const beforeView = store.getStateView('pr');
+    await store.setFilesReviewed('pr', false, [{ filePath: 'full-shifted.ts' }]);
+    expect(beforeView.fileFingerprints?.['full-shifted.ts']).toBeDefined();
+    expect(store.getStateView('pr').fileFingerprints?.['full-shifted.ts']).toBeUndefined();
+
+    // Backfill on same headSha for upgraded states lacking fingerprints.
+    const legacyStorage = createMemoryStorage();
+    const legacyStore = new ReviewStore(legacyStorage);
+    await legacyStore.syncPrHead('legacy', 'shaX');
+    await legacyStore.toggleFileRange('legacy', 'full-shifted.ts', { startLine: 5, endLine: 8 });
+    expect(legacyStore.getStateView('legacy').fileFingerprints?.['full-shifted.ts']).toBeUndefined();
+    await legacyStore.syncPrHead('legacy', 'shaX', undefined, v3Files);
+    expect(legacyStore.getStateView('legacy').fileFingerprints?.['full-shifted.ts']).toEqual({
+      blobSha: 'blob-fs-new',
+      patchHash: 'p-fs-3',
+      wasFullyReviewed: true,
+    });
+  });
 });
 

