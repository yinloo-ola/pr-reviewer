import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { computeFileSummary } from '../src/core/rangeMath';
import { createForkVscodeMock, loadBundledExtension } from './helpers/vscodeMock';

describe('R5: TreeView sidebar grouping, whole-file toggles, and dynamic amber unreviewed highlights', () => {
  test('classifies 0-line files (removed, binary)', () => {
    const removedUnreviewed = computeFileSummary('old.ts', [], [], {
      classification: 'removed',
      wholeFileReviewed: false,
    });
    expect(removedUnreviewed.status).toBe('unreviewed');

    const binaryReviewed = computeFileSummary('img.png', [], [], {
      classification: 'binary',
      wholeFileReviewed: true,
    });
    expect(binaryReviewed.status).toBe('reviewed');
  });

  test('TreeView handles removed files safely, toggles 0-line files, and supports offline open+tracked fallback', async () => {
    const openPath = '/tmp/repo/src/open.ts';
    const { vscodeMock, context, state, workspaceStore } = createForkVscodeMock('/tmp/repo', {
      preopenedDocs: [{ fsPath: openPath, text: 'x\nx\nx\nx' }],
      initialWorkspaceState: {
        'prReview.state.v1': {
          'local:HEAD': {
            reviewedByFile: { 'src/open.ts': [{ startLine: 1, endLine: 2 }] },
            wholeFileReviewed: {},
            pendingComments: [],
          },
        },
      },
    });
    loadBundledExtension(vscodeMock).activate(context);
    const provider = state.treeProviders.get('prReview.reviewTree');
    expect(provider).toBeDefined();

    const groups = await provider.getChildren();
    expect(groups.length).toBe(1);
    expect(groups[0].id).toBe('group:partial');
    expect(String(groups[0].label)).toContain('Partially Reviewed');
    const [srcFolder] = await provider.getChildren(groups[0]);
    expect(srcFolder.label).toBe('src');
    const files = await provider.getChildren(srcFolder);
    expect(files[0].id).toBe('file:src/open.ts');
    expect(files[0].summary.filePath).toBe('src/open.ts');
    const childRanges = await provider.getChildren(files[0]);
    expect(childRanges.length).toBe(1);
    expect(childRanges[0].id).toBe('range:src/open.ts:3-4');
    expect(childRanges[0].label).toBe('Lines 3–4');
    const onlyThisRange = { startLine: 3, endLine: 4 };
    expect(childRanges[0].command.arguments).toEqual(['src/open.ts', onlyThisRange]);

    const reviewedByFile = () => workspaceStore.get('prReview.state.v1')['local:HEAD'].reviewedByFile;
    await state.commands.get('prReview.toggleFileReviewed')?.('src/open.ts');
    expect(reviewedByFile()['src/open.ts']).toEqual([{ startLine: 1, endLine: 4 }]);

    reviewedByFile()['src/open.ts'] = [
      { startLine: 1, endLine: 2 },
      { startLine: 3, endLine: 4 },
    ];
    await state.commands.get('prReview.toggleFileReviewed')?.('src/open.ts');
    expect(reviewedByFile()['src/open.ts']).toBeUndefined();
  });

  test('marking lines without changing the status redraws only that file row, not its whole group', async () => {
    const openPath = '/tmp/repo/src/open.ts';
    const { vscodeMock, context, state, makeEditor } = createForkVscodeMock('/tmp/repo', {
      preopenedDocs: [{ fsPath: openPath, text: 'x\nx\nx\nx\nx\nx' }],
      initialWorkspaceState: {
        'prReview.state.v1': {
          'local:HEAD': {
            reviewedByFile: { 'src/open.ts': [{ startLine: 1, endLine: 2 }] },
            wholeFileReviewed: {},
            pendingComments: [],
          },
        },
      },
    });
    const editor = makeEditor(state.openDocuments.get(openPath));
    state.activeTextEditor = editor;
    state.visibleTextEditors.push(editor);
    loadBundledExtension(vscodeMock).activate(context);
    const provider = state.treeProviders.get('prReview.reviewTree');
    const [partialGroup] = await provider.getChildren();
    const [srcFolder] = await provider.getChildren(partialGroup);
    const [fileNode] = await provider.getChildren(srcFolder);
    expect(fileNode.description).toBe('33% (1 unreviewed)');
    const fired: unknown[] = [];
    provider.onDidChangeTreeData((element: unknown) => fired.push(element));

    const line4 = new vscodeMock.Selection(3, 0, 3, 1);
    editor.selection = line4;
    await vscodeMock.commands.executeCommand('prReview.markReviewed');

    expect(fired).toEqual([fileNode]);
    expect(fileNode.description).toBe('50% (2 unreviewed)');
    const ranges = await provider.getChildren(fileNode);
    expect(ranges.map((range: any) => range.label)).toEqual(['Line 3', 'Lines 5–6']);
  });

  test('a file marked before its folder is expanded shows the new marks when the folder opens', async () => {
    const openPath = '/tmp/repo/src/open.ts';
    const { vscodeMock, context, state, makeEditor } = createForkVscodeMock('/tmp/repo', {
      preopenedDocs: [{ fsPath: openPath, text: 'x\nx\nx\nx\nx\nx' }],
      initialWorkspaceState: {
        'prReview.state.v1': {
          'local:HEAD': {
            reviewedByFile: { 'src/open.ts': [{ startLine: 1, endLine: 2 }] },
            wholeFileReviewed: {},
            pendingComments: [],
          },
        },
      },
    });
    const editor = makeEditor(state.openDocuments.get(openPath));
    state.activeTextEditor = editor;
    state.visibleTextEditors.push(editor);
    loadBundledExtension(vscodeMock).activate(context);
    const provider = state.treeProviders.get('prReview.reviewTree');
    const [partialGroup] = await provider.getChildren();
    const [collapsedSrcFolder] = await provider.getChildren(partialGroup);
    const fired: unknown[] = [];
    provider.onDidChangeTreeData((element: unknown) => fired.push(element));

    editor.selection = new vscodeMock.Selection(3, 0, 3, 1);
    await vscodeMock.commands.executeCommand('prReview.markReviewed');

    expect(fired).toEqual([]);
    const [fileNode] = await provider.getChildren(collapsedSrcFolder);
    expect(fileNode.description).toBe('50% (2 unreviewed)');
  });

  test('concurrent getChildren calls deduplicate PR detection without dropping files and tab switches avoid redundant tree refreshes', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'tree-race-'));
    const origFetch = globalThis.fetch;
    const origToken = process.env.GITHUB_TOKEN;
    try {
      process.env.GITHUB_TOKEN = 'test-token';
      writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
      writeFileSync(path.join(repo, 'b.ts'), 'export const b = 2;\n');
      const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
      git(['init', '-b', 'main']);
      git(['config', 'user.email', 't@example.com']);
      git(['config', 'user.name', 'Test']);
      git(['remote', 'add', 'origin', 'https://github.com/acme/widget.git']);
      git(['add', '.']);
      git(['commit', '-m', 'init']);
      git(['checkout', '-b', 'feat/race']);
      const sha = git(['rev-parse', 'HEAD']);

      let pullsFetchCount = 0;
      globalThis.fetch = (async (input: any) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.includes('/pulls?')) {
          pullsFetchCount++;
          await new Promise((r) => setTimeout(r, 25));
          return new Response(
            JSON.stringify([{ number: 7, title: 'PR 7', head: { ref: 'feat/race', sha }, base: { ref: 'main' } }]),
            { status: 200 }
          );
        }
        if (url.includes('/pulls/7/files')) {
          return new Response(
            JSON.stringify([{ filename: 'a.ts', status: 'modified', patch: '@@ -1,1 +1,1 @@\n-old\n+export const a = 1;' }]),
            { status: 200 }
          );
        }
        return new Response('Not Found', { status: 404 });
      }) as unknown as typeof fetch;

      let plainOpens = 0;
      const aPath = path.join(repo, 'a.ts');
      const bPath = path.join(repo, 'b.ts');
      const { vscodeMock, context, state, makeEditor } = createForkVscodeMock(repo, {
        withDiffView: true,
        preopenedDocs: [
          { fsPath: aPath, text: readFileSync(aPath, 'utf8') },
          { fsPath: bPath, text: readFileSync(bPath, 'utf8') },
        ],
        onShowTextDocument: () => plainOpens++,
      });

      let setDecCalls = 0;
      const editorA = makeEditor(state.openDocuments.get(aPath));
      const editorB = makeEditor(state.openDocuments.get(bPath));
      for (const ed of [editorA, editorB]) ed.setDecorations = () => setDecCalls++;
      state.activeTextEditor = editorA;
      state.visibleTextEditors.push(editorA, editorB);

      loadBundledExtension(vscodeMock).activate(context);

      const provider = state.treeProviders.get('prReview.reviewTree');
      let refreshCount = 0;
      provider.onDidChangeTreeData(() => refreshCount++);

      const [firstGroups, secondGroups] = await Promise.all([provider.getChildren(), provider.getChildren()]);
      expect(pullsFetchCount).toBe(1);
      expect(firstGroups.length).toBe(1);
      expect(secondGroups.length).toBe(1);

      refreshCount = 0;
      setDecCalls = 0;
      for (const listener of state.onDidChangeActiveEditorListeners) await listener(editorB);
      await new Promise((r) => setTimeout(r, 20));
      expect(refreshCount).toBe(0);
      expect(setDecCalls).toBe(0);

      await state.commands.get('prReview.openUnreviewed')?.('a.ts');
      expect(state.diffCalls.length).toBe(1);
      expect(state.diffCalls[0]!.left.scheme).toBe('pr-review-base');
      expect(state.diffCalls[0]!.right.fsPath).toBe(aPath);
      expect(state.diffCalls[0]!.options?.selection).toEqual(
        expect.objectContaining({ start: expect.objectContaining({ line: 0 }) })
      );
      expect(plainOpens).toBe(0);

      const baseProvider = state.registeredContentProviders.get('pr-review-base');
      expect(baseProvider).toBeDefined();
      expect(await baseProvider.provideTextDocumentContent(state.diffCalls[0]!.left)).toBe('export const a = 1;\n');
    } finally {
      globalThis.fetch = origFetch;
      if (origToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = origToken;
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('background revalidation does not overwrite a PR manually selected on the same branch', async () => {
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'tree-revalidate-race-')));
    const origFetch = globalThis.fetch;
    const origToken = process.env.GITHUB_TOKEN;
    try {
      process.env.GITHUB_TOKEN = 'test-token';
      writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
      const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
      git(['init', '-b', 'main']);
      git(['config', 'user.email', 't@example.com']);
      git(['config', 'user.name', 'Test']);
      git(['remote', 'add', 'origin', 'https://github.com/acme/widget.git']);
      git(['add', '.']);
      git(['commit', '-m', 'init']);
      git(['checkout', '-b', 'feat/race']);
      const sha = git(['rev-parse', 'HEAD']);

      let signalRevalidateStarted!: () => void;
      const revalidateStarted = new Promise<void>((resolve) => {
        signalRevalidateStarted = resolve;
      });
      let releaseRevalidate!: () => void;
      const revalidateGate = new Promise<void>((resolve) => {
        releaseRevalidate = resolve;
      });
      const pr7Payload = { number: 7, title: 'PR 7', head: { ref: 'feat/race', sha }, base: { ref: 'main' } };
      const pr99Payload = { number: 99, title: 'PR 99', head: { ref: 'feat/other', sha }, base: { ref: 'main' } };

      globalThis.fetch = (async (input: any) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.includes('/pulls?') && url.includes('head=')) {
          signalRevalidateStarted();
          await revalidateGate;
          return new Response(JSON.stringify([pr7Payload]), { status: 200 });
        }
        if (url.includes('/pulls?')) {
          return new Response(JSON.stringify([pr7Payload, pr99Payload]), { status: 200 });
        }
        if (url.includes('/pulls/7/files')) {
          return new Response(
            JSON.stringify([{ filename: 'a.ts', status: 'modified', patch: '@@ -1,1 +1,1 @@\n-old\n+export const a = 1;' }]),
            { status: 200 }
          );
        }
        if (url.includes('/pulls/99/files')) {
          return new Response(
            JSON.stringify([
              { filename: 'b.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+export const b = 2;' },
              { filename: 'gone.ts', status: 'removed' },
            ]),
            { status: 200 }
          );
        }
        return new Response('Not Found', { status: 404 });
      }) as unknown as typeof fetch;

      const { vscodeMock, context, state } = createForkVscodeMock(repo, {
        initialWorkspaceState: {
          'prReview.prCache.v2': {
            [`${repo}:feat/race`]: {
              pullNumber: 7,
              title: 'PR 7',
              headRef: 'feat/race',
              headSha: sha,
              baseRef: 'main',
              owner: 'acme',
              repo: 'widget',
              files: [
                {
                  filePath: 'a.ts',
                  status: 'modified',
                  classification: 'diff',
                  changedLines: [1],
                  commentableLines: [1],
                },
              ],
            },
          },
        },
      });
      loadBundledExtension(vscodeMock).activate(context);

      const provider = state.treeProviders.get('prReview.reviewTree');
      await provider.getChildren();
      await revalidateStarted;

      state.quickPickQueue.push((items) => items.find((item) => item.pr?.pullNumber === 99));
      await vscodeMock.commands.executeCommand('prReview.selectPr');

      releaseRevalidate();
      await new Promise((r) => setTimeout(r, 30));

      await vscodeMock.commands.executeCommand('prReview.openPrOnGitHub');
      expect(state.openedExternalUrls).toEqual(['https://github.com/acme/widget/pull/99']);

      await vscodeMock.commands.executeCommand('prReview.openUnreviewed', 'gone.ts');
      expect(state.openDocuments.size).toBe(0);
      expect(state.infoMessages.some((m) => m.includes('gone.ts') && m.includes('deleted'))).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      if (origToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = origToken;
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('completing a file clears amber across split panes without redundant redraws and ignores GroupNode targets', async () => {
    const filePath = '/tmp/repo/src/open.ts';
    const { vscodeMock, context, state, makeEditor } = createForkVscodeMock('/tmp/repo', {
      preopenedDocs: [{ fsPath: filePath, text: 'a\nb\n' }],
      initialWorkspaceState: {
        'prReview.state.v1': {
          'local:HEAD': {
            reviewedByFile: {},
            wholeFileReviewed: {},
            pendingComments: [],
          },
        },
      },
    });
    const doc = state.openDocuments.get(filePath);
    const pane1 = makeEditor(doc);
    const pane2 = makeEditor(doc);
    state.activeTextEditor = pane1;
    state.visibleTextEditors.push(pane1, pane2);
    loadBundledExtension(vscodeMock).activate(context);

    await vscodeMock.commands.executeCommand('prReview.openUnreviewed', 'src/open.ts');
    const amberType = state.createdDecorationTypes.find(
      (t: any) => t.options?.overviewRulerColor?.id === 'prReview.unreviewedForeground'
    );
    expect(state.decorationsByEditor.get(pane1)?.get(amberType)?.length).toBe(1);
    expect(state.decorationsByEditor.get(pane2)?.get(amberType)?.length).toBe(1);

    const provider = state.treeProviders.get('prReview.reviewTree');
    const [groupNode] = await provider.getChildren();
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', groupNode);
    expect(state.decorationsByEditor.get(pane1)?.get(amberType)?.length).toBe(1);

    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', 'src/open.ts');
    expect(state.decorationsByEditor.get(pane1)?.get(amberType)).toEqual([]);
    expect(state.decorationsByEditor.get(pane2)?.get(amberType)).toEqual([]);

    let redraws = 0;
    const origSet = pane1.setDecorations;
    pane1.setDecorations = (type: any, ranges: any[]) => {
      redraws++;
      origSet.call(pane1, type, ranges);
    };
    for (const listener of state.onDidChangeVisibleEditorsListeners) await listener([pane1, pane2]);
    expect(redraws).toBe(0);
  });
});
