# Lessons Learned

## Concurrency & Async Initialization
- **Assign single-flight promises synchronously before any `await`.** Never set a completion flag before `await`, and never `await` pre-checks (e.g., `warmRepo`, token probes) before storing `inFlightPromise`. Otherwise concurrent callers enter before the guard exists, duplicating network calls or returning premature empty fallbacks.
- **Capture generation guards before the first `await`, and delete single-flight map entries only by identity (`map.get(key) === pending`).** A post-`await` `generation` read silently adopts the new generation after a concurrent `clear()`, and unconditional `.finally(() => map.delete(key))` can evict a newer in-flight entry.
- **Read-modify-write persistence must not lose or wait.** Either queue async `workspaceState.update` calls behind a promise chain, or (faster, for hot paths) make an in-memory copy the source of truth: apply each change to it synchronously, then start full-state saves in order without awaiting them. Redraw from memory; report a failed save, and let the next full save repair it.

- **Never await a notification while holding a run lock.** An ignored toast leaves its promise pending, so every later run is refused as "already running". Use a modal dialog, or do not await it.

## Calling Outside Services
- **A circuit breaker must count failures that have no status.** Stopping on repeated HTTP statuses still sends everything to an unreachable host, or to one whose answers cannot be read.
- **When a message must not repeat what the server said, name what was asked (URL, model).** A bare status left a wrong model name to be found by reading the settings file.

## TreeView & Extension Host Performance (VS Code / Forks)
- **Do not fire redundant `onDidChangeTreeData` during startup or item-click handlers.** If `getChildren()` already awaits initialization, firing an extra `refresh()` mid-flight cancels or races the initial render. Clicking a tree item should update editor decorations only, never rebuild the tree.
- **Short-circuit `onDidChangeActiveTextEditor` on same-repo switches.** Cache directory-to-repo mappings so switching tabs within the same repository performs zero `git` / CLI subprocesses and zero tree refreshes.
- **Assign deterministic `TreeItem.id`s and refresh the exact element that changed.** Update the shown `TreeItem` object in place and fire `onDidChangeTreeData(thatItem)`; `fire` matches by object identity. Do not fire a parent to redraw its descendants: some forks (RSCode) re-ask for the parent's children but keep drawing the old descendant rows. Fall back to a full `refresh()` when an item must move between parents.
- **Keep `TreeItem.command.arguments` `O(1)`.** Never embed a parent file's full `O(K)` range array inside every child `RangeNode` (which produces `O(K²)` IPC serialization); resolve details lazily inside the command handler.

## Editor Decorations & Store Hot Paths
- **Track per-editor render revisions and isolate unrelated UI layers.** Use a `WeakMap<TextEditor, string>` keyed by `(file, revision, overlayFlags)` to skip redundant `setDecorations` calls on tab switches, update only editors displaying the modified file, and avoid syncing comment threads during reviewed-range toggles.
- **Avoid full-state cloning and `O(lines)` allocations on hot paths.** Provide zero-clone read accessors for decoration/tree reads, compute contiguous file summaries in `O(ranges)` via interval subtraction, and count closed-file lines via raw `Buffer` `0x0a` scans instead of `.split(/\r?\n/)`.
- **Separate immediate idle suspension from bounded cache eviction.** Pause timers/listeners/threads/decorations on hide while keeping read-only caches warm across brief UI switches (capped by both entry count and UTF-8 bytes), suppress suspension during file-open transitions without forcing resume, and gate resume handlers until branch sync settles.

## GitHub REST & Auth Latency
- **Filter at the API before full pagination, and cache CLI token probes.** Query filtered endpoints (`?state=open&head=owner:branch`) before falling back to full repository PR scans, parallelize `rel="last"` multi-page fetches in bounded batches, cache `gh auth token` subprocess results until `401`, and use stale-while-revalidate cached PR metadata for instant sidebar startup.

## Repo & Branch Tracking
- **Latest call wins when following the active editor.** Repo lookups for an editor the user already left must not switch the context back; tag each lookup with a sequence number and only the newest may apply. Share in-flight lookups per folder.
- **Every repo/branch change goes through one function, and it drops the old branch's PR.** A background lookup that sees a new branch after a `git checkout` must not keep the previous PR attached.
- **Re-check "still the same repo/branch" after every await before applying a fetched PR.**
- **Resolve the repo from the active repo, never from the workspace folder.** Nested repos and submodules live inside a folder of another repo.
- **Watch the file a tool rewrites instead of running the tool per action.** A per-command `git rev-parse` cost more than everything else in a mark; stat `.git/HEAD` (rewritten on every checkout) and run git only when it changed. Capture the stamp *before* reading the branch (walking up for subdirectories, using symlink-independent `ino|mtimeMs|size`), never after — otherwise a concurrent checkout stamps the new inode against the stale branch, and raw path prefixes break across `/var` vs `/private/var`. Values HEAD's file does not track (the HEAD commit itself) are re-read per lookup, not cached for the session.

