# Design: walkthrough call tree

## At a glance

The Walkthrough view does not help review a PR level by level: it is a flat list, and clicking a row does not show what the row covers. This design nests changed functions under the changed functions that call them, inside the existing Must review / Review / Safe to Skip groups, and tints the whole function on click. Call links come from the language server the editor already has, with two fallbacks.

**Key decisions**
- Code, not AI, builds the tree: it works with no AI run; the AI guide only adds notes and priority (rejected: AI-built tree — needs an AI run for every PR).
- Ask the installed language server: it tells apart same-named methods (rejected: name matching only — links the wrong functions; own parsers — a new dependency that still cannot resolve types).
- Keep the three groups and put a whole call tree in the group of its most serious function; counts, "next" and bulk skip use each function's own priority (rejected: one tree with priority as an icon — loses the triage split the reviewer likes).
- A shared function is listed under every caller, but what it calls is shown in one place only, so shared code neither repeats whole branches nor pulls every caller into Must review.
- A link found by name alone is made only when the name is unique.
- Show a flat list at once and nest it when the answers arrive (rejected: wait — an empty sidebar for as long as the server takes to start).
- Ticked rows stay in place; the flat "Reviewed" group goes.
- The nesting replaces the guesses for entry points and shared functions, including the forced Must review on the most-called function.

| R# | Requirement in one line | Risk |
|----|-------------------------|------|
| 1 | Clicking a row tints everything the row covers | |
| 2 | Functions are found in any language that has a language server | ⚠ production-risk |
| 3 | Changes outside functions get readable rows | |
| 4 | Changed functions are nested under their callers | |
| 5 | Call links come from the language server | ⚠ production-risk |
| 6 | Ticking and "next" follow the tree | |
| 7 | The AI guide adds notes and priority to the tree | |

## Requirements

### R1: Clicking a row shows what it covers
Opening a walkthrough row tints every line the row covers and puts its first line at the top of the PR-side editor.

**Acceptance criteria**
- Given a function row, When it is clicked, Then the function is tinted from its first to its last line in the PR file and the first line is at the top of the PR-side editor, in the diff view and in the plain editor.
- Given a tinted function with reviewed and unreviewed changed lines, When it is shown, Then those lines keep their reviewed, unreviewed and priority colours.
- Given one function is tinted, When another row is clicked, Then only the second is tinted.
- Given a function in a fully reviewed file, When its row is clicked, Then it is still tinted and scrolled to the top.
- Given unsaved lines were typed above the function, When its row is clicked, Then the tint covers the same code, not the old line numbers.
- Given "Mark reviewed & next" moves to another function, When that function opens, Then it is tinted.
- Given a tinted function, When the view is switched to Files or its diff is closed, Then no tint remains.
- Given the diff is open, When the sidebar is only collapsed, Then the tint stays.

### Checkpoints: none
### Review: skip

### R2: Functions are found by the language server
Function names and extents come from the editor's document symbols, and from the built-in patterns only when no language server answers. A function row is an outermost function or method, including a function-valued constant; everything written inside it belongs to it. Classes, structs, namespaces and `describe(…)` blocks are containers, not rows.

