import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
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

  // Rows are nested once the call lookups are over.
  async function callersFound(state: any) {
    const tree = state.treeProviders.get('prReview.reviewTree');
    const treeView = state.createdTreeViews.get('prReview.reviewTree');
    for (let i = 0; i < 100 && String(treeView.description).includes('finding callers'); i++) {
      await tick(10);
      await tree.getChildren();
    }
  }

  async function loadPr(base: Record<string, string>, head: Record<string, string>, prepare?: (mock: any, repoRoot: string) => void) {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    const { headSha, prFiles } = commitPr(repoRoot, base, head);
    mockGitHubWithPr42(headSha, { prFiles });
    const mock = createForkVscodeMock(subWorkspace, { withTreeVisibility: true, withWalkthroughUi: true });
    prepare?.(mock, repoRoot);
    loadBundledExtension(mock.vscodeMock).activate(mock.context);
    await mock.vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = mock.state.treeProviders.get('prReview.reviewTree');
    await tree.getChildren();
    await mock.vscodeMock.commands.executeCommand('prReview.toggleViewMode');
    const rows = async () => {
      const found: any[] = [];
      for (const group of await tree.getChildren()) found.push(...(await tree.getChildren(group)));
      return found;
    };
    const labels = async () => (await rows()).map((row) => String(row.label));
    return { ...mock, repoRoot, tree, rows, labels };
  }

  const PHP = 'packages/app/src/Greeter.php';
  const php = (word: string) =>
    `<?php\nclass Greeter {\n    public function hello() {\n        return '${word}';\n    }\n}\n`;
  const symbol = (vscodeMock: any, name: string, kind: number, start: number, end: number, children: any[] = []) => ({
    name,
    kind,
    range: new vscodeMock.Range(start, 0, end, 1),
    selectionRange: new vscodeMock.Range(start, 0, start, 1),
    children,
  });
  const phpSymbols = (vscodeMock: any) => [
    symbol(vscodeMock, 'Greeter', 4, 1, 5, [symbol(vscodeMock, 'hello', 5, 2, 4)]),
  ];

  test('shows line rows while symbols are pending, then server rows with the selected row kept', async () => {
    let answer!: (symbols: unknown) => void;
    const view = await loadPr({ [PHP]: php('hi') }, { [PHP]: php('yo') }, ({ vscodeMock }) => {
      const pending = new Promise((resolve) => (answer = resolve));
      vscodeMock.commands.registerCommand('vscode.executeDocumentSymbolProvider', () => pending);
    });
    expect(await view.labels()).toEqual(['Greeter']);
    const treeView = view.state.createdTreeViews.get('prReview.reviewTree');
    treeView.selection = [(await view.rows())[0]];

    answer(phpSymbols(view.vscodeMock));
    await tick(50);
    expect(await view.labels()).toEqual(['hello()']);
    const revealed = treeView.revealed.at(-1);
    expect(revealed.element).toBe((await view.rows())[0]);
    expect(revealed.options).toEqual({ select: true, focus: false });
    expect(view.tree.getParent(revealed.element)).toBe((await view.tree.getChildren())[0]);
  });

  test('ticking a server row marks exactly its PR lines, with unsaved lines typed above', async () => {
    const view = await loadPr({ [PHP]: php('hi') }, { [PHP]: php('yo') }, ({ vscodeMock, state }, repoRoot) => {
      const fullPath = path.join(repoRoot, PHP);
      const text = '// typed\n// typed\n' + php('yo');
      const doc = {
        uri: vscodeMock.Uri.file(fullPath),
        getText: () => text,
        lineCount: text.split('\n').length,
        lineAt: (line: number) => ({ text: text.split('\n')[line] ?? '' }),
      };
      state.openDocuments.set(fullPath, doc);
      vscodeMock.commands.registerCommand('vscode.executeDocumentSymbolProvider', async () => [
        symbol(vscodeMock, 'hello', 5, 4, 6),
      ]);
    });
    await tick(100);
    const [row] = await view.rows();
    expect(row.unit.range).toEqual({ startLine: 3, endLine: 5 });
    await view.vscodeMock.commands.executeCommand('prReview.toggleUnitReviewed', row);
    const stored = view.workspaceStore.get('prReview.state.v1')['acme/widget#42'].reviewedByFile[PHP];
    expect(stored).toEqual([{ startLine: 4, endLine: 4 }]);
  });

  test('has function rows for every file of a large PR', async () => {
    const files = (value: number) =>
      Object.fromEntries(
        Array.from({ length: 65 }, (_, i) => [
          `packages/app/src/many/f${i}.ts`,
          `export function work${i}() {\n  return ${value};\n}\n`,
        ])
      );
    const view = await loadPr(files(0), files(1));
    const labels = await view.labels();
    expect(labels).toHaveLength(65);
    expect(labels.filter((label) => label.startsWith('work'))).toHaveLength(65);
  });

  test('tints each range of a row that covers several, with the first at the top', async () => {
    const file = 'packages/app/src/uses.ts';
    const text = (name: string) => `import a from '${name}';\nimport same from 'same';\nimport c from '${name}2';\n`;
    const view = await loadPr({ [file]: text('old') }, { [file]: text('new') });
    const doc = await view.vscodeMock.workspace.openTextDocument(path.join(view.repoRoot, file));
    const editor = await view.vscodeMock.window.showTextDocument(doc);
    const [imports] = await view.rows();
    expect(imports.label).toBe('Imports');
    await view.vscodeMock.commands.executeCommand(imports.command.command, ...imports.command.arguments);
    await tick(20);
    const tint = view.state.createdDecorationTypes.find(
      (type: any) => type.options?.backgroundColor?.id === 'prReview.focusedUnitBackground'
    );
    expect(view.state.decorationsByEditor.get(editor)!.get(tint)!.map((r: any) => r.start.line)).toEqual([0, 2]);
    expect(editor.revealedRanges.at(-1).start.line).toBe(0);
  });

  const CHAIN = 'packages/app/src/chain.ts';
  const chain = (value: number, call: string) =>
    [
      'export function main() {',
      `  ${call}(${value});`,
      '}',
      'export function helper(x: number) {',
      `  deep(x + ${value});`,
      '}',
      'export function deep(x: number) {',
      `  return x + ${value};`,
      '}',
      '',
    ].join('\n');

  test('nests rows, opens one level, and leaves a ticked row in its place', async () => {
    const view = await loadPr({ [CHAIN]: chain(0, 'noop') }, { [CHAIN]: chain(1, 'helper') });
    await view.tree.getChildren();
    await callersFound(view.state);
    const walk = async () => {
      const [group] = await view.tree.getChildren();
      const [main] = await view.tree.getChildren(group);
      const [helper] = await view.tree.getChildren(main);
      const [deep] = await view.tree.getChildren(helper);
      return { main, helper, deep };
    };
    const { main, helper, deep } = await walk();
    const { Expanded, Collapsed, None } = view.vscodeMock.TreeItemCollapsibleState;
    expect([main, helper, deep].map((node) => [node.label, node.collapsibleState])).toEqual([
      ['main()', Expanded],
      ['helper()', Collapsed],
      ['deep()', None],
    ]);
    expect(helper.description).toContain('by name');
    expect(view.tree.getParent(deep).label).toBe('helper()');

    await view.vscodeMock.commands.executeCommand('prReview.toggleUnitReviewed', deep);
    expect((await walk()).deep.iconPath.id).toBe('check');
    expect((await view.tree.getChildren()).map((group: any) => group.label)).toEqual(['Review (3)']);
  });

  test('keeps the header and bulk action of a priority whose rows sit in another tree', async () => {
    const entry = 'packages/app/src/entry.ts';
    const sensitive = 'packages/app/src/auth/lock.ts';
    const view = await loadPr(
      { [entry]: 'export function start() {\n  noop();\n}\n', [sensitive]: 'export function lock() {\n  return 0;\n}\n' },
      { [entry]: 'export function start() {\n  lock();\n}\n', [sensitive]: 'export function lock() {\n  return 1;\n}\n' }
    );
    await view.tree.getChildren();
    await callersFound(view.state);
    const groups = await view.tree.getChildren();
    expect(groups.map((group: any) => [group.label, group.description])).toEqual([
      ['Must Review (1)', undefined],
      ['Review (1)', 'inside other trees'],
    ]);
    expect(await view.tree.getChildren(groups[1])).toEqual([]);
    expect(groups[1].units.map((unit: any) => unit.shortLabel)).toEqual(['start()']);
  });

  // alpha → beta → gamma, delta; omega also calls beta.
  const family = (value: number) =>
    [
      'export function alpha() {',
      `  beta(${value});`,
      '}',
      'export function beta(x: number) {',
      `  gamma(x + ${value});`,
      `  delta(x + ${value});`,
      '}',
      'export function gamma(x: number) {',
      `  return x + ${value};`,
      '}',
      'export function delta(x: number) {',
      `  return x * ${value};`,
      '}',
      'export function omega() {',
      `  beta(${value});`,
      '}',
      '',
    ].join('\n');

  async function familyView() {
    const view = await loadPr({ [CHAIN]: family(0) }, { [CHAIN]: family(1) });
    await view.tree.getChildren();
    await callersFound(view.state);
    const treeView = view.state.createdTreeViews.get('prReview.reviewTree');
    const node = async (...path: string[]) => {
      let found: any = (await view.tree.getChildren())[0];
      for (const label of path) {
        found = (await view.tree.getChildren(found)).find((child: any) => child.label === label);
      }
      return found;
    };
    const run = async (command: string, ...args: unknown[]) => {
      await view.vscodeMock.commands.executeCommand(command, ...args);
      await tick(20);
    };
    // Labels from the entry point down to the row last selected.
    const selected = () => {
      const chain: string[] = [];
      for (let row = treeView.revealed.at(-1)?.element; row?.unit; row = view.tree.getParent(row)) {
        chain.unshift(row.label);
      }
      return chain.join(' > ');
    };
    return { ...view, treeView, node, run, selected };
  }

  test('"next" goes down a tree before the next entry point, visiting a shared function once', async () => {
    const view = await familyView();
    let current = await view.node('alpha()');
    const visited: string[] = [];
    for (let i = 0; i < 4; i++) {
      await view.run('prReview.markUnitReviewedAndNext', current);
      visited.push(view.selected());
      current = view.treeView.revealed.at(-1).element;
    }
    expect(visited).toEqual([
      'alpha() > beta()',
      'alpha() > beta() > gamma()',
      'alpha() > beta() > delta()',
      'omega()',
    ]);
  });

  test('counts what is done below, and closes a tree only when everything it reaches is ticked', async () => {
    const view = await familyView();
    const { Expanded, Collapsed } = view.vscodeMock.TreeItemCollapsibleState;
    await view.run('prReview.toggleUnitReviewed', await view.node('alpha()'));
    let alpha = await view.node('alpha()');
    expect([alpha.description.includes('0/3 below'), alpha.collapsibleState]).toEqual([true, Expanded]);
    expect((await view.node('alpha()', 'beta()')).iconPath.id).not.toBe('check');

    for (const label of ['beta()', 'gamma()', 'delta()']) {
      const path = label === 'beta()' ? ['alpha()', label] : ['alpha()', 'beta()', label];
      await view.run('prReview.toggleUnitReviewed', await view.node(...path));
    }
    alpha = await view.node('alpha()');
    expect([alpha.description.includes('3/3 below'), alpha.collapsibleState]).toEqual([true, Collapsed]);
    // The other place beta() appears is ticked too; its caller is not, so that row stays unticked.
    expect((await view.node('omega()', 'beta()')).iconPath.id).toBe('check');
    expect((await view.node('omega()')).iconPath.id).not.toBe('check');
    expect(view.state.createdTreeViews.get('prReview.reviewTree').description).toContain('4/5 units');
  });

  test('selects the row of a function opened from outside the tree, unless the sidebar is closed', async () => {
    const view = await familyView();
    const beta = (await view.node('omega()', 'beta()')).unit.id;

    await view.run('prReview.openWalkthroughUnit', beta, true);
    expect(view.treeView.revealed).toEqual([]);
    await view.run('prReview.openWalkthroughUnit', beta);
    expect(view.selected()).toBe('alpha() > beta()');

    view.treeView.setVisible(false);
    await view.run('prReview.openWalkthroughUnit', beta);
    expect(view.treeView.revealed).toHaveLength(1);
  });
});

