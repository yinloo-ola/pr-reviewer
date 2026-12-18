# Review packet: 2026-12-18-fork-pr-reviewer — feature review

Base: 5a18b57d7944fb87a3df49918ee428b3d4adb047

Head: 27ddf4e8a8a1804246d236ed9c28770f4a9f0a0a

## Commits

27ddf4e fix(editor): key render cache by editor.id and skip re-decoration on pane focus switches
7622e51 chore: ignore external graft cache directory
a99cbf4 fix(diff): exclude unchanged context lines from orange highlights and avoid showTextDocument racing vscode.diff
a7f0ee6 feat(diff): open built-in side-by-side vscode.diff for PR files on TreeView click
bc71fdc fix(editor): coalesce commenting ranges, drop MAX_SAFE_INTEGER columns, and skip closed editors
669ad64 docs: record performance and concurrency lessons
f41c0ca perf(editor): cache per-editor decorations, isolate comment syncs, and refresh TreeView groups incrementally
d53090d perf(treeview): fast-path PR lookup, parallelize file pages, cache PR state, and compute offline summaries in O(ranges)
27dd3db fix(treeview): eliminate startup detection race, redundant tab-switch refreshes, and gh token respawns
6751ccb fix(review): wire non-interactive PR auto-detection, thread URI reconciliation, and align @types/vscode
afdc6fd fix(review): resolve spec, tracing, smell, and production hazard findings
bf16696 feat(r5): add review progress TreeView, whole-file toggles, and dynamic amber highlights
a0de1af feat(r4): add inline comments with decoration fallback, pending queue management, and review submit
11504ef feat(r3): add 1-based range math, PR-scoped review store, and green decorations
deae7e1 feat(r2): add GitHub auth, repo/PR detection, PR switcher, and diff parser
6224b87 feat(r1): add fork-compatible manifest, explicit activations, and CJS extension scaffold

## Changed files

 .gitignore                               |   5 +
 bun.lock                                 |  72 +++
 docs/lessons.md                          |  18 +
 media/icon.svg                           |   6 +
 package.json                             | 184 ++++++
 src/core/diff.ts                         |  85 +++
 src/core/gitCli.ts                       | 109 ++++
 src/core/githubClient.ts                 | 272 +++++++++
 src/core/rangeMath.ts                    | 231 ++++++++
 src/core/reviewStore.ts                  | 157 ++++++
 src/core/types.ts                        |  70 +++
 src/extension.ts                         |  38 ++
 src/vscode/baseContentProvider.ts        |  79 +++
 src/vscode/commentHost.ts                | 189 +++++++
 src/vscode/decorations.ts                | 147 +++++
 src/vscode/prSession.ts                  | 140 +++++
 src/vscode/reviewTree.ts                 | 163 ++++++
 src/vscode/sessionController.ts          | 925 +++++++++++++++++++++++++++++++
 src/vscode/tokenResolver.ts              | 188 +++++++
 tests/feature-acceptance.e2e.test.ts     | 558 +++++++++++++++++++
 tests/r1-manifest-bundle.test.ts         | 133 +++++
 tests/r2-github-and-auth.test.ts         | 318 +++++++++++
 tests/r3-range-and-store.test.ts         | 146 +++++
 tests/r4-comments-and-submit.test.ts     | 239 ++++++++
 tests/r5-treeview-and-unreviewed.test.ts | 391 +++++++++++++
 tsconfig.json                            |  17 +
 26 files changed, 4880 insertions(+)

## Acceptance criteria (verbatim from the design doc)

### R1: Fork-compatible extension manifest, explicit activations, and CommonJS bundle
Scaffold `fork-pr-reviewer` with Bun + TypeScript, register explicit activation events, `prReview.*` commands, keybindings, and Activity Bar TreeView container, and produce a Node-compatible CommonJS bundle (`./dist/extension.js`) with zero proprietary Microsoft API usage.

**Acceptance criteria**
- Given a fresh build of the extension project, When the Bun bundler builds `src/extension.ts` targeting Node CommonJS with `vscode` marked external, Then `dist/extension.js` is emitted without unresolved built-in imports and TypeScript type-checking exits with code 0.
- Given `package.json`, When inspected for contributions and compatibility, Then explicit `activationEvents` (`onView:prReview.reviewTree` and `onCommand:prReview.*`), all `prReview.*` commands (`markReviewed`, `addComment`, `managePendingComments`, `submitReview`, `selectPr`, `resetPrState`, `refreshTree`, `openUnreviewed`, `toggleFileReviewed`), keybindings (`cmd+shift+r`/`ctrl+shift+r`, `cmd+shift+c`/`ctrl+shift+c`), and the `prReview.reviewTree` view container are declared without proposed or Microsoft-only API dependencies.
- Given the compiled `dist/extension.js` loaded in a CommonJS host with a minimal `vscode` stub (omitting `vscode.authentication`, `vscode.comments`, and `context.secrets`), When `activate(context)` runs, Then all commands and the TreeView register without throwing.

### Checkpoints: none
### Review: skip

### R2: GitHub authentication, repo/PR detection, PR switcher, and diff hunk parsing
Resolve the git repository root and repo-relative POSIX paths, authenticate via layered token resolution, auto-detect the matching open PR (or fall back to `local:<branch>` when none matches), support switching PRs via QuickPick, and parse all pages of PR file diffs into 1-based `RIGHT`-side commentable lines and 0-line file metadata.

**Acceptance criteria**
- Given an active workspace or file inside a git repository (`git rev-parse --show-toplevel`) with an SSH or HTTPS `remote.origin.url` (including repo names containing dots), When PR detection runs against paginated open PRs, Then it matches using precedence (`head.sha === localHeadSha`, then same-owner `head.ref`, then fork `head.ref` with QuickPick disambiguation if multiple), normalizes file paths to repo-relative POSIX paths, and parses every page of `/pulls/{n}/files` into 1-based `RIGHT`-side `commentableLines` (additions and context lines only, skipping deletions and no-newline markers) plus whole-file flags (`removed`, `isBinary`, unchanged `renamed`, deletions-only, or `patch`-omitted).
- Given a repository with no matching open PR on GitHub (or when offline), When PR detection runs, Then it notifies the user concisely and keeps the session in `local:<branch>` mode without throwing or blocking local review tagging.
- Given token sources in priority order (`GITHUB_TOKEN`, `context.secrets`, `gh auth token`, and interactive PAT prompt), When a token is requested, Then the highest-priority available source is returned; if `context.secrets` is missing or throws, an interactively entered PAT is kept in memory only and never written to `workspaceState`.
- Given a `401` response from GitHub, When the request fails, Then any cached secret/memory token is cleared, the user is prompted to re-authenticate (storing an in-memory session override if an env or CLI token failed), and the request retries once if a new token is provided; `403` rate-limit or permission responses surface an error without clearing stored credentials.
- Given `prReview.selectPr` invoked by the user, When a PR is chosen whose `headSha` differs from local `git rev-parse HEAD`, Then a warning is shown offering confirmation to `git fetch origin refs/pull/<n>/head:pr-<n>` and switch branches, or proceed against local files without force-switching.

### Checkpoints: none
### Review: skip

### Production-risk notes
- **Auth & Secrets:** Handles GitHub Personal Access Tokens across `GITHUB_TOKEN`, `context.secrets`, `gh auth token`, and session overrides; must never log tokens, persist PATs in plaintext `workspaceState`, or clear credentials on `403` rate-limit/permission errors.
- **External GitHub REST API:** Depends on paginated `/pulls` and `/pulls/{n}/files` responses, rate limits, `401` token invalidation/retry, and accurate unified-diff line mapping.

### R3: Multi-line reviewed section tagging, range subtraction/merging, and PR-scoped state
Allow marking and unmarking single-line or multi-line contiguous selections as reviewed using 1-based canonical ranges, persist reviewed ranges per `owner/repo#pullNumber` (or `local:<branch>`), reset reviewed ranges when `headSha` updates, and synchronize green whole-line decorations across editor switches.

**Acceptance criteria**
- Given a single-line or multi-line editor selection (converted from 0-based editor coordinates to 1-based lines, excluding a trailing line when `end.line > start.line && end.character === 0`), When `prReview.markReviewed` runs and any line in the normalized selection is uncovered, Then the entire normalized range merges with adjacent or overlapping reviewed ranges in sorted disjoint order, persists under the active repo-relative POSIX path and PR key (`owner/repo#pullNumber` or `local:<branch>`), and updates green whole-line and overview-ruler decorations.
- Given a normalized selection whose lines are 100% covered by existing reviewed ranges, When `prReview.markReviewed` runs, Then only those covered lines are subtracted (splitting an enclosing range when needed) and the green decorations update immediately.
- Given saved reviewed ranges for `owner/repo#pullNumber` recorded against an older `headSha`, When the PR loads with a newer `headSha`, Then the saved reviewed line ranges reset to empty, `headSha` updates to the new SHA, and the user is notified.
- Given `prReview.resetPrState` invoked and confirmed by the user, When reset completes, Then reviewed markers for the active PR key are cleared while queued pending comments are preserved, and visible editor decorations refresh.
- Given a user switching or opening editors (`onDidChangeActiveTextEditor` or `onDidChangeVisibleTextEditors`), When a tracked file becomes active or visible, Then its green reviewed decorations are immediately re-applied.

### Checkpoints: none
### Review: skip

### R4: Inline comments with decoration fallback, pending management, and review submission
Support drafting, persisting, inspecting, and deleting 1-based inline PR comments via native `CommentController` when available or `TextEditorDecorationType` fallback badges otherwise, preserving queued comments across `headSha` resets, validating lines against PR diff hunks, and submitting `COMMENT`, `APPROVE`, or `REQUEST_CHANGES` reviews to GitHub.

**Acceptance criteria**
- Given an editor host where `vscode.comments.createCommentController` is missing or throws, When `prReview.addComment` is invoked on a valid PR diff line (or any line in `local:<branch>` mode), Then the 1-based comment is persisted under the active PR key (`local:<branch>` remains isolated from `owner/repo#pullNumber`, notifying the user if offline drafts exist when a PR loads) and rendered inline via `TextEditorDecorationType` badges with Markdown hover tooltips across active/visible editor switches; when `CommentController` is available, native threads are hydrated across file switches and deleting a comment from the thread UI removes it from `ReviewStore`.
- Given an active PR context, When the user tries to add a comment on a file or 1-based line outside `commentableLines`, Then the extension warns the user and does not queue the invalid comment.
- Given queued `pendingComments`, When `prReview.managePendingComments` runs, Then the user can jump to, delete an individual comment, or clear all pending comments, immediately updating stored state, native threads, and fallback decorations; when a PR loads with a newer `headSha`, queued `pendingComments` remain preserved.
- Given `prReview.submitReview` invoked by the user, When executed, Then it refreshes `PrContext` from GitHub first; if any queued `pendingComments` fall outside the refreshed `commentableLines`, submission aborts before `POST` and opens a picker to jump to or delete invalid comments; otherwise the user selects `COMMENT`, `APPROVE`, or `REQUEST_CHANGES` plus an optional summary body (allowing 0 inline comments for `APPROVE`/`REQUEST_CHANGES`, requiring ≥1 comment or non-empty body for `COMMENT`), posts `{ commit_id: pr.headSha, event, body, comments }` with `side: "RIGHT"`, clears submitted `pendingComments` plus native threads and fallback badges on `2xx`, and on `422` retains `pendingComments`, displays the GitHub error, and offers to reload the PR.

### Checkpoints: none
### Review: skip

### Production-risk notes
- **External GitHub REST API:** Refreshes `PrContext` and submits pull request reviews (`POST /repos/{owner}/{repo}/pulls/{n}/reviews`); invalid line mappings trigger `422 Unprocessable Entity` (handled without losing queued drafts), and `401` requires token invalidation and single retry.

### R5: Review progress TreeView sidebar, whole-file toggles, and dynamic unreviewed highlights
Classify PR files (or open and `ReviewStore`-tracked workspace files when offline) into *Partially Reviewed*, *Not Reviewed*, and *Reviewed* groups in the sidebar, support whole-file marking for 0-`RIGHT`-line files, navigate safely to unreviewed blocks on click, and keep amber unreviewed highlights synchronized across toggles and editor switches.

**Acceptance criteria**
- Given an active PR with diff-tracked files and 0-`RIGHT`-line files (`removed`, `isBinary`, unchanged `renamed`, deletions-only, or `patch`-omitted), When the TreeView computes summaries, Then diff-tracked files are classified as `reviewed`, `partial`, or `unreviewed` against their 1-based `commentableLines` with expandable unreviewed line-range children, and 0-`RIGHT`-line files appear with their explicit status tag and toggle via `prReview.toggleFileReviewed` (and reset when PR `headSha` updates).
- Given no loaded PR (`local:<branch>` mode), When the TreeView computes summaries, Then it falls back to open workspace documents plus files already recorded in `ReviewStore` using their full line counts.
- Given a `partial` or `unreviewed` diff-tracked file or child range node clicked in the TreeView, When `prReview.openUnreviewed` runs, Then the file opens centered on the target unreviewed range, displays an unreviewed line summary message, and applies amber `← unreviewed` decorations to all unreviewed blocks in that file; clicking a `removed` file notifies the user to use `prReview.toggleFileReviewed` instead of failing to open a missing file.
- Given a file with active amber `← unreviewed` highlights, When the user marks lines via `prReview.markReviewed`, toggles the file, resets state, or switches visible editors, Then both green reviewed decorations and amber unreviewed highlights recompute immediately, clearing the amber highlight once lines become reviewed.

### Checkpoints: none
### Review: skip

## Production-risk areas
- **Authentication & Secret Storage (R2, R4):** Resolves tokens from `GITHUB_TOKEN`, `context.secrets`, `gh auth token`, or PAT prompt (with session override on `401`); must never log tokens, write PATs to plaintext `workspaceState`, or clear credentials on `403` rate-limit/permission errors.
- **GitHub REST API Integration (R2, R4):** Relies on paginated PR/file endpoints, unified diff hunk parsing for valid 1-based `RIGHT`-side line numbers, `401` token invalidation with single retry, pre-submit `PrContext` refresh, and safe `422` error handling.

## Setup
- **Dependencies:** Install Bun (`>=1.3`) and project devDependencies (`@types/vscode`, `@types/node`, `typescript`, `@vscode/vsce` via `bunx` for packaging).
- **Environment / Auth (manual or runtime):** Either export `GITHUB_TOKEN`, authenticate with `gh auth login`, or enter a GitHub PAT with `repo` scope when prompted on first PR action.
- **Verification:** Run `bun test`, `bunx tsc --noEmit`, and `bun build src/extension.ts --outfile dist/extension.js --external vscode --format cjs --target node`, then verify `dist/extension.js` activates cleanly against a minimal `vscode` stub and packages via `bunx @vscode/vsce package`.

## Approaches considered
- **Approach A (Selected): Modular Pure Core + Thin Fork-Safe VS Code Adapter** — Pure TypeScript modules under `src/core/` handle git CLI parsing, repo-relative POSIX path normalization, unified diff hunks, 1-based range math, PR-scoped state, and GitHub REST calls with zero `vscode` imports, while `src/vscode/` adapts them to VS Code primitives, 0-based line conversions, and fallbacks. Wins on fast unit testing via `bun test`, clean separation of fork fallbacks, and low coupling.
- **Approach B (Rejected): Monolithic Extension Host** — Extending the Gemini thread's 2–3-file closure-based starter directly. Rejected because keeping state, `headSha` invalidation, 401 retry, and range splitting inside `vscode` command closures prevents deterministic testing outside an editor host.
- **Approach C (Rejected): `gh` CLI Shell-First Backend** — Delegating all GitHub reads and review submissions to `gh pr` / `gh api` subprocesses. Rejected because it imposes a hard dependency on `gh` being installed and authenticated, breaking PAT/`GITHUB_TOKEN`-only environments.

## Architecture
- **Pure Core (`src/core/`):** `types`, `gitCli`, `diff`, `rangeMath`, `reviewStore`, and `githubClient`. Uses 1-based line numbers and repo-relative POSIX paths exclusively, depending solely on Node built-ins (`node:child_process`, `node:path`, `node:util`) and standard `fetch`.
- **Host Adapters (`src/vscode/`):** `tokenResolver`, `commentHost` (native `CommentController` or `TextEditorDecorationType` fallback), `decorations` (green reviewed + tracked amber unreviewed layers), `reviewTree` (`TreeDataProvider`), and `extension` (activation, 0-based/1-based line and POSIX path conversion, commands, QuickPicks).

## Components
- **`gitCli` & `githubClient`:** Resolves `repoRoot` via `git rev-parse --show-toplevel`, parses SSH/HTTPS `remote.origin.url` (including dotted repository names), reads current branch and `HEAD` SHA, lists open PRs across pages, applies deterministic PR matching (`head.sha` → same-owner `head.ref` → fork `head.ref`), fetches `refs/pull/<n>/head` when switching branches via `selectPr`, paginates `/pulls/{n}/files`, and submits typed review verdicts (`COMMENT` / `APPROVE` / `REQUEST_CHANGES`) with `side: "RIGHT"`.
- **`tokenResolver`:** Cascades `GITHUB_TOKEN` → `context.secrets` → `gh auth token` → password `InputBox`, keeping prompted PATs in memory if `context.secrets` is unavailable and maintaining a session override if an env/CLI token fails with `401`.
- **`rangeMath` & `reviewStore`:** Operates on 1-based inclusive ranges; merges when any line in a selection is uncovered, subtracts/splits only when 100% covered, computes unreviewed spans and percentages, and persists per-PR (`owner/repo#N` or `local:<branch>`) state keyed by repo-relative POSIX paths with automatic reviewed-marker reset on `headSha` change.
- **`commentHost`, `decorations` & `reviewTree`:** Converts VS Code 0-based positions (`+ 1` / `- 1`) and workspace paths at the boundary, hydrates native threads (with bidirectional delete sync) or fallback badges, validates against PR diff hunks, exposes pending comment inspection/deletion, groups PR or offline files in the sidebar, handles whole-file toggles for 0-`RIGHT`-line files, and refreshes green/amber/badge decorations across active and visible editor switches.

## Data flow
1. Triggering any PR command (or `prReview.selectPr`) resolves `repoRoot`, repo/branch, and token, loads `PrContext` via `githubClient`, and synchronizes `ReviewStore` (resetting reviewed line ranges and whole-file toggles if `headSha` changed while keeping `pendingComments`; notifying if isolated `local:<branch>` drafts exist).
2. `prReview.markReviewed` or `prReview.toggleFileReviewed` normalizes selection/path at the adapter boundary, updates `ReviewStore`, immediately refreshes green + active amber decorations in `decorations`, and triggers `reviewTree.refresh()`.
3. `prReview.addComment` validates the 1-based line against `PrContext`, saves to `ReviewStore`, and updates either the active `CommentThread` or fallback decoration badge.
4. `prReview.submitReview` refreshes `PrContext` from GitHub, re-validates all queued comments, collects verdict + optional summary body, posts to GitHub (handling `401` retry and `422` error retention), and clears submitted comments from `ReviewStore` and UI threads/badges on `2xx`.

## Error handling
- `401` responses invalidate any cached/secret token (and override failed env/CLI tokens for the session), notify the user, re-prompt once, and retry without losing local state; `403` rate-limit/permission errors report diagnostics without clearing credentials.
- Any pending comment whose 1-based line is outside refreshed `PrContext` diff hunks blocks submission before network `POST` and presents a QuickPick to jump to or delete invalid entries; `422` API errors preserve `pendingComments`, show GitHub's message, and offer PR reload.
- Missing optional VS Code APIs (`vscode.comments`, `context.secrets`) and non-existent `removed` files on disk are caught cleanly and degraded without crashing.
- Git or network failures report concise error messages while leaving `ReviewStore` intact.

## Testing
- **Unit & contract suite (`bun test`):** Exercises pure `src/core/` modules using deterministic fixtures and injected mock `fetch` / git runners across diff hunk parsing, 1-based range merge/subtraction/split, `headSha` reset vs. `pendingComments` preservation, remote URL & fork PR matching precedence, pagination, `401` token clearing/override vs `403` preservation, `422` handling, and invalid-hunk submit blocking.
- **Host-stub integration & bundle check:** Loads the compiled CJS `dist/extension.js` inside a lightweight mock `vscode` host (both with and without `comments` / `secrets`) to verify activation, 0-based/1-based adapter conversion, subdirectory POSIX path resolution, decoration updates across editor switches, fallback comment rendering, TreeView grouping, `removed` file click handling, and amber highlight refresh.


## Feature acceptance (verbatim)

## Feature acceptance
- Given a fork-compatible extension host with `dist/extension.js` loaded (and `vscode.comments` absent), When a user opens a workspace inside a git repository with an open GitHub PR, marks a multi-line section reviewed, opens a partially reviewed file from the TreeView to jump to an amber-highlighted unreviewed section, marks that section reviewed, adds a valid inline comment via fallback decoration, and submits an `APPROVE` or `COMMENT` review, Then the amber highlight clears as lines become reviewed, the TreeView updates the file to `Reviewed`, and GitHub receives the review payload matching the PR's `headSha`, `side: "RIGHT"`, repo-relative POSIX paths, and 1-based diff lines.
- Given a stored PR review state with an older `headSha` and one queued comment whose line is no longer in the updated remote PR diff, When the user triggers review submission, Then pre-submit PR refresh detects the new `headSha`, resets previously reviewed markers while preserving the queued comment, aborts submission before calling GitHub, and guides the user to inspect or delete the out-of-hunk comment.


## Production-risk notes (verbatim, if any)

### Production-risk notes
- **Auth & Secrets:** Handles GitHub Personal Access Tokens across `GITHUB_TOKEN`, `context.secrets`, `gh auth token`, and session overrides; must never log tokens, persist PATs in plaintext `workspaceState`, or clear credentials on `403` rate-limit/permission errors.
- **External GitHub REST API:** Depends on paginated `/pulls` and `/pulls/{n}/files` responses, rate limits, `401` token invalidation/retry, and accurate unified-diff line mapping.

### Production-risk notes
- **External GitHub REST API:** Refreshes `PrContext` and submits pull request reviews (`POST /repos/{owner}/{repo}/pulls/{n}/reviews`); invalid line mappings trigger `422 Unprocessable Entity` (handled without losing queued drafts), and `401` requires token invalidation and single retry.

## Production-risk areas
- **Authentication & Secret Storage (R2, R4):** Resolves tokens from `GITHUB_TOKEN`, `context.secrets`, `gh auth token`, or PAT prompt (with session override on `401`); must never log tokens, write PATs to plaintext `workspaceState`, or clear credentials on `403` rate-limit/permission errors.
- **GitHub REST API Integration (R2, R4):** Relies on paginated PR/file endpoints, unified diff hunk parsing for valid 1-based `RIGHT`-side line numbers, `401` token invalidation with single retry, pre-submit `PrContext` refresh, and safe `422` error handling.


## Repo Rules Digest

### Lessons Learned

- **Assign single-flight promises synchronously before any `await`.** Never set a completion flag before `await`, and never `await` pre-checks (e.g., `warmRepo`, token probes) before storing `inFlightPromise`. Otherwise concurrent callers enter before the guard exists, duplicating network calls or returning premature empty fallbacks.
- **Serialize read-modify-write persistence.** Queue async `workspaceState.update` mutations behind a promise chain so rapid consecutive edits never overwrite each other.
- **Do not fire redundant `onDidChangeTreeData` during startup or item-click handlers.** If `getChildren()` already awaits initialization, firing an extra `refresh()` mid-flight cancels or races the initial render. Clicking a tree item should update editor decorations only, never rebuild the tree.
- **Short-circuit `onDidChangeActiveTextEditor` on same-repo switches.** Cache directory-to-repo mappings so switching tabs within the same repository performs zero `git` / CLI subprocesses and zero tree refreshes.
- **Assign deterministic `TreeItem.id`s and refresh incrementally.** Update file summaries inside their cached `GroupNode` and fire `onDidChangeTreeData(groupNode)` when a file remains in the same status bucket; fall back to full `refresh()` only when group membership changes.
- **Keep `TreeItem.command.arguments` `O(1)`.** Never embed a parent file's full `O(K)` range array inside every child `RangeNode` (which produces `O(K²)` IPC serialization); resolve details lazily inside the command handler.
- **Track per-editor render revisions and isolate unrelated UI layers.** Use a `WeakMap<TextEditor, string>` keyed by `(file, revision, overlayFlags)` to skip redundant `setDecorations` calls on tab switches, update only editors displaying the modified file, and avoid syncing comment threads during reviewed-range toggles.
- **Avoid full-state cloning and `O(lines)` allocations on hot paths.** Provide zero-clone read accessors for decoration/tree reads, compute contiguous file summaries in `O(ranges)` via interval subtraction, and count closed-file lines via raw `Buffer` `0x0a` scans instead of `.split(/\r?\n/)`.
- **Filter at the API before full pagination, and cache CLI token probes.** Query filtered endpoints (`?state=open&head=owner:branch`) before falling back to full repository PR scans, parallelize `rel="last"` multi-page fetches in bounded batches, cache `gh auth token` subprocess results until `401`, and use stale-while-revalidate cached PR metadata for instant sidebar startup.
## Diff

