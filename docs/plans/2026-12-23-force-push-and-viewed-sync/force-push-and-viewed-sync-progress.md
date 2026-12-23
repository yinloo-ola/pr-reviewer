# Progress: force-push-and-viewed-sync

Design: docs/plans/2026-12-23-force-push-and-viewed-sync/force-push-and-viewed-sync-design.md

Feature phase: done
Setup: done
Last updated: 2026-12-23T11:18:25.339Z

## Requirements
| # | Done | Requirement | Per-req ceremony | Commit |
|---|------|-------------|------------------|--------|
| 1 | ✅ | Capture file blob and patch fingerprints on PR files | — | b2186f1 |
| 2 | ✅ | Preserve unchanged reviewed files across force-pushes | — | c4533d8 |
| 3 | ✅ | Fetch GitHub per-file viewed state with pagination and head safety | — | 3fcc088 |
| 4 | ✅ | Sync GitHub viewed state inbound and outbound | — | a21bd2f f5a8607 |

## Execution summary
| R# | Requirement | How it was built | Deviated? | Evidence |
|----|-------------|------------------|-----------|----------|
| 1 | Capture file blob and patch fingerprints on PR files | Added optional blobSha and deterministic short SHA-1 patchHash to PrFileDiff in diff classification; PrCache already spreads file fields so both round-trip cleanly without breaking older entries. | — | bun test tests/pr-cache.test.ts: 5 pass, 0 fail (b2186f1) |
| 2 | Preserve unchanged reviewed files across force-pushes | Added PrFileFingerprint tracking in ReviewStore (shallow-copied in copyOrCreateState, cleared on clearReviewMarks, backfilled on same head, recomputed on fast-forward carry-over) with force-push preservation requiring non-empty blobSha and returning preservedCount and preservedExactPaths; updated announceHeadSync copy. | — | bun test tests/r3-range-and-store.test.ts: 17 pass, 0 fail (c4533d8) |
| 3 | Fetch GitHub per-file viewed state with pagination and head safety | Added paginated GraphQL fetchViewedFilePaths returning normalized VIEWED and DISMISSED paths, headRefOid, and a strict complete flag capped at 30 pages (3,000 files) that fails safe on null PR/files, missing endCursor, or mid-pagination headRefOid changes. | — | bun test tests/r2-github-and-auth.test.ts: 24 pass, 0 fail (3fcc088) |
| 4 | Sync GitHub viewed state inbound and outbound | Prefetched fetchViewedFilePaths in parallel across loadSession, reload, and reloadIfStillOpen; applied inbound VIEWED additively on all loads and cleared fully reviewed UNVIEWED or unpreserved DISMISSED files only on manual refresh/422 reload with viewedLoadSeq, headSha, and per-file editSeq guards; sent unmarkFileAsViewed for markFileUnreviewed on marked/known-viewed files and resetPrState unioned with lastKnownViewedPaths. | — | bun test: 159 pass, 0 fail across 18 files (a21bd2f) |

## Code digest
### Summary
PR files now carry a git blob SHA and deterministic patch/metadata fingerprint (`R1`), and `ReviewStore` tracks those fingerprints for reviewed PR files so force-pushes keep unchanged files reviewed instead of wiping everything (`R2`). On every PR load, `GitHubClient` also fetches `viewerViewedState` and `headRefOid` in parallel (`R3`) to restore GitHub `VIEWED` files additively, clear fully reviewed `UNVIEWED` or unpreserved `DISMISSED` files on explicit manual refresh/422 reload (never partial files), and send `unmarkFileAsViewed` on `markFileUnreviewed` and `resetPrState` (`R4`).

### Flow
- **Spine:** `loadPrContext` -> `classifyPrFile` (`blobSha` + `patchHash`) `[R1]` -> `syncPrHead` (carry-over or fingerprint preserve) `[R2]` -> `activatePr` -> `fetchViewedFilePaths` (`headRefOid` + `VIEWED`/`DISMISSED` + `complete`) `[R3]` -> `applyViewedFilesFor` -> `syncGitHubViewedFiles` -> `refreshMarksAndTree` `[R4]`
- **Branches:**
  - `compareHeads` returns `undefined` (404, `diverged`, 300+ files) -> `preserveMatchingFingerprints` keeps exact `blobSha + patchHash` matches (and full `changedLines` when only `blobSha` matches on a previously full file), drops shifted partial ranges (`was:` wiped all reviewed marks) `[R2]`
  - fast-forward push (`changes` present) -> `carryOverReviewed` + `rebuildFingerprints` recomputes `wasFullyReviewed` and drops old rename keys `[R2]`
  - same `headSha` without fingerprints -> backfill `fileFingerprints` from `nextFiles` `[R2]`
  - ⚠️ explicit `refresh()` / 422 "Reload PR" with `complete: true` and matching `headSha` -> clears locally **fully reviewed** `UNVIEWED` and unpreserved `DISMISSED` files; never clears partial files or `preservedExactPaths` `[R4]`
  - `detectPr`, `selectPr`, `revalidate`, Submit Review internal reload -> additive `VIEWED` only; never clears `[R4]`
  - `fetchViewedFilePaths` error, null PR/files/nodes/pageInfo, missing/changed `headRefOid`, stuck cursor, or 30-page cap -> `complete: false`, skips clearing `[R3]`
  - ⚠️ `markFileUnreviewed` on partial/known-viewed file -> clears locally and sends `unmarkFileAsViewed` (`was:` sent nothing for partial files); `resetPrState` unmarks union with `lastKnownViewedPaths` and clears them `[R4]`
  - concurrent local edit or `resetPrState` while `viewedFilesPromise` is in flight -> `editSeq` skips edited files in both branches and `viewedLoadSeq` drops stale snapshots `[R4]`
- **Side effects:** GraphQL `pullRequest.files` read (max 30 pages × 100) in parallel with PR file list; `unmarkFileAsViewed` batched at 50 paths via `viewedUpdatesInOrder`; `fileFingerprints` persisted in `prReview.state.v1` and `blobSha`/`patchHash` in `prReview.prCache.v2`.

### Gotchas
- Remaining untested edge branches flagged in review (implementation present): 422 "Reload PR" / Submit Review reload E2E, `reloadIfStillOpen` forwarding, branch-switch stale snapshot discard, and `console.warn` assertion on `fetchViewedFilePaths` error.
- Invalidating `viewedLoadSeq` discards stale responses without aborting an in-flight sequential GraphQL pagination loop (same pattern as `commentsPromise`).
- Offline `markFileAsViewed` failures followed by explicit manual refresh will clear that locally reviewed file once GitHub reports `UNVIEWED` (intentional parity).

### Key files
- `src/core/diff.ts` — captures `blobSha` and `PATCH_HASH_LENGTH`-truncated SHA-1 `patchHash` in `classifyPrFile`.
- `src/core/reviewStore.ts` — stores `fileFingerprints`, preserves unchanged files in `syncPrHead`, and applies `syncGitHubViewedFiles`.
- `src/core/githubClient.ts` — paginated `fetchViewedFilePaths` with `headRefOid` consistency and strict completeness guards.
- `src/vscode/prLoader.ts` — parallel prefetch, explicit `syncViewedClear` scoping, and `applyViewedFilesFor` race guards.
- `src/vscode/reviewMarking.ts` — updates fingerprints on marks, scopes `markFileUnreviewed` / `reset()` outbound unmarks, and invalidates in-flight loads on reset.
