# 3. Use only core editor APIs so the extension runs in VS Code forks

Status: accepted (2026-12-21)

## Context

The extension must run in VS Code forks such as RSCode (Bun extension host, WebKit renderer) and stripped-down Electron forks. They often lack or break Microsoft-proprietary pieces: `vscode.authentication` (GitHub OAuth), parts of `vscode.workspace`, the comments API or secret storage. RSCode also draws some ranges differently from VS Code.

## Decision

- No `vscode.authentication`. The GitHub token comes from, in order: `GITHUB_TOKEN`, a PAT saved in `context.secrets`, `gh auth token`, then a prompt. A prompted PAT goes to secret storage, or stays in memory for the session when secret storage is missing or throws, and never into `workspaceState`. A 401 drops the rejected source and tries the next one before prompting; a 403 never clears credentials.
- Optional APIs are feature-checked in one place (`src/vscode/vscodeCompat.ts`): without a working `CommentController`, comments are shown as line decorations with hover text.
- GitHub is called directly over REST/GraphQL (`api.github.com` only), not through another extension.
- The bundle is Node-compatible CommonJS from Bun (`--format cjs --target node --external vscode`) with explicit activation events; `engines.vscode` is `^1.82.0`, because older hosts run Node 16 without `fetch`.
- Decoration ranges are shaped for the strictest host: one range per block ending past column 0, trailing empty lines alone (see `docs/lessons.md`).

## Consequences

- One `.vsix` works in VS Code, Cursor, VSCodium, RSCode and similar forks.
- No OAuth sign-in: users need an env token, `gh`, or a pasted PAT.
- Behaviour must be checked in each host by eye (`bun run test:host`, `bun run test:rscode`, screenshots), because the mock-host tests cannot see what a real host lacks or how it draws.

## Alternatives

- `vscode.authentication` with GitHub OAuth: best sign-in experience, missing or broken in the target forks.
- A `gh` CLI backend for every GitHub call: hard dependency on an installed, signed-in `gh`, breaks token-only setups.
