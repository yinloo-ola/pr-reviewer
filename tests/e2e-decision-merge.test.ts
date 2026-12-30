import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fakeDecisionModel, jevAnswer, startDecisionView, walkthroughRows } from './helpers/decisionModel';
import { mockGitHubWithPr42, setupE2eHooks, tick } from './helpers/e2eHarness';
import { commitPr } from './helpers/prRepo';

const FILE = 'packages/app/src/shop.ts';

// Top-level statements above and below a function, so their row's changed lines are split around it.
const shop = (limit: number, note: string, name: string) =>
  [
    `register(${limit});`,
    'export function hello() {',
    `  // ${note}`,
    '  return 1;',
    '}',
    `register(${limit + 1});`,
    'export function rate() {',
    `  return ${limit};`,
    '}',
    'export function title() {',
    `  return '${name}';`,
    '}',
    '',
  ].join('\n');

describe('decision-model labels in the walkthrough', () => {
  const { createTrackedTempRepo } = setupE2eHooks();

  type Answers = Record<string, [tier: string, probability: number]>;

  async function labelled(answers: Answers, guide?: Array<Record<string, unknown>>) {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    const { headSha, prFiles } = commitPr(repoRoot, { [FILE]: shop(1, 'old', 'a') }, { [FILE]: shop(5, 'new', 'b') });
    const head = { sha: headSha };
    mockGitHubWithPr42(headSha, { prFiles, head });
    const calls = fakeDecisionModel((call) => {
      const symbol = call.body.state.match(/Changed: (.*)/)[1] as string;
      const [tier, probability] = answers[symbol] ?? ['review', 0.6];
      return jevAnswer(tier, probability, 1);
    });
    const dir = path.join(repoRoot, '.git', 'pr-reviewer');
    const guideFile = path.join(dir, 'pr-42-guide.json');
    const writeGuide = (units: Array<Record<string, unknown>>) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(guideFile, JSON.stringify({ schemaVersion: 1, headSha: head.sha, units }));
    };
    if (guide) writeGuide(guide);
    const view = await startDecisionView(subWorkspace);
    // A guide already makes the walkthrough the default view.
    if (!guide) await view.run('prReview.toggleViewMode');
    await view.label();
    await tick(50);
    const labelsFile = path.join(dir, 'pr-42-decisions.json');
    return { ...view, repoRoot, subWorkspace, head, calls, guideFile, writeGuide, labelsFile };
  }

  const tiers = async (tree: any) =>
    Object.fromEntries((await walkthroughRows(tree)).map((row) => [row.unit.shortLabel, row.unit.tier]));

  test('moves rows by the label, skipping only when the model is sure enough', async () => {
    // An answer that is no label leaves hello() unlabelled.
    const view = await labelled({
      'rate()': ['must', 0.7],
      'title()': ['skip', 0.9],
      'Other lines': ['skip', 0.89],
      'hello()': ['unsure', 0.5],
    });
    expect(await tiers(view.tree)).toEqual({
      'rate()': 'must',
      'title()': 'skip',
      'Other lines': 'review',
      'hello()': 'review',
    });

    const saved = JSON.parse(readFileSync(view.labelsFile, 'utf8'));
    expect(saved.headSha).toBe(view.head.sha);
    expect(saved.rows).toContainEqual({
      filePath: FILE,
      name: 'rate()',
      changedRanges: [{ startLine: 8, endLine: 8 }],
      tier: 'must',
      probability: 0.7,
      risk: 1,
    });
    expect(readFileSync(view.labelsFile, 'utf8')).not.toContain('register');
  });

  test('labels only the changed lines of its row and adds no row', async () => {
    const view = await labelled({ 'Other lines': ['must', 0.9], 'hello()': ['unsure', 0.5] });
    const rows = await walkthroughRows(view.tree);
    expect(rows.map((row) => row.unit.shortLabel).sort()).toEqual(['Other lines', 'hello()', 'rate()', 'title()']);
    expect(await tiers(view.tree)).toMatchObject({ 'Other lines': 'must', 'hello()': 'review' });
    for (const row of rows) expect(row.unit.isStale).toBeUndefined();
  });

  test('marks no labelled row outdated because an old guide is around', async () => {
    const view = await labelled({ 'rate()': ['must', 0.7] });
    mkdirSync(path.dirname(view.guideFile), { recursive: true });
    const old = { filePath: FILE, symbol: 'title()', startLine: 11, endLine: 11, tier: 'must', reason: 'old' };
    writeFileSync(view.guideFile, JSON.stringify({ schemaVersion: 1, headSha: 'a'.repeat(40), units: [old] }));
    await view.run('prReview.refreshTree');
    await tick(50);
    const stale = Object.fromEntries(
      (await walkthroughRows(view.tree)).map((row) => [row.unit.shortLabel, Boolean(row.unit.isStale)])
    );
    expect(stale).toMatchObject({ 'title()': true, 'rate()': false });
  });

  test('takes the more serious of the AI guide and the model, and leaves the guide file alone', async () => {
    const note = (symbol: string, startLine: number, tier: string) => ({
      filePath: FILE,
      symbol,
      startLine,
      endLine: startLine,
      tier,
      confidence: 0.95,
      reason: `guide says ${tier}`,
    });
    const units = [note('rate()', 8, 'must'), note('title()', 11, 'skip')];
    const view = await labelled({ 'rate()': ['skip', 0.99], 'title()': ['must', 0.8] }, units);
    expect(await tiers(view.tree)).toMatchObject({ 'rate()': 'must', 'title()': 'must' });
    expect(readFileSync(view.guideFile, 'utf8')).toBe(
      JSON.stringify({ schemaVersion: 1, headSha: view.head.sha, units })
    );

    // A rewritten guide replaces its own notes; the labels stay.
    view.writeGuide([]);
    await view.run('prReview.refreshTree');
    await tick(50);
    expect(await tiers(view.tree)).toMatchObject({ 'rate()': 'skip', 'title()': 'must' });
  });

  test('shows saved labels after a reload with default settings and no request', async () => {
    const view = await labelled({ 'rate()': ['must', 0.7] });
    expect(existsSync(view.guideFile)).toBe(false);
    const sent = view.calls.length;
    const reloaded = await startDecisionView(view.subWorkspace);
    await tick(50);
    expect(await tiers(reloaded.tree)).toMatchObject({ 'rate()': 'must' });
    expect(view.calls).toHaveLength(sent);
  });

  test('applies no label once the head moves', async () => {
    const view = await labelled({ 'rate()': ['must', 0.7] });
    view.head.sha = 'e'.repeat(40);
    await view.run('prReview.refreshTree');
    await tick(50);
    for (const row of await walkthroughRows(view.tree)) {
      expect(String(row.tooltip.value)).not.toContain('Decisions API');
    }
  });
});
