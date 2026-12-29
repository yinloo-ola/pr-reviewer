import { describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import { mockGitHubWithPr42, setupE2eHooks, tick } from './helpers/e2eHarness';
import { commitPr } from './helpers/prRepo';
import { createForkVscodeMock, loadBundledExtension } from './helpers/vscodeMock';

const FILE = 'packages/app/src/pair.ts';
const pair = (one: number, two: number) =>
  `export function one() {\n  return ${one};\n}\n\nexport function two() {\n  return ${two};\n}\n`;

describe('walkthrough view', () => {
  const { createTrackedTempRepo } = setupE2eHooks();

  async function openWalkthrough() {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    const { headSha, prFiles } = commitPr(repoRoot, { [FILE]: pair(0, 0) }, { [FILE]: pair(1, 2) });
    mockGitHubWithPr42(headSha, { prFiles });
    const mock = createForkVscodeMock(subWorkspace, {
      withComments: true,
      withDiffView: true,
      withTreeVisibility: true,
      withWalkthroughUi: true,
    });
    const { vscodeMock, state } = mock;
    loadBundledExtension(vscodeMock).activate(mock.context);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = state.treeProviders.get('prReview.reviewTree');
    await tree.getChildren();
    await vscodeMock.commands.executeCommand('prReview.toggleViewMode');
    const rows: any[] = [];
    for (const group of await tree.getChildren()) rows.push(...(await tree.getChildren(group)));
    const row = (label: string) => rows.find((r: any) => r.label === label);
    const fullPath = path.join(repoRoot, FILE);
    const doc = await vscodeMock.workspace.openTextDocument(fullPath);
    const editor = await vscodeMock.window.showTextDocument(doc);
    const drawn = (colorId: string) => {
      const type = state.createdDecorationTypes.find((t: any) => t.options?.backgroundColor?.id === colorId);
      return (state.decorationsByEditor.get(editor)?.get(type) ?? []).map((r: any) => [r.start.line, r.end.line]);
    };
    const tint = () => drawn('prReview.focusedUnitBackground');
    const click = async (label: string) => {
      const { command } = row(label);
      await vscodeMock.commands.executeCommand(command.command, ...command.arguments);
      await tick(20);
    };
    const diffTab = { original: { scheme: 'pr-review-base' }, modified: vscodeMock.Uri.file(fullPath) };
    return { ...mock, tree, editor, doc, tint, drawn, click, diffTab };
  }

  test('tints only the clicked function, from the top, keeping the review colours', async () => {
    const view = await openWalkthrough();
    await view.click('one()');
    expect(view.tint()).toEqual([[0, 2]]);
    expect(view.drawn('prReview.unreviewedBackground')).toEqual([[1, 1], [5, 5]]);
    expect([view.editor.revealedRanges.at(-1).start.line, view.editor.revealTypes.at(-1)]).toEqual([
      0,
      view.vscodeMock.TextEditorRevealType.AtTop,
    ]);
    await view.click('two()');
    expect(view.tint()).toEqual([[4, 6]]);
  });

  test('follows unsaved lines typed above and still tints in a reviewed file', async () => {
    const view = await openWalkthrough();
    await view.vscodeMock.commands.executeCommand('prReview.markSafeToSkipReviewed', {
      units: (await view.tree.getChildren((await view.tree.getChildren())[0])).map((n: any) => n.unit),
    });
    view.doc.text = '\n\n' + view.doc.text;
    await view.click('two()');
    expect(view.tint()).toEqual([[6, 8]]);
    expect(view.editor.revealedRanges.at(-1).start.line).toBe(6);
  });

  test('keeps the tint while the diff stays open and drops it when the diff closes or on Files view', async () => {
    const view = await openWalkthrough();
    await view.click('one()');
    view.state.tabGroups = [{ activeTab: { input: view.diffTab } }];
    view.state.createdTreeViews.get('prReview.reviewTree').setVisible(false);
    expect(view.tint()).toEqual([[0, 2]]);
    view.state.createdTreeViews.get('prReview.reviewTree').setVisible(true);
    await tick(20);

    for (const listener of view.state.tabChangeListeners) listener({ closed: [{ input: view.diffTab }] });
    expect(view.tint()).toEqual([]);

    await view.click('one()');
    await view.vscodeMock.commands.executeCommand('prReview.toggleViewMode');
    expect(view.tint()).toEqual([]);
  });
});
