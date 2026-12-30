import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fakeDecisionModel, jevAnswer, startDecisionView, walkthroughRows } from './helpers/decisionModel';
import { mockGitHubWithPr42, setupE2eHooks, tick } from './helpers/e2eHarness';
import { commitPr } from './helpers/prRepo';

const FILE = 'packages/app/src/shop.ts';
const shop = (value: number) =>
  `export function one() {\n  return ${value};\n}\nexport function two() {\n  const a = ${value};\n  keep();\n  return ${value};\n}\nexport function three() {\n  return ${value};\n}\n`;

describe('decision-model labels on rows', () => {
  const { createTrackedTempRepo } = setupE2eHooks();

  async function start() {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    const { headSha, prFiles } = commitPr(repoRoot, { [FILE]: shop(1) }, { [FILE]: shop(2) });
    mockGitHubWithPr42(headSha, { prFiles });
    const risks: Record<string, number> = { 'one()': 2.7, 'two()': 2 };
    fakeDecisionModel((call) => {
      const symbol = call.body.state.match(/Changed: (.*)/)[1] as string;
      const risk = risks[symbol];
      // three() gets no readable answer, so it stays without a label.
      return risk === undefined ? new Response('{}') : jevAnswer('review', 0.72, risk);
    });
    const view = await startDecisionView(subWorkspace);
    await view.run('prReview.toggleViewMode');
    await tick(50);
    const rows = async () => Object.fromEntries((await walkthroughRows(view.tree)).map((row) => [row.label, row]));
    const order = async () => (await walkthroughRows(view.tree)).map((row) => row.label);
    return { ...view, repoRoot, headSha, rows, order };
  }

  test('shows the risk on the row and the label in its tooltip, without reordering', async () => {
    const view = await start();
    const before = await view.order();
    await view.label();
    await tick(50);

    const rows = await view.rows();
    expect(rows['one()'].description).toContain('risk 2.7/4');
    expect(rows['one()'].tooltip.value).toContain('Decisions API: review (0.72), risk 2.7/4');
    expect(rows['two()'].description).toContain('risk 2.0/4');
    expect(rows['three()'].description).not.toContain('risk');
    expect(rows['three()'].tooltip.value).not.toContain('Decisions API');
    expect(await view.order()).toEqual(before);
  });

  test('shows the highest risk of a row that carries several labels', async () => {
    const view = await start();
    const label = (line: number, risk: number) => ({
      filePath: FILE,
      name: 'two()',
      changedRanges: [{ startLine: line, endLine: line }],
      tier: 'review',
      probability: 0.8,
      risk,
    });
    const dir = path.join(view.repoRoot, '.git', 'pr-reviewer');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'pr-42-decisions.json'),
      JSON.stringify({ headSha: view.headSha, rows: [label(5, 1), label(7, 3.4)] })
    );
    await view.run('prReview.refreshTree');
    await tick(50);
    expect((await view.rows())['two()'].description).toContain('risk 3.4/4');
  });
});
