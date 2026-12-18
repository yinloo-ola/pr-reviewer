# Design: GitHub PR Reviewer (Fork-Compatible)

## At a glance

VS Code forks such as RSCode (Bun extension host) and stripped-down Electron forks often omit or break Microsoft-proprietary APIs like `vscode.authentication` OAuth flows and full Webview or Comment Controller internals. This project builds `fork-pr-reviewer`, a TypeScript/Bun VS Code extension that runs on core editor primitives (text decorations, TreeView, input boxes, `workspaceState`, `secrets`) and direct GitHub REST API calls so developers can track reviewed code sections, draft inline comments, and submit GitHub PR reviews across forks. The extension isolates pure domain logic (diff parsing, 1-based range math, PR-scoped persistence, GitHub REST client) from thin VS Code host adapters that translate 0-based editor coordinates, normalize repo-relative POSIX paths, and degrade gracefully when optional APIs are missing.

**Key decisions**
- Separate pure domain modules from VS Code host adapters so core logic runs and tests deterministically under Bun without an editor host (rejected: monolithic closure-based extension file — couples business rules and diff/range logic to `vscode` globals; rejected: `gh` CLI shell-first backend — creates a hard external CLI dependency).
- Standardize all core modules and persisted review state on **1-based** line numbers and repo-relative POSIX paths (`/`), converting VS Code 0-based positions and OS workspace paths strictly at the adapter boundary.
- Bundle with Bun to Node-compatible CommonJS (`--format cjs --target node --external vscode`) using only standard VS Code APIs and explicit activation events so the same `.vsix` runs in RSCode's Bun host and older/stripped-down Electron VS Code forks.
- Resolve GitHub auth via `GITHUB_TOKEN` -> `context.secrets` -> optional `gh auth token` -> PAT prompt (in-memory only if `context.secrets` is absent, never plaintext in `workspaceState`), clearing/re-prompting on `401` with a session override if an env/CLI token fails, while never invalidating credentials on `403` rate-limit or permission responses.
- Key review state per `owner/repo#pullNumber` (keeping `local:<branch>` offline state separate); reset reviewed markers when PR `headSha` changes while preserving unsent pending comments.
- Use native `CommentController` for inline comments when present and fall back automatically to line decorations with hover tooltips when missing or failing.

| R# | Requirement in one line | Risk |
| --- | --- | --- |
| R1 | Fork-compatible extension manifest, explicit activations, and CommonJS bundle | — |
| R2 | GitHub authentication, repo/PR detection, PR switcher, and diff hunk parsing | ⚠ production-risk |
| R3 | Multi-line reviewed section tagging, range subtraction/merging, and PR-scoped state | — |
| R4 | Inline comments with decoration fallback, pending management, and review submission | ⚠ production-risk |
| R5 | Review progress TreeView sidebar, whole-file toggles, and dynamic unreviewed highlights | — |

## Requirements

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

## Feature acceptance
- Given a fork-compatible extension host with `dist/extension.js` loaded (and `vscode.comments` absent), When a user opens a workspace inside a git repository with an open GitHub PR, marks a multi-line section reviewed, opens a partially reviewed file from the TreeView to jump to an amber-highlighted unreviewed section, marks that section reviewed, adds a valid inline comment via fallback decoration, and submits an `APPROVE` or `COMMENT` review, Then the amber highlight clears as lines become reviewed, the TreeView updates the file to `Reviewed`, and GitHub receives the review payload matching the PR's `headSha`, `side: "RIGHT"`, repo-relative POSIX paths, and 1-based diff lines.
- Given a stored PR review state with an older `headSha` and one queued comment whose line is no longer in the updated remote PR diff, When the user triggers review submission, Then pre-submit PR refresh detects the new `headSha`, resets previously reviewed markers while preserving the queued comment, aborts submission before calling GitHub, and guides the user to inspect or delete the out-of-hunk comment.

### Feature review: auto