## Moving Anchored Data to a New Version
- **An item whose anchor cannot be mapped is flagged, never kept silently at its old coordinates.** Old line numbers in a changed file point at other code; a flag makes the next step (submit) stop and ask.
- **A line-anchored note from an earlier commit needs a stricter match than a fresh one.** A single line of overlap put it on the neighbouring function.

## Credentials
- **After a credential is rejected, try the next stored source before prompting.** Otherwise a stale higher-priority source (an exported env token) means a prompt every session even though a working saved token exists.

## Background Revalidation
- **A background refresh must be quiet and must treat "couldn't reach GitHub" as unknown.** Only a definite "no open PR" may delete cached PR data; network errors, rate limits and ambiguous matches keep what we have.
- **Cap pages when a lookup scans an unbounded listing, and treat hitting the cap as "undecided".** One branch lookup must not spend dozens of rate-limited requests in a large repo; point the user at the manual path instead.
- **Guard parallel inbound state sync against revision drift, incomplete pagination, and concurrent local edits.** Verify both parallel responses share the same head/revision, treat missing/null pagination fields (`nodes`, `pageInfo`, missing head ref, or missing/stuck cursor) as incomplete before clearing local data, and skip items edited since the fetch started in *both* additive and clearing branches.
- **Never clear locally partial/in-progress work on a remote "not completed" status.** Preserve unchanged items across rewritten history rather than letting a server-side `DISMISSED` flag immediately undo local preservation on the same refresh.

## Language Servers and Other Providers
- **Before stating a best-effort result as fact, audit every path that leaves it "complete".** A flag that was good enough for drawing call trees was not good enough for telling a model a function calls nothing.
- **Use a handle a provider returns before asking for the next one.** VS Code keeps only the last 10 prepared call hierarchies; an older item gets an empty answer, not an error. A mock that accepts any item hides this.
- **Retry only what failed, then compute derived results once.** Redoing all of it while the server was busy replaced good links with guesses.
- **A feature that depends on another program's answers needs one run against the real program at real size.** Mocks and small samples passed while a large PR lost links.

## Testing the Bundle
- **A diff block is not a function.** git joins changes up to six lines apart, so a verdict on a whole block lets one function's change decide its neighbour's. Tidy samples passed; the first real PR did not, so try a diff rule on one.
- **Test line attribution where hunks have no context between blocks, and in a language without closing braces.** Tidy TypeScript samples passed while a deleted neighbour's code, and a Python function's removed last lines, went to the wrong row.
- **The mock returns workspace settings whatever their scope.** Check a setting that a repository must not control in `tests/host`.
- **`GitHubClient` captures `fetch` at construction.** Configure the mock before `activate`, or the test silently exercises the old mock.
- **`gh auth token` can succeed without any config dir (macOS keychain).** To test the no-token path, put a failing `gh` first on `PATH`.
- **Programmatic selections must stay inside the document.** The host clamps an out-of-range selection only later, so code that reads it soon after sees the unclamped one; a faster code path then changes the result and looks like a regression.
- **A feature test must run the normal path.** A happy-path test that passes only because a mocked request is unanswered (and the code falls back) proves the fallback, not the feature.


## The mock host cannot tell you what the real host lacks

The E2E suites (`tests/e2e-*.test.ts`) run the bundle against a hand-written `vscode` mock under Bun, so Bun's globals (`fetch`, `Response`) were always there. VS Code before 1.82 runs extensions on Node 16, which has neither: every GitHub call would have failed on the version `engines` claimed. Only `bun run test:host` (a real VS Code at the oldest `engines` version) caught it. Run it after raising or lowering `engines.vscode`, or after using a new Node or VS Code API.

For RSCode, run `bun run test:rscode`. Note that RSCode ignores `--extensionDevelopmentPath` when `--disable-extensions` is passed, so the RSCode runner isolates `--extensions-dir` instead.

## Forks disagree on whole-line ranges and `after` decorations at column 0

