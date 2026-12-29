# GitHub PR Reviewer (Fork-Compatible)

Review GitHub pull requests in VS Code and its forks (Cursor, Windsurf, VSCodium, …). It uses only core extension APIs, so it runs where the official GitHub Pull Requests extension is not available.

## Features

- **Line-level review progress.** Select lines and mark them reviewed. Reviewed lines turn green. Changed lines you have not reviewed get an amber bar on the left and an amber mark on the scrollbar.
- **Sidebar progress tree.** PR files are grouped by status and folder, with a `reviewed/total` count on each folder and a badge with the number of files left. Toggle a file, a folder or a multi-selection as reviewed.
- **Side-by-side diffs.** Clicking a file opens VS Code's built-in diff against the PR base.
- **Walkthrough view.** Review a PR function by function, grouped into Must Review, Review and Safe to Skip. A changed function sits under the changed functions that call it, clicking a row tints what it covers, and **Mark reviewed & next** goes down the call tree. An AI guide, if you run one, adds notes and priority.
- **Inline comments.** A comment is posted to the PR as soon as you write it. Without a PR (offline), or if GitHub refuses it, it is kept as a pending comment and sent with **Submit Review** (comment, approve or request changes). Other people's comments on removed or old lines show on the left side of the diff.
- **GitHub "Viewed" sync.** A fully reviewed file is ticked as Viewed on GitHub, and unticked when it stops being fully reviewed.
- **Survives new pushes.** When the PR head moves, marks and pending comments on unchanged code follow it; only lines that changed need review again. A pending comment whose line changed is flagged, and Submit Review asks you to check it first.
- **Open on GitHub.** One click opens the PR in your browser.
- **Follows local edits.** Highlights, marks and comments stay on their code while your copy differs from the PR (unsaved edits, uncommitted changes, unpushed commits); lines you add yourself get no mark.

## Requirements

- VS Code 1.82 or newer, or a fork built on it.
- A workspace opened on a local git checkout whose `origin` remote is on github.com.
- A GitHub token. The extension tries, in order: the `GITHUB_TOKEN` environment variable, a token it saved before, `gh auth token` from the GitHub CLI, then a prompt. If GitHub rejects one, the next in that order is tried before you are asked. Prompted tokens are kept in VS Code secret storage (or in memory for the session, on hosts without it). The token needs read access to the repository and write access to pull requests.

The extension is disabled in Restricted Mode, because it runs `git` and `gh` in the workspace.

## Commands and keys

| Command | Default key |
|---|---|
| PR Review: Toggle Section Reviewed | `Cmd/Ctrl+Shift+R` |
| PR Review: Add Inline Comment | `Cmd/Ctrl+Shift+C` |
| PR Review: Select Pull Request | |
| PR Review: Submit Review to GitHub | |
| PR Review: Manage Pending Comments | |
| PR Review: Toggle Reviewed (file or folder) | |
| PR Review: Open Unreviewed Section | |
| PR Review: Toggle Walkthrough / Files View | |
| PR Review: AI Walkthrough Prompt | |
| PR Review: Mark Safe-to-Skip Reviewed | |
| PR Review: Open Pull Request on GitHub | |
| PR Review: Reset PR Review State | |

The keys work in any text editor. On Windows and Linux, `Ctrl+Shift+R` replaces VS Code's *Refactor…* and `Ctrl+Shift+C` its *Open New External Terminal*; rebind either in Keyboard Shortcuts (`prReview.markReviewed`, `prReview.addComment`).

## Settings

| Setting | Default | |
|---|---|---|
| `prReview.openInDiffView` | `true` | Open PR files in the side-by-side diff when clicked in the sidebar. |
| `prReview.showUnreviewedLabel` | `false` | Also show `← unreviewed` text at the end of unreviewed ranges. |
| `prReview.defaultViewMode` | `auto` | Sidebar view on start: `files`, `walkthrough`, or `auto` (Walkthrough when an AI guide is present). |
| `prReview.aiCommand` | empty | Local command run by **AI Walkthrough Prompt**. When empty, the prompt is copied to the clipboard. |

To change the highlight colours, set `prReview.reviewedBackground`, `prReview.reviewedForeground`, `prReview.unreviewedBackground` or `prReview.unreviewedForeground` under `workbench.colorCustomizations`.

## Development

```sh
bun install
bun run build && bun test   # unit and mock-host tests
bun run test:host           # smoke tests in a real VS Code (the oldest supported version)
bun run package             # builds fork-pr-reviewer-<version>.vsix
```

`VSCODE_VERSION=stable bun run test:host` runs the smoke tests on the newest VS Code instead.

## Known limits

- github.com only; GitHub Enterprise Server is not supported yet.
- GitHub lists at most 3,000 files of a PR; larger PRs show a warning, and the rest must be reviewed on GitHub.
- A PR from a fork is found automatically only among a repository's first 1,000 open PRs; in larger repositories pick it with **Select Pull Request**.
- **Select Pull Request** will not reset an existing `pr-<n>` branch that has commits the PR lacks; rename or delete it first.
- Review progress and pending comments are stored per workspace on this machine.
- Walkthrough call links come from your installed language servers and are read from the working copy, so check out the PR branch. Without a server, functions are matched by name and marked "by name". While a server is still starting the tree can be incomplete; use Refresh.
