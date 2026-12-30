import * as vscode from 'vscode';
import { replaceLabels, type SavedLabel } from '../core/decisionLabels';
import { hostOfBaseUrl, isRefusal, retryDelayMs, type Decision, type RowInput } from '../core/decisionProviders';
import { MAX_ROW_CHARS, rowInputOf } from '../core/decisionRows';
import { errorMessage } from '../core/errors';
import { prReviewKey } from '../core/reviewStore';
import type { PrContext, WalkthroughUnit } from '../core/types';
import type { DecisionConfig, DecisionSetup } from './decisionSetup';
import type { PrLoader } from './prLoader';
import type { ReviewSession } from './reviewSession';
import { forEachLimited, type WalkthroughController } from './walkthroughController';
import { computeUnitProgress } from './walkthroughEditorUi';

const REQUEST_TIMEOUT_MS = 30_000;
const CONCURRENT_REQUESTS = 4;
/** More rows than this are confirmed before anything is sent. */
const CONFIRM_ABOVE_ROWS = 200;
/** This many first requests failing the same way stop the run. */
const SAME_FAILURES_TO_STOP = 4;

interface RowToSend {
  unit: WalkthroughUnit;
  input: RowInput;
}

/** An HTTP status, or what went wrong where there was none to go by. */
type Failure = number | 'no answer' | 'unreadable';

/** What a request for one row came to; a refusal by the model sets no field. */
interface Answer {
  decision?: Decision;
  failure?: Failure;
  keyRejected?: boolean;
  /** Set when the failure is worth one more try. */
  retryInMs?: number;
}

interface RunOutcome {
  sent: WalkthroughUnit[];
  added: SavedLabel[];
  failed: number;
  keyRejected: boolean;
  /** How the first requests all failed. */
  stoppedBy?: Failure;
}

/** The clicks of the labelling button, one run at a time. */
export class DecisionRun {
  private running = false;
  private cancelled = false;

  constructor(
    private readonly session: ReviewSession,
    private readonly loader: PrLoader,
    private readonly walkthrough: WalkthroughController,
    private readonly setup: DecisionSetup
  ) {}

  /** No further row is sent; what has already been answered is kept. */
  cancel(): void {
    this.cancelled = true;
  }

  async label(): Promise<void> {
    if (this.running) {
      vscode.window.showInformationMessage('PR Review: labelling is already running.');
      return;
    }
    this.running = true;
    this.cancelled = false;
    try {
      await this.run();
    } catch (error) {
      vscode.window.showErrorMessage(`PR Review: labelling failed (${errorMessage(error)}).`);
    } finally {
      this.running = false;
    }
  }

  private async run(): Promise<void> {
    await this.loader.ensureDetected({ allowInteractiveAuth: true });
    const pr = this.session.pr;
    if (!pr) {
      vscode.window.showInformationMessage('No open pull request is loaded for the current branch.');
      return;
    }
    const prChanged = this.watchPr(pr);
    const config = await this.setup.ensure();
    if (!config || prChanged()) return;
    const found = await this.rowsToSend(pr, prChanged);
    if (!found || prChanged() || this.cancelled) return;
    const { rows, unsendable } = found;
    if (rows.length === 0) {
      if (unsendable > 0) warnUnlabelled(unsendable);
      else {
        vscode.window.showInformationMessage(
          'PR Review: nothing to label. The fixed rules leave no unticked row as Review.'
        );
      }
      return;
    }
    if (rows.length > CONFIRM_ABOVE_ROWS) {
      // Modal: a notification left unanswered would keep this run open for good.
      const choice = await vscode.window.showWarningMessage(
        `PR Review: send ${rows.length} rows to ${config.provider.label}?`,
        { modal: true },
        'Label'
      );
      if (choice !== 'Label' || prChanged() || this.cancelled) return;
    }

    const outcome = await this.sendAll(config, rows, prChanged);
    // A checkout may not have been noticed yet.
    await this.session.repo.syncCheckedOutBranch();
    if (prChanged() || outcome.sent.length === 0) return;
    const old = await this.walkthrough.savedLabels(pr);
    if (prChanged()) return;
    await this.walkthrough.saveLabels(pr, replaceLabels(old, outcome.sent, outcome.added));
    this.report(config, outcome, unsendable);
  }

  /** One message at most. */
  private report(config: DecisionConfig, outcome: RunOutcome, unsendable: number): void {
    const { label } = config.provider;
    if (outcome.keyRejected) {
      // Not awaited: an unanswered notification must not keep the run open.
      void vscode.window
        .showWarningMessage(`PR Review: ${label} rejected the API key.`, 'Enter new key')
        .then(async (choice) => {
          const host = hostOfBaseUrl(config.url);
          if (choice === 'Enter new key' && host) await this.setup.askKey(config.provider, host);
        });
    } else if (outcome.stoppedBy !== undefined) {
      vscode.window.showWarningMessage(`PR Review: labelling stopped. ${describeStop(label, outcome.stoppedBy)}`);
    } else if (outcome.failed + unsendable > 0) {
      warnUnlabelled(outcome.failed + unsendable);
    }
  }

  private watchPr(pr: PrContext): () => boolean {
    const key = prReviewKey(pr);
    const branch = this.session.repo.branchKey();
    return () => {
      const now = this.session.pr;
      return !now || prReviewKey(now) !== key || now.headSha !== pr.headSha || this.session.repo.branchKey() !== branch;
    };
  }

