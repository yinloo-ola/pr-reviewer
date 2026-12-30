# Progress: decision-triage

Design: docs/plans/2026-12-30-decision-triage/decision-triage-design.md

Branch: decision-triage

Setup: done

Started: 2026-12-30T08:03:09Z

Last updated: 2026-12-30T09:05:59.599Z

Feature phase: done

## Requirements
| # | Done | Requirement | Per-req ceremony | Commit |
|---|------|-------------|-----------------|--------|
| 1 | ✅ | Provider setup | — | 85b6ac411b |
| 2 | ✅ | Row requests and provider answers | — | 231e003d44 |
| 3 | ✅ | Merge and keep labels | — | 46746c20cf |
| 4 | ✅ | Click and run | — | 928a9d29f8 |
| 5 | ✅ | Show the label | — | 9a749ba427 |
| 6 | ✅ | Failures | — | 3264d34eaa |
| 7 | ✅ | AI command scope | — | e0b819acd2 14f7f74f8d bbea4c7343 |

## Execution summary
| R# | Requirement | How it was built | Deviated? | Evidence |
|----|-------------|------------------|-----------|----------|
| 1 | Provider setup | Two commands register; setup asks for provider, URL, model and key, keeps the values in user-only machine-scoped settings and each key in secret storage with the host it was typed for. | — | tests/e2e-decision-setup.test.ts: 7 pass, including workspace settings ignored and no key sent to another host (commit 85b6ac411b). Feature review found and 14f7f74f8d fixed: a provider or URL that could not be written to settings was ignored in favour of the old one |
| 2 | Row requests and provider answers | Provider adapters (request and answer per API), row diffs clipped to their function, rows rebuilt from PR head text with GitHub fallback, and the no-other-changed-function line only after a completed lookup. | The labelling run does its own call lookup over the head rows instead of the walkthrough keeping completeness for every function: same answers from one code path, at the cost of asking the language server again. Gemini score criteria confirmed as an array of level strings; a Gemini bad key is taken from 401, 403 or 400 API_KEY_INVALID because its Decisions pages do not state it. | tests/decision-rows.test.ts and tests/e2e-decision-requests.test.ts: 13 pass; full suite 261 pass with only the feature E2E red (commit 231e003d44). Feature review found and 14f7f74f8d fixed: a deleted neighbouring function's code in a row's diff; a Python function's removed last lines missing from it; rows sent without their text when the head read failed (now counted as not labelled); the no-other-changed-function line sent after partial lookups or past a changed file too large for function rows |
| 3 | Merge and keep labels | Labels are saved beside the AI guide file and merged as guide notes, one per changed range; they add no row, mark nothing stale, and count like a guide for the default view. | — | tests/e2e-decision-merge.test.ts: 5 pass; full suite 266 pass with only the feature E2E red (commit 46746c20cf) |
| 4 | Click and run | A tree-title button (shown while a PR is loaded) switches to the walkthrough, confirms large runs, sends only unticked rules-Review rows 4 at a time, and stops on cancel, a hidden sidebar or a PR change. | Requests already open when a run is cancelled are left to finish and their labels are kept, rather than aborted. | tests/e2e-decision-run.test.ts: 10 pass; full suite 276 pass with only the feature E2E red (commit 928a9d29f8). Feature review fixes in 14f7f74f8d: the over-200 confirmation is modal, and a branch checkout not yet noticed is checked before saving |
| 5 | Show the label | Rows show their highest label risk with one decimal; the existing tooltip notes carry the label, probability and risk; sorting is untouched. | — | tests/e2e-decision-display.test.ts: 2 pass; full suite green apart from the feature E2E, now failing only on the rejected-key step (commit 9a749ba427). The full run at that commit also had one stale assertion in the R2 tests, which did not allow for the new risk text; fixed in 49b483fc79 |
| 6 | Failures | One retry after a timeout, 429 or 5xx with the server's delay; a rejected key or four identical first failures stop the run; one message at most; provider responses are never shown or logged. | A retry delay is also read from Google's retryDelay field in the error body, not only the Retry-After header. A retry already waiting finishes its wait (at most 30 s) after a cancel. | tests/e2e-decision-failures.test.ts: 7 pass; full suite 286 pass, the feature E2E now green (commit). After the ship review, bbea4c7343 made the same-failure stop cover no answer and unreadable answers: full suite 304 pass (commit 3264d34eaa) |
| 7 | AI command scope | The setting is machine-scoped and read from the user-level value, so a repository's settings cannot choose a command. README and changelog describe the decision-model feature and the move. | — | tests/e2e-ai-command-scope.test.ts: 3 pass, red before the change for the workspace value and the scope; full suite 289 pass (commit e0b819acd2); `bun run test:host` on real VS Code 1.82.0 passes with a new check that workspace settings are ignored (commit d34496c667) |