describe('walkthrough view with an AI guide', () => {
  const { createTrackedTempRepo } = setupE2eHooks();
  const FILE = 'packages/app/src/total.ts';
  const source = (value: number) =>
    `export function total() {\n  return ${value};\n}\n\n\n\n\n\nexport function untouched() {\n  return 0;\n}\n`;

  test('ticks a note on unchanged code by itself, without ticking the rest of the file', async () => {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    const { headSha, prFiles } = commitPr(repoRoot, { [FILE]: source(0) }, { [FILE]: source(1) });
    mockGitHubWithPr42(headSha, { prFiles });
    mkdirSync(path.join(repoRoot, '.git/pr-reviewer'), { recursive: true });
    writeFileSync(
      path.join(repoRoot, '.git/pr-reviewer/pr-42-guide.json'),
      JSON.stringify({
        schemaVersion: 1,
        headSha,
        units: [{ filePath: FILE, symbol: 'untouched()', startLine: 9, endLine: 11, tier: 'review', reason: 'Now stale' }],
      })
    );
    const mock = createForkVscodeMock(subWorkspace, { withTreeVisibility: true, withWalkthroughUi: true });
    loadBundledExtension(mock.vscodeMock).activate(mock.context);
    await mock.vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = mock.state.treeProviders.get('prReview.reviewTree');
    const rows = async () => {
      const [group] = await tree.getChildren();
      return tree.getChildren(group);
    };
    const ticked = async () => (await rows()).map((row: any) => [row.label, row.iconPath.id === 'check']);
    const noteRow = async () => (await rows()).find((row: any) => row.label === 'untouched()');

    expect((await noteRow()).tooltip.value).toContain('Now stale');
    await mock.vscodeMock.commands.executeCommand('prReview.toggleUnitReviewed', await noteRow());
    expect((await ticked()).sort()).toEqual([
      ['total()', false],
      ['untouched()', true],
    ]);
    await mock.vscodeMock.commands.executeCommand('prReview.toggleUnitReviewed', await noteRow());
    expect((await ticked()).map((row: any[]) => row[1])).toEqual([false, false]);
  });
});

