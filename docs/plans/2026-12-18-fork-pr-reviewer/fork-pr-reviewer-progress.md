# Progress: fork-pr-reviewer

Design: docs/plans/2026-12-18-fork-pr-reviewer/fork-pr-reviewer-design.md

Branch: fork-pr-reviewer

Setup: done

Started: 2026-12-18T03:12:30.000Z

Last updated: 2026-12-18T03:58:38.092Z

Feature phase: ship-paused

## Requirements
| # | Done | Requirement | Per-req ceremony | Commit |
|---|------|-------------|-----------------|--------|
| 1 | ✅ | Fork-compatible extension manifest, explicit activations, and CommonJS bundle | — | 6224b87 |
| 2 | ✅ | GitHub authentication, repo/PR detection, PR switcher, and diff hunk parsing | — | deae7e1 |
| 3 | ✅ | Multi-line reviewed section tagging, range subtraction/merging, and PR-scoped state | — | 11504ef |
| 4 | ✅ | Inline comments with decoration fallback, pending management, and review submission | — | a0de1af |
| 5 | ✅ | Review progress TreeView sidebar, whole-file toggles, and dynamic unreviewed highlights | — | bf16696 afdc6fd 6751ccb 27dd3db d53090d f41c0ca bc71fdc a7f0ee6 a99cbf4 27ddf4e |

## Execution summary
| R# | Requirement | How it was built | Deviated? | Evidence |
|----|-------------|------------------|-----------|----------|
| 1 | Fork-compatible extension manifest, explicit activations, and CommonJS bundle | Configured fork-compatible manifest with explicit activations, commands, keybindings, and TreeView container, bundled via Bun to Node CJS. | — | bun test tests/r1-manifest-bundle.test.ts -> 3 pass (6224b87) |
| 2 | GitHub authentication, repo/PR detection, PR switcher, and diff hunk parsing | Implemented git repo/remote parsing, POSIX path normalization, unified diff hunk parsing, fork-aware PR detection/switcher, and 401-safe token resolution. | — | bun test tests/r2-github-and-auth.test.ts -> 6 pass (deae7e1) |
| 3 | Multi-line reviewed section tagging, range subtraction/merging, and PR-scoped state | Added 1-based range merge/subtract/split math, trailing-newline selection normalization, PR-scoped persistence with headSha reset, and synchronized green decorations. | — | bun test tests/r3-range-and-store.test.ts -> 3 pass (11504ef) |
| 4 | Inline comments with decoration fallback, pending management, and review submission | Implemented CommentHost with native CommentController hydration/deletion sync and TextEditorDecorationType fallback, diff-hunk validation, pending queue QuickPick management, and review submission with pre-submit PR refresh and 422 handling. | — | bun test tests/r4-comments-and-submit.test.ts -> 2 pass (a0de1af) |
| 5 | Review progress TreeView sidebar, whole-file toggles, and dynamic unreviewed highlights | Built ReviewTreeProvider classifying diff-tracked and 0-line PR files plus offline open/tracked fallback, opening built-in side-by-side vscode.diff for PR files via PrBaseContentProvider, whole-file toggles, and synchronized amber unreviewed decorations. | User requested built-in side-by-side diff view on PR TreeView click (with offline/missing-API plain-file fallback) | bun test -> 24 pass across 6 files including E2E (bf16696, afdc6fd, 6751ccb, 27dd3db, d53090d, f41c0ca, bc71fdc, a7f0ee6, a99cbf4, 27ddf4e) |

## Deviation records