**Acceptance criteria**
- Given a changed PHP, Dart or Java file whose language server lists symbols, When the walkthrough loads, Then each changed method is a row named after it, not after a line number.
- Given a server that names a method with its receiver (Go `(A).Get` and `(B).Get`), When both change, Then they are two rows that can be told apart.
- Given no symbol provider for a TypeScript, Go, Rust or Python file, When the walkthrough loads, Then the rows are the ones the built-in patterns find.
- Given unsaved lines above a changed function, When the walkthrough loads and the row is ticked, Then exactly that function's PR lines are marked reviewed.
- Given a PR with more than 60 changed source files, When the walkthrough loads, Then the functions in the later files have function rows too.
- Given symbols are still being looked up, When the sidebar is shown, Then it already lists rows from the built-in patterns, or line rows where those find nothing.
- Given a changed local variable or inline callback inside a function, When the walkthrough loads, Then the line is in that function's row and has no row of its own.
- Given a TypeScript arrow function assigned to a constant, When it changes, Then it is a function row and can be nested like any other.
- Given a `test(…)` or `it(…)` block in a test file, When it changes, Then it is still a row of its own, as today.
- Given a row is open or selected, When better symbols replace the pattern rows, Then the row for the same function stays selected, restored only while the sidebar is visible (the tree provider needs each row's parent from this block on).

### Checkpoints: none
### Review: skip

### Production-risk notes
- Asking for symbols opens every changed file. On a large PR this must run a bounded number at a time, stop when the PR or branch changes, and not repeat on each sidebar redraw.
- First use of the provider commands: `bun run test:host` must pass on the oldest `engines.vscode`.

### R3: Changes outside functions get readable rows
Every changed line belongs to exactly one row: import changes form one row per file, and every other declaration is shown by its own name.

**Acceptance criteria**
- Given any PR, including an added file and a change that crosses from one function into the next, When the walkthrough loads, Then every changed line is in exactly one row.
- Given a method inside a class, When it changes, Then the line is in the method's row, not also in a class row.
- Given changed blank lines outside every function and declaration, When the walkthrough loads, Then they belong to the row before them, or to the row after them when there is none before.
- Given a file whose only changed lines are blank, When the walkthrough loads, Then it still has a row, and ticking all its rows marks the file reviewed.
- Given a row covering several separate ranges, When it is clicked, Then each range is tinted and the first one is at the top.
- Given a Go file whose changed lines are inside an `import ( … )` block, When the walkthrough loads, Then they appear as an imports row, not as "Top-level (L11–12)".
- Given a file with several separate changed import lines, When the walkthrough loads, Then it has one imports row covering all of them.
- Given an imports row with no Must review rule on it other than the one for a sensitive file name, When groups are built, Then it is in Safe to Skip.
- Given a changed type, constant or variable declaration outside any function, When the walkthrough loads, Then its row carries the declaration's name.
- Given non-blank changed lines that belong to no function, import or declaration, When the walkthrough loads, Then they still have a row, so every changed line stays reviewable.

### Checkpoints: none
### Review: skip

### R4: Changed functions are nested under their callers
Inside each group, a changed function appears under every changed function that calls it. Every shared function has one "home", under its first caller by file path and line, whether or not it calls anything; its callees are listed only there. The human checkpoint after this block judges the shape of the tree, not how many links are found: links here come from names only.

**Acceptance criteria**
- Given changed A calls changed B, which calls changed C, When the walkthrough loads, Then the tree reads A, then B inside it, then C inside B.
- Given a tree whose most serious function, counting only functions whose home is in that tree, is Must review, When groups are built, Then the whole tree is under Must review and each row keeps its own priority colour.
- Given changed C is called by changed A and changed B, When the tree is shown, Then C appears under both and is labelled "shared by 2".
- Given a shared function that itself calls changed functions, When the tree is shown, Then they are listed under it only at its first caller by file path and line, and its other places have no children.
- Given a Must review function shared by A and B, When groups are built, Then only the tree that holds its home is put in Must review because of it.
- Given a group header, When it is shown, Then its number is the count of rows of that priority (functions, tests, imports and declarations), each once, wherever they sit.
- Given rows of one priority that all sit inside another group's trees, When the sidebar is shown, Then that group's header still appears with its count, says they are inside other trees, and keeps its bulk action.
- Given `send_test.go`, `send_test.dart` or `SendTest.php` outside any test folder, When the walkthrough loads, Then it is treated as a test, here and in the priority rules.
- Given a row is ticked, When the tree redraws, Then the row stays in its place with a tick and there is no "Reviewed" group.
- Given a function with many callers, When groups are built, Then its number of callers alone does not put it in Must review.
- Given the walkthrough is first shown, When nothing has been opened, Then each entry point is open one level and deeper rows are collapsed.
- Given several entry points, or several callees of one function, When the tree is shown, Then entry points are ordered by file path and line, and callees by the order of the calls.
- Given A calls B and B calls A, When the tree is shown, Then each appears once on the branch and the repeat is labelled "recursive".
- Given functions that only call each other, When the tree is shown, Then they are still listed, with the first in file order at the top.
- Given a changed test calls changed A, When the walkthrough loads, Then A is not nested under the test, and the test is a separate row after the trees of its group.
- Given two changed functions share the called name, When only name matching is available, Then neither is linked to that call.
- Given a link found by matching a unique name, When the row is shown, Then it is labelled "by name".

### Checkpoints: full
### Review: skip

### R5: Call links come from the language server
Links come from the call hierarchy, then from "go to definition" on each call, then from matching unique names.

**Acceptance criteria**
- Given a server with call hierarchy and two methods both named `get`, When a changed function calls one of them, Then only that one is nested under it.
- Given a server with "go to definition" but no call hierarchy (PHP), When the walkthrough loads, Then the functions are nested correctly and not labelled "by name".
- Given a changed function calls an interface method and the server lists implementations, When the walkthrough loads, Then each changed implementation is nested under the caller, labelled "via interface".
- Given the server lists no implementations, When only one changed function has the called name, Then it is nested and labelled "by name".
- Given no server answers, When the walkthrough loads, Then functions are nested by unique name and labelled "by name".
- Given a language server reports that changed A calls unchanged B, which calls changed C, When the walkthrough loads, Then C is under A and labelled "via B()".
- Given only name matching is available, When A reaches C only through unchanged B, Then C is not nested under A.
- Given two unchanged functions between A and C, When the walkthrough loads, Then C is not nested under A.
- Given the server has not answered yet, When the sidebar is shown, Then the rows are listed flat in their groups and the header says "finding callers…".
- Given the answers arrive, When the tree is redrawn, Then the rows are nested and the header message is gone.
- Given one lookup never answers, When 5 seconds pass, Then that lookup falls back to the next method.
- Given three lookups in a row time out for one language, When the walkthrough loads, Then that server is not asked again for this load and the tree is still built.
- Given a load that used a fallback or got empty answers, When the sidebar is refreshed, Then the server is asked again.
- Given the PR or branch changes while links are being looked up, When the old answers arrive, Then no further lookups are started and they do not change the new tree.
- Given a row that was listed flat gets callees, When the tree is redrawn and it is an entry point, Then it is open one level.
- Given a row is selected, When the links arrive and the rows are nested, Then the same function is still selected, and a collapsed or hidden sidebar is not reopened.

### Checkpoints: none
### Review: skip

### Production-risk notes
- One lookup per changed function, plus one per call site without call hierarchy and one per unchanged function in between. A PR with over 1,000 changed functions must run a bounded number at a time, be cancellable and cache complete answers per PR head.
- A language server can be slow to start or never answer; no lookup may block opening a file or ticking a row.
- The provider commands take no cancellation token: "cancel" means start no new lookups and drop late answers. A timed-out lookup still counts against the concurrency limit until it settles.

### R6: Ticking and "next" follow the tree
The current row is selected, and "Mark reviewed & next" goes down a tree before moving on.

**Acceptance criteria**
- Given the sidebar is visible, When a function is opened by a row click, a CodeLens, the status bar or "next", Then its row is selected in the tree with its callers expanded above it.
- Given the sidebar is collapsed or hidden, When a function is opened from the editor, Then the sidebar is not reopened.
- Given a shared function is opened other than by clicking one of its rows, When the tree selects it, Then the place where its callees are shown is selected.
- Given a parent is ticked and its callees are not, When the tree redraws, Then only the parent is ticked and it shows how many below it are done, for example "2/5 below", counting every function it reaches, including those listed elsewhere.
- Given a shared function is ticked in one place, When the tree redraws, Then every place it appears is ticked and it is counted once in the totals.
- Given a function and every function it reaches are ticked, including those listed elsewhere, When the tree redraws, Then that tree is collapsed.
- Given a function calls a shared function listed elsewhere that is not ticked, When the tree redraws, Then the caller's tree is not treated as finished.
- Given A calls B and B calls C and D, When "Mark reviewed & next" is used from A, Then the order is B, C, D, then the next entry point.
- Given a shared function with callees, When "next" walks the trees, Then it visits them where the callees are shown and does not stop on them again.
- Given all trees in Must review are done, When "next" is used, Then it goes on to the tests and other rows of that group, then to Review.
- Given a Safe to Skip function inside a tree while other work remains, When "next" is used, Then it is passed over until the final offer.
- Given every unreviewed function has Safe to Skip priority, When "next" is used, Then the existing offer to mark them all reviewed is shown.
- Given Safe to Skip functions nested inside Must review trees, When "Mark Safe to Skip reviewed" is used, Then they are marked too.

### Checkpoints: none
### Review: skip

### R7: The AI guide adds notes and priority
With an AI guide present, the tree is still built from the code and each guide entry is attached to the function that contains it.

**Acceptance criteria**
- Given a guide entry inside a changed function, When the walkthrough loads, Then that function's row and hover show the entry's note.
- Given several guide entries in one function, When the walkthrough loads, Then all their notes are shown, each priority applies to its own lines, and the row takes the most serious priority among its changed lines.
- Given a guide entry says Safe to Skip for only some of a function's changed lines, When the walkthrough loads, Then the other lines keep their rule priority (Review when no rule applies) and the row is not Safe to Skip.
- Given a guide entry that spans two functions, When the walkthrough loads, Then both show its note.
- Given a guide entry on imports, top-level code, unchanged code or a whole file, When the walkthrough loads, Then its note and priority are on the non-function row that covers it, or on a row of its own if none does.
- Given a deterministic rule says Must review, When the guide says a lower priority, Then the row stays Must review.
- Given a guide with draft comments, When the walkthrough loads, Then they appear on the same lines as before.
- Given a guide for an older PR head, When the walkthrough loads, Then it is still marked outdated.

### Checkpoints: none
### Review: skip

## Production-risk areas

Concurrency and batch work against language servers on large PRs (R2, R5): bounded requests, cancellation on PR or branch change, caching per PR head, and no blocking of user actions.

## Problem

- A unit knows its full extent (`WalkthroughUnit.range`), but opening it only reveals the first changed line, centred (`sessionController.ts:531-533`).
- The tree is flat per group, and ticked units move to a "Reviewed" group (`reviewTree.ts:751`).
- Calls are matched by bare name among changed units, only without a guide, and only shown as "Related" in a tooltip (`symbolExtractor.ts:293-359`, `walkthroughGuide.ts:383-405`).
- The built-in patterns find no functions in PHP, Dart or Java (settled by sketch: `extractSymbols` on a small class in each → `[]`).

## Approaches considered

| Fork | Chosen | Rejected, and why |
|------|--------|-------------------|
| Who knows the calls | Language server through VS Code's provider commands | Name matching only: wrong links between same-named methods. AI guide: needs a run per PR. Bundled parsers: new dependency, no type resolution. |
| Priority with nesting | Three groups of trees | One tree with priority icons: loses the triage split. |
| Slow servers | Flat list, then nest | Waiting: blank sidebar. |

Support by server (settled by sketch: `sketch/run.ts` in VS Code 1.151.0 on small Go, PHP and Dart files):

| Server | Symbols | Call hierarchy | Go to definition |
|--------|---------|----------------|------------------|
| gopls (golang.go 0.60.0) | yes | yes | yes |
| Dart (dart-code 3.146.0) | yes | yes | yes |
| Intelephense 1.18.5 | yes | no answer | yes |
| DEVSENSE 1.76 | yes | no answer | yes |

Each answered in milliseconds once ready, and symbols were ready in about a second. Speed on a large repository has not been measured. The servers name symbols differently (`(A).Get`, `get()`, `get`).

Calls through an interface (settled by sketch: `sketch/run-interface.ts`): with gopls, definition and call hierarchy return the interface method, and the implementation provider returns the implementing method. With Intelephense, definition returns the interface method and the implementation provider returns nothing.

## Architecture

- **Tree builder (pure, `src/core`)**: units and call links in; per-group trees out, with shared, recursive, "via", "by name" and test placement. No VS Code types (ADR 0001).
- **Code lookup (`src/vscode`)**: asks the providers, feature-checked as ADR 0003 requires, and converts editor lines to PR head lines through the existing drift mapping.
- **Walkthrough controller**: keeps its single-flight and generation guard (`docs/lessons.md`, "Concurrency & Async Initialization"); the plan is published up to three times: rows from the built-in patterns, rows from server symbols, then rows with call links.
- **Tree view**: one unit can be shown in several places, so row ids include the path to the row. Selecting a row from the editor needs the tree provider to know each row's parent. Moving rows under new parents needs a full refresh. VS Code keeps a row's open state by id, so a flat row that becomes a parent needs a new id; confirm with `test:host`. Row ids come from line ranges today, so the current row has to be carried across publications by function, not by id. VS Code remembers expansion by id, so collapsing a finished tree needs a new id. Check in RSCode by eye.

## Data flow

PR files → pattern rows (shown) → symbols per changed file → units (shown) → call links per unit → trees per group (shown).

Only calls between changed functions are followed, plus one unchanged function in between when a language server reports the link. Lookups read the files in the working copy, so the PR branch must be checked out.

## Error handling

A provider that is missing, throws, returns nothing or takes over 5 seconds means the next fallback for that lookup, silently. Three timeouts in a row stop that language's lookups for the load. Fallback and empty results are not cached, so Refresh retries. A PR or branch change drops pending answers. Removed, renamed-only and binary files keep their current file-level rows.

## Testing

- Pure tests for the tree builder and the imports and declaration rows.
- Mock-host tests with stubbed provider commands. The mock throws on unregistered commands (`vscodeMock.ts:277`), so it needs stubs for both the answering and the missing case.
- `bun run test:host` on the oldest supported VS Code, and a by-eye check of the tint and tree in VS Code and RSCode.

## Out of scope

The Files view, the default view mode (`prReview.defaultViewMode` stays as it is), rows for functions where code was only removed, calls through unchanged files other than the one-function hop, and interface calls with several same-named implementations where the server lists none.

## Feature acceptance

- Given a PR in which changed `send()` calls unchanged `route()`, which calls changed `pick()`, `send()` also calls changed `log()`, an import block changes and a test of `send()` changes, and no AI guide exists, When the reviewer switches to the Walkthrough view, Then `send()` has `pick()` ("via route()") and `log()` under it, the test is a separate row, and the imports row is in Safe to Skip.
- Given that tree, When the reviewer clicks `send()`, Then the whole of `send()` is tinted with its first line at the top.
- Given `send()` is open, When the reviewer uses "Mark reviewed & next" repeatedly, Then `pick()` and `log()` follow, the finished tree collapses in place, and the test comes after it.

### Feature review: auto
