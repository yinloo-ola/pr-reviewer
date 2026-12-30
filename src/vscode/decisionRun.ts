import * as vscode from 'vscode';
import { replaceLabels, type SavedLabel } from '../core/decisionLabels';
import type { Decision, RowInput } from '../core/decisionProviders';
import { rowInputOf } from '../core/decisionRows';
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

interface RowToSend {
  unit: WalkthroughUnit;
  input: RowInput;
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
    const rows = await this.rowsToSend(pr, prChanged);
    if (!rows || prChanged() || this.cancelled) return;
    if (rows.length === 0) {
      vscode.window.showInformationMessage(
        'PR Review: nothing to label. The fixed rules leave no unticked row as Review.'
      );
      return;
    }
    if (rows.length > CONFIRM_ABOVE_ROWS) {
      const choice = await vscode.window.showWarningMessage(
        `PR Review: send ${rows.length} rows to ${config.provider.label}?`,
        'Label'
      );
      if (choice !== 'Label' || prChanged()) return;
    }

    const { sent, added } = await this.sendAll(config, rows, prChanged);
    if (prChanged() || sent.length === 0) return;
    const old = await this.walkthrough.savedLabels(pr);
    if (prChanged()) return;
    await this.walkthrough.saveLabels(pr, replaceLabels(old, sent, added));
  }

  private watchPr(pr: PrContext): () => boolean {
    const key = prReviewKey(pr);
    const branch = this.session.repo.branchKey();
    return () => {
      const now = this.session.pr;
      return !now || prReviewKey(now) !== key || now.headSha !== pr.headSha || this.session.repo.branchKey() !== branch;
    };
  }

  /** Nothing when the run cannot go on. */
  private async rowsToSend(pr: PrContext, prChanged: () => boolean): Promise<RowToSend[] | undefined> {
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
    return rows.units.filter(eligible).flatMap((unit) => {
      const input = rowInputOf(unit, {
        title: pr.title,
        description: now.description,
        patch: now.patches.get(unit.filePath) ?? '',
        text: rows.textByFile.get(unit.filePath),
        functionSpans: rows.functionSpans.get(unit.filePath) ?? [],
      });
      if (!input) return [];
      return [{ unit, input: { ...input, ...(rows.callsNothing.has(unit.id) ? { callsNothing: true } : {}) } }];
    });
  }

  private async sendAll(
    config: DecisionConfig,
    rows: readonly RowToSend[],
    prChanged: () => boolean
  ): Promise<{ sent: WalkthroughUnit[]; added: SavedLabel[] }> {
    const sent: WalkthroughUnit[] = [];
    const added: SavedLabel[] = [];
    await withCancellableProgress(
      `PR Review: labelling ${rows.length} row(s) with ${config.provider.label}…`,
      () => this.cancel(),
      (report) =>
        forEachLimited(rows, CONCURRENT_REQUESTS, async ({ unit, input }) => {
          if (this.cancelled || prChanged()) return;
          sent.push(unit);
          const decision = await ask(config, input).catch(() => undefined);
          report(`${sent.length}/${rows.length}`);
          if (!decision) return;
          added.push({
            filePath: unit.filePath,
            name: unit.symbol,
            changedRanges: [...unit.changedRanges],
            ...decision,
          });
        })
    );
    return { sent, added };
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

async function ask(config: DecisionConfig, input: RowInput): Promise<Decision | undefined> {
  const { url, headers, body } = config.provider.request(config, input);
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    redirect: 'manual',
    signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
  });
  return response.ok ? config.provider.read(await response.json()) : undefined;
}
