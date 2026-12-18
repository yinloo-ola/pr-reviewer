# Changelog

## 0.1.0

First release: line-level review marks, a sidebar progress tree with folders, side-by-side diffs, pending comments submitted as one review, GitHub "Viewed" sync, and marks that carry over when the PR head changes.

### Fixes before release

- Review marks are kept when GitHub can't be reached as new commits arrive; they used to be reset.
- A PR picked from another branch no longer loses its marks on restart.
- Replying to a comment no longer hides the comments on that line.
- Lines marked while new commits load are no longer stored a few lines off.
- Comments posted this session move with their code after new commits.
- One failed read of the PR's file no longer stops marks following local edits.
