import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  DECISION_HOST,
  fakeDecisionModel,
  jevAnswer,
  startDecisionView,
  walkthroughRows,
  type DecisionViewOptions,
} from './helpers/decisionModel';
import { mockGitHubWithPr42, setupE2eHooks, tick } from './helpers/e2eHarness';
import { commitPr } from './helpers/prRepo';

const SHOP = 'packages/app/src/shop.ts';
const AUTH = 'packages/app/src/auth.ts';
const LOCK = 'packages/app/package-lock.json';

/** `count` functions f0, f1, … that each return `value`. */
const functions = (count: number, value: number) =>
  Array.from({ length: count }, (_, i) => `export function f${i}() {\n  return ${value};\n}\n`).join('\n');

describe('decision-model labelling run', () => {
  const { createTrackedTempRepo } = setupE2eHooks();

  async function start(
    files: Record<string, [base: string, head: string]>,
    options: DecisionViewOptions = {}
  ) {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    const side = (i: 0 | 1) => Object.fromEntries(Object.entries(files).map(([file, texts]) => [file, texts[i]]));
    const { headSha, prFiles } = commitPr(repoRoot, side(0), side(1));
    const head = { sha: headSha };
    mockGitHubWithPr42(headSha, { prFiles, head });
    const model = { tier: 'review', release: undefined as (() => void) | undefined, gate: undefined as Promise<void> | undefined };
    const calls = fakeDecisionModel(async (call) => {
      // The answer is chosen when the request arrives; the gate only delays it.
      const answer = jevAnswer(model.tier, 0.95, 1);
      await model.gate;
      return answer;
    });
    const hold = () => {
      model.gate = new Promise<void>((resolve) => (model.release = resolve));
    };
    const view = await startDecisionView(subWorkspace, options);
    const symbols = () => calls.map((call) => call.body.state.match(/Changed: (.*)/)[1] as string).sort();
    const labelsFile = path.join(repoRoot, '.git', 'pr-reviewer', 'pr-42-decisions.json');
    const saved = () =>
      Object.fromEntries(
        (existsSync(labelsFile) ? JSON.parse(readFileSync(labelsFile, 'utf8')).rows : []).map((row: any) => [
          row.name,
          row.tier,
        ])
      );
    const until = async (count: number) => {
      for (let i = 0; i < 500 && calls.length < count; i++) await tick(5);
      await tick(20);
    };
    return { ...view, repoRoot, head, calls, model, hold, symbols, saved, until, labelsFile };
  }

  const shop = (count: number): Record<string, [string, string]> => ({
    [SHOP]: [functions(count, 1), functions(count, 2)],
  });

  test('offers the button while a PR is loaded and opens the walkthrough on click', async () => {
    const view = await start(shop(1));
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, '..', 'package.json'), 'utf8'));
    expect(manifest.contributes.menus['view/title']).toContainEqual(
      expect.objectContaining({ command: 'prReview.labelRows', when: 'view == prReview.reviewTree && prReview.hasPr' })
    );
    expect(view.state.contexts.get('prReview.hasPr')).toBe(true);
    expect(await walkthroughRows(view.tree)).toHaveLength(0);

    await view.label();
    await tick(50);
    expect((await walkthroughRows(view.tree)).map((row) => row.unit.shortLabel)).toEqual(['f0()']);
  });

  test('sends only unticked rows the fixed rules leave as Review, and keeps ticked labels', async () => {
    const auth = (id: number) => `import a from 'a';\nexport function login() {\n  return ${id};\n}\n`;
    const view = await start({
      ...shop(3),
      [AUTH]: [auth(1), auth(2)],
      [LOCK]: ['{ "v": 1 }\n', '{ "v": 2 }\n'],
    });
    view.model.tier = 'skip';
    await view.label();
    expect(view.symbols()).toEqual(['f0()', 'f1()', 'f2()']);
    for (const call of view.calls) expect(call.body.state).not.toContain('login');

    await view.run('prReview.toggleUnitReviewed', `sym:${SHOP}:f0()`);
    view.calls.length = 0;
    view.model.tier = 'must';
    await view.label();
    expect(view.symbols()).toEqual(['f1()', 'f2()']);
    expect(view.saved()).toEqual({ 'f0()': 'skip', 'f1()': 'must', 'f2()': 'must' });
  });

  test('says there is nothing to label when no row is eligible', async () => {
    const view = await start({ [LOCK]: ['{ "v": 1 }\n', '{ "v": 2 }\n'] });
    await view.label();
    expect(view.calls).toHaveLength(0);
    expect(view.state.infoMessages.at(-1)).toContain('nothing to label');
  });

  test('asks before sending more than 200 rows', async () => {
    const view = await start(shop(201));
    await view.label();
    expect(view.calls).toHaveLength(0);
    expect(view.state.warningMessages.at(-1)).toContain('201');

    view.state.nextWarningButton = 'Label';
    await view.label();
    expect(view.calls).toHaveLength(201);
  });

  test('keeps at most 4 requests open and starts no second run', async () => {
    const view = await start(shop(6));
    view.hold();
    const run = view.label();
    await view.until(4);
    expect(view.calls).toHaveLength(4);
    await view.label();
    expect(view.state.infoMessages.at(-1)).toContain('already');
    view.model.release!();
    await run;
    expect(view.calls).toHaveLength(6);
  });

  test.each([
    ['the user cancels', (view: any) => view.state.cancelProgress()],
    ['the sidebar is hidden', (view: any) => view.state.createdTreeViews.get('prReview.reviewTree').setVisible(false)],
  ])('sends no more rows once %s, keeping what arrived and the old labels of the rest', async (_name, stop) => {
    const view = await start(shop(6), { mock: { withProgress: true } });
    await view.label();
    view.calls.length = 0;
    view.model.tier = 'must';
    view.hold();
    const run = view.label();
    await view.until(4);
    stop(view);
    view.model.release!();
    await run;
    expect(view.calls).toHaveLength(4);
    expect(Object.values(view.saved()).sort()).toEqual(['must', 'must', 'must', 'must', 'review', 'review']);
  });

  test('discards the results when the head changes during the run', async () => {
    const view = await start(shop(6));
    view.hold();
    const run = view.label();
    await view.until(4);
    view.head.sha = 'e'.repeat(40);
    await view.run('prReview.refreshTree');
    view.model.release!();
    await run;
    expect(view.calls).toHaveLength(4);
    expect(existsSync(view.labelsFile)).toBe(false);
  });

  test('discards the results when the branch changes during the run', async () => {
    const view = await start(shop(6));
    view.hold();
    const run = view.label();
    await view.until(4);
    execFileSync('git', ['checkout', '-q', 'main'], { cwd: view.repoRoot });
    await view.run('prReview.refreshTree');
    view.model.release!();
    await run;
    expect(existsSync(view.labelsFile)).toBe(false);
  });

  test('asks for a refresh when the PR has newer commits, sending nothing', async () => {
    const view = await start(shop(1));
    view.head.sha = 'e'.repeat(40);
    await view.label();
    expect(view.calls).toHaveLength(0);
    expect(view.state.warningMessages.at(-1)).toContain('Refresh');
  });

  test('uses a changed URL and model on the next click', async () => {
    const view = await start(shop(1));
    view.state.settings.global['prReview.decision.jev.url'] = `${DECISION_HOST}/team`;
    view.state.settings.global['prReview.decision.jev.model'] = 'jev-next';
    await view.label();
    expect(view.calls.map((call) => [call.url, call.body.model])).toEqual([
      [`${DECISION_HOST}/team/v1/systemone`, 'jev-next'],
    ]);
  });
});