| Spec line | What the code does instead | Why |
|-----------|----------------------------|-----|
| R5: files "classified … against their 1-based `commentableLines`" | Classification, amber highlights, whole-file toggle and Select-All use `changedLines` (`+` lines only). `commentableLines` (with context lines) still decides where comments may go. A file whose patch has no `+` lines is now `deletions-only` (whole-file toggle). | Context lines are unchanged code; requiring them to be "reviewed" made files never reach 100%. Matches GitHub semantics. |
| R5: "clicking a `removed` file notifies the user" | With `prReview.openInDiffView` on (default), PR files and removed files open in the built-in side-by-side diff against the merge-base (renamed files show their previous path). Turning the setting off restores the spec'd notification. New command `prReview.toggleDiffView` and setting `prReview.openInDiffView`. | User request. |
| R3: "When the PR loads with a newer `headSha`, Then the saved reviewed line ranges reset to empty" | When the new head is a fast-forward of the reviewed head and GitHub's compare lists all files, marks are carried over: untouched files keep them, changed files keep marks on unchanged lines (shifted to new line numbers), renamed files move, deleted files drop. Pending comments move with their line too; a comment whose line changed stays where it was (submit validation flags it), never dropped. Force-push/rebase (compare 404 or not "ahead") or >300 changed files fall back to the full reset. When the compare itself fails (timeout, 5xx, rate limit) nothing changes: the previous head stays active with its marks, the user is told, and the next refresh retries. The new head becomes active only after the marks have moved, so marks made during the compare are not shifted twice. Comments posted this session move the same way. | User request: only code that changed should need re-review. |
| (not in spec) GitHub's per-file "Viewed" box | When a PR file becomes fully reviewed (mark, whole-file toggle) the extension ticks its "Viewed" box on GitHub via GraphQL `markFileAsViewed`; when it stops being fully reviewed (unmark, toggle, Reset) it unticks it. Updates are queued in order; a failure warns once per session and never undoes the local mark. Needs the PR's `node_id`, now stored on `PrSummary.nodeId`. | User request. |
| R5: files listed under the three status groups | Each status group nests files in a folder tree (single-child chains collapsed, per-folder `reviewed/total` across the PR). The view header shows `PR #N · done/total files reviewed` and a badge with files left. Toggle Reviewed works on folders and multi-selections in one store write. A title button opens the PR in the browser. Amber unreviewed lines get a left bar; the inline `← unreviewed` text is off unless `prReview.showUnreviewedLabel` is on. | User request: large PRs (144 files) were hard to navigate, and the inline text collided with blame annotations. |
| Data flow 1 / R2 token cascade | User-triggered PR commands (mark, comment, refresh, submit) may show the PAT prompt; tree loads stay silent. Background revalidation of a cached PR is silent and treats "GitHub unreachable" as unknown, not "PR closed". When the branch no longer finds the PR, GitHub is asked about the PR by number; only a closed or merged PR is forgotten (its cache entry, and its review state when no comments are pending), so a PR picked from another branch keeps its marks. | Without the prompt, no-token users silently reviewed under `local:<branch>` and stranded drafts. |
| R1: `engines.vscode` `^1.70.0` | Engine raised to `^1.82.0`: older hosts run the extension on Node 16, which has no `fetch`, so no GitHub call could work (found by `bun run test:host` on 1.72), and `@types/vscode` pinned to the same version so newer APIs fail the typecheck. Disabled in untrusted and virtual workspaces. Colours are theme colours (`contributes.colors`). Packaging ships only `dist/`, `media/`, README, CHANGELOG and LICENSE (MIT). | Production readiness: git/gh must not run in untrusted folders. (Scoping the keys to `activeViewlet` was tried and reverted: the keys stopped firing in RSCode.) |
| (not in spec) local edits | Line numbers stay PR-head line numbers in the store, comments and GitHub calls. A line diff (Myers, `src/core/lineMap.ts`) between the PR head's text and the editor's text converts them for drawing (highlights, comment threads, commenting ranges, jumps) and converts selections back (mark reviewed, add comment). Lines added or edited locally have no PR line: no highlight, and marking or commenting on them is refused. Over 2000 edited lines, or when the PR head's text can't be read, lines pass through unchanged. | User report: highlights drifted after editing a PR file locally. |
| R4: comments are queued as pending and sent with Submit Review | With a PR loaded, Add Comment posts straight to the PR (`POST /pulls/{n}/comments`, GitHub's "Add single comment") and shows it read-only for the session. Offline, or when GitHub refuses, it is kept as a pending comment exactly as before; Submit Review still sends pending comments with the verdict. | User request: send comments instead of holding them. |
| (not in spec) small additions | A warning when a PR reaches GitHub's 3,000-file listing cap (files past it are not shown); each editor's file is tracked in its own git repo (nested repos, several repos in one window), which is how R2's "active workspace or file" works in practice. | Found during use; recorded at the project review. |

## Code digest

### Summary
Built `fork-pr-reviewer`, a fork-compatible GitHub PR reviewer extension compiled to Node CommonJS (`dist/extension.js`) using only standard VS Code primitives (`TextEditorDecorationType`, `TreeView`, `workspaceState`, optional `secrets`, optional `comments`) [R1, R4]. Pure core modules handle git root/POSIX path normalization, GitHub REST pagination, unified diff parsing, 1-based range merge/split math, and PR-scoped persistence [R2, R3], while `ReviewSessionController` synchronizes decorations, inline comments, and sidebar progress across editor events [R4, R5].

### Flow
- **Spine** — `activate` -> [R1] `ReviewSessionController` -> [R2] `RepoTracker.switchTo` + `ensurePrDetected` -> `GitHubClient.loadPrContext` -> [R3] `ReviewStore.syncPrHead` -> [R5] `ReviewTreeProvider` -> [R3/R5] `markReviewed` / `openUnreviewed` -> [R4] `addComment` -> `submitReview`
- **Branches**
  - `vscode.comments` missing/throws -> [R4] `CommentHost` renders inline `💬` `TextEditorDecorationType` badges + hover tooltips instead of native threads
  - `context.secrets` missing/throws -> [R2] `TokenResolver` holds prompted PAT in memory only (never plaintext `workspaceState`)
  - ⚠️ `401` on env/CLI token -> [R2] `TokenResolver.handleUnauthorized` preserves stored `secrets`, records session override, prompts once (deduplicated), and retries once (`403` never clears credentials)
  - ⚠️ `headSha` changed on reload/submit -> [R3/R4] `GitHubClient.compareHeads` + `ReviewStore.syncPrHead` carry review marks over unchanged code (`carryOverReviewed`), or reset them all when history was rewritten; `pendingComments` always preserved
  - ⚠️ Any `pendingComments` out of refreshed diff hunks -> [R4] `validateCommentsAgainstPr` aborts before `POST` and opens QuickPick (`422` retains queue + offers `Reload PR`)
  - No matching open PR or non-interactive startup -> [R2/R5] stays in `local:<branch>` mode using open documents and `ReviewStore`-tracked files
- **Side effects** — reads: `git` CLI (`origin`, branch, `HEAD`), `GITHUB_TOKEN`/`gh auth token`/`secrets`, GitHub REST `/pulls` & `/pulls/{n}/files` · writes: `workspaceState` (`prReview.state.v1`), `context.secrets` (when available), GitHub REST `POST /pulls/{n}/reviews`

### Gotchas
- `TokenResolver` keeps prompted PATs in memory only when `context.secrets` is unavailable in a stripped-down fork, so those hosts require re-entering a PAT per session unless `GITHUB_TOKEN` or `gh auth` is configured.
- Sidebar loads detect PRs only when a token source is already present (`GITHUB_TOKEN`, `secrets`, `gh`, or memory); user commands (mark, comment, refresh, select, submit) may prompt for a PAT once per branch.

### Key files
- `src/vscode/sessionController.ts` — Coordinates repo context warming, PR detection/reload, decoration/comment/tree sync, and all command handlers.
- `src/core/githubClient.ts` — Implements paginated GitHub REST calls (`api.github.com`-pinned `Link` pagination, timeouts, `401` single retry, `side: "RIGHT"` submission, hunk validation).
- `src/core/reviewStore.ts` — Serializes `workspaceState` mutations keyed by `owner/repo#N` or `local:<branch>`, including `headSha` reset and whole-file clear/mark helpers.
- `src/core/rangeMath.ts` — Normalizes selections (dropping trailing column-0 lines), merges/subtracts/splits 1-based ranges, and computes `FileReviewSummary` progress.
- `src/vscode/commentHost.ts` — Bridges native `CommentController` thread hydration/deletion and `TextEditorDecorationType` fallback badges across editor switches.
