import { describe, expect, test } from 'bun:test';
import { filesIn, setupE2eHooks, tick, viewedPaths } from './helpers/e2eHarness';

describe('E2E: TreeView grouping, batch toggles, and settings', () => {
  const { createTrackedTempRepo, openPrFile } = setupE2eHooks();

  const MULTI_FILES = [
    { filename: 'packages/app/src/index.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
    { filename: 'packages/app/src/util.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
    { filename: 'packages/app/model/a.go', status: 'added', patch: '@@ -0,0 +1,2 @@\n+a\n+b' },
    { filename: 'README.md', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
  ];
  const labels = (nodes: any[]) => nodes.map((n) => `${n.label}${n.description ? ` [${n.description}]` : ''}`);

  test('c5: offline Select All + mark reviewed makes the file Reviewed, open or closed', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha, { offline: true });
    const emptyLineAfterTrailingNewline = editor.document.lineCount - 1;
    const selectAll = new vscodeMock.Selection(0, 0, emptyLineAfterTrailingNewline, 0);
    editor.selection = selectAll;
    await vscodeMock.commands.executeCommand('prReview.markReviewed');

    const tree = state.treeProviders.get('prReview.reviewTree');
    const groupLabels = async () => (await tree.getChildren()).map((g: any) => String(g.label));
    expect(await groupLabels()).toEqual(['Reviewed (1)']);

    const closeFileSoLineCountComesFromDisk = () => state.openDocuments.clear();
    closeFileSoLineCountComesFromDisk();
    expect(await groupLabels()).toEqual(['Reviewed (1)']);
  });

  test('S11: toggling the diff view flips the setting that is in effect, even when set per workspace', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha);
    state.settings.workspace['prReview.openInDiffView'] = false;
    const effective = () => vscodeMock.workspace.getConfiguration('prReview').get('openInDiffView', true);

    await vscodeMock.commands.executeCommand('prReview.toggleDiffView');
    expect(effective()).toBe(true);
    expect(state.infoMessages.at(-1)).toContain('enabled');

    await vscodeMock.commands.executeCommand('prReview.toggleDiffView');
    expect(effective()).toBe(false);
    expect(state.infoMessages.at(-1)).toContain('disabled');
  });

  test('sidebar: files sit in a folder tree with per-folder progress; the header shows PR totals', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, { prFiles: MULTI_FILES });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', 'packages/app/src/index.ts');

    const tree = state.treeProviders.get('prReview.reviewTree');
    const groups = await tree.getChildren();
    expect(groups.map((g: any) => String(g.label))).toEqual(['Not Reviewed (3)', 'Reviewed (1)']);

    const topLevel = await tree.getChildren(groups[0]);
    const collapsedFolderChainThenFile = ['packages/app [1/3]', 'README.md [0% (1 unreviewed)]'];
    expect(labels(topLevel)).toEqual(collapsedFolderChainThenFile);
    expect(topLevel[0].contextValue).toBe('reviewFolder');
    expect(labels(await tree.getChildren(topLevel[0]))).toEqual(['model [0/1]', 'src [1/2]']);
    expect(labels(await tree.getChildren(groups[1]))).toEqual(['packages/app/src [1/2]']);

    const view = state.createdTreeViews.get('prReview.reviewTree');
    expect(view.options.canSelectMany).toBe(true);
    expect(view.description).toBe('PR #42 · 1/4 files reviewed');
    expect(view.badge).toEqual({ value: 3, tooltip: '3 files left to review' });
  });

  test('sidebar: toggling a folder or a multi-selection marks every file in it, in one store write', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const graphql: any[] = [];
    const { vscodeMock, state, workspaceStore } = await openPrFile(subWorkspace, headSha, {
      prFiles: MULTI_FILES,
      graphql,
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = state.treeProviders.get('prReview.reviewTree');
    const reviewed = () => Object.keys(workspaceStore.get('prReview.state.v1')['acme/widget#42'].reviewedByFile).sort();

    const [notReviewed] = await tree.getChildren();
    const [appFolder] = await tree.getChildren(notReviewed);
    let writes = 0;
    const update = workspaceStore.set.bind(workspaceStore);
    workspaceStore.set = (k: string, v: any) => {
      if (k === 'prReview.state.v1') writes++;
      return update(k, v);
    };
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', appFolder);
    expect(writes).toBe(1);
    expect(reviewed()).toEqual(['packages/app/model/a.go', 'packages/app/src/index.ts', 'packages/app/src/util.ts']);
    const oneBatchedMutation = 1;
    expect(graphql).toHaveLength(oneBatchedMutation);
    expect(viewedPaths(graphql[0]).sort()).toEqual(reviewed());

    const [, reviewedGroup] = await tree.getChildren();
    const reviewedFiles = await filesIn(tree, reviewedGroup);
    const twoSelected = reviewedFiles.filter((f: any) => f.summary.filePath.includes('/src/'));
    const rightClicked = twoSelected[0];
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', rightClicked, twoSelected);
    expect(reviewed()).toEqual(['packages/app/model/a.go']);

    const unreviewedFiles = async () => filesIn(tree, (await tree.getChildren())[0]);
    const tickedReadme = (await unreviewedFiles()).find((f: any) => f.summary.filePath === 'README.md');
    const selectionWithoutReadme = (await unreviewedFiles()).filter((f: any) => f !== tickedReadme);
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', tickedReadme, selectionWithoutReadme);
    expect(reviewed()).toEqual(['README.md', 'packages/app/model/a.go']);
  });

  test('sidebar: partially reviewed files expose distinct contextValue and mark reviewed/not reviewed actions', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const graphql: any[] = [];
    const { vscodeMock, state, editor, workspaceStore } = await openPrFile(subWorkspace, headSha, { graphql });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = state.treeProviders.get('prReview.reviewTree');
    const prFile = 'packages/app/src/index.ts';

    const nodeFor = async (filePath: string) => {
      const groups = await tree.getChildren();
      for (const group of groups) {
        const match = (await filesIn(tree, group)).find((f: any) => f.summary.filePath === filePath);
        if (match) return match;
      }
      return undefined;
    };

    expect((await nodeFor(prFile)).contextValue).toBe('reviewFileUnreviewed');

    // Review only lines 3-4 of the changed lines (3-5) so the file becomes partially reviewed.
    editor.selection = new vscodeMock.Selection(2, 0, 3, 1);
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    const partialNode = await nodeFor(prFile);
    expect(partialNode.contextValue).toBe('reviewFilePartial');

    // Mark File as Not Reviewed clears the partial marks and sends unmarkFileAsViewed so GitHub matches.
    await vscodeMock.commands.executeCommand('prReview.markFileUnreviewed', partialNode);
    expect((await nodeFor(prFile)).contextValue).toBe('reviewFileUnreviewed');
    expect(workspaceStore.get('prReview.state.v1')['acme/widget#42'].reviewedByFile[prFile]).toBeUndefined();
    expect(graphql).toHaveLength(1);
    expect(graphql[0].query).toContain('unmarkFileAsViewed');
    expect(viewedPaths(graphql[0])).toEqual([prFile]);

    // Move back to partial, then Mark File as Reviewed completes it and marks Viewed on GitHub.
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    const partialAgain = await nodeFor(prFile);
    expect(partialAgain.contextValue).toBe('reviewFilePartial');

    await vscodeMock.commands.executeCommand('prReview.markFileReviewed', partialAgain);
    expect((await nodeFor(prFile)).contextValue).toBe('reviewFileReviewed');
    expect(workspaceStore.get('prReview.state.v1')['acme/widget#42'].reviewedByFile[prFile]).toEqual([
      { startLine: 3, endLine: 5 },
    ]);
    expect(graphql).toHaveLength(2);
    expect(graphql[1].query).toContain('markFileAsViewed');
    expect(viewedPaths(graphql[1])).toEqual([prFile]);
  });

  test('sidebar title button opens the loaded PR in the system browser', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.openPrOnGitHub');
    expect(state.openedExternalUrls).toEqual(['https://github.com/acme/widget/pull/42']);
  });

  test('S4: opening an editor during startup does not fire an extra tree refresh', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { state } = await openPrFile(subWorkspace, headSha);
    const tree = state.treeProviders.get('prReview.reviewTree');
    let refreshes = 0;
    tree.onDidChangeTreeData(() => refreshes++);
    await tree.getChildren();
    await tick(200);
    expect(refreshes).toBe(0);
  });
});
