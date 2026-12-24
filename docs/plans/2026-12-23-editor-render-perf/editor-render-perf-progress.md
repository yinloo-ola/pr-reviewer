# Progress: editor-render-perf

Design: docs/plans/2026-12-23-editor-render-perf/editor-render-perf-design.md

Feature phase: done
Setup: n/a
Last updated: 2026-12-24T01:21:52.633Z

## Requirements
| # | Done | Requirement | Per-req ceremony | Commit |
|---|---|---|---|---|
| 1 | ✅ | Pause-vs-evict suspension, branch re-check on resume, and file-open switch guard | — | 82229e0 |
| 2 | ✅ | Non-blocking openFileView | — | dfe68e2 |
| 3 | ✅ | Lazily persist and reuse mergeBase strictly from base...head | — | 11fdc61 |
| 4 | ✅ | Incremental LineMap updates from contentChanges with Myers fallback | — | efc8a15 |
| 5 | ✅ | Cache document.lineCount per pass and drop JSON.stringify in commentHost | — | 8cbb5a6 |

## Execution summary
| R# | Requirement | How it was built | Deviated? | Evidence |
|---|---|---|---|---|
| 1 | Pause-vs-evict suspension, branch re-check on resume, and file-open switch guard | Separated immediate suspend() pause from bounded read-only cache eviction via a dedicated invalidation fan-out calling loader.invalidateCommentsLoad(), preserved newly remembered RepoTracker roots, captured pre-read headStamp in RepoTracker, awaited deduplicated syncCheckedOutBranch() in resume() guarded by activitySeq, guarded openFileView with a suspend-suppressing switch guard and safe plainReviewFiles pre-registration, and capped PrBaseContentProvider's LRU by 50 files / 5 MB total / 1 MB per-file UTF-8 bytes. | no | 82229e0; 161/161 existing tests pass + tests/r1-pause-evict-and-switch-guard.test.ts passes (9 assertions) |
| 2 | Non-blocking openFileView | Stopped awaiting drift.sync() before openDiff/showTextDocument in FileOpener.openFileView(), deduplicated in-flight syncs against track(doc, 0) by (filePath, headSha, generation, docVersion), and guarded LocalDrift.remap() against stale docVersion writes before the prText === undefined branch. | no | dfe68e2; tests/local-drift.test.ts (5/5) + tests/e2e-drift-and-carryover.test.ts S14 single amber draw (13/13) |
| 3 | Lazily persist and reuse mergeBase strictly from base...head | Added optional mergeBase ({ sha, base, head }) on PrContext and PrCache v2 (populated lazily from base...head, never compareHeads(), carried forward from live PrContext in adopt() unless manual refresh cleared it), exported isSafeRef, encoded mergeBaseSha/mergeBaseBase/mergeBaseHead on pr-review-base URIs with strict hex-SHA validation, and implemented two-phase read with write-back on supplied-SHA miss. | no | 11fdc61; tests/base-content.test.ts (6/6), tests/pr-cache.test.ts (5/5), and E2E R1+R2+R3 pass |
| 4 | Incremental LineMap updates from contentChanges with Myers fallback | Added pure applyLineChangesToMap in lineMap.ts (bounds/non-overlap/descending sort/no-CR/line-count checks, conservative unpairing clearing both toDoc and toPr), wired event.contentChanges through LocalDrift.track() with per-event version/lineCount queueing, cleared MappedDocument.text on incremental patch, cancelled typingPauseTimer on explicit sync(), and fell back cleanly to Myers on empty/unsafe/non-contiguous edits. | no | efc8a15; tests/line-map.test.ts (9/9, 5848 assertions), tests/local-drift.test.ts (6/6), and E2E R4 pass |
| 5 | Cache document.lineCount per pass and drop JSON.stringify in commentHost | Hoisted document.lineCount via optional parameter across lineLengthOf, endOfLineRange, wholeLinesRange, oneRangePerBlock, labelRangesAtEndOf, both branches of commentingRangesFor, and fallback badges; replaced JSON.stringify thread diffing in CommentHost with immutable copied scalar tuples. | no | 8cbb5a6; 172/172 full suite + all 3 E2E feature-acceptance tests pass (6623 assertions) |

## Code digest
### Summary
This change eliminates the real editor and file-switch bottlenecks measured on RSCode 1.151.0: transient hiding now pauses active work immediately while keeping bounded read-only caches warm (capped at 50 files / 5 MB total / 1 MB per-file UTF-8 bytes), and a ref-counted switch guard prevents comment-thread churn during `openFileView` transitions. Opening a file no longer awaits `drift.sync()`, `base...head` merge-bases are lazily persisted and reused with hex-SHA validation and two-phase fallback, small typing edits patch `LineMap` incrementally without `getText()` or Myers diff, and `document.lineCount` and comment-thread diffing avoid redundant host calls and `JSON.stringify` allocations.