  /**
   * The rows to send, and how many eligible ones cannot be: no diff from GitHub, or too long a one.
   * Nothing when the run cannot go on.
   */
  private async rowsToSend(
    pr: PrContext,
    prChanged: () => boolean
  ): Promise<{ rows: RowToSend[]; unsendable: number } | undefined> {
    const now = await this.session.github.getPrChanges(pr.owner, pr.repo, pr.pullNumber);
    if (prChanged()) return undefined;
    if (now.headSha !== pr.headSha) {
      vscode.window.showWarningMessage(`PR Review: PR #${pr.pullNumber} has newer commits. Refresh, then label again.`);
      return undefined;
    }
    // Eligible by the fixed rules alone: earlier labels and the AI guide do not count.
    const eligible = (unit: WalkthroughUnit) =>
      unit.tier === 'review' &&
      unit.changedRanges.length > 0 &&
      !computeUnitProgress(this.session, unit).isReviewed;
    const rows = await this.walkthrough.headRows(pr, eligible, () => prChanged() || this.cancelled);
    const wanted = rows.units.filter(eligible);
    const sendable = wanted.flatMap((unit) => {
      const input = rowInputOf(unit, {
        title: pr.title,
        description: now.description,
        patch: now.patches.get(unit.filePath) ?? '',
        text: rows.textByFile.get(unit.filePath),
        functionSpans: rows.functionSpans.get(unit.filePath) ?? [],
      });
      if (!input || rows.unread.has(unit.filePath) || input.diff.length > MAX_ROW_CHARS) return [];
      return [{ unit, input: { ...input, ...(rows.callsNothing.has(unit.id) ? { callsNothing: true } : {}) } }];
    });
    return { rows: sendable, unsendable: wanted.length - sendable.length };
  }

  private async sendAll(
    config: DecisionConfig,
    rows: readonly RowToSend[],
    prChanged: () => boolean
  ): Promise<RunOutcome> {
    const outcome: RunOutcome = { sent: [], added: [], failed: 0, keyRejected: false };
    const firstFailures: Array<Failure | undefined> = [];
    const stopped = () => this.cancelled || outcome.keyRejected || outcome.stoppedBy !== undefined || prChanged();
    await withCancellableProgress(
      `PR Review: labelling ${rows.length} row(s) with ${config.provider.label}…`,
      () => this.cancel(),
      (report) =>
        forEachLimited(rows, CONCURRENT_REQUESTS, async ({ unit, input }) => {
          if (stopped()) return;
          outcome.sent.push(unit);
          const { decision, failure, keyRejected } = await ask(config, input, stopped);
          report(`${outcome.sent.length}/${rows.length}`);
          if (keyRejected) {
            outcome.keyRejected = true;
            return;
          }
          if (firstFailures.length < SAME_FAILURES_TO_STOP) {
            firstFailures.push(failure);
            const allAlike = firstFailures.every((other) => other === failure);
            if (firstFailures.length === SAME_FAILURES_TO_STOP && allAlike) outcome.stoppedBy = failure;
          }
          if (!decision) {
            outcome.failed++;
            return;
          }
          outcome.added.push({
            filePath: unit.filePath,
            name: unit.symbol,
            changedRanges: [...unit.changedRanges],
            ...decision,
          });
        })
    );
    return outcome;
  }
}

async function withCancellableProgress(
  title: string,
  onCancel: () => void,
  work: (report: (message: string) => void) => Promise<void>
): Promise<void> {
  if (typeof vscode.window.withProgress !== 'function') return work(() => {});
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title, cancellable: true },
    (progress, token) => {
      token.onCancellationRequested(onCancel);
      return work((message) => progress.report({ message }));
    }
  );
}

function describeStop(provider: string, failure: Failure): string {
  const first = `The first ${SAME_FAILURES_TO_STOP}`;
  if (failure === 'no answer') return `${first} requests to ${provider} got no answer.`;
  if (failure === 'unreadable') return `${first} answers from ${provider} could not be read.`;
  return `${first} requests to ${provider} failed with status ${failure}.`;
}

function warnUnlabelled(count: number): void {
  vscode.window.showWarningMessage(`PR Review: ${count} row(s) were not labelled.`);
}

/** One request, and one more after a timeout, 429 or 5xx. Never throws, and keeps no response text. */
async function ask(config: DecisionConfig, input: RowInput, stopped: () => boolean): Promise<Answer> {
  const first = await askOnce(config, input);
  if (first.retryInMs === undefined || stopped()) return first;
  await new Promise((resolve) => setTimeout(resolve, first.retryInMs));
  return stopped() ? first : askOnce(config, input);
}

async function askOnce(config: DecisionConfig, input: RowInput): Promise<Answer> {
  const { url, headers, body } = config.provider.request(config, input);
  try {
    // Plain fetch: the GitHub client would add the GitHub token. A redirect could resend code and key.
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
    });
    if (response.ok) {
      const answer = await response.json();
      const decision = config.provider.read(answer);
      if (decision) return { decision };
      return isRefusal(answer) ? {} : { failure: 'unreadable' };
    }
    const text = await response.text();
    const { status } = response;
    if (config.provider.keyRejected(status, text)) return { keyRejected: true };
    const worthRetrying = status === 429 || status >= 500;
    return {
      failure: status,
      ...(worthRetrying ? { retryInMs: retryDelayMs(response.headers.get('retry-after'), text) } : {}),
    };
  } catch (error) {
    const name = (error as Error | undefined)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') return { failure: 'no answer', retryInMs: 0 };
    // `response.json()` throws a SyntaxError on a body that is not JSON.
    return { failure: name === 'SyntaxError' ? 'unreadable' : 'no answer' };
  }
}