describe('walkthrough view: "next" from a later tree', () => {
  const { createTrackedTempRepo } = setupE2eHooks();
  const FILE = 'packages/app/src/two.ts';
  const source = (v: number) =>
    [
      `export function first() {\n  return ${v};\n}`,
      `export function a() {\n  b(${v});\n}`,
      `export function b(x: number) {\n  c(x + ${v});\n  d(x + ${v});\n}`,
      `export function c(x: number) {\n  return x + ${v};\n}`,
      `export function d(x: number) {\n  return x * ${v};\n}`,
      '',
    ].join('\n');

  test('finishes the tree it is in before going back to earlier ones', async () => {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    const { headSha, prFiles } = commitPr(repoRoot, { [FILE]: source(0) }, { [FILE]: source(1) });
    mockGitHubWithPr42(headSha, { prFiles });
    const mock = createForkVscodeMock(subWorkspace, { withTreeVisibility: true, withWalkthroughUi: true });
    loadBundledExtension(mock.vscodeMock).activate(mock.context);
    await mock.vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = mock.state.treeProviders.get('prReview.reviewTree');
    await tree.getChildren();
    await mock.vscodeMock.commands.executeCommand('prReview.toggleViewMode');
    const treeView = mock.state.createdTreeViews.get('prReview.reviewTree');
    let group: any;
    for (let i = 0; i < 100; i++) {
      [group] = await tree.getChildren();
      if (!String(treeView.description).includes('finding callers')) break;
      await tick(10);
    }
    let current = (await tree.getChildren(group)).find((row: any) => row.label === 'a()');
    const visited: string[] = [];
    for (let i = 0; i < 4; i++) {
      await mock.vscodeMock.commands.executeCommand('prReview.markUnitReviewedAndNext', current);
      await tick(20);
      current = treeView.revealed.at(-1).element;
      visited.push(current.label);
    }
    expect(visited).toEqual(['b()', 'c()', 'd()', 'first()']);
  });
});