### Flow
- **Spine:**
  - `openUnreviewed`/`openAtLine` -> `ensureBranchSyncedBeforeOpen` -> `beginEditorSwitch` -> `buildPrBaseUri` (with bound `mergeBaseSha`/`mergeBaseBase`/`mergeBaseHead`) -> `drift.sync` (unawaited, deduplicated against `track(doc, 0)`) -> `vscode.diff`/`showTextDocument` -> `endSwitch` -> `syncActivityState` [R1, R2, R3]
  - `provideTextDocumentContent` -> `setCachedBase` (50-file / 5 MB / 1 MB UTF-8 cap) -> `readWithSuppliedMergeBase` (phase 1 exact probe) -> `resolveMergeBase` -> `recordResolvedMergeBase` -> `recordMergeBase` [R1, R3]
  - `onDidChangeTextDocument` -> `LocalDrift.track` (snapshots `{ changes, version, lineCount }`) -> `applyQueuedEdits` -> `applyLineChangesToMap` (conservative unpairing, clears `text`) -> `onChanged` [R4]
  - `oneRangePerBlock`/`commentingRangesFor`/`labelRangesAtEndOf` (single hoisted `document.lineCount`) -> `CommentHost.syncAll` -> `shownTuplesEqual` [R5]
- **Branches:**
  - `inFlightFileOpens > 0` during tab transition -> suppresses `suspend()` without forcing `resume()` (was: disposed all threads mid-switch) [R1]
  - `resume()` with branch switched while hidden -> awaits `syncCheckedOutBranch` -> `clearPr` -> `onPrInvalidated` (`clearBaseCache` + `invalidateCommentsLoad`) -> guards `restoreAmberForVisibleDiffTabs` on `session.pr` (was: wiped caches unconditionally on hide, no pre-read stamp) [R1]
  - `openFileView` with uncached `readPrText` -> opens diff immediately with pass-through/cached lines, then redraws asynchronously without re-centering (was: blocked on `await drift.sync`) [R2]
  - Supplied `mergeBaseSha` misses locally & on GitHub -> phase 2 shares `inFlightMergeBase` (`#fresh`), probes fresh SHA before recording, then falls back to `baseSha`/`baseRef` (was: fell straight to `baseSha`) [R3]
  - Empty, `> 10`, overlapping, out-of-bounds, `\r`, version-gap, or `contentChanges === undefined` edit -> discards queue and falls back to full `buildLineMap` (was: always ran `getText()` + Myers) [R4]
  - Stale `docVersion < latest.docVersion` in `remap()` -> ignored before `prText === undefined` check [R2, R4]
- **Side effects:** Reads `.git/HEAD` stats (`nearestHeadStamp`/`headStampOf`, symlink-independent `ino|mtimeMs|size`); spawns `git merge-base`/`show` only on cache miss or HEAD change; persists optional `mergeBase` to `workspaceState` (`prReview.prCache.v2`).

### Gotchas
- `[ALERT]` `PrBaseContentProvider` Phase 2 initially captured `generation` after the Phase 1 `await`, risking post-`clear()` cache repopulation — fixed by capturing `generation` before Phase 1 and guarding both `inFlight` and `inFlightMergeBase` deletes by identity (`dde0075`).
- `[ALERT]` `lookupRepo` initially fell back to post-read `headStampOf(repoContext.repoRoot)` for monorepo subdirectories, risking masking a concurrent checkout — fixed by walking up with `nearestHeadStamp(dir)` pre-read and removing the post-read fallback (`dde0075`), and removing the macOS `/var` vs `/private/var` path prefix from stamps.
- `[ALERT]` `resume()` initially flipped `this.active = true` before `syncCheckedOutBranch()` settled, letting intermediate editor/tree events act on stale branch state — fixed by gating handlers and immediate `clearedTree` refresh on `!this.pendingResumePromise` (`dde0075`).

### Key files
- `src/vscode/sessionController.ts` — pause-vs-evict lifecycle, `activitySeq`, `openFileView` switch guard, `pendingResumePromise` gating, and `dispose()` cleanup.
- `src/vscode/repoTracker.ts` — symlink-independent pre-read `nearestHeadStamp`, sequence-guarded `syncCheckedOutBranch()` dedup, and preserving remembered roots.
- `src/vscode/baseContentProvider.ts` — 50-file / 5 MB / 1 MB UTF-8 `while`-loop LRU, bound hex-SHA `mergeBaseSha` validation, two-phase read, and generation/identity guards.
- `src/core/lineMap.ts` — pure `applyLineChangesToMap` with bounds, non-overlap, no-`\r`, line-count delta checks, and reciprocal zeroing of touched lines.
- `src/vscode/commentHost.ts` — hoisted `document.lineCount` in `commentingRangesFor` / fallback badges and immutable scalar-tuple comparison replacing `JSON.stringify`.
