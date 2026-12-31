# Changelog

## Unreleased

- Refresh no longer flattens the Walkthrough tree. It stays nested, also after new commits, while the calls between functions are looked up again.
- **Label Rows with Decision Model**: asks OpenAI, Gemini or Jev to label the walkthrough rows the fixed rules leave as Review, and shows a 0–4 risk on each. Source code, the PR title and its description are sent to the provider you choose, only when you click. The OpenAI and Gemini formats are untested against the real services.
- New setting `prReview.skipWrappers`: list wrapper functions that change no behaviour, and a change that only wraps existing code in them is Safe to Skip. User or machine settings only; empty by default.
- A note from an outdated AI guide no longer lands on a neighbouring function that its old line numbers merely brush.
- **AI Walkthrough Prompt** no longer lets a base branch name add commands to your `prReview.aiCommand`. The command is not run, and you are told why, when a branch name has shell characters or the repository or guide path has `$` or a backtick. Keep quoting `"{repoRoot}"` and `"{guidePath}"` if they can hold spaces.
- `prReview.aiCommand` is now read from user or machine settings only, so a repository can no longer choose a command to run. If you set it in a repository's `.vscode/settings.json`, move it to your user settings.
- New Walkthrough view: changed lines are listed by function in Must Review, Review and Safe to Skip groups, and changed functions are nested under the changed functions that call them. Clicking a row tints everything it covers. Function names come from your editor's language servers, and ticked rows stay in place. Selection, "n/m below" counts and "Mark reviewed & next" follow the call tree, and an optional AI guide adds its notes and priority to these rows. Import lines are Safe to Skip, also in files whose name makes them Must Review.
- Review comments on the base side (removed or old lines) now show inline on the left pane of the diff. Clicking one in the sidebar jumps there, not to the same line number of the PR file.

## 0.1.0

First release: line-level review marks, a sidebar progress tree with folders, side-by-side diffs, pending comments submitted as one review, GitHub "Viewed" sync, and marks that carry over when the PR head changes.

### Fixes before release

- Review marks are kept when GitHub can't be reached as new commits arrive; they used to be reset.
- A PR picked from another branch no longer loses its marks on restart.
- Replying to a comment no longer hides the comments on that line.
- Lines marked while new commits load are no longer stored a few lines off.
- Comments posted this session move with their code after new commits.
- One failed read of the PR's file no longer stops marks following local edits.
- Marking takes about 2 ms instead of 20–25 ms: no `git` run per action, and the screen redraws before the save.
- Only the changed file row and comment threads redraw, so large PRs stay responsive.
- Selecting down onto an empty line now marks that line too.
- A pending comment whose line changed in new commits is flagged at Submit Review instead of being posted on other code.
- A rejected `GITHUB_TOKEN` no longer means a token prompt every session when a saved token works.
- Looking for a fork PR stops after 1,000 open PRs instead of paging through all of them.
- Fetch & Checkout no longer resets a `pr-<n>` branch that has its own commits.
- A stalled `git` command now fails after two minutes instead of hanging.
- Select Pull Request notices commits made on the branch since it was last opened.
- Force-pushing or rebasing a PR now preserves review marks on unchanged files (via blob/patch fingerprints) instead of resetting everything.
- GitHub per-file "Viewed" state syncs into the extension on load/refresh (and clears locally fully reviewed `UNVIEWED` or unpreserved `DISMISSED` files on explicit manual refresh / 422 reload, without ever clearing partial files).
- **Mark File as Not Reviewed** on a partially reviewed file now unmarks the file on GitHub too, and **Reset** unmarks last-known GitHub `VIEWED` files as well.
- Faster editor opening and file switching (verified on VS Code 1.82/1.151 and RSCode 1.151): switching PR files keeps bounded read-only caches warm (capped at 50 files / 5 MB / 1 MB per-file UTF-8 bytes) without disposing and recreating comment threads mid-switch, file opens no longer block on PR-head drift sync, resolved `base...head` merge-bases are reused with hex-SHA validation and two-phase fallback, small typing edits patch `LineMap` incrementally without re-diffing the whole file, and `document.lineCount` / comment-thread diffing avoid redundant host calls and `JSON.stringify`.
