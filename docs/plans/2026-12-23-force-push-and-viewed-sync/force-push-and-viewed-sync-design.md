# Design: Preserve Review Marks Across Force-Pushes and Sync GitHub Viewed Files

## At a glance

Today, force-pushing or rebasing a PR branch causes GitHub's compare API to return `404` or `diverged`, which wipes every reviewed line and whole-file mark in the extension — even for files that never changed and files still marked "Viewed" on GitHub. This change adds two complementary layers: file-level fingerprints (`blobSha` + `patchHash`) that preserve unchanged files across rewritten history, and GitHub GraphQL `viewerViewedState` syncing that keeps the extension and the PR's "Viewed" checkboxes aligned.

**Key decisions**
- Combine file-level blob/patch fingerprints with GitHub `viewerViewedState` sync so unchanged files keep exact marks across force-pushes and files viewed on github.com are restored even without prior local fingerprints (rejected: GitHub `viewerViewedState` only — loses partial marks on untouched files and files flipped to `DISMISSED` on rebase; rejected: Myers line-level diff on changed files after force-push — adds fetch cost and complexity when reviewers often lack old commits locally).
- Preserve partial line ranges on force-push only when both `blobSha` and `patchHash` are non-empty and match; when only `blobSha` matches (e.g. rebase shifted line numbers against a moved base branch), keep the file reviewed only if it was previously fully reviewed, dropping shifted partial ranges so marks never point at wrong lines.
- Sync `VIEWED` from GitHub additively on PR load, selection, and background revalidation. On explicit manual refresh or 422 "Reload PR" (never during Submit Review's internal reload), allow `UNVIEWED` to clear locally **fully reviewed** files and allow `DISMISSED` to clear locally fully reviewed files **unless** preserved by a matching `blobSha + patchHash` fingerprint during that force-push refresh — **never** clear partially reviewed files on refresh (rejected: always clearing `DISMISSED` on refresh — would wipe unchanged files that fingerprint preservation just kept when discovering a force-push via Refresh).
- Verify `pullRequest.headRefOid` consistency across paginated GraphQL responses and match it against `pr.headSha` before applying any viewed snapshot, and treat null/malformed GraphQL responses or stopped pagination with `hasNextPage: true` as incomplete/failed so a bad response never wipes local marks.
- Send `unmarkFileAsViewed` when the user explicitly runs **Mark File as Not Reviewed** on a partial file (scoped to files with local marks or in `lastKnownViewedPaths`), and include `lastKnownViewedPaths ∩ pr.files` in **Reset** (then clear them), so extension and PR state stay consistent without redundant mutations.
- Record fingerprints only for reviewed PR files (never local-mode entries or every untouched PR file) and never echo inbound GitHub `VIEWED` imports back as outbound mutations.

| R# | Requirement in one line | Risk |
|---|---|---|
| 1 | Capture git blob SHA and patch fingerprint on PR files and round-trip them through `PrCache` | |
| 2 | Preserve unchanged reviewed files across force-pushes/rebases using stored fingerprints | |
| 3 | Fetch GitHub per-file `viewerViewedState` + `headRefOid` via paginated GraphQL with strict completeness checks | ⚠ production-risk |
| 4 | Sync GitHub viewed state inbound (safe on refresh, preserving partial and fingerprint-kept `DISMISSED` files) and outbound (`markFileUnreviewed`, `resetPrState`) | ⚠ production-risk |

## Requirements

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

## Feature acceptance

- Given a PR with file A fully reviewed, file B partially reviewed, file C unreviewed, and a pending comment on file A, When the branch is force-pushed (`compareHeads` returns `404` or `diverged`) such that A and B are unchanged (`blobSha` + `patchHash` match) while GitHub marks A as `DISMISSED` and file D (modified) as `VIEWED`, and the user runs an explicit refresh, Then A stays fully reviewed, B keeps its exact partial ranges, D becomes fully reviewed without echoing `markFileAsViewed`, and the pending comment is preserved.
- Given a PR where file A is fully reviewed locally and file B is partially reviewed locally, When GitHub reports both as `UNVIEWED` (with matching `headSha` and `complete: true`) and the user runs an explicit refresh, Then file A becomes unreviewed locally while file B keeps its partial reviewed ranges, and no outbound `unmarkFileAsViewed` is sent.
- Given a PR where file A is fully reviewed locally and GitHub reports `UNVIEWED`, When the PR is loaded via initial detection, background revalidation, or Submit Review's internal reload, Then file A remains reviewed locally.
- Given a partially reviewed PR file, When the user runs **Mark File as Not Reviewed** (`prReview.markFileUnreviewed`), Then its local marks are cleared and GitHub receives an `unmarkFileAsViewed` mutation for that file.
- Given a PR where file A was marked reviewed while offline (failed outbound `markFileAsViewed`) and the user explicitly refreshes while GitHub reports `UNVIEWED`, When the refresh completes with `complete: true` and matching `headSha`, Then file A is cleared locally to match GitHub.
- Given an explicit refresh whose `fetchViewedFilePaths` fails, returns `complete: false`, or returns a mismatched `headSha`, When the refresh finishes, Then no locally reviewed file is added or cleared.
- Given a user unmarks a file or confirms **Reset** while a `viewedFilesPromise` is in flight, When that older snapshot resolves with the file marked `VIEWED`, Then the file stays unreviewed locally.

### Feature review: auto
