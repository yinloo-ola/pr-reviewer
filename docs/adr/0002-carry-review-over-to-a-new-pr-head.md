# 2. Carry review marks over to a new PR head instead of resetting them

Status: accepted (2026-12-21)

## Context

The original spec reset all reviewed lines whenever the PR's `headSha` changed. On a PR that gets many small pushes, that throws away hours of review for one-line fixes. Only code that changed needs review again.

## Decision

- When the PR head moves, the extension asks GitHub's compare API for old head → new head.
- If the compare says `ahead` (a fast-forward) and lists every file (under 300), marks move with unchanged code: untouched files keep them, changed files keep marks on unchanged lines (shifted to new numbers), renamed files move, deleted files drop. Whole-file toggles are kept for untouched and purely renamed files.
- Pending comments move with their line. One whose line changed keeps its old number and is flagged (`lineChanged`); Submit Review stops on it, with the comments outside the diff, so it is never posted on other code. Comments are never dropped.
- A compare 404 (old commit gone: force-push or rebase), a non-`ahead` status, or 300+ files → preserve unchanged files using stored `blobSha` + `patchHash` fingerprints (exact ranges when both match; full `changedLines` or `wholeFileReviewed` when only `blobSha` matches on a previously fully reviewed file; drop shifted partial ranges and changed/removed/unfingerprinted files), while keeping `pendingComments`.
- GitHub GraphQL `viewerViewedState` is fetched in parallel with `headRefOid` consistency and strict completeness checks (capped at 30 pages / 3,000 files). `VIEWED` imports additively on all loads; explicit manual refresh and 422 "Reload PR" (never Submit Review's internal reload) clear locally **fully reviewed** files reported `UNVIEWED` or unpreserved `DISMISSED`, never clearing partial files or fingerprint-preserved `DISMISSED` files. Inbound sync never echoes outbound mutations; `markFileUnreviewed` and `resetPrState` send `unmarkFileAsViewed` for marked/last-known-viewed files.
- *(Updated 2026-12-23: replaced the original unconditional force-push full reset.)*
- Any other compare failure (timeout, 5xx, rate limit) changes nothing: the previous head stays active with its marks, the user is told, and the next refresh retries. Submitting waits until the compare succeeds.
- The new head becomes active only after the marks have moved, so marks made during the compare are not shifted twice.

## Consequences

- Reviewers re-review only what changed.
- The saved state's meaning depends on this logic (`src/core/reviewCarryOver.ts`): reverting to "reset on every push" would silently discard what users expect to keep.
- A GitHub compare outage blocks Submit Review until it recovers.

## Alternatives

- Always reset (the spec): simple and safe, but makes iterative PRs painful.
- Map with a local `git diff` instead of the compare API: needs both commits fetched locally, which a reviewer's checkout often lacks.