VS Code draws an `isWholeLine` decoration `Range(start, 0, end, 0)` on every line from `start` to `end`. RSCode treats column-0 ends as exclusive and skips line `end`, and renders `after` decorations on column-0 ranges at the start of the line before the code. Highlights use one range per block (`oneRangePerBlock` via `wholeLinesRange`) ending past column 0. An empty line has no column past 0: RSCode clamps column 1 back to 0 and drops it, so trailing empty lines of a block get one single-line range each (checked by screenshots in RSCode 1.151). Commenting ranges use `wholeLinesRange` so the end line finishes past column 0, and `after` decorations (`← unreviewed`, fallback `💬` badges) use `endOfLineRange`.

RSCode also renders `group: "inline"` TreeView context entries inside the right-click menu, duplicating commands listed in both `inline` and `1_review`. Gate `1_review` duplicates on `!prReview.inlineInContextMenu` (set from `vscode.env.appName` in `activate()`).

## Facts the code relies on

The source has few inline comments; these are the reasons behind code that would otherwise look arbitrary.

**Editor hosts**
- Highlights use `oneRangePerBlock` (`wholeLinesRange`, trailing empty lines drawn alone), and commenting ranges use `wholeLinesRange`, so RSCode keeps the last line of each range; `after` decorations use `endOfLineRange` so RSCode renders them after the line text rather than at column 0.
- The decoration render cache is keyed by the `TextEditor` object (`lastDrawnByEditorObject`), never `editor.id`: a re-shown editor keeps its id but is a new object with its decorations cleared.
- Stripped-down forks may lack parts of `vscode.workspace`, comments or secret storage, so those are feature-checked in `src/vscode/vscodeCompat.ts` (`partialWorkspaceApi`, `createCommentControllerIfSupported`, `secretStorageIfSupported`).
- The unreviewed highlight is a left-edge bar, not inline text, because inline text collided with GitLens blame annotations.
- Re-assigning `commentingRangeProvider` is what makes the host ask again where comments may go after local edits.
- A draft thread VS Code opens from the "+" gutter is disposed after a reply; a thread that already shows saved comments (`showsSavedComments`) is kept, or that line's comments vanish until a reload.

- Dart reports an abstract class as an ordinary class, so implementations are asked for any method without a body, not only for members of an interface.

**GitHub**
- Compare returns 404 once the old head commit is gone (force-push, rebase), and status `ahead` means a plain push; only those two answers decide whether marks carry over or reset. Any other failure leaves the previous head active and retries on the next refresh.
- A 403 may be a rate limit: the wait comes from `retry-after`, then `x-ratelimit-reset` when `x-ratelimit-remaining` is 0, else one minute.
- The `head=owner:branch` filter finds same-owner PRs only, so fork PRs need a scan of open PRs (skipped on the default branch, capped at 10 pages). Fork matching skips PRs that target the local branch.
- A branch that no longer leads to its PR does not mean the PR closed (it may have been picked from another branch): the PR is asked about by number, and only a closed or merged one is forgotten.
- The diff base side is the merge-base, not the base branch tip; a renamed file's base content lives at its old path.
- `nodeId` (GraphQL id) is needed to tick GitHub's per-file "Viewed" box; PRs cached before it was stored skip that sync until refreshed.
- GitHub lists at most 3,000 PR files (`filesTruncated`) and 300 compare files.

**Lines and state**
- `LineMap.toDoc`/`toPr` are 1-based with index 0 unused; 0 means no counterpart. Past `MAX_EDITS_BEFORE_GIVING_UP` edits there is no map and lines pass through; the Myers trace is O(edits²) memory, acceptable only because of that cap.
- Line counts skip the empty line after a final newline: Select All cannot select it, so counting it would leave fully selected files "Partially Reviewed".
- A selection ending at column 0 of a later line leaves that line out, unless the line is empty or whitespace only: dragging onto an empty line can only end at its column 0.
- `rangesOfLines` caches by `Set` identity, so a loaded PR's line sets must never be mutated; `ReviewStore.getStateView` returns stored objects uncopied for the same reason (writes always replace, and eviction beyond 50 entries skips keys with `pendingComments` and the key just written).
- A failed read of the PR's text is retried after 30 s, not on every typing pause.
- Comments posted this session (`PendingComment.url` set) are shown read-only and never stored or submitted, because GitHub's existing comments are not loaded.
- `execFile`'s default 1 MB output limit would silently push large files to the GitHub fallback, so `git show` gets its own runner and buffer.
- git runs with a 120 s timeout and `GIT_TERMINAL_PROMPT=0`, and refs starting with `-` are never passed to it (refs can come from a URI query string).
- A carried-over pending comment whose line changed keeps its old number with `lineChanged` set; submit lists it with the out-of-diff comments.
