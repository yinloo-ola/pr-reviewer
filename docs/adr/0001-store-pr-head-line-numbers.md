# 1. Store PR-head line numbers and map them through local edits

Status: accepted (2026-12-21)

## Context

Review marks and pending comments must match what GitHub knows: a comment is posted against a line of the PR's head commit, and the "Viewed" box and file progress are about the PR's changed lines. But the reviewer's editor often shows something else: unsaved edits, uncommitted changes or unpushed commits move lines up and down. Storing editor line numbers would make every mark and comment drift as soon as the local copy differs from the PR.

## Decision

- Saved state (`prReview.state.v1` in `workspaceState`) holds **PR-head line numbers**: 1-based, with repo-relative POSIX paths (`/`), keyed by `owner/repo#N` (or `local:<branch>` without a PR).
- VS Code's 0-based positions and OS paths are converted only at the adapter boundary (`src/vscode/`); `src/core/` never sees them.
- A line diff (Myers, `src/core/lineMap.ts`) between the PR head's text and the editor's text converts PR lines to editor lines for drawing (highlights, threads, commenting ranges, jumps), and editor selections back to PR lines (mark, comment).
- Lines added or edited locally have no PR line: they get no highlight, and marking or commenting on them is refused.

## Consequences

- Marks and comments stay on their code while the reviewer edits, and what is sent to GitHub is always in PR coordinates.
- The saved format is hard to change: existing state on users' machines is in PR-head numbers.
- Mapping costs a diff per typing pause. Past 2,000 edited lines, or when the PR head's text cannot be read, there is no map and lines pass through unchanged (marks may then sit a few lines off).

## Alternatives

- Editor line numbers: no diff needed, but every local edit shifts marks and posted comments land on the wrong line.
- Tracking ranges through VS Code edit events: does not survive reloads, git operations or edits made outside the editor.
