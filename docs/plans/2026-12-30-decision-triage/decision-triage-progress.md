# Progress: decision-triage

Design: docs/plans/2026-12-30-decision-triage/decision-triage-design.md

Branch: decision-triage

Setup: done

Started: 2026-12-30T08:03:09Z

Last updated: 2026-12-30T08:26:15.811Z

Feature phase: implementing (7/7)

## Requirements
| # | Done | Requirement | Per-req ceremony | Commit |
|---|------|-------------|-----------------|--------|
| 1 | ✅ | Provider setup | — | 85b6ac411b |
| 2 | ✅ | Row requests and provider answers | — | 231e003d44 |
| 3 | ✅ | Merge and keep labels | — | 46746c20cf |
| 4 | ✅ | Click and run | — | 928a9d29f8 |
| 5 | ✅ | Show the label | — | 9a749ba427 |
| 6 | ✅ | Failures | — | 3264d34eaa |
| 7 | ✅ | AI command scope | — | e0b819acd2 |

## Execution summary
| R# | Requirement | How it was built | Deviated? | Evidence |
|----|-------------|------------------|-----------|----------|
| 1 | Provider setup | Two commands register; setup asks for provider, URL, model and key, keeps the values in user-only machine-scoped settings and each key in secret storage with the host it was typed for. | — | tests/e2e-decision-setup.test.ts: 7 pass, including workspace settings ignored and no key sent to another host (commit 85b6ac411b) |
| 2 | Row requests and provider answers | Provider adapters (request and answer per API), row diffs clipped to their function, rows rebuilt from PR head text with GitHub fallback, and the no-other-changed-function line only after a completed lookup. | The labelling run does its own call lookup over the head rows instead of the walkthrough keeping completeness for every function: same answers from one code path, at the cost of asking the language server again. Gemini score criteria confirmed as an array of level strings; a Gemini bad key is taken from 401, 403 or 400 API_KEY_INVALID because its Decisions pages do not state it. | tests/decision-rows.test.ts and tests/e2e-decision-requests.test.ts: 13 pass; full suite 261 pass with only the feature E2E red (commit 231e003d44) |
| 3 | Merge and keep labels | Labels are saved beside the AI guide file and merged as guide notes, one per changed range; they add no row, mark nothing stale, and count like a guide for the default view. | — | tests/e2e-decision-merge.test.ts: 5 pass; full suite 266 pass with only the feature E2E red (commit 46746c20cf) |
| 4 | Click and run | A tree-title button (shown while a PR is loaded) switches to the walkthrough, confirms large runs, sends only unticked rules-Review rows 4 at a time, and stops on cancel, a hidden sidebar or a PR change. | Requests already open when a run is cancelled are left to finish and their labels are kept, rather than aborted. | tests/e2e-decision-run.test.ts: 10 pass; full suite 276 pass with only the feature E2E red (commit 928a9d29f8) |
| 5 | Show the label | Rows show their highest label risk with one decimal; the existing tooltip notes carry the label, probability and risk; sorting is untouched. | — | tests/e2e-decision-display.test.ts: 2 pass; full suite green apart from the feature E2E, now failing only on the rejected-key step (commit 9a749ba427). The full run at that commit also had one stale assertion in the R2 tests, which did not allow for the new risk text; fixed in 49b483fc79 |
| 6 | Failures | One retry after a timeout, 429 or 5xx with the server's delay; a rejected key or four identical first failures stop the run; one message at most; provider responses are never shown or logged. | A retry delay is also read from Google's retryDelay field in the error body, not only the Retry-After header. A retry already waiting finishes its wait (at most 30 s) after a cancel. | tests/e2e-decision-failures.test.ts: 7 pass; full suite 286 pass, the feature E2E now green (commit) (commit 3264d34eaa) |
| 7 | AI command scope | The setting is machine-scoped and read from the user-level value, so a repository's settings cannot choose a command. README and changelog describe the decision-model feature and the move. | — | tests/e2e-ai-command-scope.test.ts: 3 pass, red before the change for the workspace value and the scope; full suite 289 pass (commit e0b819acd2); `bun run test:host` on real VS Code 1.82.0 passes with a new check that workspace settings are ignored (commit d34496c667) |

## Deviation records

## Code digest

### Summary
### Flow
### Gotchas
### Key files
