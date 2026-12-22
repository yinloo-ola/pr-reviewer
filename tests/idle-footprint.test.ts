import { describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import { ReviewStore } from '../src/core/reviewStore';
import { PrBaseContentProvider } from '../src/vscode/baseContentProvider';
import { LocalDrift } from '../src/vscode/localDrift';
import { PR_FILE, setupE2eHooks, mockGitHubWithPr42, tick } from './helpers/e2eHarness';
import { createForkVscodeMock, createMemoryMemento, loadBundledExtension } from './helpers/vscodeMock';

describe('Idle footprint when treeview and extension editors are hidden', () => {
  const { createTrackedTempRepo } = setupE2eHooks();

  test('LocalDrift.track skips scheduling timers when no PR is loaded', async () => {
    let getTextCalls = 0;
    const drift = new LocalDrift({
      getPr: () => undefined,
      fileKeyOf: () => 'a.ts',
      readPrText: async () => 'a\nb\n',
      onChanged: () => {},
    });
    const doc: any = {
      uri: { scheme: 'file' },
      version: 1,
      getText: () => {
        getTextCalls++;
        return 'a\nb\n';
      },
    };
    drift.track(doc, 0);
    await tick(30);
    expect(getTextCalls).toBe(0);
    drift.dispose();
  });

  test('LocalDrift.clear cancels pending work, drops cached PR text, and ignores stale in-flight reads', async () => {
    let resolveRead!: (text: string) => void;
    let changed = 0;
    const pr = { headSha: 'h1', files: new Map([['a.ts', { classification: 'diff' }]]) } as any;
    const drift = new LocalDrift({
      getPr: () => pr,
      fileKeyOf: () => 'a.ts',
      readPrText: () => new Promise<string>((r) => (resolveRead = r)),
      onChanged: () => changed++,
    });
    const doc: any = { uri: { scheme: 'file' }, version: 1, getText: () => 'typed\na\nb\n' };

    const pendingSync = drift.sync(doc);
    drift.clear();
    resolveRead('a\nb\n');
    await pendingSync;

    expect(changed).toBe(0);
    expect(drift.editorLineOf('a.ts', 1)).toBe(1);
    drift.dispose();
  });

  test('PrBaseContentProvider.clear drops cached base files and prevents stale in-flight writes', async () => {
    let reads = 0;
    let resolveFirst!: (text: string) => void;
    const provider = new PrBaseContentProvider(
      {
        getFileContentAtRef: async () => {
          reads++;
          if (reads === 1) return new Promise<string>((r) => (resolveFirst = r));
          return 'fresh-content';
        },
        getMergeBase: async () => 'base-sha',
      },
      () => undefined
    );
    const uri: any = {
      scheme: 'pr-review-base',
      path: '/a.ts',
      query: 'owner=o&repo=r&pull=1&baseRef=main&baseSha=b&headSha=h&basePath=a.ts&status=modified&empty=0',
    };

    const first = provider.provideTextDocumentContent(uri);
    await tick(10);
    provider.clear();
    resolveFirst('stale-content');
    expect(await first).toBe('stale-content');

    expect(await provider.provideTextDocumentContent(uri)).toBe('fresh-content');
    expect(reads).toBe(2);
  });

  test('ReviewStore.clearCache drops in-memory states only when saved', async () => {
    let getCalls = 0;
    const mem = createMemoryMemento();
    const wrappedStorage = {
      get: <T>(key: string, defaultValue: T): T => {
        getCalls++;
        return mem.storage.get(key, defaultValue);
      },
      update: (key: string, value: unknown) => mem.storage.update(key, value),
    };
    const store = new ReviewStore(wrappedStorage);
    await store.toggleFileRange('o/r#1', 'a.ts', { startLine: 1, endLine: 2 });
    await tick(10);
    const getsAfterWrite = getCalls;

    store.clearCache();
    expect(store.getReviewedRanges('o/r#1', 'a.ts')).toEqual([{ startLine: 1, endLine: 2 }]);
    expect(getCalls).toBe(getsAfterWrite + 1);

    // Failed save keeps in-memory state protected from clearCache.
    const failingStore = new ReviewStore(
      {
        get: <T>(_key: string, defaultValue: T): T => defaultValue,
        update: async () => {
          throw new Error('disk full');
        },
      },
      50,
      () => {}
    );
    await failingStore.toggleFileRange('o/r#2', 'b.ts', { startLine: 3, endLine: 4 });
    await tick(10);
    failingStore.clearCache();
    expect(failingStore.getReviewedRanges('o/r#2', 'b.ts')).toEqual([{ startLine: 3, endLine: 4 }]);
  });

  test('extension suspends CPU/commenting/decorations/tree caches when treeview and diff tab are hidden, and resumes cleanly', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    mockGitHubWithPr42(headSha);
    const mock = createForkVscodeMock(subWorkspace, {
      withComments: true,
      withDiffView: true,
      withTreeVisibility: true,
      initialTreeVisible: true,
    });
    const { activate } = loadBundledExtension(mock.vscodeMock);
    activate(mock.context);

    const view = mock.state.createdTreeViews.get('prReview.reviewTree');
    const tree = mock.state.treeProviders.get('prReview.reviewTree');
    const doc = await mock.vscodeMock.workspace.openTextDocument(path.join(subWorkspace, 'src', 'index.ts'));
    const editor = await mock.vscodeMock.window.showTextDocument(doc);
    await mock.vscodeMock.commands.executeCommand('prReview.selectPr');
    await tree.getChildren();
    expect(tree.hasLoaded).toBe(true);
    expect(mock.state.commentController.commentingRangeProvider).toBeDefined();

    // Mark a line and add a pending comment so decorations and threads exist.
    editor.selection = new mock.vscodeMock.Selection(0, 0, 1, 1);
    await mock.vscodeMock.commands.executeCommand('prReview.markReviewed');
    editor.selection = new mock.vscodeMock.Selection(3, 0, 3, 0);
    mock.state.inputBoxQueue.push('draft note');
    await mock.vscodeMock.commands.executeCommand('prReview.addComment');
    expect(mock.state.createdThreads.some((t: any) => !t.disposed)).toBe(true);

    // Hide treeview with no diff tab visible -> extension suspends.
    let getTextCalls = 0;
    const origGetText = doc.getText;
    doc.getText = () => {
      getTextCalls++;
      return origGetText.call(doc);
    };
    let treeRefreshes = 0;
    tree.onDidChangeTreeData(() => treeRefreshes++);

    view.setVisible(false);
    await tick(20);

    expect(mock.state.commentController.commentingRangeProvider).toBeUndefined();
    expect(mock.state.createdThreads.every((t: any) => t.disposed)).toBe(true);
    expect(tree.hasLoaded).toBe(false);

    // Editing and switching visible editors while hidden must do zero drift/tree work.
    doc.text = `// edit while hidden\n${doc.text}`;
    for (const listener of mock.state.textChangeListeners) listener({ document: doc, contentChanges: [] });
    for (const listener of mock.state.onDidChangeVisibleEditorsListeners) await listener([editor]);
    for (const listener of mock.state.onDidChangeActiveEditorListeners) await listener(editor);
    await tick(260);
    expect(getTextCalls).toBe(0);
    expect(treeRefreshes).toBe(0);

    // Showing the treeview resumes: commenting provider restored, threads recreated, tree refreshed.
    view.setVisible(true);
    await tick(30);
    expect(mock.state.commentController.commentingRangeProvider).toBeDefined();
    expect(mock.state.createdThreads.some((t: any) => !t.disposed)).toBe(true);
    expect(treeRefreshes).toBe(1);

    // Opening a diff tab keeps the extension active even when the treeview is hidden.
    mock.state.tabGroups.push({
      activeTab: {
        input: {
          original: { scheme: 'pr-review-base', path: `/${PR_FILE}` },
          modified: doc.uri,
        },
      },
    });
    for (const listener of mock.state.tabChangeListeners) listener();
    view.setVisible(false);
    await tick(20);
    expect(mock.state.commentController.commentingRangeProvider).toBeDefined();

    // Closing the diff tab (no treeview, no diff tab) suspends again.
    mock.state.tabGroups.length = 0;
    for (const listener of mock.state.tabChangeListeners) listener();
    await tick(20);
    expect(mock.state.commentController.commentingRangeProvider).toBeUndefined();
    expect(mock.state.createdThreads.every((t: any) => t.disposed)).toBe(true);

    // Plain-editor mode (openInDiffView: false) keeps the extension active while that file is visible,
    // and suspends as soon as the user switches away from it.
    mock.state.settings.global['prReview.openInDiffView'] = false;
    await mock.vscodeMock.commands.executeCommand('prReview.openUnreviewed', PR_FILE);
    await tick(20);
    expect(mock.state.commentController.commentingRangeProvider).toBeDefined();

    mock.state.visibleTextEditors = [];
    mock.state.activeTextEditor = undefined;
    for (const listener of mock.state.onDidChangeVisibleEditorsListeners) await listener([]);
    await tick(20);
    expect(mock.state.commentController.commentingRangeProvider).toBeUndefined();
  });
});
