import * as vscode from 'vscode';
import { replaceLabels, type SavedLabel } from '../core/decisionLabels';
import type { Decision, RowInput } from '../core/decisionProviders';
import { rowInputOf } from '../core/decisionRows';
import type { PrContext, WalkthroughUnit } from '../core/types';
import type { DecisionConfig, DecisionSetup } from './decisionSetup';
import type { PrLoader } from './prLoader';
import type { ReviewSession } from './reviewSession';
import type { WalkthroughController } from './walkthroughController';

const REQUEST_TIMEOUT_MS = 30_000;

/** A row is sent when the fixed rules alone leave it as Review. */
const isEligible = (unit: WalkthroughUnit) => unit.tier === 'review' && unit.changedRanges.length > 0;

/** One click of the labelling button. */
export class DecisionRun {
  constructor(
    private readonly session: ReviewSession,
    private readonly loader: PrLoader,
    private readonly walkthrough: WalkthroughController,
    private readonly setup: DecisionSetup
  ) {}

  async label(): Promise<void> {
    await this.loader.ensureDetected({ allowInteractiveAuth: true });
    const pr = this.session.pr;
    if (!pr) {
      vscode.window.showInformationMessage('No open pull request is loaded for the current branch.');
      return;
    }
    const config = await this.setup.ensure();
    if (!config) return;
    const sent: WalkthroughUnit[] = [];
    const added: SavedLabel[] = [];
    for (const { unit, input } of await this.rowsToSend(pr)) {
      const decision = await ask(config, input);
      sent.push(unit);
      if (!decision) continue;
      added.push({ filePath: unit.filePath, name: unit.symbol, changedRanges: [...unit.changedRanges], ...decision });
    }
    if (sent.length === 0) return;
    await this.walkthrough.saveLabels(pr, replaceLabels(await this.walkthrough.savedLabels(pr), sent, added));
  }

  private async rowsToSend(pr: PrContext): Promise<Array<{ unit: WalkthroughUnit; input: RowInput }>> {
    const now = await this.session.github.getPrChanges(pr.owner, pr.repo, pr.pullNumber);
    const rows = await this.walkthrough.headRows(pr, isEligible, () => false);
    return rows.units.filter(isEligible).flatMap((unit) => {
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
