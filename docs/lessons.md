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