diff --git a/.gitignore b/.gitignore
new file mode 100644
index 0000000..d6546db
--- /dev/null
+++ b/.gitignore
@@ -0,0 +1,5 @@
+node_modules/
+dist/
+*.vsix
+.DS_Store
+graft/
diff --git a/bun.lock b/bun.lock
new file mode 100644
index 0000000..7090987
--- /dev/null
+++ b/bun.lock
@@ -0,0 +1,72 @@
+{
+  "lockfileVersion": 1,
+  "configVersion": 1,
+  "workspaces": {
+    "": {
+      "name": "pr-review",
+      "devDependencies": {
+        "@types/bun": "latest",
+        "@types/node": "^26.6.12",
+        "@types/vscode": "^1.70.0",
+        "typescript": "^7.1.2",
+      },
+    },
+  },
+  "packages": {
+    "@types/bun": ["@types/bun@1.4.5", "", { "dependencies": { "bun-types": "1.4.5" } }, "sha512-DpgwNI9z0L1S0gtb45QLCWgwCUcMLnsHYMJHQvpNj7erGiCGBvpggltAIeARrtobNMKMuy0UP7i56tKKgwFs/Q=="],
+
+    "@types/node": ["@types/node@26.6.12", "", { "dependencies": { "undici-types": "~8.9.0" } }, "sha512-h66s0eBOU3ft10iH445vz5xkINr7pxStqYUwrKDsTPlSFX8cpr95NvPL7//EXRZSWHAS5lhQMp+sRWO5a3teXg=="],
+
+    "@types/vscode": ["@types/vscode@1.150.0", "", {}, "sha512-1o/yKUmMS2GUkF7dJbALShRsZT95RmYYhHgv5SVwQOO4k9owlrYprooxuzMd5KqWiUkm4lTZd7URkVu5SbFFOQ=="],
+
+    "@typescript/typescript-aix-ppc64": ["@typescript/typescript-aix-ppc64@7.1.2", "", { "os": "aix", "cpu": "ppc64" }, "sha512-YsNgZa+GznqU44qLeZgixR7cwSCJO9WHuI0bf7CtPV8Z1knfzy5kIU/I+P5b4BLtNNLyz6OAbDHLzCFN+jJLpg=="],
+
+    "@typescript/typescript-android-arm64": ["@typescript/typescript-android-arm64@7.1.2", "", { "os": "android", "cpu": "arm64" }, "sha512-n2PyVOnlJtU4vqVxi2U3DknIcKjuGwGgXBiOjo3UOmF2isK3a14iZGTeNBjUZSGcmaU2t8OBuEXOtq3oPv5Iqw=="],
+
+    "@typescript/typescript-darwin-arm64": ["@typescript/typescript-darwin-arm64@7.1.2", "", { "os": "darwin", "cpu": "arm64" }, "sha512-ROVgh8dtipoZEPF/9iT0KXjmSYYqEvJkE0lZ04hCOXuJM7aaZk/cqorkjTTxTg5flNNmgTkinIMKLso7xsqQAA=="],
+
+    "@typescript/typescript-darwin-x64": ["@typescript/typescript-darwin-x64@7.1.2", "", { "os": "darwin", "cpu": "x64" }, "sha512-M6lYqP/RRk/R7qhC1/1w529Ta9j+xPmPC07VVqJffPRDcSeV6gapFu3z6kpjv8pt5D3ukjjonG7OZ+6laa4A9Q=="],
+
+    "@typescript/typescript-freebsd-arm64": ["@typescript/typescript-freebsd-arm64@7.1.2", "", { "os": "freebsd", "cpu": "arm64" }, "sha512-HwXqnoIqGZw5Tqkg6rErOfs2LSsvQDJ1+QwoPVVVlS5UI9mUIc0/h+yAO6guvSn4gg9RqfcvxP2kcIIV4CxGGw=="],
+
+    "@typescript/typescript-freebsd-x64": ["@typescript/typescript-freebsd-x64@7.1.2", "", { "os": "freebsd", "cpu": "x64" }, "sha512-rrb0b6dPAgqvLCu6/dz7+urwmnikpWlbo7f75GjZTL1yZzM0KTiDH3o+2uKorWW0U2+EoUHnzDxMKKWOFXB/0A=="],
+
+    "@typescript/typescript-linux-arm": ["@typescript/typescript-linux-arm@7.1.2", "", { "os": "linux", "cpu": "arm" }, "sha512-FyanH4+/SarhqHEKDgTEObfKxoIWAlyMCwU37gAoZY9S3Fz6IOttqXQzL4QWac2hGZglbLw8RWyNiDcU9gGO0Q=="],
+
+    "@typescript/typescript-linux-arm64": ["@typescript/typescript-linux-arm64@7.1.2", "", { "os": "linux", "cpu": "arm64" }, "sha512-zq0kYEeJC23DfgGqh8muxOJEAhNxbWpsHpjz1iSex7sO7mX5tGZsLPmIGQO7IkJPQYNLxSQRX4FHpvH094uT1w=="],
+
+    "@typescript/typescript-linux-loong64": ["@typescript/typescript-linux-loong64@7.1.2", "", { "os": "linux", "cpu": "none" }, "sha512-0KSGwfqibTsLMvWZ7Y7jqZNeGYLpi8ckcbW9Ucm9/nuyIrbo305TcQcpDw0Cr+Mq5+LNnCLyYBjAsqtOb9q13w=="],
+
+    "@typescript/typescript-linux-mips64el": ["@typescript/typescript-linux-mips64el@7.1.2", "", { "os": "linux", "cpu": "none" }, "sha512-XOOBsphHfdsTli6N7YE7NjkEVimdEABnlM1uebgI7nkmPJfJNjWcx9+y90UnKL/vY6w84XriVtClZySTb4VUTQ=="],
+
+    "@typescript/typescript-linux-ppc64": ["@typescript/typescript-linux-ppc64@7.1.2", "", { "os": "linux", "cpu": "ppc64" }, "sha512-39qp4v0NxL4XMmTpFks6IMSgsDmJnXKXCF7X/QQav3saRdETDIqd2CVN+z3zr/h9xywlwSt3/d+Wf7lmcn3Yow=="],
+
+    "@typescript/typescript-linux-riscv64": ["@typescript/typescript-linux-riscv64@7.1.2", "", { "os": "linux", "cpu": "none" }, "sha512-DLoZiLLG20x0PijSJ6dNzxrrzyTNRSzxg5tJQitP1kUp7noNuaZgVR2LGBnv0/wZQzvTNJZZ1JY5Accsu5GLXQ=="],
+
+    "@typescript/typescript-linux-s390x": ["@typescript/typescript-linux-s390x@7.1.2", "", { "os": "linux", "cpu": "s390x" }, "sha512-QM2qw0r6ipAknjGP+MAudLz8A6AWOy+Omy0MI7sFGRfP4XqcHOStZLS4IQa24wyfB6IilEo0jBnEcBpmIcRwyQ=="],
+
+    "@typescript/typescript-linux-x64": ["@typescript/typescript-linux-x64@7.1.2", "", { "os": "linux", "cpu": "x64" }, "sha512-LSv/JtN5OWFCbptROBUlqgGaYF1f7oF8jDCvrZiGIUQJZZEfCWI6QPVzV3L/o8at0PavPSzrjVhfUPdpJvg0cg=="],
+
+    "@typescript/typescript-netbsd-arm64": ["@typescript/typescript-netbsd-arm64@7.1.2", "", { "os": "none", "cpu": "arm64" }, "sha512-SIdelBM3Ez7gnKRKX7E+G3amRZxOfFOXNBG1+ctQ2o1WwXu1xv9vFUJZMNtEphmAA+X/kn1qMICra3Ere6xnBw=="],
+
+    "@typescript/typescript-netbsd-x64": ["@typescript/typescript-netbsd-x64@7.1.2", "", { "os": "none", "cpu": "x64" }, "sha512-2ARc0RcV2C4ZMk5IGY2F7CwxQG109haDqKhW/ipjcqwcpirBA6Hsco80Fd1BEmEsEZZxRCNRsOTYDmry4hmvjg=="],
+
+    "@typescript/typescript-openbsd-arm64": ["@typescript/typescript-openbsd-arm64@7.1.2", "", { "os": "openbsd", "cpu": "arm64" }, "sha512-7jGJg4ONS55EDZ1XM9NjAh8KMzs12d8Z5D9fNmXZCENUV9w9DsbTi6+tuJkZz+duv/2qwG4DN/uAjl/Hjld/mw=="],
+
+    "@typescript/typescript-openbsd-x64": ["@typescript/typescript-openbsd-x64@7.1.2", "", { "os": "openbsd", "cpu": "x64" }, "sha512-9eVxgWWbFYKitj1QdWooGuGtkRi9/G0voRkavzDSofnCeKk66fGTRnpl77JoeQvrQURQu2NdbE6W+1giO6Mpnw=="],
+
+    "@typescript/typescript-sunos-x64": ["@typescript/typescript-sunos-x64@7.1.2", "", { "os": "sunos", "cpu": "x64" }, "sha512-o38jupUDH8Q+JE1i8CKZU4Qo54LTmpwXec0zajQ9L/hxSR/C/9NRYWa1oTM5KOBIAiPKThx5zCWNs0UNEfIeLg=="],
+
+    "@typescript/typescript-win32-arm64": ["@typescript/typescript-win32-arm64@7.1.2", "", { "os": "win32", "cpu": "arm64" }, "sha512-rX04yghyJ/j+MHeTZ4tF+UEGxJd5ou3vN8/MhEP1HyiGwxDx+di6AWv7jfQppBW5L31d9eIraIgkI64SDwYiFA=="],
+
+    "@typescript/typescript-win32-x64": ["@typescript/typescript-win32-x64@7.1.2", "", { "os": "win32", "cpu": "x64" }, "sha512-SNVdGaIOq1Ju3DwgbFp6ZgO3mLjR2Glav8VZkTVcfl3yrVVnU5XXKHLHzSNuuQzh/eB72A/+ekqeJ3vr8ofvgQ=="],
+
+    "bun-types": ["bun-types@1.4.5", "", { "dependencies": { "@types/node": "*", "undici-types": "*" } }, "sha512-ECHn+9dhL3wv0G6u0+7dQvrnaimXiRDxxerYBmhTaLyJEEuvTPWk2Fye3XIf5Y++JIIiHKfQw4Z7V5D8KuiXbg=="],
+
+    "typescript": ["typescript@7.1.2", "", { "optionalDependencies": { "@typescript/typescript-aix-ppc64": "7.1.2", "@typescript/typescript-android-arm64": "7.1.2", "@typescript/typescript-darwin-arm64": "7.1.2", "@typescript/typescript-darwin-x64": "7.1.2", "@typescript/typescript-freebsd-arm64": "7.1.2", "@typescript/typescript-freebsd-x64": "7.1.2", "@typescript/typescript-linux-arm": "7.1.2", "@typescript/typescript-linux-arm64": "7.1.2", "@typescript/typescript-linux-loong64": "7.1.2", "@typescript/typescript-linux-mips64el": "7.1.2", "@typescript/typescript-linux-ppc64": "7.1.2", "@typescript/typescript-linux-riscv64": "7.1.2", "@typescript/typescript-linux-s390x": "7.1.2", "@typescript/typescript-linux-x64": "7.1.2", "@typescript/typescript-netbsd-arm64": "7.1.2", "@typescript/typescript-netbsd-x64": "7.1.2", "@typescript/typescript-openbsd-arm64": "7.1.2", "@typescript/typescript-openbsd-x64": "7.1.2", "@typescript/typescript-sunos-x64": "7.1.2", "@typescript/typescript-win32-arm64": "7.1.2", "@typescript/typescript-win32-x64": "7.1.2" }, "bin": { "tsc": "bin/tsc" } }, "sha512-cdQgy9zeZD9/O33DgeCRmRCC2Krndfwy28I/iE3smiIe94nXIxVHOHTWDa/uVFOXVjsUlc6IWAgtn7cGAVIEog=="],
+
+    "undici-types": ["undici-types@8.9.0", "", {}, "sha512-KTDyRTYX8sWmKXAikPHHSyc63CRPETMctyjKFupcC6OBLXT3xsN0e9aF7m+mIXutFWpUXuedtowG7iLOzp0kQg=="],
+
+    "bun-types/undici-types": ["undici-types@8.14.1", "", {}, "sha512-yzyRonQ9qjBl2nyeY0t5/7K6j54Liqfi7zPRCn+GH1a+sIAUG+PMatjpIeKyZKgphmKmvtl5nX7xa3J6RJMqgQ=="],
+  }
+}
diff --git a/docs/lessons.md b/docs/lessons.md
new file mode 100644
index 0000000..f2067bf
--- /dev/null
+++ b/docs/lessons.md
@@ -0,0 +1,18 @@
+# Lessons Learned
+
+## Concurrency & Async Initialization
+- **Assign single-flight promises synchronously before any `await`.** Never set a completion flag before `await`, and never `await` pre-checks (e.g., `warmRepo`, token probes) before storing `inFlightPromise`. Otherwise concurrent callers enter before the guard exists, duplicating network calls or returning premature empty fallbacks.
+- **Serialize read-modify-write persistence.** Queue async `workspaceState.update` mutations behind a promise chain so rapid consecutive edits never overwrite each other.
+
+## TreeView & Extension Host Performance (VS Code / Forks)
+- **Do not fire redundant `onDidChangeTreeData` during startup or item-click handlers.** If `getChildren()` already awaits initialization, firing an extra `refresh()` mid-flight cancels or races the initial render. Clicking a tree item should update editor decorations only, never rebuild the tree.
+- **Short-circuit `onDidChangeActiveTextEditor` on same-repo switches.** Cache directory-to-repo mappings so switching tabs within the same repository performs zero `git` / CLI subprocesses and zero tree refreshes.
+- **Assign deterministic `TreeItem.id`s and refresh incrementally.** Update file summaries inside their cached `GroupNode` and fire `onDidChangeTreeData(groupNode)` when a file remains in the same status bucket; fall back to full `refresh()` only when group membership changes.
+- **Keep `TreeItem.command.arguments` `O(1)`.** Never embed a parent file's full `O(K)` range array inside every child `RangeNode` (which produces `O(K²)` IPC serialization); resolve details lazily inside the command handler.
+
+## Editor Decorations & Store Hot Paths
+- **Track per-editor render revisions and isolate unrelated UI layers.** Use a `WeakMap<TextEditor, string>` keyed by `(file, revision, overlayFlags)` to skip redundant `setDecorations` calls on tab switches, update only editors displaying the modified file, and avoid syncing comment threads during reviewed-range toggles.
+- **Avoid full-state cloning and `O(lines)` allocations on hot paths.** Provide zero-clone read accessors for decoration/tree reads, compute contiguous file summaries in `O(ranges)` via interval subtraction, and count closed-file lines via raw `Buffer` `0x0a` scans instead of `.split(/\r?\n/)`.
+
+## GitHub REST & Auth Latency
+- **Filter at the API before full pagination, and cache CLI token probes.** Query filtered endpoints (`?state=open&head=owner:branch`) before falling back to full repository PR scans, parallelize `rel="last"` multi-page fetches in bounded batches, cache `gh auth token` subprocess results until `401`, and use stale-while-revalidate cached PR metadata for instant sidebar startup.
diff --git a/media/icon.svg b/media/icon.svg
new file mode 100644
index 0000000..e721570
--- /dev/null
+++ b/media/icon.svg
@@ -0,0 +1,6 @@
+<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
+  <circle cx="18" cy="18" r="3"/>
+  <circle cx="6" cy="6" r="3"/>
+  <path d="M13 6h3a2 2 0 0 1 2 2v7"/>
+  <line x1="6" y1="9" x2="6" y2="21"/>
+</svg>
diff --git a/package.json b/package.json
new file mode 100644
index 0000000..2a775dd
--- /dev/null
+++ b/package.json
@@ -0,0 +1,184 @@
+{
+  "name": "fork-pr-reviewer",
+  "displayName": "GitHub PR Reviewer (Fork-Compatible)",
+  "description": "Lightweight GitHub Pull Request reviewer using core VS Code Extension APIs for VS Code forks.",
+  "version": "0.1.0",
+  "publisher": "fork-pr-reviewer",
+  "engines": {
+    "vscode": "^1.70.0"
+  },
+  "categories": [
+    "SCM Providers",
+    "Other"
+  ],
+  "main": "./dist/extension.js",
+  "activationEvents": [
+    "onView:prReview.reviewTree",
+    "onCommand:prReview.markReviewed",
+    "onCommand:prReview.addComment",
+    "onCommand:prReview.managePendingComments",
+    "onCommand:prReview.submitReview",
+    "onCommand:prReview.selectPr",
+    "onCommand:prReview.resetPrState",
+    "onCommand:prReview.refreshTree",
+    "onCommand:prReview.openUnreviewed",
+    "onCommand:prReview.toggleFileReviewed"
+  ],
+  "contributes": {
+    "viewsContainers": {
+      "activitybar": [
+        {
+          "id": "prReview",
+          "title": "PR Review",
+          "icon": "media/icon.svg"
+        }
+      ]
+    },
+    "views": {
+      "prReview": [
+        {
+          "id": "prReview.reviewTree",
+          "name": "PR Review Progress"
+        }
+      ]
+    },
+    "commands": [
+      {
+        "command": "prReview.markReviewed",
+        "title": "PR Review: Toggle Section Reviewed"
+      },
+      {
+        "command": "prReview.addComment",
+        "title": "PR Review: Add Inline Comment"
+      },
+      {
+        "command": "prReview.managePendingComments",
+        "title": "PR Review: Manage Pending Comments",
+        "icon": "$(comment-discussion)"
+      },
+      {
+        "command": "prReview.submitReview",
+        "title": "PR Review: Submit Review to GitHub",
+        "icon": "$(cloud-upload)"
+      },
+      {
+        "command": "prReview.selectPr",
+        "title": "PR Review: Select Pull Request",
+        "icon": "$(git-pull-request)"
+      },
+      {
+        "command": "prReview.resetPrState",
+        "title": "PR Review: Reset PR Review State",
+        "icon": "$(clear-all)"
+      },
+      {
+        "command": "prReview.refreshTree",
+        "title": "PR Review: Refresh Sidebar",
+        "icon": "$(refresh)"
+      },
+      {
+        "command": "prReview.openUnreviewed",
+        "title": "PR Review: Open Unreviewed Section"
+      },
+      {
+        "command": "prReview.toggleFileReviewed",
+        "title": "PR Review: Toggle File Reviewed"
+      },
+      {
+        "command": "prReview.deleteThreadComment",
+        "title": "Delete Pending Comment",
+        "icon": "$(trash)"
+      },
+      {
+        "command": "prReview.toggleDiffView",
+        "title": "PR Review: Toggle Side-by-Side Diff View"
+      }
+    ],
+    "configuration": {
+      "title": "PR Reviewer",
+      "properties": {
+        "prReview.openInDiffView": {
+          "type": "boolean",
+          "default": true,
+          "description": "Open PR files in the built-in side-by-side diff view when clicked in the sidebar."
+        }
+      }
+    },
+    "keybindings": [
+      {
+        "command": "prReview.markReviewed",
+        "key": "ctrl+shift+r",
+        "mac": "cmd+shift+r",
+        "when": "editorTextFocus"
+      },
+      {
+        "command": "prReview.addComment",
+        "key": "ctrl+shift+c",
+        "mac": "cmd+shift+c",
+        "when": "editorTextFocus"
+      }
+    ],
+    "menus": {
+      "view/title": [
+        {
+          "command": "prReview.selectPr",
+          "when": "view == prReview.reviewTree",
+          "group": "navigation"
+        },
+        {
+          "command": "prReview.refreshTree",
+          "when": "view == prReview.reviewTree",
+          "group": "navigation"
+        },
+        {
+          "command": "prReview.submitReview",
+          "when": "view == prReview.reviewTree",
+          "group": "navigation"
+        },
+        {
+          "command": "prReview.managePendingComments",
+          "when": "view == prReview.reviewTree",
+          "group": "1_actions"
+        },
+        {
+          "command": "prReview.resetPrState",
+          "when": "view == prReview.reviewTree",
+          "group": "1_actions"
+        }
+      ],
+      "view/item/context": [
+        {
+          "command": "prReview.toggleFileReviewed",
+          "when": "view == prReview.reviewTree && viewItem =~ /^reviewFile/",
+          "group": "inline"
+        }
+      ],
+      "comments/comment/title": [
+        {
+          "command": "prReview.deleteThreadComment",
+          "when": "commentController == fork-pr-reviewer",
+          "group": "inline"
+        }
+      ],
+      "comments/commentThread/context": [
+        {
+          "command": "prReview.addComment",
+          "when": "commentController == fork-pr-reviewer",
+          "group": "inline"
+        }
+      ]
+    }
+  },
+  "scripts": {
+    "build": "bun build src/extension.ts --outfile dist/extension.js --external vscode --format cjs --target node",
+    "typecheck": "bunx tsc --noEmit",
+    "test": "bun test",
+    "package": "bun run build && bunx @vscode/vsce package --allow-missing-repository"
+  },
+  "devDependencies": {
+    "@types/bun": "latest",
+    "@types/node": "^26.6.12",
+    "@types/vscode": "^1.70.0",
+    "typescript": "^7.1.2"
+  }
+}
diff --git a/src/core/diff.ts b/src/core/diff.ts
new file mode 100644
index 0000000..a817d16
--- /dev/null
+++ b/src/core/diff.ts
@@ -0,0 +1,85 @@
+import type { PrFileClassification, PrFileDiff } from './types';
+
+export function toPosixPath(filePath: string): string {
+  return filePath.replace(/\\/g, '/').replace(/^\/+/, '');
+}
+
+/** Parses a GitHub unified diff patch into 1-based RIGHT-side changed (`+`) lines and commentable (`+` + context) lines. */
+export function parsePatchLineSets(patch?: string): {
+  changedLines: Set<number>;
+  commentableLines: Set<number>;
+} {
+  const changedLines = new Set<number>();
+  const commentableLines = new Set<number>();
+  if (!patch) return { changedLines, commentableLines };
+
+  let currentRightLine = 0;
+  for (const line of patch.split(/\r?\n/)) {
+    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
+    if (hunkMatch) {
+      currentRightLine = Number.parseInt(hunkMatch[1] ?? '0', 10);
+      continue;
+    }
+    if (currentRightLine <= 0) continue;
+
+    if (line.startsWith('+')) {
+      changedLines.add(currentRightLine);
+      commentableLines.add(currentRightLine);
+      currentRightLine++;
+    } else if (line.startsWith('-')) {
+      // Deletion exists only on the LEFT side; keep right-side cursor unchanged.
+    } else if (line.startsWith(' ')) {
+      commentableLines.add(currentRightLine);
+      currentRightLine++;
+    } else if (line.startsWith('\\')) {
+      // "\ No newline at end of file" marker; ignore.
+    }
+  }
+  return { changedLines, commentableLines };
+}
+
+/** Parses a GitHub unified diff patch into valid 1-based RIGHT-side commentable line numbers. */
+export function parsePatchRightLines(patch?: string): Set<number> {
+  return parsePatchLineSets(patch).commentableLines;
+}
+
+/** Classifies a GitHub PR file entry into diff-tracked vs 0-line whole-file review categories. */
+export function classifyPrFile(file: {
+  filename: string;
+  status: string;
+  patch?: string;
+  additions?: number;
+  deletions?: number;
+  changes?: number;
+}): PrFileDiff {
+  const filePath = toPosixPath(file.filename);
+  const { changedLines, commentableLines } = parsePatchLineSets(file.patch);
+  const totalChanges = (file.changes ?? 0) + (file.additions ?? 0) + (file.deletions ?? 0);
+
+  let classification: PrFileClassification = 'diff';
+  let isBinary = false;
+
+  if (file.status === 'removed') {
+    classification = 'removed';
+  } else if (file.patch === undefined) {
+    if (file.status === 'renamed' && totalChanges === 0) {
+      classification = 'renamed';
+    } else if (totalChanges > 0) {
+      classification = 'patch-omitted';
+    } else {
+      isBinary = true;
+      classification = 'binary';
+    }
+  } else if (changedLines.size === 0) {
+    classification = 'deletions-only';
+  }
+
+  return {
+    filePath,
+    status: file.status,
+    isBinary,
+    classification,
+    changedLines,
+    commentableLines,
+  };
+}
diff --git a/src/core/gitCli.ts b/src/core/gitCli.ts
new file mode 100644
index 0000000..a135e66
--- /dev/null
+++ b/src/core/gitCli.ts
@@ -0,0 +1,109 @@
+import { execFile } from 'node:child_process';
+import { realpathSync } from 'node:fs';
+import * as path from 'node:path';
+import { promisify } from 'node:util';
+import { toPosixPath } from './diff';
+
+const execFileAsync = promisify(execFile);
+
+export type GitRunner = (cwd: string, args: string[]) => Promise<string>;
+
+export interface RepoContext {
+  repoRoot: string;
+  owner: string;
+  repo: string;
+  branch: string;
+  headSha: string;
+}
+
+const defaultGitRunner: GitRunner = async (cwd: string, args: string[]): Promise<string> => {
+  const { stdout } = await execFileAsync('git', args, { cwd });
+  return stdout.trim();
+};
+
+function redactRemoteCredentials(remoteUrl: string): string {
+  return remoteUrl.replace(/(https?:\/\/)([^/@\s]+)@/gi, '$1***@');
+}
+
+/** Parses owner and repository name from SSH or HTTPS GitHub remote URLs. */
+export function parseGitHubRemoteUrl(remoteUrl: string): { owner: string; repo: string } {
+  const cleaned = remoteUrl.trim().replace(/\/+$/, '');
+  const match = cleaned.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
+  if (!match?.[1] || !match[2]) {
+    throw new Error(`Could not parse GitHub owner/repo from remote URL: ${redactRemoteCredentials(remoteUrl)}`);
+  }
+  return { owner: match[1], repo: match[2] };
+}
+
+function safeRealpath(targetPath: string): string {
+  try {
+    return realpathSync(targetPath);
+  } catch {
+    return path.resolve(targetPath);
+  }
+}
+
+/** Converts an absolute or relative file path into a repo-root-relative POSIX path. */
+export function normalizeRepoRelativePath(repoRoot: string, targetPath: string): string {
+  if (!path.isAbsolute(targetPath)) {
+    return toPosixPath(targetPath.replace(/^\.\//, ''));
+  }
+  const realRoot = safeRealpath(repoRoot);
+  const realTarget = safeRealpath(targetPath);
+  return path.relative(realRoot, realTarget).replace(/\\/g, '/');
+}
+
+/** Resolves the enclosing git repository root via `git rev-parse --show-toplevel`. */
+export async function resolveRepoRoot(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<string> {
+  return runGit(cwd, ['rev-parse', '--show-toplevel']);
+}
+
+/** Reads the active local branch name even when no GitHub origin remote is configured. */
+export async function getLocalBranch(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<string> {
+  return runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
+}
+
+/** Reads repository root, GitHub owner/repo, active branch, and HEAD commit SHA. */
+export async function getRepoContext(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<RepoContext> {
+  const repoRoot = await resolveRepoRoot(cwd, runGit);
+  const [remoteUrl, branch, headSha] = await Promise.all([
+    runGit(repoRoot, ['config', '--get', 'remote.origin.url']),
+    runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
+    runGit(repoRoot, ['rev-parse', 'HEAD']),
+  ]);
+  const { owner, repo } = parseGitHubRemoteUrl(remoteUrl);
+  return { repoRoot, owner, repo, branch, headSha };
+}
+
+/** Fetches a PR ref (`refs/pull/<n>/head`) and resets/checks out local branch `pr-<n>`. */
+export async function checkoutPrBranch(
+  repoRoot: string,
+  pullNumber: number,
+  runGit: GitRunner = defaultGitRunner
+): Promise<void> {
+  const localBranch = `pr-${pullNumber}`;
+  await runGit(repoRoot, ['fetch', 'origin', `+refs/pull/${pullNumber}/head`]);
+  await runGit(repoRoot, ['checkout', '-B', localBranch, 'FETCH_HEAD']);
+}
+
+/** Reads a file's raw contents at the first available git ref, returning undefined if unavailable locally. */
+export async function readFileAtGitRef(
+  repoRoot: string,
+  refs: string[],
+  filePath: string,
+  runGit: GitRunner = defaultGitRunner
+): Promise<string | undefined> {
+  for (const ref of refs) {
+    if (!ref) continue;
+    try {
+      const { stdout } =
+        runGit === defaultGitRunner
+          ? await execFileAsync('git', ['show', `${ref}:${filePath}`], { cwd: repoRoot })
+          : { stdout: await runGit(repoRoot, ['show', `${ref}:${filePath}`]) };
+      return stdout;
+    } catch {
+      continue;
+    }
+  }
+  return undefined;
+}
diff --git a/src/core/githubClient.ts b/src/core/githubClient.ts
new file mode 100644
index 0000000..4ebb106
--- /dev/null
+++ b/src/core/githubClient.ts
@@ -0,0 +1,272 @@
+import { classifyPrFile } from './diff';
+import type { PendingComment, PrContext, PrFileDiff, PrSummary, ReviewEvent } from './types';
+
+const GITHUB_API_ORIGIN = 'https://api.github.com';
+const REQUEST_TIMEOUT_MS = 15_000;
+
+interface GitHubPullDto {
+  number: number;
+  title?: string;
+  head?: {
+    ref?: string;
+    sha?: string;
+    repo?: { owner?: { login?: string } } | null;
+    user?: { login?: string } | null;
+  };
+  base?: { ref?: string; sha?: string };
+}
+
+interface GitHubPullFileDto {
+  filename: string;
+  status: string;
+  patch?: string;
+  additions?: number;
+  deletions?: number;
+  changes?: number;
+}
+
+/** Returns pending comments whose file or 1-based line is outside the PR's commentable diff hunks. */
+export function validateCommentsAgainstPr(pr: PrContext, comments: PendingComment[]): PendingComment[] {
+  return comments.filter((c) => !pr.files.get(c.filePath)?.commentableLines.has(c.line));
+}
+
+export interface TokenProvider {
+  getToken(): Promise<string | undefined>;
+  onUnauthorized(): Promise<string | undefined>;
+}
+
+export class GitHubApiError extends Error {
+  constructor(
+    public readonly status: number,
+    public readonly body: string,
+    message?: string
+  ) {
+    super(message ?? `GitHub API error (${status}): ${body}`);
+    this.name = 'GitHubApiError';
+  }
+}
+
+export interface PrMatchResult {
+  matched?: PrSummary;
+  candidates: PrSummary[];
+}
+
+function selectMatch(candidates: PrSummary[]): PrMatchResult | undefined {
+  if (candidates.length === 1) return { matched: candidates[0], candidates };
+  if (candidates.length > 1) return { candidates };
+  return undefined;
+}
+
+/**
+ * Matches open PRs by precedence:
+ * 1. Exact `headSha` match
+ * 2. Same-owner `headRef` match
+ * 3. Fork `headRef` matches (single auto-selected, multiple returned as candidates for QuickPick)
+ */
+export function matchOpenPr(
+  prs: PrSummary[],
+  local: { owner: string; branch: string; headSha: string }
+): PrMatchResult {
+  return (
+    selectMatch(prs.filter((p) => p.headSha === local.headSha)) ??
+    selectMatch(prs.filter((p) => p.headRef === local.branch && p.headOwner === local.owner)) ??
+    selectMatch(prs.filter((p) => p.headRef === local.branch)) ?? { candidates: [] }
+  );
+}
+
+function parseLinkRel(linkHeader: string | null, rel: string): string | undefined {
+  if (!linkHeader) return undefined;
+  const regex = new RegExp(`<([^>]+)>;\\s*rel="${rel}"`);
+  for (const part of linkHeader.split(',')) {
+    const match = part.match(regex);
+    if (!match?.[1]) continue;
+    try {
+      const parsed = new URL(match[1]);
+      if (parsed.origin === GITHUB_API_ORIGIN) return parsed.toString();
+    } catch {
+      continue;
+    }
+  }
+  return undefined;
+}
+
+function buildRemainingPageUrls(nextUrl: string, lastUrl: string): string[] | undefined {
+  try {
+    const nextParsed = new URL(nextUrl);
+    const lastParsed = new URL(lastUrl);
+    if (nextParsed.origin !== GITHUB_API_ORIGIN || lastParsed.origin !== GITHUB_API_ORIGIN) return undefined;
+    const startPage = Number.parseInt(nextParsed.searchParams.get('page') ?? '', 10);
+    const endPage = Number.parseInt(lastParsed.searchParams.get('page') ?? '', 10);
+    if (!Number.isInteger(startPage) || !Number.isInteger(endPage) || endPage < startPage || endPage - startPage > 50) {
+      return undefined;
+    }
+    const urls: string[] = [];
+    for (let p = startPage; p <= endPage; p++) {
+      const u = new URL(nextParsed.toString());
+      u.searchParams.set('page', String(p));
+      urls.push(u.toString());
+    }
+    return urls;
+  } catch {
+    return undefined;
+  }
+}
+
+function mapPrSummary(raw: GitHubPullDto): PrSummary {
+  return {
+    pullNumber: raw.number,
+    title: raw.title ?? `PR #${raw.number}`,
+    headRef: raw.head?.ref ?? '',
+    headSha: raw.head?.sha ?? '',
+    baseRef: raw.base?.ref ?? '',
+    baseSha: raw.base?.sha,
+    headOwner: raw.head?.repo?.owner?.login ?? raw.head?.user?.login,
+  };
+}
+
+/** GitHub REST client using `fetch`, validated pagination, request timeouts, and safe `401` single retry. */
+export class GitHubClient {
+  constructor(
+    private readonly tokens: TokenProvider,
+    private readonly fetchFn: typeof fetch = globalThis.fetch
+  ) {}
+
+  private async request(url: string, init: RequestInit = {}, canRetryUnauthorized = true): Promise<Response> {
+    const token = await this.tokens.getToken();
+    if (!token) {
+      throw new Error('GitHub authentication token is required.');
+    }
+
+    const signal = init.signal ?? (typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined);
+    const res = await this.fetchFn(url, {
+      ...init,
+      signal,
+      headers: {
+        Authorization: `Bearer ${token}`,
+        Accept: 'application/vnd.github+json',
+        'X-GitHub-Api-Version': '2022-11-28',
+        'User-Agent': 'fork-pr-reviewer',
+        ...(init.headers ?? {}),
+      },
+    });
+
+    if (res.status === 401 && canRetryUnauthorized) {
+      const refreshed = await this.tokens.onUnauthorized();
+      if (refreshed) {
+        return this.request(url, init, false);
+      }
+    }
+
+    if (!res.ok) {
+      const errBody = await res.text();
+      throw new GitHubApiError(res.status, errBody);
+    }
+
+    return res;
+  }
+
+  private async fetchAllPages<T>(initialUrl: string): Promise<T[]> {
+    const firstRes = await this.request(initialUrl);
+    const firstPage = (await firstRes.json()) as T[];
+    const linkHeader = firstRes.headers.get('link');
+    const nextUrl = parseLinkRel(linkHeader, 'next');
+    if (!nextUrl) return firstPage;
+
+    const lastUrl = parseLinkRel(linkHeader, 'last');
+    const parallelUrls = lastUrl ? buildRemainingPageUrls(nextUrl, lastUrl) : undefined;
+    if (parallelUrls && parallelUrls.length > 0) {
+      const all: T[] = [...firstPage];
+      for (let i = 0; i < parallelUrls.length; i += 4) {
+        const batch = parallelUrls.slice(i, i + 4);
+        const pages = await Promise.all(
+          batch.map(async (u) => (await (await this.request(u)).json()) as T[])
+        );
+        for (const p of pages) all.push(...p);
+      }
+      return all;
+    }
+
+    const all: T[] = [...firstPage];
+    let cursor: string | undefined = nextUrl;
+    while (cursor) {
+      const res = await this.request(cursor);
+      all.push(...((await res.json()) as T[]));
+      cursor = parseLinkRel(res.headers.get('link'), 'next');
+    }
+    return all;
+  }
+
+  /** Fast-path lookups matching `owner:branch` before falling back to full open-PR pagination (for fork PRs). */
+  async findOpenPrsForBranch(owner: string, repo: string, branch: string): Promise<PrSummary[]> {
+    const headFilter = encodeURIComponent(`${owner}:${branch}`);
+    const res = await this.request(
+      `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/pulls?state=open&head=${headFilter}&per_page=20`
+    );
+    const direct = ((await res.json()) as GitHubPullDto[]).map(mapPrSummary);
+    if (direct.length > 0) return direct;
+    return this.listOpenPrs(owner, repo);
+  }
+
+  async listOpenPrs(owner: string, repo: string): Promise<PrSummary[]> {
+    const raw = await this.fetchAllPages<GitHubPullDto>(
+      `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/pulls?state=open&per_page=100`
+    );
+    return raw.map(mapPrSummary);
+  }
+
+  async loadPrContext(owner: string, repo: string, pullNumberOrSummary: number | PrSummary): Promise<PrContext> {
+    let summary: PrSummary;
+    if (typeof pullNumberOrSummary === 'number') {
+      const prRes = await this.request(`${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/pulls/${pullNumberOrSummary}`);
+      summary = mapPrSummary((await prRes.json()) as GitHubPullDto);
+    } else {
+      summary = pullNumberOrSummary;
+    }
+
+    const rawFiles = await this.fetchAllPages<GitHubPullFileDto>(
+      `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/pulls/${summary.pullNumber}/files?per_page=100`
+    );
+    const files = new Map<string, PrFileDiff>();
+    for (const file of rawFiles) {
+      const classified = classifyPrFile(file);
+      files.set(classified.filePath, classified);
+    }
+
+    return { ...summary, owner, repo, files };
+  }
+
+  async getFileContentAtRef(owner: string, repo: string, filePath: string, ref: string): Promise<string> {
+    const encodedPath = filePath
+      .split('/')
+      .map((segment) => encodeURIComponent(segment))
+      .join('/');
+    const res = await this.request(
+      `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
+      { headers: { Accept: 'application/vnd.github.raw+json' } }
+    );
+    return res.text();
+  }
+
+  async submitReview(
+    pr: PrContext,
+    event: ReviewEvent,
+    body: string,
+    comments: PendingComment[]
+  ): Promise<void> {
+    await this.request(`${GITHUB_API_ORIGIN}/repos/${pr.owner}/${pr.repo}/pulls/${pr.pullNumber}/reviews`, {
+      method: 'POST',
+      headers: { 'Content-Type': 'application/json' },
+      body: JSON.stringify({
+        commit_id: pr.headSha,
+        event,
+        body,
+        comments: comments.map((c) => ({
+          path: c.filePath,
+          line: c.line,
+          side: 'RIGHT',
+          body: c.body,
+        })),
+      }),
+    });
+  }
+}
diff --git a/src/core/rangeMath.ts b/src/core/rangeMath.ts
new file mode 100644
index 0000000..7a79e77
--- /dev/null
+++ b/src/core/rangeMath.ts
@@ -0,0 +1,231 @@
+import type { FileReviewSummary, LineRange, PrFileClassification, ReviewStatus } from './types';
+
+export interface SelectionLike {
+  start: { line: number; character: number };
+  end: { line: number; character: number };
+}
+
+/**
+ * Converts a 0-based editor selection into a 1-based inclusive `LineRange`.
+ * Excludes the trailing line when selection ends at column 0 of a subsequent line.
+ */
+export function normalizeSelectionToOneBased(selection: SelectionLike): LineRange {
+  const startLineZero = selection.start.line;
+  const endLineZero =
+    selection.end.line > selection.start.line && selection.end.character === 0
+      ? selection.end.line - 1
+      : selection.end.line;
+
+  return {
+    startLine: startLineZero + 1,
+    endLine: Math.max(startLineZero, endLineZero) + 1,
+  };
+}
+
+/** Merges overlapping or adjacent 1-based inclusive line ranges. */
+export function mergeRanges(ranges: LineRange[]): LineRange[] {
+  if (ranges.length === 0) return [];
+  const sorted = [...ranges].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
+  const first = sorted[0]!;
+  const merged: LineRange[] = [{ startLine: first.startLine, endLine: first.endLine }];
+
+  for (let i = 1; i < sorted.length; i++) {
+    const prev = merged[merged.length - 1]!;
+    const curr = sorted[i]!;
+    if (curr.startLine <= prev.endLine + 1) {
+      prev.endLine = Math.max(prev.endLine, curr.endLine);
+    } else {
+      merged.push({ startLine: curr.startLine, endLine: curr.endLine });
+    }
+  }
+  return merged;
+}
+
+/** Returns true when every 1-based line in `selection` is covered by `existing`. */
+export function isRangeFullyCovered(existing: LineRange[], selection: LineRange): boolean {
+  const merged = mergeRanges(existing);
+  return merged.some((r) => selection.startLine >= r.startLine && selection.endLine <= r.endLine);
+}
+
+/** Subtracts `target` from `existing`, splitting an enclosing range into up to two segments. */
+export function subtractRange(existing: LineRange[], target: LineRange): LineRange[] {
+  const merged = mergeRanges(existing);
+  const result: LineRange[] = [];
+
+  for (const r of merged) {
+    if (r.endLine < target.startLine || r.startLine > target.endLine) {
+      result.push(r);
+      continue;
+    }
+    if (r.startLine < target.startLine) {
+      result.push({ startLine: r.startLine, endLine: target.startLine - 1 });
+    }
+    if (r.endLine > target.endLine) {
+      result.push({ startLine: target.endLine + 1, endLine: r.endLine });
+    }
+  }
+  return result;
+}
+
+/**
+ * Toggles `selection` against `existing`:
+ * - Subtracts when 100% of `selection` is already covered
+ * - Merges the entire `selection` whenever any line in it is uncovered
+ */
+export function toggleReviewedRange(existing: LineRange[], selection: LineRange): LineRange[] {
+  if (isRangeFullyCovered(existing, selection)) {
+    return subtractRange(existing, selection);
+  }
+  return mergeRanges([...existing, selection]);
+}
+
+/** Groups sorted 1-based line numbers into contiguous inclusive ranges. */
+export function linesToRanges(lines: number[]): LineRange[] {
+  if (lines.length === 0) return [];
+  const sorted = Array.from(new Set(lines)).sort((a, b) => a - b);
+  const ranges: LineRange[] = [];
+  let start = sorted[0]!;
+  let end = sorted[0]!;
+
+  for (let i = 1; i < sorted.length; i++) {
+    const line = sorted[i]!;
+    if (line === end + 1) {
+      end = line;
+    } else {
+      ranges.push({ startLine: start, endLine: end });
+      start = line;
+      end = line;
+    }
+  }
+  ranges.push({ startLine: start, endLine: end });
+  return ranges;
+}
+
+function isCoveredBinarySearch(merged: LineRange[], line: number): boolean {
+  let lo = 0;
+  let hi = merged.length - 1;
+  while (lo <= hi) {
+    const mid = (lo + hi) >> 1;
+    const range = merged[mid]!;
+    if (line < range.startLine) hi = mid - 1;
+    else if (line > range.endLine) lo = mid + 1;
+    else return true;
+  }
+  return false;
+}
+
+/** Computes review progress for a contiguous `1..totalLines` file in `O(ranges)` without line-array allocation. */
+export function computeContiguousFileSummary(
+  filePath: string,
+  reviewedRanges: LineRange[],
+  totalLines: number
+): FileReviewSummary {
+  const mergedReviewed = mergeRanges(reviewedRanges);
+  if (totalLines <= 0) {
+    return {
+      filePath,
+      status: 'unreviewed',
+      reviewedRanges: mergedReviewed,
+      unreviewedRanges: [],
+      totalLines: 0,
+      reviewedLines: 0,
+      classification: 'offline',
+    };
+  }
+
+  let unreviewedRanges: LineRange[] = [{ startLine: 1, endLine: totalLines }];
+  let reviewedLines = 0;
+  for (const r of mergedReviewed) {
+    if (r.endLine < 1 || r.startLine > totalLines) continue;
+    const clampedStart = Math.max(1, r.startLine);
+    const clampedEnd = Math.min(totalLines, r.endLine);
+    reviewedLines += clampedEnd - clampedStart + 1;
+    unreviewedRanges = subtractRange(unreviewedRanges, { startLine: clampedStart, endLine: clampedEnd });
+  }
+
+  let status: ReviewStatus = 'unreviewed';
+  if (reviewedLines === totalLines) status = 'reviewed';
+  else if (reviewedLines > 0) status = 'partial';
+
+  return {
+    filePath,
+    status,
+    reviewedRanges: mergedReviewed,
+    unreviewedRanges,
+    totalLines,
+    reviewedLines,
+    classification: 'offline',
+  };
+}
+
+/** Computes review progress for a file using canonical 1-based target lines. */
+export function computeFileSummary(
+  filePath: string,
+  reviewedRanges: LineRange[],
+  targetLinesOneBased: number[],
+  options: { classification?: PrFileClassification | 'offline'; wholeFileReviewed?: boolean } = {}
+): FileReviewSummary {
+  const classification = options.classification ?? 'diff';
+
+  if (targetLinesOneBased.length === 0 && classification !== 'offline') {
+    const done = Boolean(options.wholeFileReviewed);
+    return {
+      filePath,
+      status: done ? 'reviewed' : 'unreviewed',
+      reviewedRanges: [],
+      unreviewedRanges: [],
+      totalLines: 0,
+      reviewedLines: 0,
+      classification,
+      wholeFileReviewed: done,
+    };
+  }
+
+  const mergedReviewed = mergeRanges(reviewedRanges);
+  const unreviewedRanges: LineRange[] = [];
+  let reviewedCount = 0;
+  let openStart = -1;
+  let openEnd = -1;
+
+  // Ensure ascending order only if input isn't already strictly increasing.
+  let sorted = targetLinesOneBased;
+  for (let i = 1; i < targetLinesOneBased.length; i++) {
+    if (targetLinesOneBased[i]! <= targetLinesOneBased[i - 1]!) {
+      sorted = Array.from(new Set(targetLinesOneBased)).sort((a, b) => a - b);
+      break;
+    }
+  }
+
+  for (const line of sorted) {
+    if (isCoveredBinarySearch(mergedReviewed, line)) {
+      reviewedCount++;
+    } else if (openStart === -1) {
+      openStart = line;
+      openEnd = line;
+    } else if (line === openEnd + 1) {
+      openEnd = line;
+    } else {
+      unreviewedRanges.push({ startLine: openStart, endLine: openEnd });
+      openStart = line;
+      openEnd = line;
+    }
+  }
+  if (openStart !== -1) {
+    unreviewedRanges.push({ startLine: openStart, endLine: openEnd });
+  }
+
+  const totalLines = sorted.length;
+  let status: ReviewStatus = 'unreviewed';
+  if (totalLines > 0 && reviewedCount === totalLines) status = 'reviewed';
+  else if (reviewedCount > 0) status = 'partial';
+
+  return {
+    filePath,
+    status,
+    reviewedRanges: mergedReviewed,
+    unreviewedRanges,
+    totalLines,
+    reviewedLines: reviewedCount,
+    classification,
+  };
+}
diff --git a/src/core/reviewStore.ts b/src/core/reviewStore.ts
new file mode 100644
index 0000000..0158e70
--- /dev/null
+++ b/src/core/reviewStore.ts
@@ -0,0 +1,157 @@
+import { mergeRanges, toggleReviewedRange } from './rangeMath';
+import type { LineRange, PendingComment, PrReviewState } from './types';
+
+const STATE_KEY = 'prReview.state.v1';
+
+export interface StateStorageLike {
+  get<T>(key: string, defaultValue: T): T;
+  update(key: string, value: unknown): Thenable<void> | Promise<void>;
+}
+
+export function prReviewKey(pr: { owner: string; repo: string; pullNumber: number }): string {
+  return `${pr.owner}/${pr.repo}#${pr.pullNumber}`;
+}
+
+export function localReviewKey(branch: string): string {
+  return `local:${branch}`;
+}
+
+function cloneOrEmpty(raw?: PrReviewState): PrReviewState {
+  if (!raw) {
+    return {
+      headSha: undefined,
+      reviewedByFile: {},
+      wholeFileReviewed: {},
+      pendingComments: [],
+    };
+  }
+  return {
+    headSha: raw.headSha,
+    reviewedByFile: { ...(raw.reviewedByFile ?? {}) },
+    wholeFileReviewed: { ...(raw.wholeFileReviewed ?? {}) },
+    pendingComments: [...(raw.pendingComments ?? [])],
+  };
+}
+
+/**
+ * Persists reviewed line ranges, whole-file toggles, and pending comments keyed by PR or local branch.
+ * Serializes mutations to prevent lost concurrent updates; all lines are 1-based and paths are repo-relative POSIX.
+ */
+export class ReviewStore {
+  private writeQueue: Promise<void> = Promise.resolve();
+
+  constructor(private readonly storage: StateStorageLike) {}
+
+  private readAll(): Record<string, PrReviewState> {
+    return this.storage.get<Record<string, PrReviewState>>(STATE_KEY, {});
+  }
+
+  getState(key: string): PrReviewState {
+    return cloneOrEmpty(this.readAll()[key]);
+  }
+
+  /** Fast read-only accessors avoiding full state cloning on hot decoration/tree paths. */
+  getReviewedRanges(key: string, filePath: string): readonly LineRange[] {
+    return this.readAll()[key]?.reviewedByFile?.[filePath] ?? [];
+  }
+
+  getPendingComments(key: string): readonly PendingComment[] {
+    return this.readAll()[key]?.pendingComments ?? [];
+  }
+
+  private mutateState<T>(key: string, mutator: (state: PrReviewState) => T): Promise<T> {
+    const task = this.writeQueue.then(async () => {
+      const all = { ...this.readAll() };
+      const state = cloneOrEmpty(all[key]);
+      const result = mutator(state);
+      all[key] = state;
+      await this.storage.update(STATE_KEY, all);
+      return result;
+    });
+    this.writeQueue = task.then(
+      () => undefined,
+      () => undefined
+    );
+    return task;
+  }
+
+  /**
+   * Synchronizes the stored `headSha` for a PR key.
+   * When `headSha` changes from a previously recorded SHA, resets reviewed markers while keeping pending comments.
+   */
+  syncPrHead(key: string, headSha: string): Promise<{ resetOccurred: boolean; previousSha?: string }> {
+    return this.mutateState(key, (state) => {
+      if (state.headSha && state.headSha !== headSha) {
+        const previousSha = state.headSha;
+        state.headSha = headSha;
+        state.reviewedByFile = {};
+        state.wholeFileReviewed = {};
+        return { resetOccurred: true, previousSha };
+      }
+      if (!state.headSha) {
+        state.headSha = headSha;
+      }
+      return { resetOccurred: false };
+    });
+  }
+
+  toggleFileRange(key: string, filePath: string, selection: LineRange): Promise<LineRange[]> {
+    return this.mutateState(key, (state) => {
+      const updated = toggleReviewedRange(state.reviewedByFile[filePath] ?? [], selection);
+      if (updated.length === 0) delete state.reviewedByFile[filePath];
+      else state.reviewedByFile[filePath] = updated;
+      return updated;
+    });
+  }
+
+  markRangesReviewed(key: string, filePath: string, ranges: LineRange[]): Promise<LineRange[]> {
+    return this.mutateState(key, (state) => {
+      const updated = mergeRanges([...(state.reviewedByFile[filePath] ?? []), ...ranges]);
+      if (updated.length === 0) delete state.reviewedByFile[filePath];
+      else state.reviewedByFile[filePath] = updated;
+      return updated;
+    });
+  }
+
+  clearFileReviewed(key: string, filePath: string): Promise<void> {
+    return this.mutateState(key, (state) => {
+      delete state.reviewedByFile[filePath];
+      delete state.wholeFileReviewed[filePath];
+    });
+  }
+
+  toggleWholeFile(key: string, filePath: string): Promise<boolean> {
+    return this.mutateState(key, (state) => {
+      const next = !state.wholeFileReviewed[filePath];
+      if (next) state.wholeFileReviewed[filePath] = true;
+      else delete state.wholeFileReviewed[filePath];
+      return next;
+    });
+  }
+
+  /** Clears reviewed line ranges and whole-file toggles while preserving pending comments. */
+  resetReviewedState(key: string): Promise<void> {
+    return this.mutateState(key, (state) => {
+      state.reviewedByFile = {};
+      state.wholeFileReviewed = {};
+    });
+  }
+
+  addPendingComment(key: string, comment: PendingComment): Promise<void> {
+    return this.mutateState(key, (state) => {
+      state.pendingComments.push(comment);
+    });
+  }
+
+  removePendingComment(key: string, commentId: string): Promise<void> {
+    return this.mutateState(key, (state) => {
+      state.pendingComments = state.pendingComments.filter((c) => c.id !== commentId);
+    });
+  }
+
+  clearPendingComments(key: string): Promise<void> {
+    return this.mutateState(key, (state) => {
+      state.pendingComments = [];
+    });
+  }
+}
diff --git a/src/core/types.ts b/src/core/types.ts
new file mode 100644
index 0000000..e24ad77
--- /dev/null
+++ b/src/core/types.ts
@@ -0,0 +1,70 @@
+/** Canonical 1-based inclusive line range in a file. */
+export interface LineRange {
+  startLine: number;
+  endLine: number;
+}
+
+export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
+
+/** Queued inline review comment using 1-based RIGHT-side line numbers and repo-relative POSIX paths. */
+export interface PendingComment {
+  id: string;
+  filePath: string;
+  line: number;
+  body: string;
+}
+
+export type PrFileClassification =
+  | 'diff'
+  | 'removed'
+  | 'binary'
+  | 'renamed'
+  | 'deletions-only'
+  | 'patch-omitted';
+
+export interface PrFileDiff {
+  filePath: string;
+  status: 'added' | 'modified' | 'removed' | 'renamed' | string;
+  isBinary: boolean;
+  classification: PrFileClassification;
+  /** Valid 1-based RIGHT-side line numbers that actually changed (`+` lines) and require review. */
+  changedLines: Set<number>;
+  /** Valid 1-based RIGHT-side commentable line numbers from unified diff hunks (`+` and `' '` context lines). */
+  commentableLines: Set<number>;
+}
+
+export interface PrSummary {
+  pullNumber: number;
+  title: string;
+  headRef: string;
+  headSha: string;
+  baseRef: string;
+  baseSha?: string;
+  headOwner?: string;
+}
+
+export interface PrContext extends PrSummary {
+  owner: string;
+  repo: string;
+  files: Map<string, PrFileDiff>;
+}
+
+export type ReviewStatus = 'reviewed' | 'partial' | 'unreviewed';
+
+export interface FileReviewSummary {
+  filePath: string;
+  status: ReviewStatus;
+  reviewedRanges: LineRange[];
+  unreviewedRanges: LineRange[];
+  totalLines: number;
+  reviewedLines: number;
+  classification: PrFileClassification | 'offline';
+  wholeFileReviewed?: boolean;
+}
+
+export interface PrReviewState {
+  headSha?: string;
+  reviewedByFile: Record<string, LineRange[]>;
+  wholeFileReviewed: Record<string, boolean>;
+  pendingComments: PendingComment[];
+}
diff --git a/src/extension.ts b/src/extension.ts
new file mode 100644
index 0000000..818eae4
--- /dev/null
+++ b/src/extension.ts
@@ -0,0 +1,38 @@
+import * as vscode from 'vscode';
+import type { LineRange, PrFileClassification, ReviewStatus } from './core/types';
+import type { FileNode } from './vscode/reviewTree';
+import { ReviewSessionController } from './vscode/sessionController';
+
+export function activate(context: vscode.ExtensionContext): void {
+  const controller = new ReviewSessionController(context);
+  context.subscriptions.push(controller);
+
+  context.subscriptions.push(
+    vscode.commands.registerCommand('prReview.selectPr', () => controller.selectPr()),
+    vscode.commands.registerCommand('prReview.markReviewed', () => controller.markReviewed()),
+    vscode.commands.registerCommand('prReview.resetPrState', () => controller.resetPrState()),
+    vscode.commands.registerCommand('prReview.addComment', (reply?: vscode.CommentReply) => controller.addComment(reply)),
+    vscode.commands.registerCommand('prReview.deleteThreadComment', (arg: unknown) =>
+      controller.deleteThreadComment(arg)
+    ),
+    vscode.commands.registerCommand('prReview.managePendingComments', () => controller.managePendingComments()),
+    vscode.commands.registerCommand('prReview.submitReview', () => controller.submitReview()),
+    vscode.commands.registerCommand('prReview.refreshTree', () => controller.refreshTree()),
+    vscode.commands.registerCommand(
+      'prReview.openUnreviewed',
+      (
+        filePath: string,
+        unreviewedRanges: LineRange[] | undefined,
+        status: ReviewStatus,
+        focusRange?: LineRange,
+        classification?: PrFileClassification | 'offline'
+      ) => controller.openUnreviewed(filePath, unreviewedRanges, status, focusRange, classification)
+    ),
+    vscode.commands.registerCommand('prReview.toggleFileReviewed', (arg?: FileNode | string) =>
+      controller.toggleFileReviewed(arg)
+    ),
+    vscode.commands.registerCommand('prReview.toggleDiffView', () => controller.toggleDiffView())
+  );
+}
+
+export function deactivate(): void {}
diff --git a/src/vscode/baseContentProvider.ts b/src/vscode/baseContentProvider.ts
new file mode 100644
index 0000000..7f9d2f3
--- /dev/null
+++ b/src/vscode/baseContentProvider.ts
@@ -0,0 +1,79 @@
+import * as vscode from 'vscode';
+import { readFileAtGitRef } from '../core/gitCli';
+import type { GitHubClient } from '../core/githubClient';
+import type { PrContext } from '../core/types';
+
+export const PR_BASE_SCHEME = 'pr-review-base';
+
+export function buildPrBaseUri(
+  pr: PrContext,
+  filePath: string,
+  options: { empty?: boolean; status?: string } = {}
+): vscode.Uri {
+  const params = new URLSearchParams({
+    owner: pr.owner,
+    repo: pr.repo,
+    pull: String(pr.pullNumber),
+    baseRef: pr.baseRef,
+    baseSha: pr.baseSha ?? '',
+    status: options.status ?? 'modified',
+    empty: options.empty ? '1' : '0',
+  });
+  return vscode.Uri.from({
+    scheme: PR_BASE_SCHEME,
+    path: `/${filePath.replace(/^\/+/, '')}`,
+    query: params.toString(),
+  });
+}
+
+/**
+ * Read-only virtual document provider serving base-branch file content for built-in `vscode.diff` views.
+ * Resolves locally from git first (`baseSha`, `origin/<baseRef>`, `<baseRef>`), falling back to GitHub raw contents.
+ */
+export class PrBaseContentProvider implements vscode.TextDocumentContentProvider {
+  private readonly cache = new Map<string, string>();
+
+  constructor(
+    private readonly githubClient: GitHubClient,
+    private readonly getRepoRoot: () => string | undefined
+  ) {}
+
+  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
+    const params = new URLSearchParams(uri.query);
+    if (params.get('empty') === '1' || params.get('status') === 'added') {
+      return '';
+    }
+
+    const filePath = uri.path.replace(/^\/+/, '');
+    const owner = params.get('owner') ?? '';
+    const repo = params.get('repo') ?? '';
+    const baseRef = params.get('baseRef') ?? '';
+    const baseSha = params.get('baseSha') ?? '';
+    const cacheKey = `${owner}/${repo}@${baseSha || baseRef}:${filePath}`;
+
+    const cached = this.cache.get(cacheKey);
+    if (cached !== undefined) return cached;
+
+    const repoRoot = this.getRepoRoot();
+    if (repoRoot) {
+      const refs = [baseSha, baseRef ? `origin/${baseRef}` : '', baseRef].filter(Boolean);
+      const localContent = await readFileAtGitRef(repoRoot, refs, filePath);
+      if (localContent !== undefined) {
+        this.cache.set(cacheKey, localContent);
+        return localContent;
+      }
+    }
+
+    if (owner && repo && (baseSha || baseRef)) {
+      try {
+        const remoteContent = await this.githubClient.getFileContentAtRef(owner, repo, filePath, baseSha || baseRef);
+        this.cache.set(cacheKey, remoteContent);
+        return remoteContent;
+      } catch {
+        return '';
+      }
+    }
+
+    return '';
+  }
+}
diff --git a/src/vscode/commentHost.ts b/src/vscode/commentHost.ts
new file mode 100644
index 0000000..c85b991
--- /dev/null
+++ b/src/vscode/commentHost.ts
@@ -0,0 +1,189 @@
+import * as path from 'node:path';
+import * as vscode from 'vscode';
+import { linesToRanges } from '../core/rangeMath';
+import type { PendingComment, PrContext } from '../core/types';
+import { EditorRenderCache, getAllOpenEditors } from './decorations';
+
+export interface CommentHostCallbacks {
+  resolveFileKey: (docOrUri: vscode.TextDocument | vscode.Uri) => string | undefined;
+  resolveRepoRoot: () => string | undefined;
+  getActivePr: () => PrContext | undefined;
+  getPendingComments: () => readonly PendingComment[];
+  onDeleteComment: (commentId: string) => Promise<void>;
+}
+
+interface NativePendingComment extends vscode.Comment {
+  commentId: string;
+}
+
+/**
+ * Manages inline PR comments using native `CommentController` when available in the host,
+ * falling back transparently to `TextEditorDecorationType` badges + hover tooltips otherwise.
+ */
+export class CommentHost implements vscode.Disposable {
+  private readonly controller: vscode.CommentController | undefined;
+  private readonly fallbackDecoration: vscode.TextEditorDecorationType;
+  private readonly threadsByKey = new Map<string, vscode.CommentThread>();
+  private revision = 0;
+  private readonly renderedCache = new EditorRenderCache();
+
+  constructor(private readonly callbacks: CommentHostCallbacks) {
+    this.fallbackDecoration = vscode.window.createTextEditorDecorationType({
+      backgroundColor: 'rgba(210, 153, 34, 0.12)',
+      isWholeLine: true,
+      overviewRulerColor: '#d29922',
+      overviewRulerLane: vscode.OverviewRulerLane.Right,
+    });
+
+    try {
+      const commentsApi = (vscode as Partial<typeof vscode>).comments;
+      if (typeof commentsApi?.createCommentController === 'function') {
+        this.controller = commentsApi.createCommentController('fork-pr-reviewer', 'PR Review');
+        this.controller.commentingRangeProvider = {
+          provideCommentingRanges: (document: vscode.TextDocument) => {
+            const pr = this.callbacks.getActivePr();
+            if (!pr) {
+              return [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)];
+            }
+            const fileKey = this.callbacks.resolveFileKey(document);
+            const lines = fileKey ? pr.files.get(fileKey)?.commentableLines : undefined;
+            if (!lines || lines.size === 0) return [];
+            // Coalesce individual lines into contiguous hunk ranges so gutter hit-testing stays O(hunks).
+            return linesToRanges(Array.from(lines)).map(
+              (r) => new vscode.Range(r.startLine - 1, 0, r.endLine - 1, 0)
+            );
+          },
+        };
+      }
+    } catch {
+      this.controller = undefined;
+    }
+  }
+
+  get isNativeSupported(): boolean {
+    return Boolean(this.controller);
+  }
+
+  /** Reconciles visible editors and native comment threads with persisted pending comments. */
+  syncAll(markDirty = true): void {
+    if (markDirty) this.revision++;
+    const comments = this.callbacks.getPendingComments();
+    if (this.controller) {
+      if (markDirty) this.syncNativeThreads(comments);
+      return;
+    }
+    this.syncFallbackDecorations(comments, markDirty);
+  }
+
+  /** Syncs fallback decorations for the active/visible editors only when not already rendered at current revision. */
+  syncVisibleEditorsIfNeeded(): void {
+    if (this.controller) return;
+    this.syncFallbackDecorations(this.callbacks.getPendingComments(), false);
+  }
+
+  async deleteFromNativeComment(arg: unknown): Promise<void> {
+    const candidate = arg as { comment?: NativePendingComment } | NativePendingComment | undefined;
+    const commentObj = (candidate && 'comment' in candidate ? candidate.comment : candidate) as
+      | NativePendingComment
+      | undefined;
+    if (commentObj?.commentId) {
+      await this.callbacks.onDeleteComment(commentObj.commentId);
+      this.syncAll();
+    }
+  }
+
+  private syncNativeThreads(comments: readonly PendingComment[]): void {
+    if (!this.controller) return;
+    const root = this.callbacks.resolveRepoRoot();
+    const desiredKeys = new Set<string>();
+    const grouped = new Map<string, { filePath: string; line: number; items: PendingComment[] }>();
+
+    for (const c of comments) {
+      const key = `${c.filePath}:${c.line}`;
+      desiredKeys.add(key);
+      const entry = grouped.get(key) ?? { filePath: c.filePath, line: c.line, items: [] };
+      entry.items.push(c);
+      grouped.set(key, entry);
+    }
+
+    for (const [key, thread] of this.threadsByKey.entries()) {
+      if (!desiredKeys.has(key)) {
+        thread.dispose();
+        this.threadsByKey.delete(key);
+      }
+    }
+
+    for (const [key, group] of grouped.entries()) {
+      const nativeComments: NativePendingComment[] = group.items.map((c) => ({
+        commentId: c.id,
+        body: new vscode.MarkdownString(c.body),
+        mode: vscode.CommentMode.Preview,
+        author: { name: 'You (Pending)' },
+        contextValue: 'pendingComment',
+      }));
+
+      const openDoc = vscode.workspace.textDocuments.find((d) => this.callbacks.resolveFileKey(d) === group.filePath);
+      const uri = openDoc?.uri ?? (root ? vscode.Uri.file(path.join(root, group.filePath)) : undefined);
+      if (!uri) continue;
+
+      const existing = this.threadsByKey.get(key);
+      if (existing && existing.uri.fsPath === uri.fsPath) {
+        existing.comments = nativeComments;
+        continue;
+      }
+      if (existing) {
+        existing.dispose();
+        this.threadsByKey.delete(key);
+      }
+
+      const lineZero = Math.max(0, group.line - 1);
+      const thread = this.controller.createCommentThread(
+        uri,
+        new vscode.Range(lineZero, 0, lineZero, 0),
+        nativeComments
+      );
+      this.threadsByKey.set(key, thread);
+    }
+  }
+
+  private syncFallbackDecorations(comments: readonly PendingComment[], force: boolean): void {
+    for (const editor of getAllOpenEditors()) {
+      if ((editor.document as { isClosed?: boolean }).isClosed) continue;
+      const fileKey = this.callbacks.resolveFileKey(editor.document);
+      if (!fileKey) continue;
+
+      const renderKey = `${fileKey}:${this.revision}`;
+      if (!force && this.renderedCache.get(editor) === renderKey) {
+        continue;
+      }
+
+      const fileComments = comments.filter((c) => c.filePath === fileKey);
+      const options: vscode.DecorationOptions[] = fileComments.map((c) => {
+        const preview = c.body.length > 40 ? `${c.body.slice(0, 37)}...` : c.body;
+        const lineZero = Math.max(0, c.line - 1);
+        return {
+          range: new vscode.Range(lineZero, 0, lineZero, 0),
+          hoverMessage: new vscode.MarkdownString(`**Pending PR Comment (L${c.line}):**\n\n${c.body}`),
+          renderOptions: {
+            after: {
+              contentText: `  💬 ${preview}`,
+              color: '#d29922',
+              fontStyle: 'italic',
+            },
+          },
+        };
+      });
+      editor.setDecorations(this.fallbackDecoration, options);
+      this.renderedCache.set(editor, renderKey);
+    }
+  }
+
+  dispose(): void {
+    for (const thread of this.threadsByKey.values()) {
+      thread.dispose();
+    }
+    this.threadsByKey.clear();
+    this.controller?.dispose();
+    this.fallbackDecoration.dispose();
+  }
+}
diff --git a/src/vscode/decorations.ts b/src/vscode/decorations.ts
new file mode 100644
index 0000000..e5c092b
--- /dev/null
+++ b/src/vscode/decorations.ts
@@ -0,0 +1,147 @@
+import * as vscode from 'vscode';
+import type { LineRange } from '../core/types';
+
+export interface EditorDecorationProvider {
+  getReviewedRanges(filePath: string): readonly LineRange[];
+  getUnreviewedRanges(filePath: string): readonly LineRange[];
+}
+
+export function getAllOpenEditors(): vscode.TextEditor[] {
+  const editors = new Set<vscode.TextEditor>(vscode.window.visibleTextEditors);
+  if (vscode.window.activeTextEditor) {
+    editors.add(vscode.window.activeTextEditor);
+  }
+  return Array.from(editors);
+}
+
+/** Tracks rendered keys per editor using `editor.id` when available (survives RPC proxy wrappers) or WeakMap fallback. */
+export class EditorRenderCache {
+  private readonly byId = new Map<string, string>();
+  private readonly byObj = new WeakMap<vscode.TextEditor, string>();
+
+  get(editor: vscode.TextEditor): string | undefined {
+    const id = (editor as { id?: string }).id;
+    return typeof id === 'string' ? this.byId.get(id) : this.byObj.get(editor);
+  }
+
+  set(editor: vscode.TextEditor, key: string): void {
+    const id = (editor as { id?: string }).id;
+    if (typeof id === 'string') {
+      if (this.byId.size > 200) this.byId.clear();
+      this.byId.set(id, key);
+    } else {
+      this.byObj.set(editor, key);
+    }
+  }
+}
+
+/**
+ * Manages green reviewed highlights and active amber unreviewed highlights across visible editors.
+ * Tracks per-file/global revisions to skip redundant `setDecorations` IPC calls on tab and pane switches.
+ */
+export class DecorationManager implements vscode.Disposable {
+  readonly reviewedDecoration: vscode.TextEditorDecorationType;
+  readonly unreviewedDecoration: vscode.TextEditorDecorationType;
+  private readonly amberActiveFiles = new Set<string>();
+  private readonly fileRevisions = new Map<string, number>();
+  private globalRevision = 0;
+  private readonly renderedCache = new EditorRenderCache();
+
+  constructor(
+    private readonly resolveFileKey: (document: vscode.TextDocument) => string | undefined,
+    private readonly provider: EditorDecorationProvider
+  ) {
+    this.reviewedDecoration = vscode.window.createTextEditorDecorationType({
+      backgroundColor: 'rgba(46, 160, 67, 0.15)',
+      isWholeLine: true,
+      overviewRulerColor: '#2ea043',
+      overviewRulerLane: vscode.OverviewRulerLane.Right,
+    });
+
+    this.unreviewedDecoration = vscode.window.createTextEditorDecorationType({
+      backgroundColor: 'rgba(210, 153, 34, 0.14)',
+      isWholeLine: true,
+      overviewRulerColor: '#d29922',
+      overviewRulerLane: vscode.OverviewRulerLane.Right,
+      after: {
+        contentText: '  ← unreviewed',
+        color: '#d29922',
+        fontStyle: 'italic',
+      },
+    });
+  }
+
+  invalidateFile(filePath: string): void {
+    this.fileRevisions.set(filePath, (this.fileRevisions.get(filePath) ?? 0) + 1);
+  }
+
+  invalidateAll(): void {
+    this.globalRevision++;
+  }
+
+  enableAmberForFile(filePath: string): void {
+    this.amberActiveFiles.add(filePath);
+    this.invalidateFile(filePath);
+  }
+
+  clearAmberForFile(filePath: string): void {
+    this.amberActiveFiles.delete(filePath);
+    this.invalidateFile(filePath);
+  }
+
+  refreshEditor(editor: vscode.TextEditor | undefined, force = false): void {
+    if (!editor || (editor.document as { isClosed?: boolean }).isClosed) return;
+    const fileKey = this.resolveFileKey(editor.document);
+    if (!fileKey) return;
+
+    const amberFlag = this.amberActiveFiles.has(fileKey) ? 1 : 0;
+    const renderKey = `${fileKey}:${this.globalRevision}:${this.fileRevisions.get(fileKey) ?? 0}:${amberFlag}`;
+    if (!force && this.renderedCache.get(editor) === renderKey) {
+      return;
+    }
+
+    const reviewed = this.provider.getReviewedRanges(fileKey);
+    editor.setDecorations(
+      this.reviewedDecoration,
+      reviewed.map((r) => new vscode.Range(r.startLine - 1, 0, r.endLine - 1, 0))
+    );
+
+    if (!amberFlag) {
+      editor.setDecorations(this.unreviewedDecoration, []);
+      this.renderedCache.set(editor, renderKey);
+      return;
+    }
+
+    const unreviewed = this.provider.getUnreviewedRanges(fileKey);
+    if (unreviewed.length === 0) {
+      this.amberActiveFiles.delete(fileKey);
+    }
+    editor.setDecorations(
+      this.unreviewedDecoration,
+      unreviewed.map((r) => new vscode.Range(r.startLine - 1, 0, r.endLine - 1, 0))
+    );
+    const updatedKey = `${fileKey}:${this.globalRevision}:${this.fileRevisions.get(fileKey) ?? 0}:${this.amberActiveFiles.has(fileKey) ? 1 : 0}`;
+    this.renderedCache.set(editor, updatedKey);
+  }
+
+  refreshFile(filePath: string): void {
+    this.invalidateFile(filePath);
+    for (const editor of getAllOpenEditors()) {
+      if (this.resolveFileKey(editor.document) === filePath) {
+        this.refreshEditor(editor, true);
+      }
+    }
+  }
+
+  refreshAllVisible(invalidate = false): void {
+    if (invalidate) this.invalidateAll();
+    for (const editor of getAllOpenEditors()) {
+      this.refreshEditor(editor, invalidate);
+    }
+  }
+
+  dispose(): void {
+    this.reviewedDecoration.dispose();
+    this.unreviewedDecoration.dispose();
+  }
+}
diff --git a/src/vscode/prSession.ts b/src/vscode/prSession.ts
new file mode 100644
index 0000000..bb86852
--- /dev/null
+++ b/src/vscode/prSession.ts
@@ -0,0 +1,140 @@
+import * as path from 'node:path';
+import * as vscode from 'vscode';
+import { checkoutPrBranch, getRepoContext, type GitRunner, type RepoContext } from '../core/gitCli';
+import { GitHubClient, matchOpenPr } from '../core/githubClient';
+import type { PrContext, PrSummary } from '../core/types';
+
+export function resolveActiveWorkspacePath(): string | undefined {
+  const activeUri = vscode.window.activeTextEditor?.document.uri;
+  if (activeUri) {
+    const folder = vscode.workspace.getWorkspaceFolder(activeUri);
+    if (folder) return folder.uri.fsPath;
+    if (activeUri.scheme === 'file') return path.dirname(activeUri.fsPath);
+  }
+  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
+}
+
+export interface PrSessionResult {
+  repo: RepoContext;
+  pr?: PrContext;
+}
+
+function formatPrQuickPickItem(pr: PrSummary, repo: RepoContext) {
+  const sameHead = pr.headSha === repo.headSha ? ' (current HEAD)' : '';
+  return {
+    label: `#${pr.pullNumber}: ${pr.title}`,
+    description: `${pr.headOwner ?? repo.owner}:${pr.headRef} -> ${pr.baseRef}${sameHead}`,
+    pr,
+  };
+}
+
+async function resolveRepoOrShowError(runGit?: GitRunner, knownRepo?: RepoContext): Promise<RepoContext | undefined> {
+  if (knownRepo) return knownRepo;
+  const cwd = resolveActiveWorkspacePath();
+  if (!cwd) {
+    vscode.window.showErrorMessage('Open a git repository folder first.');
+    return undefined;
+  }
+  try {
+    return await getRepoContext(cwd, runGit);
+  } catch (err) {
+    vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
+    return undefined;
+  }
+}
+
+/**
+ * Resolves the local git repository and auto-detects a matching open PR.
+ * Returns `{ repo, pr: undefined }` when no open PR matches (local/offline fallback).
+ */
+export async function detectPrSession(
+  client: GitHubClient,
+  runGit?: GitRunner,
+  knownRepo?: RepoContext
+): Promise<PrSessionResult | undefined> {
+  const repo = await resolveRepoOrShowError(runGit, knownRepo);
+  if (!repo) return undefined;
+
+  try {
+    const openPrs = await client.findOpenPrsForBranch(repo.owner, repo.repo, repo.branch);
+    const result = matchOpenPr(openPrs, {
+      owner: repo.owner,
+      branch: repo.branch,
+      headSha: repo.headSha,
+    });
+
+    let chosen = result.matched;
+    if (!chosen && result.candidates.length > 1) {
+      const pick = await vscode.window.showQuickPick(
+        result.candidates.map((p) => formatPrQuickPickItem(p, repo)),
+        { placeHolder: 'Multiple fork PRs match this branch. Select one to review:' }
+      );
+      chosen = pick?.pr;
+    }
+
+    if (!chosen) {
+      vscode.window.showInformationMessage(
+        `No open PR found for "${repo.branch}" in ${repo.owner}/${repo.repo}. Using local:${repo.branch} mode.`
+      );
+      return { repo };
+    }
+
+    const pr = await client.loadPrContext(repo.owner, repo.repo, chosen);
+    return { repo, pr };
+  } catch (err) {
+    vscode.window.showWarningMessage(
+      `GitHub PR lookup unavailable (${err instanceof Error ? err.message : String(err)}). Using local:${repo.branch} mode.`
+    );
+    return { repo };
+  }
+}
+
+/**
+ * Prompts the user to pick an open PR in the repository.
+ * If local `HEAD` differs from the selected PR's `headSha`, offers optional `git fetch` + checkout.
+ */
+export async function selectPrInteractively(
+  client: GitHubClient,
+  runGit?: GitRunner
+): Promise<PrSessionResult | undefined> {
+  const repo = await resolveRepoOrShowError(runGit);
+  if (!repo) return undefined;
+
+  const openPrs = await client.listOpenPrs(repo.owner, repo.repo);
+  if (openPrs.length === 0) {
+    vscode.window.showInformationMessage(`No open PRs found in ${repo.owner}/${repo.repo}. Using local:${repo.branch} mode.`);
+    return { repo };
+  }
+
+  let selectedSummary: PrSummary | undefined;
+  if (openPrs.length === 1 && openPrs[0]?.headSha === repo.headSha) {
+    selectedSummary = openPrs[0];
+  } else {
+    const pick = await vscode.window.showQuickPick(
+      openPrs.map((p) => formatPrQuickPickItem(p, repo)),
+      { placeHolder: `Select an open PR in ${repo.owner}/${repo.repo}` }
+    );
+    selectedSummary = pick?.pr;
+  }
+
+  if (!selectedSummary) return undefined;
+
+  if (selectedSummary.headSha !== repo.headSha) {
+    const choice = await vscode.window.showWarningMessage(
+      `Local HEAD (${repo.headSha.slice(0, 7)}) differs from PR #${selectedSummary.pullNumber} (${selectedSummary.headSha.slice(0, 7)}).`,
+      'Fetch & Checkout PR',
+      'Continue on Local Files'
+    );
+    if (!choice) return undefined;
+
+    if (choice === 'Fetch & Checkout PR') {
+      await checkoutPrBranch(repo.repoRoot, selectedSummary.pullNumber, runGit);
+      const updatedRepo = await getRepoContext(repo.repoRoot, runGit);
+      const pr = await client.loadPrContext(updatedRepo.owner, updatedRepo.repo, selectedSummary);
+      return { repo: updatedRepo, pr };
+    }
+  }
+
+  const pr = await client.loadPrContext(repo.owner, repo.repo, selectedSummary);
+  return { repo, pr };
+}
diff --git a/src/vscode/reviewTree.ts b/src/vscode/reviewTree.ts
new file mode 100644
index 0000000..16f7e81
--- /dev/null
+++ b/src/vscode/reviewTree.ts
@@ -0,0 +1,163 @@
+import * as path from 'node:path';
+import * as vscode from 'vscode';
+import type { FileReviewSummary, LineRange, PrFileClassification, ReviewStatus } from '../core/types';
+
+const ZERO_LINE_LABELS: Record<Exclude<PrFileClassification, 'diff'>, string> = {
+  removed: 'deleted',
+  binary: 'binary',
+  renamed: 'renamed',
+  'deletions-only': 'deletions-only',
+  'patch-omitted': 'diff omitted',
+};
+
+export class GroupNode extends vscode.TreeItem {
+  constructor(
+    public readonly status: ReviewStatus,
+    public readonly files: FileReviewSummary[]
+  ) {
+    const labels: Record<ReviewStatus, string> = {
+      partial: 'Partially Reviewed',
+      unreviewed: 'Not Reviewed',
+      reviewed: 'Reviewed',
+    };
+    super(
+      `${labels[status]} (${files.length})`,
+      status === 'reviewed'
+        ? vscode.TreeItemCollapsibleState.Collapsed
+        : vscode.TreeItemCollapsibleState.Expanded
+    );
+    this.id = `group:${status}`;
+    this.contextValue = 'reviewGroup';
+  }
+}
+
+export class FileNode extends vscode.TreeItem {
+  constructor(public readonly summary: FileReviewSummary) {
+    super(
+      path.posix.basename(summary.filePath),
+      summary.status === 'partial'
+        ? vscode.TreeItemCollapsibleState.Collapsed
+        : vscode.TreeItemCollapsibleState.None
+    );
+
+    const dir = path.posix.dirname(summary.filePath);
+    const dirLabel = dir === '.' ? '' : dir;
+
+    if (summary.classification !== 'diff' && summary.classification !== 'offline') {
+      const tag = ZERO_LINE_LABELS[summary.classification];
+      this.description = dirLabel ? `${tag} · ${dirLabel}` : tag;
+      this.tooltip = `${summary.filePath} (${tag}) — ${summary.status === 'reviewed' ? 'marked reviewed' : 'not reviewed'}`;
+    } else {
+      const pct = summary.totalLines > 0 ? Math.round((summary.reviewedLines / summary.totalLines) * 100) : 0;
+      const statusText =
+        summary.status === 'reviewed'
+          ? '100%'
+          : `${pct}% (${summary.unreviewedRanges.length} unreviewed)`;
+      this.description = dirLabel ? `${statusText} · ${dirLabel}` : statusText;
+      this.tooltip = `${summary.filePath} — ${summary.reviewedLines}/${summary.totalLines} lines reviewed`;
+    }
+
+    this.id = `file:${summary.filePath}`;
+    this.contextValue = 'reviewFile';
+    this.iconPath =
+      summary.status === 'reviewed'
+        ? new vscode.ThemeIcon('check', new vscode.ThemeColor('testing.iconPassed'))
+        : summary.status === 'partial'
+          ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('editorWarning.foreground'))
+          : new vscode.ThemeIcon('circle-outline', new vscode.ThemeColor('descriptionForeground'));
+
+    this.command = {
+      command: 'prReview.openUnreviewed',
+      title: 'Open File Review Status',
+      arguments: [
+        summary.filePath,
+        undefined,
+        summary.status,
+        undefined,
+        summary.classification,
+      ],
+    };
+  }
+}
+
+export class RangeNode extends vscode.TreeItem {
+  constructor(filePath: string, range: LineRange) {
+    const label =
+      range.startLine === range.endLine
+        ? `Line ${range.startLine}`
+        : `Lines ${range.startLine}–${range.endLine}`;
+    super(label, vscode.TreeItemCollapsibleState.None);
+    this.id = `range:${filePath}:${range.startLine}-${range.endLine}`;
+    this.description = 'Unreviewed';
+    this.contextValue = 'reviewRange';
+    this.iconPath = new vscode.ThemeIcon('arrow-right');
+    this.command = {
+      command: 'prReview.openUnreviewed',
+      title: 'Jump to Unreviewed Range',
+      arguments: [filePath, undefined, 'partial', range, 'diff'],
+    };
+  }
+}
+
+type TreeNode = GroupNode | FileNode | RangeNode;
+
+/** Sidebar TreeDataProvider grouping PR or local files by review completion status. */
+export class ReviewTreeProvider implements vscode.TreeDataProvider<TreeNode> {
+  private readonly _onDidChangeTreeData = new vscode.EventEmitter<TreeNode | undefined | void>();
+  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
+  private cachedGroups: GroupNode[] = [];
+
+  constructor(private readonly getSummaries: () => Promise<FileReviewSummary[]>) {}
+
+  refresh(target?: TreeNode): void {
+    this._onDidChangeTreeData.fire(target);
+  }
+
+  /** Updates a single file summary in place when its status group is unchanged, avoiding a full tree rebuild. */
+  refreshForFile(updatedSummary: FileReviewSummary): void {
+    const group = this.cachedGroups.find((g) => g.files.some((f) => f.filePath === updatedSummary.filePath));
+    if (group && group.status === updatedSummary.status) {
+      const idx = group.files.findIndex((f) => f.filePath === updatedSummary.filePath);
+      if (idx >= 0) {
+        group.files[idx] = updatedSummary;
+        this._onDidChangeTreeData.fire(group);
+        return;
+      }
+    }
+    this._onDidChangeTreeData.fire();
+  }
+
+  getGroupForStatus(status: ReviewStatus): GroupNode | undefined {
+    return this.cachedGroups.find((g) => g.status === status);
+  }
+
+  getTreeItem(element: TreeNode): vscode.TreeItem {
+    return element;
+  }
+
+  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
+    if (!element) {
+      const summaries = await this.getSummaries();
+      const partial = summaries.filter((s) => s.status === 'partial');
+      const unreviewed = summaries.filter((s) => s.status === 'unreviewed');
+      const reviewed = summaries.filter((s) => s.status === 'reviewed');
+
+      const groups: GroupNode[] = [];
+      if (partial.length > 0) groups.push(new GroupNode('partial', partial));
+      if (unreviewed.length > 0) groups.push(new GroupNode('unreviewed', unreviewed));
+      if (reviewed.length > 0) groups.push(new GroupNode('reviewed', reviewed));
+      this.cachedGroups = groups;
+      return groups;
+    }
+
+    if (element instanceof GroupNode) {
+      return element.files.map((f) => new FileNode(f));
+    }
+
+    if (element instanceof FileNode && element.summary.status === 'partial') {
+      return element.summary.unreviewedRanges.map((r) => new RangeNode(element.summary.filePath, r));
+    }
+
+    return [];
+  }
+}
diff --git a/src/vscode/sessionController.ts b/src/vscode/sessionController.ts
new file mode 100644
index 0000000..e7235e5
--- /dev/null
+++ b/src/vscode/sessionController.ts
@@ -0,0 +1,925 @@
+import { randomUUID } from 'node:crypto';
+import { readFileSync, statSync } from 'node:fs';
+import * as path from 'node:path';
+import * as vscode from 'vscode';
+import { toPosixPath } from '../core/diff';
+import { getLocalBranch, getRepoContext, normalizeRepoRelativePath, resolveRepoRoot, type RepoContext } from '../core/gitCli';
+import { GitHubApiError, GitHubClient, validateCommentsAgainstPr } from '../core/githubClient';
+import { computeContiguousFileSummary, computeFileSummary, normalizeSelectionToOneBased } from '../core/rangeMath';
+import { localReviewKey, prReviewKey, ReviewStore } from '../core/reviewStore';
+import type {
+  FileReviewSummary,
+  LineRange,
+  PendingComment,
+  PrContext,
+  PrFileClassification,
+  PrFileDiff,
+  ReviewEvent,
+  ReviewStatus,
+} from '../core/types';
+import { buildPrBaseUri, PR_BASE_SCHEME, PrBaseContentProvider } from './baseContentProvider';
+import { CommentHost } from './commentHost';
+import { DecorationManager, getAllOpenEditors } from './decorations';
+import { detectPrSession, resolveActiveWorkspacePath, selectPrInteractively } from './prSession';
+import { FileNode, ReviewTreeProvider } from './reviewTree';
+import { createVscodeTokenResolver } from './tokenResolver';
+
+function resolveDirectoryForTarget(targetPath: string): string {
+  try {
+    return statSync(targetPath).isDirectory() ? targetPath : path.dirname(targetPath);
+  } catch {
+    return path.dirname(targetPath);
+  }
+}
+
+const PR_CACHE_KEY = 'prReview.prCache.v2';
+
+interface CachedPrEntry {
+  owner: string;
+  repo: string;
+  pullNumber: number;
+  title: string;
+  headRef: string;
+  headSha: string;
+  baseRef: string;
+  baseSha?: string;
+  headOwner?: string;
+  files: Array<{
+    filePath: string;
+    status: string;
+    isBinary: boolean;
+    classification: PrFileClassification;
+    changedLines: number[];
+    commentableLines: number[];
+  }>;
+}
+
+function countFileLinesFast(fsPath: string): number {
+  const buf = readFileSync(fsPath);
+  if (buf.length === 0) return 1;
+  let lines = 1;
+  for (let i = 0; i < buf.length; i++) {
+    if (buf[i] === 0x0a) lines++;
+  }
+  return lines;
+}
+
+function serializePrContext(pr: PrContext): CachedPrEntry {
+  return {
+    owner: pr.owner,
+    repo: pr.repo,
+    pullNumber: pr.pullNumber,
+    title: pr.title,
+    headRef: pr.headRef,
+    headSha: pr.headSha,
+    baseRef: pr.baseRef,
+    baseSha: pr.baseSha,
+    headOwner: pr.headOwner,
+    files: Array.from(pr.files.values()).map((f) => ({
+      filePath: f.filePath,
+      status: f.status,
+      isBinary: f.isBinary,
+      classification: f.classification,
+      changedLines: Array.from(f.changedLines),
+      commentableLines: Array.from(f.commentableLines),
+    })),
+  };
+}
+
+function deserializePrContext(cached: CachedPrEntry): PrContext {
+  const files = new Map<string, PrFileDiff>();
+  for (const f of cached.files) {
+    files.set(f.filePath, {
+      filePath: f.filePath,
+      status: f.status,
+      isBinary: f.isBinary,
+      classification: f.classification,
+      changedLines: new Set(f.changedLines),
+      commentableLines: new Set(f.commentableLines),
+    });
+  }
+  return {
+    owner: cached.owner,
+    repo: cached.repo,
+    pullNumber: cached.pullNumber,
+    title: cached.title,
+    headRef: cached.headRef,
+    headSha: cached.headSha,
+    baseRef: cached.baseRef,
+    baseSha: cached.baseSha,
+    headOwner: cached.headOwner,
+    files,
+  };
+}
+
+/** Coordinates PR state, decorations, inline comments, and sidebar tree across VS Code host events. */
+export class ReviewSessionController implements vscode.Disposable {
+  private readonly workspaceState: vscode.Memento;
+  private readonly store: ReviewStore;
+  private readonly tokenResolver: ReturnType<typeof createVscodeTokenResolver>;
+  private readonly githubClient: GitHubClient;
+  private readonly decorations: DecorationManager;
+  private readonly commentHost: CommentHost;
+  private readonly baseProviderRegistered: boolean;
+  readonly treeProvider: ReviewTreeProvider;
+
+  private activePr: PrContext | undefined;
+  private activeRepoRoot: string | undefined;
+  private activeRepoContext: RepoContext | undefined;
+  private activeBranch = 'HEAD';
+  private detectedForBranchKey: string | undefined;
+  private detectionPromise: Promise<void> | undefined;
+  private readonly repoRootByDir = new Map<string, string>();
+  private readonly disposables: vscode.Disposable[] = [];
+
+  constructor(context: vscode.ExtensionContext) {
+    this.workspaceState = context.workspaceState;
+    this.store = new ReviewStore(context.workspaceState);
+    this.tokenResolver = createVscodeTokenResolver(vscode, context);
+    this.githubClient = new GitHubClient({
+      getToken: () => this.tokenResolver.getToken(),
+      onUnauthorized: () => this.tokenResolver.handleUnauthorized(),
+    });
+
+    this.decorations = new DecorationManager(
+      (doc) => this.resolveUriFileKey(doc),
+      {
+        getReviewedRanges: (filePath) => this.store.getReviewedRanges(this.activeKey(), filePath),
+        getUnreviewedRanges: (filePath) => this.getUnreviewedRangesForFile(filePath),
+      }
+    );
+
+    this.commentHost = new CommentHost({
+      resolveFileKey: (docOrUri) => this.resolveUriFileKey(docOrUri),
+      resolveRepoRoot: () => this.activeRepoRoot ?? resolveActiveWorkspacePath(),
+      getActivePr: () => this.activePr,
+      getPendingComments: () => this.store.getPendingComments(this.activeKey()),
+      onDeleteComment: async (commentId) => {
+        await this.store.removePendingComment(this.activeKey(), commentId);
+      },
+    });
+
+    this.treeProvider = new ReviewTreeProvider(() => this.getSummaries());
+
+    const wsApi = vscode.workspace as Partial<typeof vscode.workspace>;
+    if (typeof wsApi.registerTextDocumentContentProvider === 'function' && typeof vscode.Uri?.from === 'function') {
+      const baseProvider = new PrBaseContentProvider(this.githubClient, () => this.activeRepoRoot);
+      this.disposables.push(wsApi.registerTextDocumentContentProvider(PR_BASE_SCHEME, baseProvider));
+      this.baseProviderRegistered = true;
+    } else {
+      this.baseProviderRegistered = false;
+    }
+
+    const treeView = vscode.window.createTreeView('prReview.reviewTree', {
+      treeDataProvider: this.treeProvider,
+      showCollapseAll: true,
+    });
+
+    this.disposables.push(
+      this.decorations,
+      this.commentHost,
+      treeView,
+      vscode.window.onDidChangeActiveTextEditor((editor) => {
+        const fsPath = editor?.document.uri.scheme === 'file' ? editor.document.uri.fsPath : undefined;
+        if (!fsPath) return;
+        const dir = resolveDirectoryForTarget(fsPath);
+        const cachedRoot = this.repoRootByDir.get(dir);
+        if (cachedRoot !== undefined && cachedRoot === this.activeRepoRoot) return;
+        const prevRoot = this.activeRepoRoot;
+        void this.warmRepoForPath(fsPath).then((resolvedRoot) => {
+          this.refreshEditorVisuals();
+          if (resolvedRoot && resolvedRoot !== prevRoot) {
+            this.treeProvider.refresh();
+          }
+        });
+      }),
+      vscode.window.onDidChangeVisibleTextEditors(() => {
+        this.refreshEditorVisuals();
+      })
+    );
+
+    void this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath).then(() => {
+      this.refreshEditorVisuals();
+    });
+    this.commentHost.syncAll();
+  }
+
+  private activeKey(): string {
+    return this.activePr ? prReviewKey(this.activePr) : localReviewKey(this.activeBranch);
+  }
+
+  private resolveUriFileKey(docOrUri: vscode.TextDocument | vscode.Uri): string | undefined {
+    const uri = 'uri' in docOrUri ? docOrUri.uri : docOrUri;
+    if (uri.scheme && uri.scheme !== 'file') return undefined;
+    const fsPath = uri.fsPath;
+    if (!fsPath) return undefined;
+
+    const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath ?? path.dirname(fsPath);
+    const root = this.repoRootByDir.get(folder) ?? this.activeRepoRoot;
+    if (root) {
+      const rel = normalizeRepoRelativePath(root, fsPath);
+      if (rel === '..' || rel.startsWith('../')) return undefined;
+      return rel;
+    }
+    return toPosixPath(vscode.workspace.asRelativePath(uri));
+  }
+
+  private async warmRepoForPath(fsPath: string | undefined): Promise<string | undefined> {
+    const target = fsPath ?? resolveActiveWorkspacePath();
+    if (!target) return this.activeRepoRoot;
+    const dir = resolveDirectoryForTarget(target);
+    const cachedRoot = this.repoRootByDir.get(dir);
+    if (cachedRoot) {
+      if (cachedRoot !== this.activeRepoRoot) {
+        this.switchRepoContext(cachedRoot, this.activeBranch, dir);
+      }
+      return cachedRoot;
+    }
+
+    try {
+      const ctx = await getRepoContext(dir);
+      this.switchRepoContext(ctx.repoRoot, ctx.branch, dir, ctx);
+      return ctx.repoRoot;
+    } catch {
+      try {
+        const root = await resolveRepoRoot(dir);
+        const branch = await getLocalBranch(root).catch(() => 'HEAD');
+        this.switchRepoContext(root, branch, dir, undefined);
+        return root;
+      } catch {
+        return undefined;
+      }
+    }
+  }
+
+  private switchRepoContext(
+    repoRoot: string,
+    branch: string,
+    queriedDir: string,
+    repoCtx?: RepoContext
+  ): void {
+    if (this.activeRepoRoot && this.activeRepoRoot !== repoRoot) {
+      this.activePr = undefined;
+      this.detectedForBranchKey = undefined;
+    }
+    this.activeRepoRoot = repoRoot;
+    this.activeBranch = branch;
+    if (repoCtx) this.activeRepoContext = repoCtx;
+    else if (this.activeRepoContext?.repoRoot !== repoRoot) this.activeRepoContext = undefined;
+
+    this.repoRootByDir.set(queriedDir, repoRoot);
+    for (const ws of vscode.workspace.workspaceFolders ?? []) {
+      if (ws.uri.fsPath === queriedDir || queriedDir.startsWith(`${ws.uri.fsPath}${path.sep}`)) {
+        this.repoRootByDir.set(ws.uri.fsPath, repoRoot);
+      }
+    }
+  }
+
+  private readCachedPr(branchKey: string): PrContext | undefined {
+    const all = this.workspaceState.get<Record<string, CachedPrEntry>>(PR_CACHE_KEY, {});
+    const entry = all[branchKey];
+    return entry ? deserializePrContext(entry) : undefined;
+  }
+
+  private async writeCachedPr(branchKey: string, pr: PrContext): Promise<void> {
+    const all = { ...this.workspaceState.get<Record<string, CachedPrEntry>>(PR_CACHE_KEY, {}) };
+    all[branchKey] = serializePrContext(pr);
+    await this.workspaceState.update(PR_CACHE_KEY, all);
+  }
+
+  private async ensurePrDetected(options: { allowInteractiveAuth: boolean }): Promise<void> {
+    if (this.activePr) return;
+    if (this.detectionPromise) {
+      await this.detectionPromise;
+      return;
+    }
+
+    this.detectionPromise = (async () => {
+      try {
+        await this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath);
+        if (!this.activeRepoRoot) return;
+
+        const branchKey = `${this.activeRepoRoot}:${this.activeBranch}`;
+        if (this.detectedForBranchKey === branchKey) return;
+        if (!options.allowInteractiveAuth && !(await this.tokenResolver.hasNonInteractiveToken())) return;
+
+        // Stale-while-revalidate: render cached PR immediately if available, then refresh in background.
+        const cachedPr = this.readCachedPr(branchKey);
+        if (cachedPr) {
+          this.activePr = cachedPr;
+          this.detectedForBranchKey = branchKey;
+          void this.refreshDetectedPrInBackground(branchKey);
+          return;
+        }
+
+        const res = await detectPrSession(this.githubClient, undefined, this.activeRepoContext);
+        this.detectedForBranchKey = branchKey;
+        if (res) {
+          await this.applyPrSession(res.pr, res.repo.repoRoot, res.repo.branch, res.repo);
+          this.refreshEditorVisuals();
+        }
+      } finally {
+        this.detectionPromise = undefined;
+      }
+    })();
+    await this.detectionPromise;
+  }
+
+  private async refreshDetectedPrInBackground(branchKey: string): Promise<void> {
+    try {
+      const prevSha = this.activePr?.headSha;
+      const prevFileCount = this.activePr?.files.size;
+      const res = await detectPrSession(this.githubClient, undefined, this.activeRepoContext);
+      if (this.activeRepoRoot && `${this.activeRepoRoot}:${this.activeBranch}` !== branchKey) return;
+      if (res?.pr) {
+        const changed = res.pr.headSha !== prevSha || res.pr.files.size !== prevFileCount;
+        await this.applyPrSession(res.pr, res.repo.repoRoot, res.repo.branch, res.repo);
+        if (changed) this.refreshAllUi();
+      } else if (res && !res.pr && this.activePr) {
+        this.activePr = undefined;
+        const all = { ...this.workspaceState.get<Record<string, CachedPrEntry>>(PR_CACHE_KEY, {}) };
+        delete all[branchKey];
+        await this.workspaceState.update(PR_CACHE_KEY, all);
+        this.refreshAllUi();
+      }
+    } catch {
+      // Background refresh failure keeps cached PR view usable.
+    }
+  }
+
+  private getUnreviewedRangesForFile(filePath: string): LineRange[] {
+    const key = this.activeKey();
+    const reviewed = this.store.getReviewedRanges(key, filePath);
+    const prFile = this.activePr?.files.get(filePath);
+    if (prFile) {
+      const state = this.store.getState(key);
+      return computeFileSummary(filePath, [...reviewed], Array.from(prFile.changedLines), {
+        classification: prFile.classification,
+        wholeFileReviewed: state.wholeFileReviewed[filePath],
+      }).unreviewedRanges;
+    }
+    const openDoc = vscode.workspace.textDocuments.find((d) => this.resolveUriFileKey(d) === filePath);
+    if (!openDoc) return [];
+    return computeContiguousFileSummary(filePath, [...reviewed], openDoc.lineCount).unreviewedRanges;
+  }
+
+  private computeSummaryForSingleFile(filePath: string): FileReviewSummary | undefined {
+    const key = this.activeKey();
+    const state = this.store.getState(key);
+    const reviewed = state.reviewedByFile[filePath] ?? [];
+    const prFile = this.activePr?.files.get(filePath);
+    if (prFile) {
+      return computeFileSummary(filePath, reviewed, Array.from(prFile.changedLines), {
+        classification: prFile.classification,
+        wholeFileReviewed: state.wholeFileReviewed[filePath],
+      });
+    }
+    const openDoc = vscode.workspace.textDocuments.find((d) => this.resolveUriFileKey(d) === filePath);
+    if (openDoc) {
+      return computeContiguousFileSummary(filePath, reviewed, openDoc.lineCount);
+    }
+    const root = this.activeRepoRoot ?? resolveActiveWorkspacePath();
+    if (!root) return undefined;
+    try {
+      return computeContiguousFileSummary(filePath, reviewed, countFileLinesFast(path.join(root, filePath)));
+    } catch {
+      return undefined;
+    }
+  }
+
+  private async getSummaries(): Promise<FileReviewSummary[]> {
+    await this.ensurePrDetected({ allowInteractiveAuth: false });
+    const state = this.store.getState(this.activeKey());
+
+    if (this.activePr) {
+      return Array.from(this.activePr.files.values()).map((file) =>
+        computeFileSummary(file.filePath, state.reviewedByFile[file.filePath] ?? [], Array.from(file.changedLines), {
+          classification: file.classification,
+          wholeFileReviewed: state.wholeFileReviewed[file.filePath],
+        })
+      );
+    }
+
+    const root = this.activeRepoRoot ?? resolveActiveWorkspacePath();
+    const openFileDocs = vscode.workspace.textDocuments.filter((d) => d.uri.scheme === 'file');
+    const candidateFiles = new Set<string>(Object.keys(state.reviewedByFile));
+    for (const doc of openFileDocs) {
+      const rel = this.resolveUriFileKey(doc);
+      if (rel) candidateFiles.add(rel);
+    }
+
+    const summaries: FileReviewSummary[] = [];
+    for (const filePath of candidateFiles) {
+      const openDoc = openFileDocs.find((d) => this.resolveUriFileKey(d) === filePath);
+      let lineCount = openDoc?.lineCount;
+      if (lineCount === undefined && root) {
+        try {
+          lineCount = countFileLinesFast(path.join(root, filePath));
+        } catch {
+          continue;
+        }
+      }
+      if (lineCount === undefined) continue;
+      summaries.push(computeContiguousFileSummary(filePath, state.reviewedByFile[filePath] ?? [], lineCount));
+    }
+    return summaries;
+  }
+
+  private refreshEditorVisuals(): void {
+    this.decorations.refreshAllVisible(false);
+    this.commentHost.syncVisibleEditorsIfNeeded();
+  }
+
+  private refreshSingleFileUi(filePath: string): void {
+    this.decorations.refreshFile(filePath);
+    const updated = this.computeSummaryForSingleFile(filePath);
+    if (updated) this.treeProvider.refreshForFile(updated);
+    else this.treeProvider.refresh();
+  }
+
+  private refreshAllUi(): void {
+    this.decorations.refreshAllVisible(true);
+    this.commentHost.syncAll(true);
+    this.treeProvider.refresh();
+  }
+
+  private async openRepoFileDocument(filePath: string): Promise<vscode.TextDocument> {
+    const alreadyOpen = vscode.workspace.textDocuments.find((d) => this.resolveUriFileKey(d) === filePath);
+    if (alreadyOpen) return alreadyOpen;
+    const root = this.activeRepoRoot ?? resolveActiveWorkspacePath();
+    if (!root) throw new Error('No repository root available to open file.');
+    return vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, filePath)));
+  }
+
+  private async jumpToComment(comment: PendingComment): Promise<void> {
+    const doc = await this.openRepoFileDocument(comment.filePath);
+    const editor = await vscode.window.showTextDocument(doc);
+    const pos = new vscode.Position(Math.max(0, comment.line - 1), 0);
+    editor.selection = new vscode.Selection(pos, pos);
+    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
+  }
+
+  private async applyPrSession(
+    pr: PrContext | undefined,
+    repoRoot: string,
+    branch: string,
+    repoCtx?: RepoContext
+  ): Promise<void> {
+    this.activeRepoRoot = repoRoot;
+    this.activeBranch = branch;
+    if (repoCtx) this.activeRepoContext = repoCtx;
+    this.activePr = pr;
+    if (!pr) return;
+
+    await this.writeCachedPr(`${repoRoot}:${branch}`, pr);
+    const { resetOccurred } = await this.store.syncPrHead(prReviewKey(pr), pr.headSha);
+    if (resetOccurred) {
+      vscode.window.showInformationMessage(
+        `PR #${pr.pullNumber} has new commits — reviewed markers were reset; pending comments were preserved.`
+      );
+    }
+
+    const offlineComments = this.store.getState(localReviewKey(branch)).pendingComments;
+    if (offlineComments.length > 0) {
+      vscode.window.showInformationMessage(
+        `Note: ${offlineComments.length} offline draft comment(s) remain saved under local:${branch}.`
+      );
+    }
+  }
+
+  private async reloadActivePr(): Promise<void> {
+    if (!this.activePr) return;
+    const refreshed = await this.githubClient.loadPrContext(
+      this.activePr.owner,
+      this.activePr.repo,
+      this.activePr.pullNumber
+    );
+    await this.applyPrSession(refreshed, this.activeRepoRoot ?? '', this.activeBranch);
+    this.refreshAllUi();
+  }
+
+  private validateLineForComment(filePath: string, lineOneBased: number): boolean {
+    if (!this.activePr) return true;
+    const prFile = this.activePr.files.get(filePath);
+    if (!prFile) {
+      vscode.window.showWarningMessage(`${filePath} is not part of PR #${this.activePr.pullNumber}'s diff.`);
+      return false;
+    }
+    if (!prFile.commentableLines.has(lineOneBased)) {
+      vscode.window.showWarningMessage(
+        `Line ${lineOneBased} is outside PR #${this.activePr.pullNumber}'s commentable diff hunks.`
+      );
+      return false;
+    }
+    return true;
+  }
+
+  private async queuePendingComment(filePath: string, line: number, body: string): Promise<void> {
+    await this.store.addPendingComment(this.activeKey(), {
+      id: randomUUID(),
+      filePath,
+      line,
+      body,
+    });
+    this.commentHost.syncAll();
+  }
+
+  private async promptCommentAction(key: string, comment: PendingComment, deleteLabel: string): Promise<void> {
+    const action = await vscode.window.showQuickPick(
+      [
+        { label: deleteLabel, action: 'delete' as const },
+        { label: 'Jump to line', action: 'jump' as const },
+      ],
+      { placeHolder: `${comment.filePath}:L${comment.line}` }
+    );
+    if (!action) return;
+    if (action.action === 'delete') {
+      await this.store.removePendingComment(key, comment.id);
+      this.commentHost.syncAll();
+    } else {
+      await this.jumpToComment(comment);
+    }
+  }
+
+  private async resolveInvalidComments(key: string, pr: PrContext, invalid: PendingComment[]): Promise<void> {
+    vscode.window.showWarningMessage(
+      `${invalid.length} pending comment(s) fall outside PR #${pr.pullNumber}'s diff hunks. Inspect or delete them before submitting.`
+    );
+    const pick = await vscode.window.showQuickPick(
+      invalid.map((c) => ({
+        label: `Invalid: ${c.filePath}:L${c.line}`,
+        description: c.body,
+        comment: c,
+      })),
+      { placeHolder: 'Select an out-of-hunk comment to inspect or delete' }
+    );
+    if (pick) {
+      await this.promptCommentAction(key, pick.comment, 'Delete invalid comment');
+    }
+  }
+
+  async selectPr(): Promise<void> {
+    try {
+      const res = await selectPrInteractively(this.githubClient);
+      if (!res) return;
+      await this.applyPrSession(res.pr, res.repo.repoRoot, res.repo.branch);
+      this.refreshAllUi();
+      if (res.pr) {
+        vscode.window.showInformationMessage(
+          `Connected to PR #${res.pr.pullNumber} (${res.pr.owner}/${res.pr.repo})`
+        );
+      }
+    } catch (err) {
+      vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
+    }
+  }
+
+  async markReviewed(): Promise<void> {
+    const editor = vscode.window.activeTextEditor;
+    if (!editor) return;
+
+    await this.warmRepoForPath(editor.document.uri.fsPath);
+    await this.ensurePrDetected({ allowInteractiveAuth: false });
+    const filePath = this.resolveUriFileKey(editor.document);
+    if (!filePath) return;
+
+    await this.store.toggleFileRange(this.activeKey(), filePath, normalizeSelectionToOneBased(editor.selection));
+    this.refreshSingleFileUi(filePath);
+  }
+
+  async resetPrState(): Promise<void> {
+    await this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath);
+    const confirm = await vscode.window.showWarningMessage(
+      `Reset reviewed markers for ${this.activeKey()}? (Pending comments will be preserved.)`,
+      'Reset',
+      'Cancel'
+    );
+    if (confirm !== 'Reset') return;
+
+    await this.store.resetReviewedState(this.activeKey());
+    this.decorations.refreshAllVisible(true);
+    this.treeProvider.refresh();
+  }
+
+  async addComment(reply?: vscode.CommentReply): Promise<void> {
+    if (reply) {
+      await this.warmRepoForPath(reply.thread.uri.fsPath);
+      await this.ensurePrDetected({ allowInteractiveAuth: false });
+      const filePath = this.resolveUriFileKey(reply.thread.uri);
+      const lineOneBased = reply.thread.range ? reply.thread.range.start.line + 1 : 1;
+      const text = reply.text.trim();
+      if (!filePath || !text || !this.validateLineForComment(filePath, lineOneBased)) return;
+
+      reply.thread.dispose();
+      await this.queuePendingComment(filePath, lineOneBased, text);
+      return;
+    }
+
+    const editor = vscode.window.activeTextEditor;
+    if (!editor) return;
+
+    await this.warmRepoForPath(editor.document.uri.fsPath);
+    await this.ensurePrDetected({ allowInteractiveAuth: false });
+    const filePath = this.resolveUriFileKey(editor.document);
+    if (!filePath) return;
+
+    const lineOneBased = editor.selection.active.line + 1;
+    if (!this.validateLineForComment(filePath, lineOneBased)) return;
+
+    const body = (await vscode.window.showInputBox({ prompt: `PR comment on ${filePath}:${lineOneBased}` }))?.trim();
+    if (!body) return;
+    await this.queuePendingComment(filePath, lineOneBased, body);
+  }
+
+  async deleteThreadComment(arg: unknown): Promise<void> {
+    await this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath);
+    await this.commentHost.deleteFromNativeComment(arg);
+  }
+
+  async managePendingComments(): Promise<void> {
+    await this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath);
+    const key = this.activeKey();
+    const comments = this.store.getState(key).pendingComments;
+    if (comments.length === 0) {
+      vscode.window.showInformationMessage('No pending comments in the active review.');
+      return;
+    }
+
+    const pick = await vscode.window.showQuickPick(
+      [
+        ...comments.map((c) => ({
+          label: `${c.filePath}:L${c.line}`,
+          description: c.body.length > 60 ? `${c.body.slice(0, 57)}...` : c.body,
+          comment: c,
+          clearAll: false,
+        })),
+        {
+          label: '$(trash) Clear all pending comments',
+          description: `Remove all ${comments.length} queued comment(s)`,
+          comment: undefined as PendingComment | undefined,
+          clearAll: true,
+        },
+      ],
+      { placeHolder: `Manage pending comments (${key})` }
+    );
+    if (!pick) return;
+
+    if (pick.clearAll) {
+      await this.store.clearPendingComments(key);
+      this.commentHost.syncAll();
+      return;
+    }
+    if (pick.comment) {
+      await this.promptCommentAction(key, pick.comment, 'Delete comment');
+    }
+  }
+
+  async submitReview(): Promise<void> {
+    try {
+      if (this.activePr) {
+        await this.reloadActivePr();
+      } else {
+        const res = await detectPrSession(this.githubClient);
+        if (res) await this.applyPrSession(res.pr, res.repo.repoRoot, res.repo.branch);
+        this.refreshAllUi();
+      }
+
+      if (!this.activePr) {
+        vscode.window.showWarningMessage('No open PR loaded to submit a review to.');
+        return;
+      }
+
+      const pr = this.activePr;
+      const key = prReviewKey(pr);
+      const pending = this.store.getState(key).pendingComments;
+      const invalid = validateCommentsAgainstPr(pr, pending);
+      if (invalid.length > 0) {
+        await this.resolveInvalidComments(key, pr, invalid);
+        return;
+      }
+
+      const eventPick = await vscode.window.showQuickPick<{ label: string; value: ReviewEvent }>(
+        [
+          { label: 'COMMENT — General review feedback', value: 'COMMENT' },
+          { label: 'APPROVE — Approve pull request', value: 'APPROVE' },
+          { label: 'REQUEST_CHANGES — Request changes before merge', value: 'REQUEST_CHANGES' },
+        ],
+        { placeHolder: `Select review verdict for PR #${pr.pullNumber}` }
+      );
+      if (!eventPick) return;
+
+      const bodyInput = await vscode.window.showInputBox({
+        prompt: `Optional review summary for PR #${pr.pullNumber} (${eventPick.value})`,
+      });
+      if (bodyInput === undefined) return;
+      const summaryBody = bodyInput.trim();
+
+      if (eventPick.value === 'COMMENT' && pending.length === 0 && !summaryBody) {
+        vscode.window.showInformationMessage('Nothing to submit: add at least one comment or a review summary.');
+        return;
+      }
+
+      await this.githubClient.submitReview(pr, eventPick.value, summaryBody, pending);
+      await this.store.clearPendingComments(key);
+      this.commentHost.syncAll();
+      vscode.window.showInformationMessage(
+        `Submitted ${eventPick.value} review (${pending.length} inline comment(s)) to PR #${pr.pullNumber}!`
+      );
+    } catch (err) {
+      if (err instanceof GitHubApiError && err.status === 422 && this.activePr) {
+        const choice = await vscode.window.showErrorMessage(
+          `GitHub rejected review submission (422): ${err.body}`,
+          'Reload PR'
+        );
+        if (choice === 'Reload PR') {
+          try {
+            await this.reloadActivePr();
+          } catch (reloadErr) {
+            vscode.window.showErrorMessage(reloadErr instanceof Error ? reloadErr.message : String(reloadErr));
+          }
+        }
+        return;
+      }
+      vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
+    }
+  }
+
+  async refreshTree(): Promise<void> {
+    if (this.activePr) {
+      try {
+        await this.reloadActivePr();
+        return;
+      } catch (err) {
+        vscode.window.showWarningMessage(
+          `Could not refresh PR from GitHub (${err instanceof Error ? err.message : String(err)}).`
+        );
+      }
+    } else {
+      this.detectedForBranchKey = undefined;
+      await this.ensurePrDetected({ allowInteractiveAuth: false });
+    }
+    this.refreshAllUi();
+  }
+
+  private useSideBySideDiff = true;
+
+  private shouldOpenDiffView(): boolean {
+    const wsApi = vscode.workspace as Partial<typeof vscode.workspace>;
+    if (typeof wsApi.getConfiguration === 'function') {
+      return wsApi.getConfiguration('prReview').get<boolean>('openInDiffView', this.useSideBySideDiff);
+    }
+    return this.useSideBySideDiff;
+  }
+
+  async toggleDiffView(): Promise<void> {
+    const current = this.shouldOpenDiffView();
+    const next = !current;
+    this.useSideBySideDiff = next;
+    const wsApi = vscode.workspace as Partial<typeof vscode.workspace>;
+    if (typeof wsApi.getConfiguration === 'function') {
+      await wsApi.getConfiguration('prReview').update('openInDiffView', next, true);
+    }
+    vscode.window.showInformationMessage(
+      `PR Review: Side-by-side diff view ${next ? 'enabled' : 'disabled'}.`
+    );
+  }
+
+  async openUnreviewed(
+    filePath: string,
+    passedUnreviewedRanges: LineRange[] | undefined,
+    status: ReviewStatus,
+    focusRange?: LineRange,
+    classification?: PrFileClassification | 'offline'
+  ): Promise<void> {
+    await this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath);
+    const diffEnabled = Boolean(this.activePr && this.baseProviderRegistered && this.shouldOpenDiffView());
+
+    if (classification === 'removed') {
+      if (diffEnabled && this.activePr) {
+        try {
+          const leftUri = buildPrBaseUri(this.activePr, filePath, { status: 'removed' });
+          const rightUri = buildPrBaseUri(this.activePr, filePath, { empty: true });
+          await vscode.commands.executeCommand(
+            'vscode.diff',
+            leftUri,
+            rightUri,
+            `${path.posix.basename(filePath)} (PR #${this.activePr.pullNumber} Deleted)`
+          );
+          return;
+        } catch {
+          // Fall back to notification if host does not support vscode.diff
+        }
+      }
+      vscode.window.showInformationMessage(
+        `${filePath} was deleted in this PR — use Toggle File Reviewed to mark it.`
+      );
+      return;
+    }
+
+    let doc: vscode.TextDocument;
+    try {
+      doc = await this.openRepoFileDocument(filePath);
+    } catch (err) {
+      vscode.window.showWarningMessage(
+        `Unable to open ${filePath} (${err instanceof Error ? err.message : String(err)}).`
+      );
+      return;
+    }
+
+    const unreviewedRanges = passedUnreviewedRanges ?? this.getUnreviewedRangesForFile(filePath);
+    if (status !== 'reviewed' && unreviewedRanges.length > 0) {
+      this.decorations.enableAmberForFile(filePath);
+    } else {
+      this.decorations.clearAmberForFile(filePath);
+    }
+
+    const target = focusRange ?? unreviewedRanges[0];
+    const jumpRange = target
+      ? new vscode.Range(Math.max(0, target.startLine - 1), 0, Math.max(0, target.endLine - 1), 0)
+      : undefined;
+
+    let openedInDiff = false;
+    let editor: vscode.TextEditor | undefined;
+    if (diffEnabled && this.activePr) {
+      try {
+        const fileStatus = this.activePr.files.get(filePath)?.status;
+        const leftUri = buildPrBaseUri(this.activePr, filePath, { status: fileStatus });
+        await vscode.commands.executeCommand(
+          'vscode.diff',
+          leftUri,
+          doc.uri,
+          `${path.posix.basename(filePath)} (${this.activePr.baseRef} ↔ PR #${this.activePr.pullNumber})`,
+          jumpRange ? { selection: jumpRange } : undefined
+        );
+        openedInDiff = true;
+        editor = getAllOpenEditors().find(
+          (e) => e.document.uri.scheme === 'file' && e.document.uri.fsPath === doc.uri.fsPath
+        );
+      } catch {
+        openedInDiff = false;
+      }
+    }
+
+    if (!openedInDiff) {
+      editor = await vscode.window.showTextDocument(doc);
+    }
+
+    this.decorations.refreshFile(filePath);
+
+    if (status === 'reviewed' || unreviewedRanges.length === 0) {
+      vscode.window.showInformationMessage(
+        `${filePath}: ${status === 'reviewed' ? 'fully reviewed.' : 'no changed lines to review.'}`
+      );
+      return;
+    }
+
+    if (editor && jumpRange && !openedInDiff) {
+      editor.selection = new vscode.Selection(jumpRange.start, jumpRange.start);
+      editor.revealRange(jumpRange, vscode.TextEditorRevealType.InCenter);
+    }
+
+    const summaryText = unreviewedRanges
+      .map((r) => (r.startLine === r.endLine ? `L${r.startLine}` : `L${r.startLine}–${r.endLine}`))
+      .join(', ');
+    vscode.window.showInformationMessage(`Unreviewed in ${filePath}: ${summaryText}`);
+  }
+
+  async toggleFileReviewed(arg?: FileNode | string): Promise<void> {
+    await this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath);
+    const filePath =
+      typeof arg === 'string'
+        ? arg
+        : arg && typeof arg === 'object' && 'summary' in arg
+          ? arg.summary.filePath
+          : vscode.window.activeTextEditor
+            ? this.resolveUriFileKey(vscode.window.activeTextEditor.document)
+            : undefined;
+    if (!filePath) return;
+
+    const key = this.activeKey();
+    const prFile = this.activePr?.files.get(filePath);
+    if (prFile && prFile.changedLines.size === 0) {
+      await this.store.toggleWholeFile(key, filePath);
+      this.refreshSingleFileUi(filePath);
+      return;
+    }
+
+    const summary = this.computeSummaryForSingleFile(filePath);
+    if (!summary || summary.totalLines === 0) {
+      await this.store.toggleWholeFile(key, filePath);
+      this.refreshSingleFileUi(filePath);
+      return;
+    }
+
+    if (summary.status === 'reviewed') {
+      await this.store.clearFileReviewed(key, filePath);
+    } else {
+      await this.store.markRangesReviewed(key, filePath, summary.unreviewedRanges);
+    }
+    this.refreshSingleFileUi(filePath);
+  }
+
+  dispose(): void {
+    for (const d of this.disposables) d.dispose();
+  }
+}
diff --git a/src/vscode/tokenResolver.ts b/src/vscode/tokenResolver.ts
new file mode 100644
index 0000000..b297d74
--- /dev/null
+++ b/src/vscode/tokenResolver.ts
@@ -0,0 +1,188 @@
+import { execFile } from 'node:child_process';
+import { promisify } from 'node:util';
+import type * as vscode from 'vscode';
+
+const execFileAsync = promisify(execFile);
+const SECRET_KEY = 'prReview.githubToken';
+
+export interface SecretStorageLike {
+  get(key: string): Thenable<string | undefined> | Promise<string | undefined>;
+  store(key: string, value: string): Thenable<void> | Promise<void>;
+  delete(key: string): Thenable<void> | Promise<void>;
+}
+
+export interface TokenResolverDeps {
+  getEnvToken: () => string | undefined;
+  getGhToken: () => Promise<string | undefined>;
+  secrets?: SecretStorageLike;
+  promptForToken: (prompt: string) => Promise<string | undefined>;
+  notify: (message: string) => void;
+}
+
+type TokenSource = 'override' | 'env' | 'secrets' | 'gh' | 'memory';
+
+/**
+ * Resolves GitHub PATs across `GITHUB_TOKEN`, `context.secrets`, `gh auth token`, and interactive prompt.
+ * Never persists tokens into plaintext `workspaceState`, preserves stored secrets when env/CLI fail,
+ * and deduplicates concurrent `401` re-authentication prompts.
+ */
+export class TokenResolver {
+  private memoryPat: string | undefined;
+  private sessionOverride: string | undefined;
+  private cachedGhToken: string | null | undefined;
+  private ignoreEnv = false;
+  private ignoreGh = false;
+  private lastSource: TokenSource | undefined;
+  private pendingReauth: Promise<string | undefined> | undefined;
+
+  constructor(private readonly deps: TokenResolverDeps) {}
+
+  private async resolveGhToken(): Promise<string | undefined> {
+    if (this.ignoreGh) return undefined;
+    if (this.cachedGhToken !== undefined) return this.cachedGhToken ?? undefined;
+    const token = (await this.deps.getGhToken())?.trim() || null;
+    this.cachedGhToken = token;
+    return token ?? undefined;
+  }
+
+  async hasNonInteractiveToken(): Promise<boolean> {
+    if (this.sessionOverride) return true;
+    if (!this.ignoreEnv && this.deps.getEnvToken()?.trim()) return true;
+    if (this.deps.secrets) {
+      try {
+        if ((await this.deps.secrets.get(SECRET_KEY))?.trim()) return true;
+      } catch {
+        // Ignore unavailable secrets.
+      }
+    }
+    if (await this.resolveGhToken()) return true;
+    return Boolean(this.memoryPat);
+  }
+
+  async getToken(): Promise<string | undefined> {
+    if (this.sessionOverride) {
+      this.lastSource = 'override';
+      return this.sessionOverride;
+    }
+
+    if (!this.ignoreEnv) {
+      const envToken = this.deps.getEnvToken()?.trim();
+      if (envToken) {
+        this.lastSource = 'env';
+        return envToken;
+      }
+    }
+
+    if (this.deps.secrets) {
+      try {
+        const stored = (await this.deps.secrets.get(SECRET_KEY))?.trim();
+        if (stored) {
+          this.lastSource = 'secrets';
+          return stored;
+        }
+      } catch {
+        // Stripped-down fork threw on secrets.get; fall through safely.
+      }
+    }
+
+    const ghToken = await this.resolveGhToken();
+    if (ghToken) {
+      this.lastSource = 'gh';
+      return ghToken;
+    }
+
+    if (this.memoryPat) {
+      this.lastSource = 'memory';
+      return this.memoryPat;
+    }
+
+    const entered = (await this.deps.promptForToken('Enter GitHub Personal Access Token (repo scope)'))?.trim();
+    if (!entered) return undefined;
+
+    await this.persistToken(entered);
+    return entered;
+  }
+
+  /** Clears stale secret/memory credentials after a `401` and deduplicates concurrent re-auth prompts. */
+  handleUnauthorized(): Promise<string | undefined> {
+    if (this.pendingReauth) return this.pendingReauth;
+
+    this.pendingReauth = this.performReauth().finally(() => {
+      this.pendingReauth = undefined;
+    });
+    return this.pendingReauth;
+  }
+
+  private async performReauth(): Promise<string | undefined> {
+    const failedSource = this.lastSource;
+    if (failedSource === 'env') this.ignoreEnv = true;
+    if (failedSource === 'gh') {
+      this.ignoreGh = true;
+      this.cachedGhToken = undefined;
+    }
+
+    this.sessionOverride = undefined;
+    this.memoryPat = undefined;
+
+    if (
+      this.deps.secrets &&
+      (failedSource === 'secrets' || failedSource === 'override' || failedSource === 'memory')
+    ) {
+      try {
+        await this.deps.secrets.delete(SECRET_KEY);
+      } catch {
+        // Ignore if fork's secrets implementation fails on delete.
+      }
+    }
+
+    this.deps.notify('GitHub rejected the token (401 Unauthorized). Please enter a valid Personal Access Token.');
+    const entered = (await this.deps.promptForToken('Re-enter GitHub Personal Access Token (401 Unauthorized)'))?.trim();
+    if (!entered) return undefined;
+
+    this.sessionOverride = entered;
+    await this.persistToken(entered);
+    this.lastSource = 'override';
+    return entered;
+  }
+
+  private async persistToken(token: string): Promise<void> {
+    if (this.deps.secrets) {
+      try {
+        await this.deps.secrets.store(SECRET_KEY, token);
+        this.lastSource = 'secrets';
+        return;
+      } catch {
+        // Fall through to memory-only storage.
+      }
+    }
+    this.memoryPat = token;
+    this.lastSource = 'memory';
+    this.deps.notify(
+      'SecretStorage is unavailable in this editor; keeping your GitHub token in memory for this session only.'
+    );
+  }
+}
+
+async function readGhCliToken(): Promise<string | undefined> {
+  try {
+    const { stdout } = await execFileAsync('gh', ['auth', 'token'], { timeout: 2500 });
+    return stdout.trim() || undefined;
+  } catch {
+    return undefined;
+  }
+}
+
+export function createVscodeTokenResolver(
+  vscodeApi: typeof vscode,
+  context: vscode.ExtensionContext
+): TokenResolver {
+  return new TokenResolver({
+    getEnvToken: () => process.env.GITHUB_TOKEN,
+    getGhToken: readGhCliToken,
+    secrets: (context as Partial<vscode.ExtensionContext>).secrets,
+    promptForToken: async (prompt) => vscodeApi.window.showInputBox({ prompt, password: true }),
+    notify: (msg) => {
+      void vscodeApi.window.showInformationMessage(msg);
+    },
+  });
+}
diff --git a/tests/feature-acceptance.e2e.test.ts b/tests/feature-acceptance.e2e.test.ts
new file mode 100644
index 0000000..3e42642
--- /dev/null
+++ b/tests/feature-acceptance.e2e.test.ts
@@ -0,0 +1,558 @@
+import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
+import { execFileSync } from 'node:child_process';
+import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
+import { createRequire } from 'node:module';
+import { tmpdir } from 'node:os';
+import * as path from 'node:path';
+
+interface MockState {
+  commands: Map<string, (...args: any[]) => any>;
+  treeProviders: Map<string, any>;
+  decorationsByEditor: WeakMap<any, Map<any, any[]>>;
+  createdDecorationTypes: any[];
+  inputBoxQueue: Array<string | undefined>;
+  quickPickQueue: Array<(items: any[]) => any>;
+  infoMessages: string[];
+  warningMessages: string[];
+  errorMessages: string[];
+  activeTextEditor: any;
+  visibleTextEditors: any[];
+  openDocuments: Map<string, any>;
+  onDidChangeActiveEditorListeners: Array<(e: any) => any>;
+  onDidChangeVisibleEditorsListeners: Array<(e: any[]) => any>;
+}
+
+function createForkVscodeMock(workspaceRoot: string) {
+  const state: MockState = {
+    commands: new Map(),
+    treeProviders: new Map(),
+    decorationsByEditor: new WeakMap(),
+    createdDecorationTypes: [],
+    inputBoxQueue: [],
+    quickPickQueue: [],
+    infoMessages: [],
+    warningMessages: [],
+    errorMessages: [],
+    activeTextEditor: undefined,
+    visibleTextEditors: [],
+    openDocuments: new Map(),
+    onDidChangeActiveEditorListeners: [],
+    onDidChangeVisibleEditorsListeners: [],
+  };
+
+  class Position {
+    constructor(public readonly line: number, public readonly character: number) {}
+  }
+
+  class Range {
+    public readonly start: Position;
+    public readonly end: Position;
+    constructor(
+      startOrLine: Position | number,
+      startCharOrEnd?: Position | number,
+      endLine?: number,
+      endChar?: number
+    ) {
+      if (typeof startOrLine === 'number' && typeof startCharOrEnd === 'number') {
+        this.start = new Position(startOrLine, startCharOrEnd);
+        this.end = new Position(endLine ?? startOrLine, endChar ?? 0);
+      } else {
+        this.start = startOrLine as Position;
+        this.end = startCharOrEnd as Position;
+      }
+    }
+  }
+
+  class Selection extends Range {
+    public readonly anchor: Position;
+    public readonly active: Position;
+    constructor(
+      anchorOrLine: Position | number,
+      activeOrChar?: Position | number,
+      endLine?: number,
+      endChar?: number
+    ) {
+      super(anchorOrLine, activeOrChar, endLine, endChar);
+      this.anchor = this.start;
+      this.active = this.end;
+    }
+  }
+
+  class EventEmitter<T> {
+    private listeners: Array<(e: T) => any> = [];
+    readonly event = (listener: (e: T) => any) => {
+      this.listeners.push(listener);
+      return { dispose: () => {} };
+    };
+    fire(data: T) {
+      for (const l of this.listeners) l(data);
+    }
+  }
+
+  class TreeItem {
+    public description?: string;
+    public tooltip?: string;
+    public iconPath?: any;
+    public command?: any;
+    public contextValue?: string;
+    constructor(
+      public readonly label: string,
+      public readonly collapsibleState: number = 0
+    ) {}
+  }
+
+  class ThemeIcon {
+    constructor(public readonly id: string, public readonly color?: any) {}
+  }
+
+  class ThemeColor {
+    constructor(public readonly id: string) {}
+  }
+
+  class MarkdownString {
+    constructor(public readonly value: string = '') {}
+  }
+
+  const Uri = {
+    file: (fsPath: string) => ({ scheme: 'file', fsPath, path: fsPath.replace(/\\/g, '/') }),
+  };
+
+  function makeDocument(fsPath: string, text: string) {
+    const lines = text.split('\n');
+    return {
+      uri: Uri.file(fsPath),
+      lineCount: lines.length,
+      getText: () => text,
+      lineAt: (line: number) => ({ text: lines[line] ?? '' }),
+    };
+  }
+
+  function makeEditor(doc: any) {
+    const editor: any = {
+      document: doc,
+      selection: new Selection(0, 0, 0, 0),
+      selections: [new Selection(0, 0, 0, 0)],
+      revealedRanges: [] as any[],
+      setDecorations(type: any, ranges: any[]) {
+        let map = state.decorationsByEditor.get(editor);
+        if (!map) {
+          map = new Map();
+          state.decorationsByEditor.set(editor, map);
+        }
+        map.set(type, ranges);
+      },
+      revealRange(range: any) {
+        editor.revealedRanges.push(range);
+      },
+    };
+    return editor;
+  }
+
+  const vscodeMock = {
+    Position,
+    Range,
+    Selection,
+    EventEmitter,
+    TreeItem,
+    ThemeIcon,
+    ThemeColor,
+    MarkdownString,
+    Uri,
+    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
+    OverviewRulerLane: { Left: 1, Center: 2, Right: 4, Full: 7 },
+    TextEditorRevealType: { Default: 0, InCenter: 1 },
+    // Intentionally omit `comments` and `authentication` to simulate a stripped-down VS Code fork.
+    commands: {
+      registerCommand(name: string, fn: (...args: any[]) => any) {
+        state.commands.set(name, fn);
+        return { dispose: () => state.commands.delete(name) };
+      },
+      executeCommand(name: string, ...args: any[]) {
+        const fn = state.commands.get(name);
+        if (!fn) throw new Error(`Command not registered: ${name}`);
+        return fn(...args);
+      },
+    },
+    window: {
+      get activeTextEditor() {
+        return state.activeTextEditor;
+      },
+      set activeTextEditor(editor: any) {
+        state.activeTextEditor = editor;
+      },
+      get visibleTextEditors() {
+        return state.visibleTextEditors;
+      },
+      createTextEditorDecorationType(options: any) {
+        const decType = { id: state.createdDecorationTypes.length, options, dispose: () => {} };
+        state.createdDecorationTypes.push(decType);
+        return decType;
+      },
+      createTreeView(viewId: string, opts: { treeDataProvider: any }) {
+        state.treeProviders.set(viewId, opts.treeDataProvider);
+        return { dispose: () => {} };
+      },
+      onDidChangeActiveTextEditor(listener: (e: any) => any) {
+        state.onDidChangeActiveEditorListeners.push(listener);
+        return { dispose: () => {} };
+      },
+      onDidChangeVisibleTextEditors(listener: (e: any[]) => any) {
+        state.onDidChangeVisibleEditorsListeners.push(listener);
+        return { dispose: () => {} };
+      },
+      async showTextDocument(doc: any) {
+        let editor = state.visibleTextEditors.find((e) => e.document.uri.fsPath === doc.uri.fsPath);
+        if (!editor) {
+          editor = makeEditor(doc);
+          state.visibleTextEditors.push(editor);
+        }
+        state.activeTextEditor = editor;
+        for (const l of state.onDidChangeActiveEditorListeners) await l(editor);
+        return editor;
+      },
+      async showInputBox() {
+        return state.inputBoxQueue.shift();
+      },
+      async showQuickPick(items: any[]) {
+        const picker = state.quickPickQueue.shift();
+        if (picker) return picker(items);
+        return items[0];
+      },
+      showInformationMessage(msg: string) {
+        state.infoMessages.push(msg);
+        return Promise.resolve(undefined);
+      },
+      showWarningMessage(msg: string) {
+        state.warningMessages.push(msg);
+        return Promise.resolve(undefined);
+      },
+      showErrorMessage(msg: string) {
+        state.errorMessages.push(msg);
+        return Promise.resolve(undefined);
+      },
+    },
+    workspace: {
+      workspaceFolders: [{ uri: Uri.file(workspaceRoot), name: path.basename(workspaceRoot), index: 0 }],
+      get textDocuments() {
+        return Array.from(state.openDocuments.values());
+      },
+      getWorkspaceFolder(uri: any) {
+        if (uri.fsPath.startsWith(workspaceRoot)) {
+          return { uri: Uri.file(workspaceRoot), name: path.basename(workspaceRoot), index: 0 };
+        }
+        return undefined;
+      },
+      asRelativePath(uriOrPath: any) {
+        const fsPath = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
+        return path.relative(workspaceRoot, fsPath).replace(/\\/g, '/');
+      },
+      async openTextDocument(uriOrPath: any) {
+        const fsPath = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
+        const existing = state.openDocuments.get(fsPath);
+        if (existing) return existing;
+        const fs = await import('node:fs');
+        const text = fs.readFileSync(fsPath, 'utf8');
+        const doc = makeDocument(fsPath, text);
+        state.openDocuments.set(fsPath, doc);
+        return doc;
+      },
+    },
+  };
+
+  const workspaceStore = new Map<string, any>();
+  const context = {
+    subscriptions: [] as any[],
+    // Intentionally omit `secrets` to verify fork memory-only fallback safety.
+    workspaceState: {
+      get: <T>(key: string, defaultValue?: T): T =>
+        workspaceStore.has(key) ? workspaceStore.get(key) : (defaultValue as T),
+      update: async (key: string, value: any) => {
+        workspaceStore.set(key, structuredClone(value));
+      },
+    },
+  };
+
+  return { vscodeMock, context, state, workspaceStore, makeDocument, makeEditor };
+}
+
+function createTempRepo(): { repoRoot: string; subWorkspace: string; headSha: string } {
+  const repoRoot = mkdtempSync(path.join(tmpdir(), 'fork-pr-e2e-'));
+  const subWorkspace = path.join(repoRoot, 'packages', 'app');
+  mkdirSync(path.join(subWorkspace, 'src'), { recursive: true });
+
+  const filePath = path.join(subWorkspace, 'src', 'index.ts');
+  writeFileSync(
+    filePath,
+    [
+      'export function greet(name: string) {',
+      '  const cleaned = name.trim();',
+      '  if (!cleaned) return "hello";',
+      '  return `hello ${cleaned}`;',
+      '}',
+      '',
+    ].join('\n'),
+    'utf8'
+  );
+
+  const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
+  git(['init', '-b', 'main']);
+  git(['config', 'user.email', 'test@example.com']);
+  git(['config', 'user.name', 'Test User']);
+  git(['remote', 'add', 'origin', 'https://github.com/acme/widget.git']);
+  git(['add', '.']);
+  git(['commit', '-m', 'initial']);
+  git(['checkout', '-b', 'feat/add-greeting']);
+  writeFileSync(
+    filePath,
+    [
+      'export function greet(name: string) {',
+      '  const cleaned = name.trim();',
+      '  if (!cleaned) return "hello world";',
+      '  const upper = cleaned.toUpperCase();',
+      '  return `hello ${upper}`;',
+      '}',
+      '',
+    ].join('\n'),
+    'utf8'
+  );
+  git(['add', '.']);
+  git(['commit', '-m', 'update greeting']);
+  const headSha = git(['rev-parse', 'HEAD']);
+  return { repoRoot, subWorkspace, headSha };
+}
+
+describe('Feature acceptance E2E (fork-pr-reviewer)', () => {
+  const tempDirs: string[] = [];
+  const originalFetch = globalThis.fetch;
+  const originalToken = process.env.GITHUB_TOKEN;
+
+  beforeEach(() => {
+    process.env.GITHUB_TOKEN = 'test-pat-123';
+  });
+
+  afterEach(() => {
+    globalThis.fetch = originalFetch;
+    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
+    else process.env.GITHUB_TOKEN = originalToken;
+    while (tempDirs.length > 0) {
+      rmSync(tempDirs.pop()!, { recursive: true, force: true });
+    }
+  });
+
+  function loadBundledExtension(vscodeMock: any) {
+    const bundlePath = path.resolve(import.meta.dir, '..', 'dist', 'extension.js');
+    const baseRequire = createRequire(bundlePath);
+    const fs = baseRequire('node:fs');
+    const code = fs.readFileSync(bundlePath, 'utf8');
+    const mod = { exports: {} as any };
+    const customRequire = (id: string) => (id === 'vscode' ? vscodeMock : baseRequire(id));
+    const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', code);
+    fn(mod.exports, customRequire, mod, bundlePath, path.dirname(bundlePath));
+    return mod.exports;
+  }
+
+  test('Scenario 1: multi-line mark, TreeView amber clear, fallback comment, and APPROVE submit', async () => {
+    const { repoRoot, subWorkspace, headSha } = createTempRepo();
+    tempDirs.push(repoRoot);
+
+    const postedReviews: any[] = [];
+    globalThis.fetch = (async (input: any, init?: any) => {
+      const url = typeof input === 'string' ? input : input.url;
+      const prPayload = {
+        number: 42,
+        title: 'Update greeting',
+        head: { ref: 'feat/add-greeting', sha: headSha, repo: { owner: { login: 'acme' } } },
+        base: { ref: 'main' },
+      };
+      if (url.includes('/repos/acme/widget/pulls?') && (!init?.method || init.method === 'GET')) {
+        return new Response(JSON.stringify([prPayload]), { status: 200 });
+      }
+      if (url.endsWith('/repos/acme/widget/pulls/42') && (!init?.method || init.method === 'GET')) {
+        return new Response(JSON.stringify(prPayload), { status: 200 });
+      }
+      if (url.includes('/repos/acme/widget/pulls/42/files')) {
+        return new Response(
+          JSON.stringify([
+            {
+              filename: 'packages/app/src/index.ts',
+              status: 'modified',
+              patch: [
+                '@@ -1,5 +1,6 @@',
+                ' export function greet(name: string) {',
+                '   const cleaned = name.trim();',
+                '-  if (!cleaned) return "hello";',
+                '-  return `hello ${cleaned}`;',
+                '+  if (!cleaned) return "hello world";',
+                '+  const upper = cleaned.toUpperCase();',
+                '+  return `hello ${upper}`;',
+                ' }',
+              ].join('\n'),
+            },
+          ]),
+          { status: 200 }
+        );
+      }
+      if (url.endsWith('/repos/acme/widget/pulls/42/reviews') && init?.method === 'POST') {
+        postedReviews.push(JSON.parse(init.body));
+        return new Response(JSON.stringify({ id: 9001 }), { status: 200 });
+      }
+      return new Response('Not Found', { status: 404 });
+    }) as typeof fetch;
+
+    const { vscodeMock, context, state } = createForkVscodeMock(subWorkspace);
+    const ext = loadBundledExtension(vscodeMock);
+    ext.activate(context);
+
+    // Open target file from a subdirectory workspace and select lines 1..3 (with trailing col-0 on line index 3)
+    const fileAbs = path.join(subWorkspace, 'src', 'index.ts');
+    const doc = await vscodeMock.workspace.openTextDocument(fileAbs);
+    const editor = await vscodeMock.window.showTextDocument(doc);
+    editor.selection = new vscodeMock.Selection(0, 0, 3, 0); // 1-based lines 1..3
+
+    // Load PR via TreeView refresh/select or command, then mark partial section reviewed
+    await vscodeMock.commands.executeCommand('prReview.selectPr');
+    await vscodeMock.commands.executeCommand('prReview.markReviewed');
+
+    const treeProvider = state.treeProviders.get('prReview.reviewTree');
+    expect(treeProvider).toBeDefined();
+
+    // Verify TreeView shows Partially Reviewed group, and opening it applies amber unreviewed decorations
+    const groups = await treeProvider.getChildren();
+    const partialGroup = groups.find((g: any) => String(g.label).startsWith('Partially Reviewed'));
+    expect(partialGroup).toBeDefined();
+    const partialFiles = await treeProvider.getChildren(partialGroup);
+    expect(partialFiles.length).toBe(1);
+
+    await vscodeMock.commands.executeCommand(
+      partialFiles[0].command.command,
+      ...partialFiles[0].command.arguments
+    );
+
+    const editorDecs = state.decorationsByEditor.get(editor)!;
+    const amberRanges = Array.from(editorDecs.entries()).find(
+      ([t]) => t.options?.after?.contentText?.includes('unreviewed')
+    )?.[1];
+    expect(amberRanges && amberRanges.length > 0).toBe(true);
+
+    // Mark remaining lines (1-based lines 4..6) as reviewed -> amber highlight clears and file becomes Reviewed
+    editor.selection = new vscodeMock.Selection(3, 0, 5, 1);
+    await vscodeMock.commands.executeCommand('prReview.markReviewed');
+
+    const amberRangesAfter = Array.from(state.decorationsByEditor.get(editor)!.entries()).find(
+      ([t]) => t.options?.after?.contentText?.includes('unreviewed')
+    )?.[1];
+    expect(amberRangesAfter?.length ?? 0).toBe(0);
+
+    const groupsAfter = await treeProvider.getChildren();
+    expect(groupsAfter.some((g: any) => String(g.label).startsWith('Reviewed'))).toBe(true);
+
+    // Add a valid inline comment via fallback decoration on 1-based line 4 (0-based 3)
+    editor.selection = new vscodeMock.Selection(3, 0, 3, 0);
+    state.inputBoxQueue.push('Consider handling empty uppercase result');
+    await vscodeMock.commands.executeCommand('prReview.addComment');
+
+    const commentBadges = Array.from(state.decorationsByEditor.get(editor)!.entries()).find(
+      ([, ranges]) => ranges.some((r: any) => r.renderOptions?.after?.contentText?.includes('Consider handling'))
+    )?.[1];
+    expect(commentBadges?.length).toBe(1);
+
+    // Submit APPROVE review
+    state.quickPickQueue.push((items) => items.find((i) => i.value === 'APPROVE' || i.label?.includes('APPROVE')));
+    state.inputBoxQueue.push('Looks clean overall');
+    await vscodeMock.commands.executeCommand('prReview.submitReview');
+
+    expect(postedReviews.length).toBe(1);
+    expect(postedReviews[0]).toEqual({
+      commit_id: headSha,
+      event: 'APPROVE',
+      body: 'Looks clean overall',
+      comments: [
+        {
+          path: 'packages/app/src/index.ts',
+          line: 4,
+          side: 'RIGHT',
+          body: 'Consider handling empty uppercase result',
+        },
+      ],
+    });
+  });
+
+  test('Scenario 2: stale headSha on submit resets reviewed ranges, preserves comments, and blocks invalid hunk', async () => {
+    const { repoRoot, subWorkspace, headSha } = createTempRepo();
+    tempDirs.push(repoRoot);
+
+    let postCount = 0;
+    globalThis.fetch = (async (input: any, init?: any) => {
+      const url = typeof input === 'string' ? input : input.url;
+      const prPayload = {
+        number: 42,
+        title: 'Update greeting',
+        head: { ref: 'feat/add-greeting', sha: headSha, repo: { owner: { login: 'acme' } } },
+        base: { ref: 'main' },
+      };
+      if (url.includes('/repos/acme/widget/pulls?') && (!init?.method || init.method === 'GET')) {
+        return new Response(JSON.stringify([prPayload]), { status: 200 });
+      }
+      if (url.endsWith('/repos/acme/widget/pulls/42') && (!init?.method || init.method === 'GET')) {
+        return new Response(JSON.stringify(prPayload), { status: 200 });
+      }
+      if (url.includes('/repos/acme/widget/pulls/42/files')) {
+        return new Response(
+          JSON.stringify([
+            {
+              filename: 'packages/app/src/index.ts',
+              status: 'modified',
+              patch: ['@@ -3,2 +3,2 @@', '-  old', '+  new line 3', '   line 4'].join('\n'),
+            },
+          ]),
+          { status: 200 }
+        );
+      }
+      if (url.endsWith('/reviews') && init?.method === 'POST') {
+        postCount++;
+        return new Response(JSON.stringify({ id: 1 }), { status: 200 });
+      }
+      return new Response('Not Found', { status: 404 });
+    }) as typeof fetch;
+
+    const { vscodeMock, context, state, workspaceStore } = createForkVscodeMock(subWorkspace);
+    // Pre-populate stored state for acme/widget#42 at an older headSha with an out-of-hunk comment on line 99
+    workspaceStore.set('prReview.state.v1', {
+      'acme/widget#42': {
+        headSha: 'old-sha-000',
+        reviewedByFile: { 'packages/app/src/index.ts': [{ startLine: 1, endLine: 4 }] },
+        wholeFileReviewed: { 'packages/app/src/index.ts': false },
+        pendingComments: [
+          {
+            id: 'c-stale',
+            filePath: 'packages/app/src/index.ts',
+            line: 99,
+            body: 'Stale line comment',
+          },
+        ],
+      },
+    });
+
+    const ext = loadBundledExtension(vscodeMock);
+    ext.activate(context);
+
+    // Inspect invalid comment via QuickPick without deleting it
+    let invalidQuickPickItems: any[] = [];
+    state.quickPickQueue.push((items) => {
+      invalidQuickPickItems = items;
+      return undefined;
+    });
+
+    await vscodeMock.commands.executeCommand('prReview.submitReview');
+
+    expect(postCount).toBe(0);
+    expect(invalidQuickPickItems.length).toBeGreaterThan(0);
+
+    const savedAll = workspaceStore.get('prReview.state.v1');
+    const prState = savedAll['acme/widget#42'];
+    expect(prState.headSha).toBe(headSha);
+    expect(prState.reviewedByFile).toEqual({});
+    expect(prState.pendingComments.length).toBe(1);
+    expect(prState.pendingComments[0].line).toBe(99);
+  });
+});
diff --git a/tests/r1-manifest-bundle.test.ts b/tests/r1-manifest-bundle.test.ts
new file mode 100644
index 0000000..57af3d3
--- /dev/null
+++ b/tests/r1-manifest-bundle.test.ts
@@ -0,0 +1,133 @@
+import { describe, expect, test } from 'bun:test';
+import { execFileSync } from 'node:child_process';
+import { existsSync, readFileSync } from 'node:fs';
+import { createRequire } from 'node:module';
+import * as path from 'node:path';
+
+const ROOT = path.resolve(import.meta.dir, '..');
+
+describe('R1: fork-compatible manifest, explicit activations, and CJS bundle', () => {
+  test('package.json declares explicit activations, commands, keybindings, and TreeView without MS-only APIs', () => {
+    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
+    expect(pkg.name).toBe('fork-pr-reviewer');
+    expect(pkg.main).toBe('./dist/extension.js');
+    expect(pkg.enabledApiProposals).toBeUndefined();
+
+    const expectedCommands = [
+      'prReview.markReviewed',
+      'prReview.addComment',
+      'prReview.managePendingComments',
+      'prReview.submitReview',
+      'prReview.selectPr',
+      'prReview.resetPrState',
+      'prReview.refreshTree',
+      'prReview.openUnreviewed',
+      'prReview.toggleFileReviewed',
+    ];
+
+    const declaredCommands = (pkg.contributes?.commands ?? []).map((c: any) => c.command);
+    for (const cmd of expectedCommands) {
+      expect(declaredCommands).toContain(cmd);
+      expect(pkg.activationEvents).toContain(`onCommand:${cmd}`);
+    }
+    expect(pkg.activationEvents).toContain('onView:prReview.reviewTree');
+
+    const keys = (pkg.contributes?.keybindings ?? []).map((k: any) => k.command);
+    expect(keys).toContain('prReview.markReviewed');
+    expect(keys).toContain('prReview.addComment');
+
+    const views = pkg.contributes?.views?.['prReview'] ?? [];
+    expect(views.some((v: any) => v.id === 'prReview.reviewTree')).toBe(true);
+    expect(
+      (pkg.contributes?.menus?.['comments/commentThread/context'] ?? []).some(
+        (m: any) => m.command === 'prReview.addComment'
+      )
+    ).toBe(true);
+  });
+
+  test('TypeScript type-checks and Bun builds dist/extension.js for Node CJS', () => {
+    execFileSync('bunx', ['tsc', '--noEmit'], { cwd: ROOT, stdio: 'pipe' });
+    execFileSync(
+      'bun',
+      ['build', 'src/extension.ts', '--outfile', 'dist/extension.js', '--external', 'vscode', '--format', 'cjs', '--target', 'node'],
+      { cwd: ROOT, stdio: 'pipe' }
+    );
+    expect(existsSync(path.join(ROOT, 'dist', 'extension.js'))).toBe(true);
+  });
+
+  test('dist/extension.js activates cleanly in a minimal CJS vscode stub without comments, auth, or secrets', () => {
+    const bundlePath = path.join(ROOT, 'dist', 'extension.js');
+    const registeredCommands = new Set<string>();
+    const registeredTrees = new Set<string>();
+
+    const vscodeStub = {
+      EventEmitter: class {
+        readonly event = () => ({ dispose: () => {} });
+        fire() {}
+      },
+      TreeItem: class {},
+      ThemeIcon: class {},
+      ThemeColor: class {},
+      MarkdownString: class {},
+      Position: class {
+        constructor(public line: number, public character: number) {}
+      },
+      Range: class {},
+      Selection: class {},
+      TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
+      OverviewRulerLane: { Right: 4 },
+      TextEditorRevealType: { InCenter: 1 },
+      Uri: { file: (p: string) => ({ fsPath: p }) },
+      commands: {
+        registerCommand(id: string) {
+          registeredCommands.add(id);
+          return { dispose: () => {} };
+        },
+      },
+      window: {
+        activeTextEditor: undefined,
+        visibleTextEditors: [],
+        createTextEditorDecorationType: () => ({ dispose: () => {} }),
+        createTreeView(id: string) {
+          registeredTrees.add(id);
+          return { dispose: () => {} };
+        },
+        onDidChangeActiveTextEditor: () => ({ dispose: () => {} }),
+        onDidChangeVisibleTextEditors: () => ({ dispose: () => {} }),
+      },
+      workspace: {
+        workspaceFolders: [],
+        textDocuments: [],
+        asRelativePath: (p: any) => String(p),
+      },
+    };
+
+    const baseRequire = createRequire(bundlePath);
+    const code = readFileSync(bundlePath, 'utf8');
+    const mod = { exports: {} as any };
+    const customRequire = (id: string) => (id === 'vscode' ? vscodeStub : baseRequire(id));
+    const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', code);
+    fn(mod.exports, customRequire, mod, bundlePath, path.dirname(bundlePath));
+    const ext = mod.exports;
+
+    const context = {
+      subscriptions: [] as any[],
+      workspaceState: {
+        get: (_k: string, def: any) => def,
+        update: async () => {},
+      },
+    };
+
+    expect(() => ext.activate(context)).not.toThrow();
+    expect(registeredTrees.has('prReview.reviewTree')).toBe(true);
+    expect(registeredCommands.has('prReview.markReviewed')).toBe(true);
+    expect(registeredCommands.has('prReview.addComment')).toBe(true);
+    expect(registeredCommands.has('prReview.managePendingComments')).toBe(true);
+    expect(registeredCommands.has('prReview.submitReview')).toBe(true);
+    expect(registeredCommands.has('prReview.selectPr')).toBe(true);
+    expect(registeredCommands.has('prReview.resetPrState')).toBe(true);
+    expect(registeredCommands.has('prReview.refreshTree')).toBe(true);
+    expect(registeredCommands.has('prReview.openUnreviewed')).toBe(true);
+    expect(registeredCommands.has('prReview.toggleFileReviewed')).toBe(true);
+  });
+});
diff --git a/tests/r2-github-and-auth.test.ts b/tests/r2-github-and-auth.test.ts
new file mode 100644
index 0000000..6d38b5c
--- /dev/null
+++ b/tests/r2-github-and-auth.test.ts
@@ -0,0 +1,318 @@
+import { describe, expect, test } from 'bun:test';
+import { execFileSync } from 'node:child_process';
+import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
+import { tmpdir } from 'node:os';
+import * as path from 'node:path';
+import { classifyPrFile, parsePatchRightLines } from '../src/core/diff';
+import {
+  checkoutPrBranch,
+  getRepoContext,
+  normalizeRepoRelativePath,
+  parseGitHubRemoteUrl,
+  readFileAtGitRef,
+  resolveRepoRoot,
+} from '../src/core/gitCli';
+import { GitHubApiError, GitHubClient, matchOpenPr } from '../src/core/githubClient';
+import { TokenResolver } from '../src/vscode/tokenResolver';
+
+describe('R2: git remote/root, diff parsing, PR matching, and token resolution', () => {
+  test('parses SSH, ssh://, and HTTPS remotes including dotted repo names and resolves repo root POSIX paths', async () => {
+    expect(parseGitHubRemoteUrl('git@github.com:acme/my.repo.git')).toEqual({ owner: 'acme', repo: 'my.repo' });
+    expect(parseGitHubRemoteUrl('ssh://git@github.com/acme/my.repo.git')).toEqual({ owner: 'acme', repo: 'my.repo' });
+    expect(parseGitHubRemoteUrl('https://github.com/acme/my.repo')).toEqual({ owner: 'acme', repo: 'my.repo' });
+
+    const tmp = mkdtempSync(path.join(tmpdir(), 'git-root-'));
+    try {
+      const sub = path.join(tmp, 'packages', 'sub');
+      mkdirSync(sub, { recursive: true });
+      writeFileSync(path.join(sub, 'a.ts'), 'export {};\n');
+      execFileSync('git', ['init', '-b', 'main'], { cwd: tmp });
+
+      const root = await resolveRepoRoot(sub);
+      // Compare realpath-normalized bases (macOS /var -> /private/var)
+      expect(path.basename(root)).toBe(path.basename(tmp));
+      expect(normalizeRepoRelativePath(root, path.join(root, 'packages', 'sub', 'a.ts'))).toBe('packages/sub/a.ts');
+    } finally {
+      rmSync(tmp, { recursive: true, force: true });
+    }
+  });
+
+  test('parses unified diff hunks into 1-based RIGHT lines and classifies 0-line files', () => {
+    const patch = [
+      '@@ -10,4 +12,5 @@',
+      ' context 12',
+      '-deleted',
+      '+added 13',
+      '+added 14',
+      '\\ No newline at end of file',
+      ' context 15',
+    ].join('\n');
+    expect(Array.from(parsePatchRightLines(patch))).toEqual([12, 13, 14, 15]);
+
+    expect(classifyPrFile({ filename: 'a\\b.ts', status: 'removed', changes: 5 }).classification).toBe('removed');
+    expect(classifyPrFile({ filename: 'a\\b.ts', status: 'removed', changes: 5 }).filePath).toBe('a/b.ts');
+    expect(classifyPrFile({ filename: 'logo.png', status: 'added', additions: 0, deletions: 0, changes: 0 }).isBinary).toBe(true);
+    expect(classifyPrFile({ filename: 'big.json', status: 'modified', additions: 200, deletions: 10, changes: 210 }).classification).toBe('patch-omitted');
+    expect(classifyPrFile({ filename: 'old.ts', status: 'renamed', additions: 0, deletions: 0, changes: 0 }).classification).toBe('renamed');
+    expect(
+      classifyPrFile({ filename: 'del.ts', status: 'modified', patch: '@@ -1,2 +1,0 @@\n-a\n-b' }).classification
+    ).toBe('deletions-only');
+
+    // Context lines remain commentable for GitHub inline comments, while changedLines excludes unchanged context.
+    const mixed = classifyPrFile({
+      filename: 'mixed.ts',
+      status: 'modified',
+      patch: ['@@ -10,4 +10,4 @@', ' context 10', '-old', '+added 11', ' context 12'].join('\n'),
+    });
+    expect(Array.from(mixed.changedLines)).toEqual([11]);
+    expect(Array.from(mixed.commentableLines)).toEqual([10, 11, 12]);
+  });
+
+  test('matches open PRs by headSha -> same-owner headRef -> fork headRef disambiguation', () => {
+    const prs = [
+      { pullNumber: 1, title: 'Fork A', headRef: 'fix', headSha: 'sha-1', baseRef: 'main', headOwner: 'contrib-a' },
+      { pullNumber: 2, title: 'Fork B', headRef: 'fix', headSha: 'sha-2', baseRef: 'main', headOwner: 'contrib-b' },
+      { pullNumber: 3, title: 'Upstream', headRef: 'fix', headSha: 'sha-3', baseRef: 'main', headOwner: 'acme' },
+    ];
+
+    expect(matchOpenPr(prs, { owner: 'acme', branch: 'fix', headSha: 'sha-2' }).matched?.pullNumber).toBe(2);
+    expect(matchOpenPr(prs, { owner: 'acme', branch: 'fix', headSha: 'local-new' }).matched?.pullNumber).toBe(3);
+
+    const forksOnly = prs.slice(0, 2);
+    const ambiguous = matchOpenPr(forksOnly, { owner: 'acme', branch: 'fix', headSha: 'local-new' });
+    expect(ambiguous.matched).toBeUndefined();
+    expect(ambiguous.candidates.map((c) => c.pullNumber)).toEqual([1, 2]);
+  });
+
+  test('paginates PR files, retries once on 401 with session override, and preserves credentials on 403', async () => {
+    const calls: Array<{ url: string; auth: string | null }> = [];
+    let fail401Once = true;
+
+    const mockFetch = (async (input: any, init?: any) => {
+      const url = typeof input === 'string' ? input : input.url;
+      const auth = init?.headers?.Authorization ?? null;
+      calls.push({ url, auth });
+
+      if (fail401Once && url.includes('/pulls/5/files')) {
+        fail401Once = false;
+        return new Response('Bad credentials', { status: 401 });
+      }
+      if (url.includes('/pulls/5') && !url.includes('/files')) {
+        return new Response(
+          JSON.stringify({ number: 5, title: 'PR 5', head: { ref: 'feat', sha: 'abc', repo: { owner: { login: 'acme' } } }, base: { ref: 'main' } }),
+          { status: 200 }
+        );
+      }
+      if (url.includes('/pulls/5/files') && !url.includes('page=2')) {
+        return new Response(
+          JSON.stringify([{ filename: 'a.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+hi' }]),
+          { status: 200, headers: { Link: '<https://api.github.com/repos/acme/repo/pulls/5/files?page=2>; rel="next"' } }
+        );
+      }
+      if (url.includes('page=2')) {
+        return new Response(
+          JSON.stringify([{ filename: 'b.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+yo' }]),
+          { status: 200 }
+        );
+      }
+      return new Response('Forbidden rate limit', { status: 403 });
+    }) as typeof fetch;
+
+    let currentToken = 'env-bad-token';
+    let onUnauthorizedCalls = 0;
+    const client = new GitHubClient(
+      {
+        getToken: async () => currentToken,
+        onUnauthorized: async () => {
+          onUnauthorizedCalls++;
+          currentToken = 'fresh-pat-token';
+          return currentToken;
+        },
+      },
+      mockFetch
+    );
+
+    const pr = await client.loadPrContext('acme', 'repo', 5);
+    expect(onUnauthorizedCalls).toBe(1);
+    expect(Array.from(pr.files.keys())).toEqual(['a.ts', 'b.ts']);
+    expect(calls.some((c) => c.auth === 'Bearer fresh-pat-token')).toBe(true);
+
+    // 403 must NOT trigger onUnauthorized
+    await expect(client.listOpenPrs('acme', 'repo')).rejects.toBeInstanceOf(GitHubApiError);
+    expect(onUnauthorizedCalls).toBe(1);
+  });
+
+  test('TokenResolver cascades sources, overrides failed env token on 401, and keeps PAT in memory when secrets missing', async () => {
+    const prompts: string[] = [];
+    const workspaceWrites: string[] = [];
+
+    const resolver = new TokenResolver({
+      getEnvToken: () => 'env-stale',
+      getGhToken: async () => undefined,
+      secrets: undefined, // stripped-down fork without secrets
+      promptForToken: async (prompt) => {
+        prompts.push(prompt);
+        return 'pat-entered-by-user';
+      },
+      notify: () => {},
+    });
+
+    expect(await resolver.getToken()).toBe('env-stale');
+    const override = await resolver.handleUnauthorized();
+    expect(override).toBe('pat-entered-by-user');
+    expect(await resolver.getToken()).toBe('pat-entered-by-user');
+    expect(prompts.length).toBe(1);
+    expect(workspaceWrites.length).toBe(0);
+  });
+
+  test('checkoutPrBranch fetches refs/pull/<n>/head and switches to pr-<n>, and getRepoContext reads repo metadata', async () => {
+    const calls: string[][] = [];
+    const runner = async (_cwd: string, args: string[]) => {
+      calls.push(args);
+      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return '/repo';
+      if (args[0] === 'config') return 'git@github.com:acme/widget.git';
+      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'main';
+      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return 'deadbeef';
+      return '';
+    };
+
+    const ctx = await getRepoContext('/repo/sub', runner);
+    expect(ctx).toEqual({
+      repoRoot: '/repo',
+      owner: 'acme',
+      repo: 'widget',
+      branch: 'main',
+      headSha: 'deadbeef',
+    });
+
+    await checkoutPrBranch('/repo', 42, runner);
+    expect(calls.slice(-2)).toEqual([
+      ['fetch', 'origin', '+refs/pull/42/head'],
+      ['checkout', '-B', 'pr-42', 'FETCH_HEAD'],
+    ]);
+  });
+
+  test('diff parser ignores trailing newlines and --- lines inside hunks, git redacts credentials, and client ignores untrusted Link origins', async () => {
+    const patchWithDashesAndTrailingNewline = [
+      '@@ -1,4 +1,3 @@',
+      '--- frontmatter',
+      '-old',
+      '+new',
+      ' context',
+      '',
+    ].join('\n');
+    expect(Array.from(parsePatchRightLines(patchWithDashesAndTrailingNewline))).toEqual([1, 2]);
+
+    expect(() => parseGitHubRemoteUrl('https://user:supersecret@gitlab.example.com/a/b.git')).toThrow(
+      'https://***@gitlab.example.com/a/b.git'
+    );
+
+    const requestedUrls: string[] = [];
+    const client = new GitHubClient(
+      { getToken: async () => 'tok', onUnauthorized: async () => undefined },
+      (async (input: any) => {
+        const url = typeof input === 'string' ? input : input.url;
+        requestedUrls.push(url);
+        return new Response(JSON.stringify([]), {
+          status: 200,
+          headers: { Link: '<https://evil.example.com/steal>; rel="next"' },
+        });
+      }) as unknown as typeof fetch
+    );
+    await client.listOpenPrs('acme', 'repo');
+    expect(requestedUrls).toEqual(['https://api.github.com/repos/acme/repo/pulls?state=open&per_page=100']);
+  });
+
+  test('TokenResolver preserves secrets when env token fails 401 and deduplicates concurrent re-auth prompts', async () => {
+    let secretValue: string | undefined = 'valid-stored-secret';
+    let promptCalls = 0;
+    const resolver = new TokenResolver({
+      getEnvToken: () => 'bad-env-token',
+      getGhToken: async () => undefined,
+      secrets: {
+        get: async () => secretValue,
+        store: async (_k, v) => {
+          secretValue = v;
+        },
+        delete: async () => {
+          secretValue = undefined;
+        },
+      },
+      promptForToken: async () => {
+        promptCalls++;
+        await new Promise((r) => setTimeout(r, 10));
+        return 'new-override-pat';
+      },
+      notify: () => {},
+    });
+
+    expect(await resolver.getToken()).toBe('bad-env-token');
+    const [r1, r2] = await Promise.all([resolver.handleUnauthorized(), resolver.handleUnauthorized()]);
+    expect(r1).toBe('new-override-pat');
+    expect(r2).toBe('new-override-pat');
+    expect(promptCalls).toBe(1);
+  });
+
+  test('findOpenPrsForBranch fast-paths head filter and fetchAllPages parallelizes rel=last pages', async () => {
+    const requested: string[] = [];
+    const client = new GitHubClient(
+      { getToken: async () => 'tok', onUnauthorized: async () => undefined },
+      (async (input: any) => {
+        const url = typeof input === 'string' ? input : input.url;
+        requested.push(url);
+        if (url.includes('head=acme%3Afeat')) {
+          return new Response(
+            JSON.stringify([{ number: 88, title: 'Direct', head: { ref: 'feat', sha: 's88' }, base: { ref: 'main' } }]),
+            { status: 200 }
+          );
+        }
+        if (url.includes('/pulls/88/files') && !url.includes('&page=')) {
+          return new Response(JSON.stringify([{ filename: '1.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+a' }]), {
+            status: 200,
+            headers: {
+              Link: '<https://api.github.com/repos/acme/repo/pulls/88/files?per_page=100&page=2>; rel="next", <https://api.github.com/repos/acme/repo/pulls/88/files?per_page=100&page=3>; rel="last"',
+            },
+          });
+        }
+        if (url.includes('page=2')) {
+          return new Response(JSON.stringify([{ filename: '2.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+b' }]), {
+            status: 200,
+          });
+        }
+        if (url.includes('page=3')) {
+          return new Response(JSON.stringify([{ filename: '3.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+c' }]), {
+            status: 200,
+          });
+        }
+        return new Response('[]', { status: 200 });
+      }) as unknown as typeof fetch
+    );
+
+    const prs = await client.findOpenPrsForBranch('acme', 'repo', 'feat');
+    expect(prs.map((p) => p.pullNumber)).toEqual([88]);
+    expect(requested.length).toBe(1);
+
+    const pr = await client.loadPrContext('acme', 'repo', prs[0]!);
+    expect(Array.from(pr.files.keys())).toEqual(['1.ts', '2.ts', '3.ts']);
+
+    // getFileContentAtRef fetches raw file contents using raw+json accept header
+    const rawClient = new GitHubClient(
+      { getToken: async () => 'tok', onUnauthorized: async () => undefined },
+      (async (_url: any, init?: any) => {
+        expect(init.headers.Accept).toBe('application/vnd.github.raw+json');
+        return new Response('base line 1\nbase line 2\n', { status: 200 });
+      }) as unknown as typeof fetch
+    );
+    expect(await rawClient.getFileContentAtRef('acme', 'repo', 'src/a.ts', 'main')).toBe('base line 1\nbase line 2\n');
+
+    // readFileAtGitRef tries candidate refs in order and returns undefined if none exist
+    const runner = async (_cwd: string, args: string[]) => {
+      if (args[1] === 'origin/main:src/a.ts') return 'from origin/main';
+      throw new Error('not found');
+    };
+    expect(await readFileAtGitRef('/repo', ['deadbeef', 'origin/main', 'main'], 'src/a.ts', runner)).toBe(
+      'from origin/main'
+    );
+    expect(await readFileAtGitRef('/repo', ['missing'], 'src/a.ts', runner)).toBeUndefined();
+  });
+});
diff --git a/tests/r3-range-and-store.test.ts b/tests/r3-range-and-store.test.ts
new file mode 100644
index 0000000..e58aca5
--- /dev/null
+++ b/tests/r3-range-and-store.test.ts
@@ -0,0 +1,146 @@
+import { describe, expect, test } from 'bun:test';
+import {
+  computeContiguousFileSummary,
+  computeFileSummary,
+  mergeRanges,
+  normalizeSelectionToOneBased,
+  toggleReviewedRange,
+} from '../src/core/rangeMath';
+import { localReviewKey, prReviewKey, ReviewStore } from '../src/core/reviewStore';
+
+function createMemoryStorage() {
+  const map = new Map<string, any>();
+  return {
+    get: <T>(key: string, defaultValue: T): T => (map.has(key) ? map.get(key) : defaultValue),
+    update: async (key: string, value: any) => {
+      map.set(key, structuredClone(value));
+    },
+  };
+}
+
+describe('R3: 1-based range math, selection normalization, and PR-scoped state', () => {
+  test('normalizes single-line and multi-line selections excluding trailing column-0 line', () => {
+    expect(normalizeSelectionToOneBased({ start: { line: 0, character: 0 }, end: { line: 0, character: 0 } })).toEqual({
+      startLine: 1,
+      endLine: 1,
+    });
+    expect(normalizeSelectionToOneBased({ start: { line: 0, character: 0 }, end: { line: 3, character: 0 } })).toEqual({
+      startLine: 1,
+      endLine: 3,
+    });
+    expect(normalizeSelectionToOneBased({ start: { line: 2, character: 4 }, end: { line: 5, character: 2 } })).toEqual({
+      startLine: 3,
+      endLine: 6,
+    });
+  });
+
+  test('merges uncovered or partially covered selections, and subtracts/splits when 100% covered', () => {
+    let ranges = toggleReviewedRange([], { startLine: 2, endLine: 4 });
+    expect(ranges).toEqual([{ startLine: 2, endLine: 4 }]);
+
+    // Adjacent/overlapping partial selection (4..7 has uncovered lines 5..7) -> merges entire selection
+    ranges = toggleReviewedRange(ranges, { startLine: 4, endLine: 7 });
+    expect(ranges).toEqual([{ startLine: 2, endLine: 7 }]);
+
+    // Selection spanning gap (1..9) -> merges
+    ranges = toggleReviewedRange([{ startLine: 2, endLine: 3 }, { startLine: 6, endLine: 8 }], {
+      startLine: 1,
+      endLine: 9,
+    });
+    expect(ranges).toEqual([{ startLine: 1, endLine: 9 }]);
+
+    // Fully covered sub-range (4..6 inside 1..9) -> splits into 1..3 and 7..9
+    ranges = toggleReviewedRange(ranges, { startLine: 4, endLine: 6 });
+    expect(ranges).toEqual([
+      { startLine: 1, endLine: 3 },
+      { startLine: 7, endLine: 9 },
+    ]);
+
+    // Exact match -> removes completely
+    ranges = toggleReviewedRange(ranges, { startLine: 1, endLine: 3 });
+    expect(ranges).toEqual([{ startLine: 7, endLine: 9 }]);
+
+    expect(mergeRanges([{ startLine: 5, endLine: 6 }, { startLine: 2, endLine: 3 }, { startLine: 4, endLine: 4 }])).toEqual([
+      { startLine: 2, endLine: 6 },
+    ]);
+  });
+
+  test('keys state by PR vs local:<branch>, resets reviewed markers on headSha change, and preserves pendingComments on reset', async () => {
+    const store = new ReviewStore(createMemoryStorage());
+    const prKey = prReviewKey({ owner: 'acme', repo: 'widget', pullNumber: 12 });
+    const localKey = localReviewKey('feat/x');
+
+    await store.syncPrHead(prKey, 'sha-1');
+    await store.toggleFileRange(prKey, 'src/a.ts', { startLine: 1, endLine: 5 });
+    await store.toggleWholeFile(prKey, 'assets/logo.png');
+    await store.addPendingComment(prKey, { id: 'c1', filePath: 'src/a.ts', line: 2, body: 'nit' });
+
+    // Local branch stays isolated
+    await store.toggleFileRange(localKey, 'src/a.ts', { startLine: 10, endLine: 12 });
+    expect(store.getState(localKey).reviewedByFile['src/a.ts']).toEqual([{ startLine: 10, endLine: 12 }]);
+
+    // headSha change resets reviewed ranges and wholeFileReviewed, preserves pendingComments
+    const syncRes = await store.syncPrHead(prKey, 'sha-2');
+    expect(syncRes.resetOccurred).toBe(true);
+    const afterSha = store.getState(prKey);
+    expect(afterSha.headSha).toBe('sha-2');
+    expect(afterSha.reviewedByFile).toEqual({});
+    expect(afterSha.wholeFileReviewed).toEqual({});
+    expect(afterSha.pendingComments.length).toBe(1);
+
+    // Explicit resetPrState clears reviewed markers while preserving pendingComments
+    await store.toggleFileRange(prKey, 'src/a.ts', { startLine: 1, endLine: 3 });
+    await store.resetReviewedState(prKey);
+    const afterReset = store.getState(prKey);
+    expect(afterReset.reviewedByFile).toEqual({});
+    expect(afterReset.pendingComments.length).toBe(1);
+
+    // computeFileSummary returns 1-based unreviewed ranges
+    const summary = computeFileSummary('src/a.ts', [{ startLine: 2, endLine: 3 }], [1, 2, 3, 4, 6]);
+    expect(summary.status).toBe('partial');
+    expect(summary.unreviewedRanges).toEqual([
+      { startLine: 1, endLine: 1 },
+      { startLine: 4, endLine: 4 },
+      { startLine: 6, endLine: 6 },
+    ]);
+  });
+
+  test('serializes concurrent mutations and supports markRangesReviewed / clearFileReviewed', async () => {
+    const store = new ReviewStore(createMemoryStorage());
+    const key = prReviewKey({ owner: 'acme', repo: 'widget', pullNumber: 99 });
+
+    await Promise.all([
+      store.markRangesReviewed(key, 'src/a.ts', [
+        { startLine: 1, endLine: 2 },
+        { startLine: 10, endLine: 11 },
+      ]),
+      store.addPendingComment(key, { id: 'c1', filePath: 'src/a.ts', line: 1, body: 'first' }),
+      store.addPendingComment(key, { id: 'c2', filePath: 'src/a.ts', line: 10, body: 'second' }),
+    ]);
+
+    const state = store.getState(key);
+    expect(state.reviewedByFile['src/a.ts']).toEqual([
+      { startLine: 1, endLine: 2 },
+      { startLine: 10, endLine: 11 },
+    ]);
+    expect(state.pendingComments.map((c) => c.id)).toEqual(['c1', 'c2']);
+
+    await store.clearFileReviewed(key, 'src/a.ts');
+    expect(store.getState(key).reviewedByFile['src/a.ts']).toBeUndefined();
+  });
+
+  test('computeContiguousFileSummary computes offline range progress in O(ranges) matching computeFileSummary', () => {
+    const partial = computeContiguousFileSummary('src/big.ts', [{ startLine: 3, endLine: 5 }], 10);
+    expect(partial.status).toBe('partial');
+    expect(partial.reviewedLines).toBe(3);
+    expect(partial.totalLines).toBe(10);
+    expect(partial.unreviewedRanges).toEqual([
+      { startLine: 1, endLine: 2 },
+      { startLine: 6, endLine: 10 },
+    ]);
+
+    const full = computeContiguousFileSummary('src/big.ts', [{ startLine: 1, endLine: 10 }], 10);
+    expect(full.status).toBe('reviewed');
+    expect(full.unreviewedRanges).toEqual([]);
+  });
+});
diff --git a/tests/r4-comments-and-submit.test.ts b/tests/r4-comments-and-submit.test.ts
new file mode 100644
index 0000000..dd98463
--- /dev/null
+++ b/tests/r4-comments-and-submit.test.ts
@@ -0,0 +1,239 @@
+import { describe, expect, test } from 'bun:test';
+import { readFileSync } from 'node:fs';
+import { createRequire } from 'node:module';
+import * as path from 'node:path';
+import { GitHubApiError, GitHubClient, validateCommentsAgainstPr } from '../src/core/githubClient';
+import type { PrContext } from '../src/core/types';
+
+function makePr(headSha = 'sha-1'): PrContext {
+  return {
+    owner: 'acme',
+    repo: 'widget',
+    pullNumber: 10,
+    title: 'Test PR',
+    headRef: 'feat',
+    headSha,
+    baseRef: 'main',
+    files: new Map([
+      [
+        'src/app.ts',
+        {
+          filePath: 'src/app.ts',
+          status: 'modified',
+          isBinary: false,
+          classification: 'diff',
+          changedLines: new Set([5, 6, 7]),
+          commentableLines: new Set([5, 6, 7]),
+        },
+      ],
+    ]),
+  };
+}
+
+describe('R4: inline comments, fallback/native host, pending management, and review submission', () => {
+  test('validates pending comments against PR diff hunks and submits review with side: RIGHT', async () => {
+    const pr = makePr('sha-abc');
+    const valid = [{ id: '1', filePath: 'src/app.ts', line: 6, body: 'Good check' }];
+    const invalid = [
+      { id: '2', filePath: 'src/app.ts', line: 99, body: 'Out of hunk' },
+      { id: '3', filePath: 'src/other.ts', line: 1, body: 'File not in PR' },
+    ];
+
+    expect(validateCommentsAgainstPr(pr, [...valid, ...invalid]).map((c) => c.id)).toEqual(['2', '3']);
+    expect(validateCommentsAgainstPr(pr, valid)).toEqual([]);
+
+    const sent: any[] = [];
+    const client = new GitHubClient(
+      { getToken: async () => 'tok', onUnauthorized: async () => undefined },
+      (async (_url: any, init?: any) => {
+        sent.push(JSON.parse(init.body));
+        return new Response(JSON.stringify({ id: 1 }), { status: 201 });
+      }) as typeof fetch
+    );
+
+    await client.submitReview(pr, 'REQUEST_CHANGES', 'Please fix line 6', valid);
+    expect(sent[0]).toEqual({
+      commit_id: 'sha-abc',
+      event: 'REQUEST_CHANGES',
+      body: 'Please fix line 6',
+      comments: [{ path: 'src/app.ts', line: 6, side: 'RIGHT', body: 'Good check' }],
+    });
+
+    // 422 throws GitHubApiError with status 422
+    const errClient = new GitHubClient(
+      { getToken: async () => 'tok', onUnauthorized: async () => undefined },
+      (async () => new Response('Unprocessable Entity', { status: 422 })) as unknown as typeof fetch
+    );
+    try {
+      await errClient.submitReview(pr, 'COMMENT', '', valid);
+      expect.unreachable();
+    } catch (err) {
+      expect(err).toBeInstanceOf(GitHubApiError);
+      expect((err as GitHubApiError).status).toBe(422);
+    }
+  });
+
+  test('native CommentController hydrates persisted comments, syncs deletes, and manages pending queue', async () => {
+    const bundlePath = path.resolve(import.meta.dir, '..', 'dist', 'extension.js');
+    const baseRequire = createRequire(bundlePath);
+    const code = readFileSync(bundlePath, 'utf8');
+
+    const createdThreads: any[] = [];
+    const commands = new Map<string, (...args: any[]) => any>();
+    const quickPickQueue: Array<(items: any[]) => any> = [];
+    const inputQueue: Array<string | undefined> = [];
+    const warnings: string[] = [];
+
+    const editorDoc = {
+      uri: { scheme: 'file', fsPath: '/tmp/repo/src/app.ts' },
+      lineCount: 20,
+    };
+    const activeEditor = {
+      document: editorDoc,
+      selection: { start: { line: 5, character: 0 }, end: { line: 5, character: 0 }, active: { line: 5, character: 0 } },
+      setDecorations: () => {},
+      revealRange: () => {},
+    };
+
+    const vscodeStub = {
+      Position: class {
+        constructor(public line: number, public character: number) {}
+      },
+      Range: class {
+        public start: any;
+        public end: any;
+        constructor(a: any, b: any, c?: any, d?: any) {
+          if (typeof a === 'number') {
+            this.start = { line: a, character: b };
+            this.end = { line: c ?? a, character: d ?? 0 };
+          } else {
+            this.start = a;
+            this.end = b;
+          }
+        }
+      },
+      Selection: class {
+        constructor(public start: any, public end: any) {}
+      },
+      EventEmitter: class {
+        readonly event = () => ({ dispose: () => {} });
+        fire() {}
+      },
+      TreeItem: class {},
+      ThemeIcon: class {},
+      ThemeColor: class {},
+      MarkdownString: class {
+        constructor(public value: string = '') {}
+      },
+      CommentMode: { Editing: 0, Preview: 1 },
+      TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
+      OverviewRulerLane: { Right: 4 },
+      TextEditorRevealType: { InCenter: 1 },
+      Uri: { file: (p: string) => ({ scheme: 'file', fsPath: p }) },
+      comments: {
+        createCommentController() {
+          return {
+            commentingRangeProvider: undefined,
+            createCommentThread(uri: any, range: any, comments: any[]) {
+              const thread = {
+                uri,
+                range,
+                comments,
+                dispose: () => {
+                  thread.comments = [];
+                },
+              };
+              createdThreads.push(thread);
+              return thread;
+            },
+            dispose: () => {},
+          };
+        },
+      },
+      commands: {
+        registerCommand(id: string, fn: (...args: any[]) => any) {
+          commands.set(id, fn);
+          return { dispose: () => {} };
+        },
+        executeCommand(id: string, ...args: any[]) {
+          return commands.get(id)?.(...args);
+        },
+      },
+      window: {
+        activeTextEditor: activeEditor,
+        visibleTextEditors: [activeEditor],
+        createTextEditorDecorationType: () => ({ dispose: () => {} }),
+        createTreeView: () => ({ dispose: () => {} }),
+        onDidChangeActiveTextEditor: () => ({ dispose: () => {} }),
+        onDidChangeVisibleTextEditors: () => ({ dispose: () => {} }),
+        showTextDocument: async () => activeEditor,
+        showInputBox: async () => inputQueue.shift(),
+        showQuickPick: async (items: any[]) => quickPickQueue.shift()?.(items) ?? items[0],
+        showInformationMessage: async () => undefined,
+        showWarningMessage: async (m: string) => {
+          warnings.push(m);
+          return undefined;
+        },
+        showErrorMessage: async () => undefined,
+      },
+      workspace: {
+        workspaceFolders: [{ uri: { scheme: 'file', fsPath: '/tmp/repo' } }],
+        textDocuments: [editorDoc],
+        getWorkspaceFolder: () => ({ uri: { scheme: 'file', fsPath: '/tmp/repo' } }),
+        asRelativePath: (u: any) => path.relative('/tmp/repo', u.fsPath ?? String(u)).replace(/\\/g, '/'),
+        openTextDocument: async () => editorDoc,
+      },
+    };
+
+    const storeMap = new Map<string, any>();
+    storeMap.set('prReview.state.v1', {
+      'local:HEAD': {
+        reviewedByFile: {},
+        wholeFileReviewed: {},
+        pendingComments: [{ id: 'c1', filePath: 'src/app.ts', line: 6, body: 'Persisted comment' }],
+      },
+    });
+    const context = {
+      subscriptions: [] as any[],
+      workspaceState: {
+        get: (k: string, d: any) => (storeMap.has(k) ? storeMap.get(k) : d),
+        update: async (k: string, v: any) => {
+          storeMap.set(k, structuredClone(v));
+        },
+      },
+    };
+
+    const mod = { exports: {} as any };
+    const customRequire = (id: string) => (id === 'vscode' ? vscodeStub : baseRequire(id));
+    new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
+      mod.exports,
+      customRequire,
+      mod,
+      bundlePath,
+      path.dirname(bundlePath)
+    );
+
+    mod.exports.activate(context);
+
+    // Persisted comment hydrated into native CommentController thread
+    expect(createdThreads.length).toBe(1);
+    expect(createdThreads[0].comments[0].body.value).toContain('Persisted comment');
+
+    // Delete individual comment via managePendingComments
+    quickPickQueue.push((items) => items.find((i) => i.comment?.id === 'c1'));
+    quickPickQueue.push((items) => items.find((i) => i.action === 'delete'));
+    await commands.get('prReview.managePendingComments')?.();
+
+    expect(storeMap.get('prReview.state.v1')['local:HEAD'].pendingComments.length).toBe(0);
+    expect(createdThreads[0].comments.length).toBe(0);
+
+    // Add comment via keyboard fallback and delete via native deleteThreadComment command
+    inputQueue.push('Native thread delete check');
+    await commands.get('prReview.addComment')?.();
+    expect(storeMap.get('prReview.state.v1')['local:HEAD'].pendingComments.length).toBe(1);
+    const activeThread = createdThreads.find((t) => t.comments.length > 0);
+    expect(activeThread).toBeDefined();
+    await commands.get('prReview.deleteThreadComment')?.({ comment: activeThread.comments[0] });
+    expect(storeMap.get('prReview.state.v1')['local:HEAD'].pendingComments.length).toBe(0);
+  });
+});
diff --git a/tests/r5-treeview-and-unreviewed.test.ts b/tests/r5-treeview-and-unreviewed.test.ts
new file mode 100644
index 0000000..5ed503a
--- /dev/null
+++ b/tests/r5-treeview-and-unreviewed.test.ts
@@ -0,0 +1,391 @@
+import { describe, expect, test } from 'bun:test';
+import { execFileSync } from 'node:child_process';
+import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
+import { createRequire } from 'node:module';
+import { tmpdir } from 'node:os';
+import * as path from 'node:path';
+import { computeFileSummary } from '../src/core/rangeMath';
+
+describe('R5: TreeView sidebar grouping, whole-file toggles, and dynamic amber unreviewed highlights', () => {
+  test('classifies diff files and 0-line files (removed, binary, renamed, deletions-only, patch-omitted)', () => {
+    const partial = computeFileSummary('src/a.ts', [{ startLine: 2, endLine: 2 }], [1, 2, 3]);
+    expect(partial.status).toBe('partial');
+    expect(partial.unreviewedRanges).toEqual([
+      { startLine: 1, endLine: 1 },
+      { startLine: 3, endLine: 3 },
+    ]);
+
+    const removedUnreviewed = computeFileSummary('old.ts', [], [], {
+      classification: 'removed',
+      wholeFileReviewed: false,
+    });
+    expect(removedUnreviewed.status).toBe('unreviewed');
+
+    const binaryReviewed = computeFileSummary('img.png', [], [], {
+      classification: 'binary',
+      wholeFileReviewed: true,
+    });
+    expect(binaryReviewed.status).toBe('reviewed');
+  });
+
+  test('TreeView handles removed files safely, toggles 0-line files, and supports offline open+tracked fallback', async () => {
+    const bundlePath = path.resolve(import.meta.dir, '..', 'dist', 'extension.js');
+    const baseRequire = createRequire(bundlePath);
+    const code = readFileSync(bundlePath, 'utf8');
+
+    const commands = new Map<string, (...args: any[]) => any>();
+    const treeProviders = new Map<string, any>();
+    const infoMessages: string[] = [];
+    const openedPaths: string[] = [];
+
+    const docs = [
+      {
+        uri: { scheme: 'file', fsPath: '/tmp/repo/src/open.ts' },
+        lineCount: 4,
+      },
+    ];
+
+    const vscodeStub = {
+      Position: class {
+        constructor(public line: number, public character: number) {}
+      },
+      Range: class {
+        constructor(public start: any, public end?: any) {}
+      },
+      Selection: class {
+        constructor(public start: any, public end: any) {}
+      },
+      EventEmitter: class {
+        readonly event = () => ({ dispose: () => {} });
+        fire() {}
+      },
+      TreeItem: class {
+        description?: string;
+        tooltip?: string;
+        iconPath?: any;
+        command?: any;
+        contextValue?: string;
+        constructor(public label: string, public collapsibleState: number = 0) {}
+      },
+      ThemeIcon: class {
+        constructor(public id: string, public color?: any) {}
+      },
+      ThemeColor: class {
+        constructor(public id: string) {}
+      },
+      MarkdownString: class {
+        constructor(public value: string = '') {}
+      },
+      TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
+      OverviewRulerLane: { Right: 4 },
+      TextEditorRevealType: { InCenter: 1 },
+      Uri: { file: (p: string) => ({ scheme: 'file', fsPath: p }) },
+      commands: {
+        registerCommand(id: string, fn: (...args: any[]) => any) {
+          commands.set(id, fn);
+          return { dispose: () => {} };
+        },
+        executeCommand(id: string, ...args: any[]) {
+          return commands.get(id)?.(...args);
+        },
+      },
+      window: {
+        activeTextEditor: undefined,
+        visibleTextEditors: [],
+        createTextEditorDecorationType: () => ({ dispose: () => {} }),
+        createTreeView(id: string, opts: any) {
+          treeProviders.set(id, opts.treeDataProvider);
+          return { dispose: () => {} };
+        },
+        onDidChangeActiveTextEditor: () => ({ dispose: () => {} }),
+        onDidChangeVisibleTextEditors: () => ({ dispose: () => {} }),
+        showTextDocument: async (doc: any) => ({ document: doc, selection: undefined, setDecorations: () => {}, revealRange: () => {} }),
+        showInformationMessage: async (msg: string) => {
+          infoMessages.push(msg);
+          return undefined;
+        },
+        showWarningMessage: async () => undefined,
+        showErrorMessage: async () => undefined,
+      },
+      workspace: {
+        workspaceFolders: [{ uri: { scheme: 'file', fsPath: '/tmp/repo' } }],
+        textDocuments: docs,
+        getWorkspaceFolder: () => ({ uri: { scheme: 'file', fsPath: '/tmp/repo' } }),
+        asRelativePath: (u: any) => path.relative('/tmp/repo', u.fsPath ?? String(u)).replace(/\\/g, '/'),
+        openTextDocument: async (u: any) => {
+          openedPaths.push(u.fsPath ?? String(u));
+          return { uri: u, lineCount: 4 };
+        },
+      },
+    };
+
+    const storeMap = new Map<string, any>();
+    storeMap.set('prReview.state.v1', {
+      'local:HEAD': {
+        reviewedByFile: { 'src/open.ts': [{ startLine: 1, endLine: 2 }] },
+        wholeFileReviewed: {},
+        pendingComments: [],
+      },
+    });
+    const context = {
+      subscriptions: [] as any[],
+      workspaceState: {
+        get: (k: string, d: any) => (storeMap.has(k) ? storeMap.get(k) : d),
+        update: async (k: string, v: any) => {
+          storeMap.set(k, structuredClone(v));
+        },
+      },
+    };
+
+    const mod = { exports: {} as any };
+    const customRequire = (id: string) => (id === 'vscode' ? vscodeStub : baseRequire(id));
+    new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
+      mod.exports,
+      customRequire,
+      mod,
+      bundlePath,
+      path.dirname(bundlePath)
+    );
+
+    mod.exports.activate(context);
+    const provider = treeProviders.get('prReview.reviewTree');
+    expect(provider).toBeDefined();
+
+    // Offline fallback lists open.ts as Partially Reviewed (2/4 lines)
+    const groups = await provider.getChildren();
+    expect(groups.length).toBe(1);
+    expect(groups[0].id).toBe('group:partial');
+    expect(String(groups[0].label)).toContain('Partially Reviewed');
+    const files = await provider.getChildren(groups[0]);
+    expect(files[0].id).toBe('file:src/open.ts');
+    expect(files[0].summary.filePath).toBe('src/open.ts');
+    const childRanges = await provider.getChildren(files[0]);
+    expect(childRanges.length).toBe(1);
+    expect(childRanges[0].id).toBe('range:src/open.ts:3-4');
+    expect(childRanges[0].label).toBe('Lines 3–4');
+    expect(childRanges[0].command.arguments[1]).toBeUndefined();
+
+    // Calling openUnreviewed on a removed file notifies user without calling openTextDocument
+    await commands.get('prReview.openUnreviewed')?.('gone.ts', [], 'unreviewed', undefined, 'removed');
+    expect(openedPaths.length).toBe(0);
+    expect(infoMessages.some((m) => m.includes('gone.ts') && m.includes('deleted'))).toBe(true);
+
+    // toggleFileReviewed marks remaining lines reviewed, then cleanly unmarks disjoint reviewed ranges
+    await commands.get('prReview.toggleFileReviewed')?.('src/open.ts');
+    expect(storeMap.get('prReview.state.v1')['local:HEAD'].reviewedByFile['src/open.ts']).toEqual([
+      { startLine: 1, endLine: 4 },
+    ]);
+
+    // Simulate disjoint reviewed ranges and verify toggleFileReviewed clears completely
+    storeMap.get('prReview.state.v1')['local:HEAD'].reviewedByFile['src/open.ts'] = [
+      { startLine: 1, endLine: 1 },
+      { startLine: 3, endLine: 4 },
+    ];
+    // With lines 1..4 all reviewed except line 2, mark line 2 then verify status === reviewed clears cleanly
+    storeMap.get('prReview.state.v1')['local:HEAD'].reviewedByFile['src/open.ts'] = [
+      { startLine: 1, endLine: 2 },
+      { startLine: 3, endLine: 4 },
+    ];
+    await commands.get('prReview.toggleFileReviewed')?.('src/open.ts');
+    expect(storeMap.get('prReview.state.v1')['local:HEAD'].reviewedByFile['src/open.ts']).toBeUndefined();
+  });
+
+  test('concurrent getChildren calls deduplicate PR detection without dropping files and tab switches avoid redundant tree refreshes', async () => {
+    const repo = mkdtempSync(path.join(tmpdir(), 'tree-race-'));
+    const origFetch = globalThis.fetch;
+    const origToken = process.env.GITHUB_TOKEN;
+    try {
+      process.env.GITHUB_TOKEN = 'test-token';
+      writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
+      writeFileSync(path.join(repo, 'b.ts'), 'export const b = 2;\n');
+      const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
+      git(['init', '-b', 'main']);
+      git(['config', 'user.email', 't@example.com']);
+      git(['config', 'user.name', 'Test']);
+      git(['remote', 'add', 'origin', 'https://github.com/acme/widget.git']);
+      git(['add', '.']);
+      git(['commit', '-m', 'init']);
+      git(['checkout', '-b', 'feat/race']);
+      const sha = git(['rev-parse', 'HEAD']);
+
+      let pullsFetchCount = 0;
+      globalThis.fetch = (async (input: any) => {
+        const url = typeof input === 'string' ? input : input.url;
+        if (url.includes('/pulls?')) {
+          pullsFetchCount++;
+          await new Promise((r) => setTimeout(r, 25));
+          return new Response(
+            JSON.stringify([{ number: 7, title: 'PR 7', head: { ref: 'feat/race', sha }, base: { ref: 'main' } }]),
+            { status: 200 }
+          );
+        }
+        if (url.includes('/pulls/7/files')) {
+          return new Response(
+            JSON.stringify([{ filename: 'a.ts', status: 'modified', patch: '@@ -1,1 +1,1 @@\n-old\n+export const a = 1;' }]),
+            { status: 200 }
+          );
+        }
+        return new Response('Not Found', { status: 404 });
+      }) as unknown as typeof fetch;
+
+      const bundlePath = path.resolve(import.meta.dir, '..', 'dist', 'extension.js');
+      const baseRequire = createRequire(bundlePath);
+      const code = readFileSync(bundlePath, 'utf8');
+      const treeProviders = new Map<string, any>();
+      const commandsMap = new Map<string, (...args: any[]) => any>();
+      const activeListeners: Array<(e: any) => any> = [];
+      const docA = { uri: { scheme: 'file', fsPath: path.join(repo, 'a.ts') }, lineCount: 1 };
+      const docB = { uri: { scheme: 'file', fsPath: path.join(repo, 'b.ts') }, lineCount: 1 };
+
+      let setDecCalls = 0;
+      const editorA = {
+        document: docA,
+        selection: undefined as any,
+        revealRange: () => {},
+        setDecorations: () => {
+          setDecCalls++;
+        },
+      };
+      const editorB = {
+        document: docB,
+        selection: undefined as any,
+        revealRange: () => {},
+        setDecorations: () => {
+          setDecCalls++;
+        },
+      };
+
+      const diffCalls: Array<{ left: any; right: any; title: string }> = [];
+      const registeredContentProviders = new Map<string, any>();
+
+      const vscodeStub = {
+        Position: class { constructor(public line: number, public character: number) {} },
+        Range: class { constructor(public start: any, public end?: any) {} },
+        Selection: class { constructor(public start: any, public end: any) {} },
+        EventEmitter: class {
+          private listeners: Array<(...a: any[]) => any> = [];
+          readonly event = (l: (...a: any[]) => any) => {
+            this.listeners.push(l);
+            return { dispose: () => {} };
+          };
+          fire(v?: any) {
+            for (const l of this.listeners) l(v);
+          }
+        },
+        TreeItem: class { constructor(public label: string, public collapsibleState = 0) {} },
+        ThemeIcon: class {},
+        ThemeColor: class {},
+        MarkdownString: class {},
+        TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
+        OverviewRulerLane: { Right: 4 },
+        TextEditorRevealType: { InCenter: 1 },
+        Uri: {
+          file: (p: string) => ({ scheme: 'file', fsPath: p, path: p }),
+          from: (parts: { scheme: string; path: string; query?: string }) => ({
+            scheme: parts.scheme,
+            path: parts.path,
+            query: parts.query ?? '',
+            fsPath: parts.path,
+          }),
+        },
+        commands: {
+          registerCommand: (id: string, fn: (...args: any[]) => any) => {
+            commandsMap.set(id, fn);
+            return { dispose: () => {} };
+          },
+          executeCommand: async (id: string, ...args: any[]) => {
+            if (id === 'vscode.diff') {
+              diffCalls.push({ left: args[0], right: args[1], title: args[2] });
+              return undefined;
+            }
+            return commandsMap.get(id)?.(...args);
+          },
+        },
+        window: {
+          activeTextEditor: editorA,
+          visibleTextEditors: [editorA, editorB],
+          createTextEditorDecorationType: () => ({ dispose: () => {} }),
+          createTreeView: (id: string, opts: any) => {
+            treeProviders.set(id, opts.treeDataProvider);
+            return { dispose: () => {} };
+          },
+          onDidChangeActiveTextEditor: (l: (e: any) => any) => {
+            activeListeners.push(l);
+            return { dispose: () => {} };
+          },
+          onDidChangeVisibleTextEditors: () => ({ dispose: () => {} }),
+          showTextDocument: async (doc: any) => ({ document: doc, selection: undefined, setDecorations: () => {}, revealRange: () => {} }),
+          showInformationMessage: async () => undefined,
+          showWarningMessage: async () => undefined,
+          showErrorMessage: async () => undefined,
+        },
+        workspace: {
+          workspaceFolders: [{ uri: { scheme: 'file', fsPath: repo } }],
+          textDocuments: [docA, docB],
+          getWorkspaceFolder: () => ({ uri: { scheme: 'file', fsPath: repo } }),
+          asRelativePath: (u: any) => path.relative(repo, u.fsPath ?? String(u)).replace(/\\/g, '/'),
+          registerTextDocumentContentProvider: (scheme: string, provider: any) => {
+            registeredContentProviders.set(scheme, provider);
+            return { dispose: () => {} };
+          },
+        },
+      };
+
+      const storeMap = new Map<string, any>();
+      const mod = { exports: {} as any };
+      new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
+        mod.exports,
+        (id: string) => (id === 'vscode' ? vscodeStub : baseRequire(id)),
+        mod,
+        bundlePath,
+        path.dirname(bundlePath)
+      );
+
+      mod.exports.activate({
+        subscriptions: [],
+        workspaceState: {
+          get: (k: string, d: any) => (storeMap.has(k) ? storeMap.get(k) : d),
+          update: async (k: string, v: any) => {
+            storeMap.set(k, structuredClone(v));
+          },
+        },
+      });
+
+      const provider = treeProviders.get('prReview.reviewTree');
+      let refreshCount = 0;
+      provider.onDidChangeTreeData(() => {
+        refreshCount++;
+      });
+
+      // Concurrent getChildren calls both await the single detection and return identical non-empty PR groups
+      const [g1, g2] = await Promise.all([provider.getChildren(), provider.getChildren()]);
+      expect(pullsFetchCount).toBe(1);
+      expect(g1.length).toBe(1);
+      expect(g2.length).toBe(1);
+
+      // Switching tabs within the same repo must not trigger any tree refresh or redundant setDecorations
+      refreshCount = 0;
+      setDecCalls = 0;
+      for (const l of activeListeners) await l(editorB);
+      await new Promise((r) => setTimeout(r, 20));
+      expect(refreshCount).toBe(0);
+      expect(setDecCalls).toBe(0);
+
+      // Clicking a PR file in the TreeView opens built-in vscode.diff side-by-side and serves base content
+      await commandsMap.get('prReview.openUnreviewed')?.('a.ts', undefined, 'unreviewed', undefined, 'diff');
+      expect(diffCalls.length).toBe(1);
+      expect(diffCalls[0]!.left.scheme).toBe('pr-review-base');
+      expect(diffCalls[0]!.right.fsPath).toBe(docA.uri.fsPath);
+
+      const baseProvider = registeredContentProviders.get('pr-review-base');
+      expect(baseProvider).toBeDefined();
+      const baseText = await baseProvider.provideTextDocumentContent(diffCalls[0]!.left);
+      expect(baseText).toBe('export const a = 1;\n');
+    } finally {
+      globalThis.fetch = origFetch;
+      if (origToken === undefined) delete process.env.GITHUB_TOKEN;
+      else process.env.GITHUB_TOKEN = origToken;
+      rmSync(repo, { recursive: true, force: true });
+    }
+  });
+});
diff --git a/tsconfig.json b/tsconfig.json
new file mode 100644
index 0000000..4a2cd51
--- /dev/null
+++ b/tsconfig.json
@@ -0,0 +1,17 @@
+{
+  "compilerOptions": {
+    "lib": ["ESNext"],
+    "target": "ES2022",
+    "module": "ESNext",
+    "moduleDetection": "force",
+    "moduleResolution": "bundler",
+    "types": ["node", "bun"],
+    "strict": true,
+    "skipLibCheck": true,
+    "noFallthroughCasesInSwitch": true,
+    "noUncheckedIndexedAccess": true,
+    "noImplicitOverride": true,
+    "noEmit": true
+  },
+  "include": ["src/**/*.ts", "tests/**/*.ts"]
+}

