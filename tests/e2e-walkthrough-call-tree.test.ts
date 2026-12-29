import { describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import { mockGitHubWithPr42, setupE2eHooks, tick } from './helpers/e2eHarness';
import { stubLanguageServer } from './helpers/languageServer';
import { commitPr } from './helpers/prRepo';
import { createForkVscodeMock, loadBundledExtension } from './helpers/vscodeMock';

const SEND = 'packages/app/src/send.ts';
const SEND_TEST = 'packages/app/src/send.test.ts';

const sendSource = (importName: string, extraCall: string[], picked: number, logged: number) =>
  [
    `import { ${importName} } from './${importName}';`,
    '',
    'export function send() {',
    '  route();',
    ...extraCall,
    '}',
    'export function route() {',
    '  pick();',
    '}',
    'export function pick() {',
    `  return ${picked};`,
    '}',
    'export function log() {',
    `  return ${logged};`,
    '}',
    '',
  ].join('\n');

// The assertion line stays put: a changed assertion would put the test in Must Review.
const testSource = (times: number) =>
  [
    "import { send } from './send';",
    '',
    "test('send works', () => {",
    `  const times = ${times};`,
    '  expect(send()).toBeDefined();',
    '});',
    '',
  ].join('\n');

describe('E2E: walkthrough call tree', () => {
  const { createTrackedTempRepo } = setupE2eHooks();

  test('nests pick() and log() under send(), tints send() on click, and steps down the tree', async () => {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    const { headSha, prFiles } = commitPr(
      repoRoot,
      { [SEND]: sendSource('b', [], 0, 0), [SEND_TEST]: testSource(0) },
      { [SEND]: sendSource('a', ['  log();'], 1, 2), [SEND_TEST]: testSource(1) }
    );
    mockGitHubWithPr42(headSha, { prFiles });
    const mock = createForkVscodeMock(subWorkspace, {
      withComments: true,
      withDiffView: true,
      withTreeVisibility: true,
      withWalkthroughUi: true,
    });
    const { vscodeMock, state } = mock;
    stubLanguageServer(vscodeMock, { calls: { send: ['route', 'log'], route: ['pick'] } });
    loadBundledExtension(vscodeMock).activate(mock.context);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = state.treeProviders.get('prReview.reviewTree');
    await tree.getChildren();
    await vscodeMock.commands.executeCommand('prReview.toggleViewMode');

    const groupNamed = async (name: string) =>
      (await tree.getChildren()).find((g: any) => String(g.label).startsWith(name));
    const rowsOf = async (node: any) => (node ? await tree.getChildren(node) : []);
    const named = (rows: any[], label: string) => rows.find((r: any) => String(r.label) === label);

    let send: any;
    for (let i = 0; i < 100; i++) {
      send = named(await rowsOf(await groupNamed('Review')), 'send()');
      if (send && (await rowsOf(send)).length === 2) break;
      await tick(20);
    }
    const [pick, log] = await rowsOf(send);
    expect([pick.label, log.label]).toEqual(['pick()', 'log()']);
    expect(String(pick.description)).toContain('via route()');
    const reviewRows = (await rowsOf(await groupNamed('Review'))).map((r: any) => String(r.label));
    expect(reviewRows).toEqual(['send()', 'send works']);
    const skipRows = (await rowsOf(await groupNamed('Safe to Skip'))).map((r: any) => String(r.label));
    expect(skipRows.some((label: string) => label.startsWith('Imports'))).toBe(true);

    // Show the PR-side editor, then click send().
    const doc = await vscodeMock.workspace.openTextDocument(path.join(repoRoot, SEND));
    const editor = await vscodeMock.window.showTextDocument(doc);
    await vscodeMock.commands.executeCommand(send.command.command, ...send.command.arguments);
    await tick(20);
    const tint = state.createdDecorationTypes.find(
      (t: any) => t.options?.backgroundColor?.id === 'prReview.focusedUnitBackground'
    );
    const tinted = state.decorationsByEditor.get(editor)!.get(tint)!;
    expect(tinted.map((r: any) => [r.start.line, r.end.line])).toEqual([[2, 5]]);
    expect([editor.revealedRanges.at(-1).start.line, editor.revealTypes.at(-1)]).toEqual([
      2,
      vscodeMock.TextEditorRevealType.AtTop,
    ]);

    const openedTitles = () => state.statusBarItems[0].text as string;
    await vscodeMock.commands.executeCommand('prReview.markUnitReviewedAndNext', send);
    await tick(20);
    expect(openedTitles()).toContain('pick()');
    await vscodeMock.commands.executeCommand('prReview.markUnitReviewedAndNext');
    await tick(20);
    expect(openedTitles()).toContain('log()');
    await vscodeMock.commands.executeCommand('prReview.markUnitReviewedAndNext');
    await tick(20);
    // The mock's diff opens no editor, so the opened file says which row "next" went to.
    expect(state.diffCalls.at(-1)!.title).toContain('send.test.ts');

    const finished = named(await rowsOf(await groupNamed('Review')), 'send()');
    expect(finished.collapsibleState).toBe(vscodeMock.TreeItemCollapsibleState.Collapsed);
    expect((await tree.getChildren()).some((g: any) => String(g.label).startsWith('Reviewed'))).toBe(false);
  });
});
