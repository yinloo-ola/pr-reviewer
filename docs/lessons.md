# Lessons Learned

## Concurrency & Async Initialization
- **Assign single-flight promises synchronously before any `await`.** Never set a completion flag before `await`, and never `await` pre-checks (e.g., `warmRepo`, token probes) before storing `inFlightPromise`. Otherwise concurrent callers enter before the guard exists, duplicating network calls or returning premature empty fallbacks.
- **Serialize read-modify-write persistence.** Queue async `workspaceState.update` mutations behind a promise chain so rapid consecutive edits never overwrite each other.

## TreeView & Extension Host Performance (VS Code / Forks)
- **Do not fire redundant `onDidChangeTreeData` during startup or item-click handlers.** If `getChildren()` already awaits initialization, firing an extra `refresh()` mid-flight cancels or races the initial render. Clicking a tree item should update editor decorations only, never rebuild the tree.
- **Short-circuit `onDidChangeActiveTextEditor` on same-repo switches.** Cache directory-to-repo mappings so switching tabs within the same repository performs zero `git` / CLI subprocesses and zero tree refreshes.
- **Assign deterministic `TreeItem.id`s and refresh incrementally.** Update file summaries inside their cached `GroupNode` and fire `onDidChangeTreeData(groupNode)` when a file remains in the same status bucket; fall back to full `refresh()` only when group membership changes.
- **Keep `TreeItem.command.arguments` `O(1)`.** Never embed a parent file's full `O(K)` range array inside every child `RangeNode` (which produces `O(K²)` IPC serialization); resolve details lazily inside the command handler.

## Editor Decorations & Store Hot Paths
- **Track per-editor render revisions and isolate unrelated UI layers.** Use a `WeakMap<TextEditor, string>` keyed by `(file, revision, overlayFlags)` to skip redundant `setDecorations` calls on tab switches, update only editors displaying the modified file, and avoid syncing comment threads during reviewed-range toggles.
- **Avoid full-state cloning and `O(lines)` allocations on hot paths.** Provide zero-clone read accessors for decoration/tree reads, compute contiguous file summaries in `O(ranges)` via interval subtraction, and count closed-file lines via raw `Buffer` `0x0a` scans instead of `.split(/\r?\n/)`.

## GitHub REST & Auth Latency
- **Filter at the API before full pagination, and cache CLI token probes.** Query filtered endpoints (`?state=open&head=owner:branch`) before falling back to full repository PR scans, parallelize `rel="last"` multi-page fetches in bounded batches, cache `gh auth token` subprocess results until `401`, and use stale-while-revalidate cached PR metadata for instant sidebar startup.

## Repo & Branch Tracking
- **Latest call wins when following the active editor.** Repo lookups for an editor the user already left must not switch the context back; tag each lookup with a sequence number and only the newest may apply. Share in-flight lookups per folder.
- **Every repo/branch change goes through one function, and it drops the old branch's PR.** A background lookup that sees a new branch after a `git checkout` must not keep the previous PR attached.
- **Re-check "still the same repo/branch" after every await before applying a fetched PR.**
- **Resolve the repo from the active repo, never from the workspace folder.** Nested repos and submodules live inside a folder of another repo.

## Background Revalidation
- **A background refresh must be quiet and must treat "couldn't reach GitHub" as unknown.** Only a definite "no open PR" may delete cached PR data; network errors, rate limits and ambiguous matches keep what we have.

## Testing the Bundle
- **`GitHubClient` captures `fetch` at construction.** Configure the mock before `activate`, or the test silently exercises the old mock.
- **`gh auth token` can succeed without any config dir (macOS keychain).** To test the no-token path, put a failing `gh` first on `PATH`.


## The mock host cannot tell you what the real host lacks

The E2E suites (`tests/e2e-*.test.ts`) run the bundle against a hand-written `vscode` mock under Bun, so Bun's globals (`fetch`, `Response`) were always there. VS Code before 1.82 runs extensions on Node 16, which has neither: every GitHub call would have failed on the version `engines` claimed. Only `bun run test:host` (a real VS Code at the oldest `engines` version) caught it. Run it after raising or lowering `engines.vscode`, or after using a new Node or VS Code API.