## Real-service check
- 2026-12-30: the user reports that labelling works against their Jev gateway. The first try failed with status 400 while the saved model was the prefilled `jev-latest`; the gateway's example names the model `jev`. It works with the saved model changed to `jev`. OpenAI and Gemini remain untested against the real services.

## Deviation records

- R6: at the user's request after the ship review, the run also stops when the first 4 requests all get no answer, or all get an answer that cannot be read; the design says "the same status". A model's refusal does not count. Before this, an unreachable or wrong server was sent every row.

- R1: a base URL with a query, a fragment or a user name is refused too, not only non-local `http://`. The key and the code are sent to that URL, and appending the API path after a query would not work. A gateway that needs a query string cannot be used.
- R2: the labelling run asks the language server about calls itself; the walkthrough does not keep completeness for every function.

## Code digest

### Summary
A new button asks a decision model (OpenAI, Gemini or Jev) to label the walkthrough rows the fixed rules leave as Review, and shows a 0–4 risk on each. Labels are saved per PR head and merged like AI guide notes. The AI command is now read from user settings only.

### Flow
- **Spine** — `labelRows -> [R1] DecisionSetup.ensure -> [R2] getPrChanges + headRows + rowInputOf -> [R4] sendAll (4 at a time) -> [R3] saveLabels + labelEntries -> [R5] risk on the row`
- **Branches**
  - PR has newer commits -> ask to refresh, nothing sent [R4]
  - PR, branch or head changes mid-run -> results dropped; cancel or hidden sidebar -> no more rows, answers kept [R4]
  - head text unreadable or diff over 40,000 characters -> row not sent, counted [R2][R6]
  - timeout, 429, 5xx -> one retry; rejected key or 4 first failures of one kind (status, no answer, unreadable) -> stop [R6]
  - `skip` below 0.90 -> stays Review; a rules' Must Review is never sent [R3][R4]
  - walkthrough is the default view with saved labels — was: only with an AI guide [R3]
  - ⚠️ `prReview.aiCommand` from user settings only — was: a repository's settings could set it [R7]
- **Side effects** — reads: PR files and description from GitHub, file text at the head · writes: `pr-<n>-decisions.json` in the git directory, keys in secret storage, user settings · sends: code to the chosen provider

### Gotchas
- [ALERT] A click reads and opens every changed file before any progress or Cancel button shows.
- [ALERT] Older code, unchanged here: AI command placeholders such as `{baseRef}` go into the shell unquoted.
- A 429 without a retry delay is retried at once, and only the first four results can stop a run.
- Code of a deleted neighbouring function is recognised by patterns on the removed lines, so unusual syntax can slip through.

### Key files
- `src/vscode/decisionRun.ts` — the run: eligibility, sending, retries, warnings
- `src/core/decisionRows.ts` — what each row's request holds
- `src/core/decisionProviders.ts` — the three request and answer formats
- `src/vscode/walkthroughController.ts` — head rows, label storage and merge
- `src/vscode/decisionSetup.ts` — settings and keys
