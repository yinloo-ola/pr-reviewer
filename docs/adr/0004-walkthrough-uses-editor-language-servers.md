# 4. The walkthrough asks the editor's language servers about the code

Status: accepted (2026-12-29)

## Context

The Walkthrough view nests each changed function under the changed functions that call it. That needs function extents and calls in any language a reviewer meets. Matching names alone links the wrong functions when two methods share a name.

## Decision

- Function names, extents and calls come from the installed language server, through VS Code's provider commands: document symbols, call hierarchy, definition and implementation.
- Each lookup has a fallback: call hierarchy, then "go to definition" per call, then a unique function name (labelled "by name"). Symbols fall back to the built-in patterns.
- The tree never waits for a server: rows are shown first and nested when the answers arrive.

## Consequences

- No parser ships with the extension, and a language gains support when its server is installed.
- What a reviewer sees depends on the server: some have no call hierarchy, some list no implementations, and one that is still starting gives an incomplete tree until Refresh.
- Lookups read the working copy, so the PR branch must be checked out.
- Each lookup opens files and keeps the server busy, so lookups are bounded, time out and stop when the PR or branch changes.
- The mock host cannot show how a real server behaves; check changes to this against one.

## Alternatives

- Name matching only: wrong links between same-named methods.
- Bundled parsers: a new dependency that still cannot resolve types.
- Let the AI guide build the tree: needs an AI run for every PR.
