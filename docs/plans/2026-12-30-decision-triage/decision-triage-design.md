# Design: decision-model triage

## At a glance

The walkthrough's fixed rules leave many rows as plain "Review". This adds a button that asks a decision model (OpenAI, Gemini or Jev) to label those rows Must Review, Review or Safe to Skip and to give each a 0–4 risk score. The labels are saved in their own file and go through the same merge as the existing AI guide.

**Key decisions**
- Built into the extension, with labels treated like AI guide notes, so the `must` protection, the 0.90 `skip` threshold, "more serious wins" and line-range matching are reused (rejected: labels stored per row — rows are rebuilt while function lookups finish and some row ids move with line numbers; a script behind `prReview.aiCommand` — no provider picker or key prompt, and it replaces the AI guide file).
- Three providers, each with only its own request builder and response reader; everything else is shared, to keep it maintainable.
- Risk is shown on each row and does not reorder rows (rejected: sorting each group by risk — a low-risk caller would sit above higher-risk rows because of a row nested inside it).
- Keys are typed in once, kept in secret storage and tied to the server they were entered for (rejected: environment variable fallback — it can send one server's key to another).

| R# | Requirement in one line | Risk |
|---|---|---|
| R1 | Choose a provider, URL, model and key, and change them later | ⚠ production-risk |
| R2 | Build each row's request and read each provider's answer | ⚠ production-risk |
| R3 | Merge labels into the walkthrough and keep them across reloads | ⚠ production-risk |
| R4 | On click, label the eligible rows, one run at a time | ⚠ production-risk |
| R5 | Each labelled row shows its label, probability and risk | |
| R6 | Failures leave rows unlabelled and are reported once | ⚠ production-risk |
| R7 | A repository's settings cannot choose the AI command | ⚠ production-risk |

## Requirements

### R1: Provider setup
This requirement registers the labelling command and the change command; what a run does after setup comes in R4. The first run of the labelling command asks for a provider (OpenAI, Gemini or Jev), a base URL, a model and an API key. URL and model start filled with the official values and are saved per provider. A key is tied to the host of the URL it was entered for. A command changes any of them later.

| Provider | Official base URL | Default model |
|---|---|---|
| OpenAI | `https://api.openai.com` | `gpt-6-luna` |
| Gemini | `https://generativelanguage.googleapis.com` | `gemini-decision-2` |
| Jev | `https://api.typesafe.ai` | `jev-latest` |

**Acceptance criteria**
- Given nothing is configured, When the user runs the labelling command, Then they are asked for provider, URL (prefilled), model (prefilled) and key, and the answers are saved.
- Given a provider is configured, When the user runs the labelling command again, Then nothing is asked.
- Given settings exist but no key is stored, When the command runs, Then only the key is asked for.
- Given a configured provider, When the user runs the change command and enters a new URL, model or key, Then the saved value is the new one.
- Given two providers were configured, When the user switches between them, Then each keeps its own saved URL, model and key.
- Given a key was entered for one host, When the URL's host changes, Then the key is asked for again and the old key is not offered for the new host.
- Given the user cancels any prompt, Then nothing already saved changes.
- Given a URL starting `http://` whose host is not `localhost` or a loopback address, When it is entered or found in settings, Then it is refused with a message and not used.
- Given the manifest, Then every provider, URL and model setting is machine-scoped, and only the user-level value is read, so a workspace `.vscode/settings.json` changes nothing even on a host that ignores scope.
- Given an entered key, Then it is in secret storage (or only in memory when the host has none) and in no setting and no `workspaceState` value.

### Checkpoints: none
### Review: skip

### Production-risk notes
- Credentials and an external API. A repository must not be able to redirect the key or the code.

### R2: Row requests and provider answers
One request describes one row. It carries the PR title, the PR description (hidden HTML comments removed, then the first 2,000 characters), the file path, the function name, the row's diff, and:
- for a function, method or test block, its whole text at the PR head, left out when longer than 40,000 characters;
- for any other row, or a file too large to read as text, no extra text;
- a line saying the function calls no other changed function, only for a function or method outside test files whose own call lookup completed and found none.

A row's diff is its added lines, the lines removed from it, and context clipped to it. For a function row that means the hunk lines inside that function, so a removal-only hunk inside it is included. For any other row it means the lines of the hunks holding its changed lines, leaving out lines that belong to a function. A change that has no row today gets no request.

Everything a request says about code comes from the PR head commit:
- Text is read through local git, or from GitHub when the commit is not fetched, never from disk.
- Editor language-server results are used for a file only when its open text equals the head text; otherwise functions and their names are found in the head text by pattern.
- The "calls no other changed function" line is sent only when every changed file matches the head.

A run builds its own rows this way. The rows on screen do not change, and labels attach to them by line range.

**Acceptance criteria**
- Given a changed function, Then its request holds the PR title, description, path, name, whole head text and diff.
- Given a function with an added line and a separate removal-only hunk, Then its diff holds both, and no code of a neighbouring function.
- Given a changed function over 40,000 characters, or a change outside any function, Then the request holds the diff without the whole text.
- Given a description with an HTML comment, Then the request does not contain the comment.
- Given uncommitted local edits, including a renamed changed function, Then no request or saved label holds the edited text or the new name, and the rows on screen do not change.
- Given a head commit that is not fetched, Then code is read from GitHub, and line numbers match the PR head.
- Given any changed file that differs from the head, Then no request says a function calls no other changed function.
- Given a function whose completed call lookup found no other changed function, Then its request says so; Given the lookup is incomplete, by failure or partial answer, or the row is a test or not a function, Then no request claims it.
- Given each of the three providers, When a row's request is built and its answer read, Then both match the Decision API contract below.
- Given a base URL with a path prefix, Then the provider's path is added after the prefix.

### Checkpoints: none
### Review: skip

### Production-risk notes
- Source code and the PR description leave the machine for a third party.
- The PR author's title, description and code are model input and can sway labels; rows the fixed rules mark Must Review are never sent and cannot be lowered.

### R3: Merge and keep labels
A label applies to the exact changed line ranges of its row, never to the span between them. It only annotates rows that already exist. Saved labels for the current head count like an AI guide: they are enough to build the walkthrough and to make it the default view.

**Acceptance criteria**
- Given the model answers `must`, Then the row moves to Must Review.
- Given the model answers `skip` with probability 0.90 or more, Then the row moves to Safe to Skip; Given less than 0.90, Then it stays in Review.
- Given a labelled row whose changed lines are split around an unlabelled function, Then that function's tier does not change.
- Given an AI guide rates the same lines higher than the model does, Then the higher tier applies; and the reverse.
- Given labels exist, When the AI guide file is rewritten, Then the labels still apply; and labelling never changes the guide file.
- Given saved labels for the current head, no AI guide file and default settings, When the window reloads, Then the walkthrough view shows the labels without any request.
- Given labels were saved, When the PR head changes, Then none of them apply until new labels are saved for that head.
- Given saved labels, Then no row is added for them and no row reads as having an outdated guide because of them.

### Checkpoints: none
### Review: skip

### Production-risk notes
- The walkthrough is rebuilt while function lookups finish; labels must survive each rebuild.

### R4: Click and run
A labelling button is shown whenever a PR is loaded, also in the command palette; clicking it from the Files view switches to the Walkthrough. A row is eligible when the fixed rules alone leave it as Review, it has changed lines and it is not ticked. Earlier labels and the AI guide do not affect eligibility. Nothing is sent without the click.

Requests go out 4 at a time, each with a 30-second timeout.

**Acceptance criteria**
- Given nothing is configured, When the user clicks, Then setup finishes before any request is made; Given they cancel it or the URL is refused, Then no request is made.
- Given the user changed the URL, model or key, When they click, Then requests use the new values, and no key entered for another host is sent.
- Given rows the rules mark Must Review, Review and Safe to Skip, When the user clicks, Then requests are made only for the Review rows, and none for ticked rows.
- Given a row an earlier run labelled `skip`, When the user clicks again, Then it is sent again.
- Given a PR with a sensitive-named file, When the user clicks, Then no request contains that file's non-import changes.
- Given some labelled rows were ticked, When the user clicks again, Then ticked rows keep their labels, and every sent row's old label is replaced by the new outcome.
- Given no eligible row, When the user clicks, Then a message says there is nothing to label and no request is made.
- Given more than 200 eligible rows, When the user clicks, Then they are asked to confirm the count before anything is sent.
- Given a run is in progress, When the user clicks again, Then no second run starts and a message says one is running.
- Given a run is in progress, When the user cancels it or the sidebar is hidden, Then no further rows are sent, labels already received are kept, and unsent rows keep their old labels.
- Given a run is in progress, When the PR, branch or head changes, Then its results are discarded.
- Given more than 4 eligible rows, Then no more than 4 requests are open at once.
- Given the PR has commits newer than the loaded head, When the user clicks, Then the user is asked to refresh and no request is made.

### Checkpoints: none
### Review: skip

### Production-risk notes
- Concurrent requests against a plan that can change, be cleared or belong to another PR before they return.

### R5: Show the label
A labelled row shows `risk <n>/4` on the row, and its note reads `Decisions API: <label> (<probability>), risk <n>/4`. Risk has one decimal. A row covering several labels shows the highest risk. Row order is unchanged.

**Acceptance criteria**
- Given a row answered `review` with probability 0.72 and risk 2.7, Then the row shows `risk 2.7/4` and its tooltip contains `Decisions API: review (0.72), risk 2.7/4`.
- Given a risk of exactly 2, Then the row shows `risk 2.0/4`.
- Given a row covering labels with risk 1.0 and 3.4, Then it shows `risk 3.4/4`.
- Given a row with no label, Then it shows no risk text.
- Given labels that change no row's tier, Then the order of rows, and of **Mark reviewed & next**, is the same as before labelling.

### Checkpoints: none
### Review: skip

### R6: Failures
A failed row is left without a label and does not block the rest of the run. A timeout, 429 or 5xx is retried once, after the server's retry delay when it gives one, up to 30 seconds. Each provider adapter says which of its errors means the key was rejected. Redirects are not followed.

**Acceptance criteria**
- Given a request fails with a timeout, a 429 or a 5xx once and then succeeds, Then the row is labelled and no warning appears.
- Given a 429 with a retry delay, Then the retry waits that long, up to 30 seconds.
- Given a row still fails after one retry, or the model refuses it, or its answer cannot be read, or GitHub gives no diff for its file, or its diff is over 40,000 characters, Then it stays without a label, other rows keep theirs, and exactly one warning states how many rows were not labelled.
- Given the first 4 finished requests all fail with the same status, Then the run stops and one message shows that status.
- Given the provider rejects the key, Then no further rows are sent, the only prompt offers to enter a new key, no count warning appears, labels already received are kept, and nothing resumes until the user clicks again.
- Given a provider answers with a redirect, Then it is not followed and the row fails.
- Given any outcome, Then no request to a provider carries the GitHub token, and no message or log contains an API key or a provider's response body.

### Checkpoints: none
### Review: skip

### Production-risk notes
- External API errors and rate limits. The existing GitHub client attaches the GitHub token to any URL it is given, so it must not be used for provider requests.
- A followed redirect can resend code, and a key in a custom header, to another host.

### R7: AI command scope
`prReview.aiCommand` can be set only in user or machine settings.

**Acceptance criteria**
- Given the manifest, Then `prReview.aiCommand` is machine-scoped, and only the user-level value is read.
- Given a workspace `.vscode/settings.json` that sets `prReview.aiCommand`, When the user runs AI Walkthrough, Then that command is not run.
- Given the command is set in user settings, When the user runs AI Walkthrough, Then it runs as before.

### Checkpoints: none
### Review: skip

### Production-risk notes
- Closes a way for a checked-out branch to run a shell command. Anyone who set the command in a repository's settings must move it to user settings; the changelog says so.

## Production-risk areas

- **Credentials:** provider keys (R1, R6).
- **External APIs:** three providers, plus re-reading diffs and the description from GitHub (R2, R4, R6).
- **Data leaving the machine:** source code, PR title and description (R2).
- **Concurrency:** bounded parallel requests, and a plan that may be rebuilt or cleared during a run (R3, R4).
- **Command execution:** `prReview.aiCommand` scope (R7).

## Setup

- No new dependencies, migrations or seed data.
- Verify with one real labelling run on a large PR against the Jev gateway the user enters (model `jev`, `Bearer` key, TypeSafe request format). The user supplies the key at the prompt; it is never put in the repository.
- OpenAI and Gemini get a real run only if the user supplies keys; otherwise the changelog and readme say they are untested against the real service.

## Decision API contract

Each request asks two questions about one row: `tier` (pick one of `must`, `review`, `skip`) and `risk` (a five-level score, 0–4).

Label instructions given to the model:
- `must`: could break production, or touches security, money, stored data, concurrency or a public interface.
- `review`: any other change a person should check.
- `skip`: no behavior change, or a straightforward, intended change that is simple enough not to need review, especially in a lowest-level function (one that calls no other changed function). A change that fits `must` is never `skip`.

Risk levels: 0 no behavior change; 1 small and local; 2 changes behavior in one place; 3 affects callers or error handling; 4 could lose or leak data or money, or cause an outage.

| Provider | Path | Auth header | Content field | Questions | Answers |
|---|---|---|---|---|---|
| OpenAI | `POST /v1/decisions` | `Authorization: Bearer` | `input` | array of `{type, name, instructions, choices \| levels}` | array, in question order; `probabilities` is a list of `{value, probability}` |
| Gemini | `POST /v1beta/decisions` | `x-goog-api-key` | `input` | map by name of `{type, instructions, criteria}` | map by name; `probabilities` is a map |
| Jev | `POST /v1/systemone` | `Authorization: Bearer` | `state` | map by name of `{type, instructions, criteria}` | map by name; `probabilities` is a map |

In all three, a choice answer has `choice`, a score answer has `score` (the probability-weighted level, may be fractional), and the label's probability is the one listed for the chosen value. In Gemini's and Jev's format, a choice question's `criteria` is a map from value to description; Jev's score `criteria` is an ordered array of level descriptions. Before building each adapter, re-read its reference, including which errors mean a rejected key; the exact shape of Gemini's score levels is not yet confirmed.

References: [OpenAI](https://developers.openai.com/api/docs/guides/decisions), [Gemini](https://aistudio.google.com/docs/decisions), [Jev](https://docs.typesafe.ai/api/system-one.md).

## Persistence contract

Labels are saved to `<git dir>/pr-reviewer/pr-<number>-decisions.json`, beside the AI guide file and never in it: the head SHA they were made for and, per labelled row, its file path, name, changed line ranges, tier, probability and risk. No code, diff or key is stored in it.

## Problem

The rules only settle the obvious rows (lockfiles, comment-only or import-only changes, sensitive files, removed assertions). Everything else is Review unless the user runs an AI agent over the whole PR.

## Approaches considered

- **A. Labels as guide notes (chosen).** Line-range entries survive rows being rebuilt and reuse the existing guardrails. Needs an optional risk value on those entries.
- **B. Labels stored per row.** Rejected: row ids are not all stable across rebuilds, and it duplicates the merge rules.
- **C. External script through `prReview.aiCommand`.** Rejected: no provider or key setup in the extension, and it overwrites the AI guide.
- **Sorting by risk.** Rejected after seeing the call-tree layout.

## Architecture and data flow

1. Click. Set up the provider if needed (R1).
2. Wait for the walkthrough rows to finish building.
3. Re-read the PR from GitHub for its current head, description and per-file patches; the extension keeps none of the patch text after loading. Stop if the head moved. Code text is read at that head only.
4. Build one request per eligible row and send a few at a time.
5. Save the outcomes and rebuild the walkthrough with them merged alongside the AI guide.

Components: provider adapters (pure request building and response reading); a controller for setup, the run, progress and warnings; the existing walkthrough merge, which gains the risk value.

The walkthrough must keep, for every function, whether its call lookup completed, including functions with no calls; today that answer is used for caching and then dropped.

Eligibility comes from the fixed rules, not from the tier on screen, which already includes guide and label claims.

Constraints from ADR 0003 and `docs/lessons.md`: the engine floor stays `^1.82.0`; optional host APIs are feature-checked; prompted credentials never go to `workspaceState`; guard against the PR or branch changing during the run.

## Testing

Provider adapters are checked against sample responses from each reference. The click-to-labelled-view flow runs against a faked GitHub and provider. The settings protection is checked on the manifest's scope, on reading the user-level value, and in a real editor host, because the test mock returns workspace values whatever the scope. One real run on a large PR against the user's gateway confirms the Jev format.

## Feature acceptance

- Given a loaded PR with a lockfile change, a sensitive-file change, a small wording change in a function that calls nothing else changed, and a change to how a total is calculated, When the user clicks the labelling button, enters Jev with their URL, model and key, and the model answers `skip` 0.97 risk 0.6 for the wording change and `must` 0.88 risk 3.4 for the calculation, Then only those two rows are sent, the wording row is in Safe to Skip, the calculation row is in Must Review, each shows its risk, the lockfile and sensitive rows are where the rules put them, and after a window reload the same view appears with no new request.
- Given that labelled PR, When the author pushes a commit and the user refreshes, Then no old label applies; When the user clicks again and the provider rejects the key, Then nothing new is labelled and the user is offered to enter a new key.

### Feature review: auto