For RSCode, run `bun run test:rscode`. Note that RSCode ignores `--extensionDevelopmentPath` when `--disable-extensions` is passed, so the RSCode runner isolates `--extensions-dir` instead.

## Forks disagree on whole-line ranges and `after` decorations at column 0

VS Code draws an `isWholeLine` decoration `Range(start, 0, end, 0)` on every line from `start` to `end`. RSCode treats column-0 ends as exclusive and skips line `end`, and renders `after` decorations on column-0 ranges at the start of the line before the code. Highlights use one range per block (`oneRangePerBlock` via `wholeLinesRange`) ending past column 0. An empty line has no column past 0: RSCode clamps column 1 back to 0 and drops it, so trailing empty lines of a block get one single-line range each (checked by screenshots in RSCode 1.151). Commenting ranges use `wholeLinesRange` so the end line finishes past column 0, and `after` decorations (`← unreviewed`, fallback `💬` badges) use `endOfLineRange`.

## Facts the code relies on

The source has few inline comments; these are the reasons behind code that would otherwise look arbitrary.

**Editor hosts**
- Highlights use `oneRangePerBlock` (`wholeLinesRange`, trailing empty lines drawn alone), and commenting ranges use `wholeLinesRange`, so RSCode keeps the last line of each range; `after` decorations use `endOfLineRange` so RSCode renders them after the line text rather than at column 0.
- The decoration render cache is keyed by the `TextEditor` object (`lastDrawnByEditorObject`), never `editor.id`: a re-shown editor keeps its id but is a new object with its decorations cleared.
- Stripped-down forks may lack parts of `vscode.workspace`, comments or secret storage, so those are feature-checked in `src/vscode/vscodeCompat.ts` (`partialWorkspaceApi`, `createCommentControllerIfSupported`, `secretStorageIfSupported`).
- The unreviewed highlight is a left-edge bar, not inline text, because inline text collided with GitLens blame annotations.
- Re-assigning `commentingRangeProvider` is what makes the host ask again where comments may go after local edits.
- A draft thread VS Code opens from the "+" gutter is disposed after a reply; a thread that already shows saved comments (`showsSavedComments`) is kept, or that line's comments vanish until a reload.

**GitHub**
- Compare returns 404 once the old head commit is gone (force-push, rebase), and status `ahead` means a plain push; only those two answers decide whether marks carry over or reset. Any other failure leaves the previous head active and retries on the next refresh.
- A 403 may be a rate limit: the wait comes from `retry-after`, then `x-ratelimit-reset` when `x-ratelimit-remaining` is 0, else one minute.
- The `head=owner:branch` filter finds same-owner PRs only, so fork PRs need a scan of all open PRs (skipped on the default branch). Fork matching skips PRs that target the local branch.
- A branch that no longer leads to its PR does not mean the PR closed (it may have been picked from another branch): the PR is asked about by number, and only a closed or merged one is forgotten.
- The diff base side is the merge-base, not the base branch tip; a renamed file's base content lives at its old path.
- `nodeId` (GraphQL id) is needed to tick GitHub's per-file "Viewed" box; PRs cached before it was stored skip that sync until refreshed.
- GitHub lists at most 3,000 PR files (`filesTruncated`) and 300 compare files.

**Lines and state**
- `LineMap.toDoc`/`toPr` are 1-based with index 0 unused; 0 means no counterpart. Past `MAX_EDITS_BEFORE_GIVING_UP` edits there is no map and lines pass through; the Myers trace is O(edits²) memory, acceptable only because of that cap.
- Line counts skip the empty line after a final newline: Select All cannot select it, so counting it would leave fully selected files "Partially Reviewed".
- `rangesOfLines` caches by `Set` identity, so a loaded PR's line sets must never be mutated; `ReviewStore.getStateView` returns stored objects uncopied for the same reason (writes always replace, and eviction beyond 50 entries skips keys with `pendingComments`).
- A failed read of the PR's text is retried after 30 s, not on every typing pause.
- Comments posted this session (`PendingComment.url` set) are shown read-only and never stored or submitted, because GitHub's existing comments are not loaded.
- `execFile`'s default 1 MB output limit would silently push large files to the GitHub fallback, so `git show` gets its own runner and buffer.
