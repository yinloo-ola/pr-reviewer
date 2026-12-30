import { describe, expect, test } from 'bun:test';
import { DECISION_HOST, fakeDecisionModel, jevAnswer, walkthroughRows } from './helpers/decisionModel';
import { mockGitHubWithPr42, setupE2eHooks, tick, type MockGitHubOpts } from './helpers/e2eHarness';
import { stubLanguageServer } from './helpers/languageServer';
import { commitPr } from './helpers/prRepo';
import { createForkVscodeMock, loadBundledExtension } from './helpers/vscodeMock';

const LOCK = 'packages/app/package-lock.json';
const AUTH = 'packages/app/src/auth.ts';
const GREET = 'packages/app/src/greet.ts';
const TOTAL = 'packages/app/src/total.ts';

const greet = (words: string) => `export function greet() {\n  return '${words}';\n}\n`;
const total = (each: string) =>
  `export function total(prices: number[]) {\n  return prices.reduce((sum, price) => sum + ${each}, 0);\n}\n`;
const login = (id: number) => `export function login() {\n  return ${id};\n}\n`;
const lock = (version: number) => `{\n  "lockfileVersion": ${version}\n}\n`;

const BASE = { [LOCK]: lock(2), [AUTH]: login(1), [GREET]: greet('hello'), [TOTAL]: total('price') };
const HEAD = { [LOCK]: lock(3), [AUTH]: login(2), [GREET]: greet('hello there'), [TOTAL]: total('price * 1.1') };

describe('decision-model triage', () => {
  const { createTrackedTempRepo } = setupE2eHooks();

  test('labels the plain Review rows, keeps them over a reload, and drops them on a new head', async () => {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    let { headSha, prFiles } = commitPr(repoRoot, BASE, HEAD);
    const head = { sha: headSha };
    const github: MockGitHubOpts = { head, getPrFiles: () => prFiles };
    mockGitHubWithPr42(headSha, github);
    let rejectKey = false;
    const calls = fakeDecisionModel((call) => {
      if (rejectKey) return new Response('{}', { status: 401 });
      return call.body.state.includes(GREET) ? jevAnswer('skip', 0.97, 0.6) : jevAnswer('must', 0.88, 3.4);
    });

    const start = async (settings: Record<string, unknown> = {}) => {
      const mock = createForkVscodeMock(subWorkspace, { withTreeVisibility: true, withWalkthroughUi: true });
      Object.assign(mock.state.settings.global, settings);
      stubLanguageServer(mock.vscodeMock, { calls: {} });
      loadBundledExtension(mock.vscodeMock).activate(mock.context);
      await mock.vscodeMock.commands.executeCommand('prReview.selectPr');
      const tree = mock.state.treeProviders.get('prReview.reviewTree');
      await tree.getChildren();
      return { ...mock, tree };
    };
    const rowsByFile = async (tree: any) => {
      const rows = await walkthroughRows(tree);
      return Object.fromEntries(
        rows.map((row) => [row.unit.filePath, { tier: row.unit.tier, description: String(row.description) }])
      );
    };
    const expectLabelled = async (tree: any) => {
      const rows = await rowsByFile(tree);
      expect(rows[GREET]!.tier).toBe('skip');
      expect(rows[GREET]!.description).toContain('risk 0.6/4');
      expect(rows[TOTAL]!.tier).toBe('must');
      expect(rows[TOTAL]!.description).toContain('risk 3.4/4');
      expect(rows[AUTH]!.tier).toBe('must');
      expect(rows[AUTH]!.description).not.toContain('risk');
      expect(rows[LOCK]!.tier).toBe('skip');
      expect(rows[LOCK]!.description).not.toContain('risk');
    };

    const first = await start();
    first.state.quickPickQueue.push((items) => items.find((item) => item.label === 'Jev'));
    first.state.inputBoxQueue.push(DECISION_HOST, 'jev', 'sk-test');
    await first.vscodeMock.commands.executeCommand('prReview.labelRows');

    expect(calls.map((call) => call.url)).toEqual(Array(2).fill(`${DECISION_HOST}/v1/systemone`));
    for (const call of calls) {
      expect(call.body.model).toBe('jev');
      expect(call.headers.Authorization).toBe('Bearer sk-test');
      expect(JSON.stringify(call)).not.toContain('test-pat-123');
    }
    const sent = calls.map((call) => call.body.state as string);
    expect(sent.some((state) => state.includes(GREET) && state.includes('calls no other changed function'))).toBe(true);
    expect(sent.some((state) => state.includes(TOTAL) && state.includes('price * 1.1'))).toBe(true);
    await expectLabelled(first.tree);

    const reloaded = await start(first.state.settings.global);
    await tick(50);
    await expectLabelled(reloaded.tree);
    expect(calls).toHaveLength(2);

    ({ headSha, prFiles } = commitPr(repoRoot, BASE, { ...HEAD, [GREET]: greet('hi') }));
    head.sha = headSha;
    await reloaded.vscodeMock.commands.executeCommand('prReview.refreshTree');
    await reloaded.vscodeMock.commands.executeCommand('prReview.toggleViewMode');
    await tick(50);
    for (const row of await walkthroughRows(reloaded.tree)) expect(String(row.description)).not.toContain('risk');

    rejectKey = true;
    reloaded.state.inputBoxQueue.push('sk-first', 'sk-second');
    reloaded.state.nextWarningButton = 'Enter new key';
    await reloaded.vscodeMock.commands.executeCommand('prReview.labelRows');
    await tick(50);
    expect(reloaded.state.warningMessages.filter((message) => message.includes('rejected'))).toHaveLength(1);
    expect(reloaded.state.inputBoxQueue).toEqual([]);
    for (const row of await walkthroughRows(reloaded.tree)) expect(String(row.description)).not.toContain('risk');
  });
});
