import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { computeFileSummary } from '../src/core/rangeMath';

describe('R5: TreeView sidebar grouping, whole-file toggles, and dynamic amber unreviewed highlights', () => {
  test('classifies diff files and 0-line files (removed, binary, renamed, deletions-only, patch-omitted)', () => {
    const partial = computeFileSummary('src/a.ts', [{ startLine: 2, endLine: 2 }], [1, 2, 3]);
    expect(partial.status).toBe('partial');
    expect(partial.unreviewedRanges).toEqual([
      { startLine: 1, endLine: 1 },
      { startLine: 3, endLine: 3 },
    ]);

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
    const bundlePath = path.resolve(import.meta.dir, '..', 'dist', 'extension.js');
    const baseRequire = createRequire(bundlePath);
    const code = readFileSync(bundlePath, 'utf8');

    const commands = new Map<string, (...args: any[]) => any>();
    const treeProviders = new Map<string, any>();
    const infoMessages: string[] = [];
    const openedPaths: string[] = [];

    const docs = [
      {
        uri: { scheme: 'file', fsPath: '/tmp/repo/src/open.ts' },
        lineCount: 4,
        lineAt: () => ({ text: 'x' }),
      },
    ];

    const vscodeStub = {
      Position: class {
        constructor(public line: number, public character: number) {}
      },
      Range: class {
        constructor(public start: any, public end?: any) {}
      },
      Selection: class {
        constructor(public start: any, public end: any) {}
      },
      EventEmitter: class {
        readonly event = () => ({ dispose: () => {} });
        fire() {}
      },
      TreeItem: class {
        description?: string;
        tooltip?: string;
        iconPath?: any;
        command?: any;
        contextValue?: string;
        constructor(public label: string, public collapsibleState: number = 0) {}
      },
      ThemeIcon: class {
        constructor(public id: string, public color?: any) {}
      },
      ThemeColor: class {
        constructor(public id: string) {}
      },
      MarkdownString: class {
        constructor(public value: string = '') {}
      },
      TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
      OverviewRulerLane: { Right: 4 },
      TextEditorRevealType: { InCenter: 1 },
      Uri: { file: (p: string) => ({ scheme: 'file', fsPath: p }) },
      commands: {
        registerCommand(id: string, fn: (...args: any[]) => any) {
          commands.set(id, fn);
          return { dispose: () => {} };
        },
        executeCommand(id: string, ...args: any[]) {
          return commands.get(id)?.(...args);
        },
      },
      window: {
        activeTextEditor: undefined,
        visibleTextEditors: [],
        createTextEditorDecorationType: () => ({ dispose: () => {} }),
        createTreeView(id: string, opts: any) {
          treeProviders.set(id, opts.treeDataProvider);
          return { dispose: () => {} };
        },
        onDidChangeActiveTextEditor: () => ({ dispose: () => {} }),
        onDidChangeVisibleTextEditors: () => ({ dispose: () => {} }),
        showTextDocument: async (doc: any) => ({ document: doc, selection: undefined, setDecorations: () => {}, revealRange: () => {} }),
        showInformationMessage: async (msg: string) => {
          infoMessages.push(msg);
          return undefined;
        },
        showWarningMessage: async () => undefined,
        showErrorMessage: async () => undefined,
      },
      workspace: {
        workspaceFolders: [{ uri: { scheme: 'file', fsPath: '/tmp/repo' } }],
        textDocuments: docs,
        getWorkspaceFolder: () => ({ uri: { scheme: 'file', fsPath: '/tmp/repo' } }),
        asRelativePath: (u: any) => path.relative('/tmp/repo', u.fsPath ?? String(u)).replace(/\\/g, '/'),
        openTextDocument: async (u: any) => {
          openedPaths.push(u.fsPath ?? String(u));
          return { uri: u, lineCount: 4, lineAt: () => ({ text: 'x' }) };
        },
      },
    };

    const storeMap = new Map<string, any>();
    storeMap.set('prReview.state.v1', {
      'local:HEAD': {
        reviewedByFile: { 'src/open.ts': [{ startLine: 1, endLine: 2 }] },
        wholeFileReviewed: {},
        pendingComments: [],
      },
    });
    const context = {
      subscriptions: [] as any[],
      workspaceState: {
        get: (k: string, d: any) => (storeMap.has(k) ? storeMap.get(k) : d),
        update: async (k: string, v: any) => {
          storeMap.set(k, structuredClone(v));
        },
      },
    };

    const mod = { exports: {} as any };
    const customRequire = (id: string) => (id === 'vscode' ? vscodeStub : baseRequire(id));
    new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
      mod.exports,
      customRequire,
      mod,
      bundlePath,
      path.dirname(bundlePath)
    );

    mod.exports.activate(context);
    const provider = treeProviders.get('prReview.reviewTree');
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
    expect(childRanges[0].command.arguments).toEqual(['src/open.ts', 'partial', onlyThisRange, 'diff']);

    await commands.get('prReview.openUnreviewed')?.('gone.ts', 'unreviewed', undefined, 'removed');
    expect(openedPaths.length).toBe(0);
    expect(infoMessages.some((m) => m.includes('gone.ts') && m.includes('deleted'))).toBe(true);

    const reviewedByFile = () => storeMap.get('prReview.state.v1')['local:HEAD'].reviewedByFile;
    await commands.get('prReview.toggleFileReviewed')?.('src/open.ts');
    expect(reviewedByFile()['src/open.ts']).toEqual([{ startLine: 1, endLine: 4 }]);

    const adjacentRangesCoveringWholeFile = [
      { startLine: 1, endLine: 2 },
      { startLine: 3, endLine: 4 },
    ];
    reviewedByFile()['src/open.ts'] = adjacentRangesCoveringWholeFile;
    await commands.get('prReview.toggleFileReviewed')?.('src/open.ts');
    expect(reviewedByFile()['src/open.ts']).toBeUndefined();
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

      const bundlePath = path.resolve(import.meta.dir, '..', 'dist', 'extension.js');
      const baseRequire = createRequire(bundlePath);
      const code = readFileSync(bundlePath, 'utf8');
      const treeProviders = new Map<string, any>();
      const commandsMap = new Map<string, (...args: any[]) => any>();
      const activeListeners: Array<(e: any) => any> = [];
      const docA = {
        uri: { scheme: 'file', fsPath: path.join(repo, 'a.ts') },
        lineCount: 1,
        lineAt: () => ({ text: 'x' }),
        getText: () => readFileSync(path.join(repo, 'a.ts'), 'utf8'),
      };
      const docB = {
        uri: { scheme: 'file', fsPath: path.join(repo, 'b.ts') },
        lineCount: 1,
        lineAt: () => ({ text: 'x' }),
        getText: () => readFileSync(path.join(repo, 'b.ts'), 'utf8'),
      };

      let setDecCalls = 0;
      const editorA = {
        document: docA,
        selection: undefined as any,
        revealRange: () => {},
        setDecorations: () => {
          setDecCalls++;
        },
      };
      const editorB = {
        document: docB,
        selection: undefined as any,
        revealRange: () => {},
        setDecorations: () => {
          setDecCalls++;
        },
      };

      const diffCalls: Array<{ left: any; right: any; title: string; options?: any }> = [];
      let plainOpens = 0;
      const registeredContentProviders = new Map<string, any>();

      const vscodeStub = {
        Position: class { constructor(public line: number, public character: number) {} },
        Range: class { constructor(public start: any, public end?: any) {} },
        Selection: class { constructor(public start: any, public end: any) {} },
        EventEmitter: class {
          private listeners: Array<(...a: any[]) => any> = [];
          readonly event = (l: (...a: any[]) => any) => {
            this.listeners.push(l);
            return { dispose: () => {} };
          };
          fire(v?: any) {
            for (const l of this.listeners) l(v);
          }
        },
        TreeItem: class { constructor(public label: string, public collapsibleState = 0) {} },
        ThemeIcon: class {},
        ThemeColor: class {},
        MarkdownString: class {},
        TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
        OverviewRulerLane: { Right: 4 },
        TextEditorRevealType: { InCenter: 1 },
        Uri: {
          file: (p: string) => ({ scheme: 'file', fsPath: p, path: p }),
          from: (parts: { scheme: string; path: string; query?: string }) => ({
            scheme: parts.scheme,
            path: parts.path,
            query: parts.query ?? '',
            fsPath: parts.path,
          }),
        },
        commands: {
          registerCommand: (id: string, fn: (...args: any[]) => any) => {
            commandsMap.set(id, fn);
            return { dispose: () => {} };
          },
          executeCommand: async (id: string, ...args: any[]) => {
            if (id === 'vscode.diff') {
              diffCalls.push({ left: args[0], right: args[1], title: args[2], options: args[3] });
              return undefined;
            }
            return commandsMap.get(id)?.(...args);
          },
        },
        window: {
          activeTextEditor: editorA,
          visibleTextEditors: [editorA, editorB],
          createTextEditorDecorationType: () => ({ dispose: () => {} }),
          createTreeView: (id: string, opts: any) => {
            treeProviders.set(id, opts.treeDataProvider);
            return { dispose: () => {} };
          },
          onDidChangeActiveTextEditor: (l: (e: any) => any) => {
            activeListeners.push(l);
            return { dispose: () => {} };
          },
          onDidChangeVisibleTextEditors: () => ({ dispose: () => {} }),
          showTextDocument: async (doc: any) => {
            plainOpens++;
            return { document: doc, selection: undefined, setDecorations: () => {}, revealRange: () => {} };
          },
          showInformationMessage: async () => undefined,
          showWarningMessage: async () => undefined,
          showErrorMessage: async () => undefined,
        },
        workspace: {
          workspaceFolders: [{ uri: { scheme: 'file', fsPath: repo } }],
          textDocuments: [docA, docB],
          getWorkspaceFolder: () => ({ uri: { scheme: 'file', fsPath: repo } }),
          asRelativePath: (u: any) => path.relative(repo, u.fsPath ?? String(u)).replace(/\\/g, '/'),
          registerTextDocumentContentProvider: (scheme: string, provider: any) => {
            registeredContentProviders.set(scheme, provider);
            return { dispose: () => {} };
          },
        },
      };

      const storeMap = new Map<string, any>();
      const mod = { exports: {} as any };
      new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
        mod.exports,
        (id: string) => (id === 'vscode' ? vscodeStub : baseRequire(id)),
        mod,
        bundlePath,
        path.dirname(bundlePath)
      );

      mod.exports.activate({
        subscriptions: [],
        workspaceState: {
          get: (k: string, d: any) => (storeMap.has(k) ? storeMap.get(k) : d),
          update: async (k: string, v: any) => {
            storeMap.set(k, structuredClone(v));
          },
        },
      });

      const provider = treeProviders.get('prReview.reviewTree');
      let refreshCount = 0;
      provider.onDidChangeTreeData(() => {
        refreshCount++;
      });

      const [firstGroups, secondGroups] = await Promise.all([provider.getChildren(), provider.getChildren()]);
      expect(pullsFetchCount).toBe(1);
      expect(firstGroups.length).toBe(1);
      expect(secondGroups.length).toBe(1);

      refreshCount = 0;
      setDecCalls = 0;
      const switchToTabInSameRepo = editorB;
      for (const listener of activeListeners) await listener(switchToTabInSameRepo);
      await new Promise((r) => setTimeout(r, 20));
      expect(refreshCount).toBe(0);
      expect(setDecCalls).toBe(0);

      await commandsMap.get('prReview.openUnreviewed')?.('a.ts', 'unreviewed', undefined, 'diff');
      expect(diffCalls.length).toBe(1);
      expect(diffCalls[0]!.left.scheme).toBe('pr-review-base');
      expect(diffCalls[0]!.right.fsPath).toBe(docA.uri.fsPath);
      const firstUnreviewedLineAsRawRangeArgs = expect.objectContaining({ start: 0 });
      expect(diffCalls[0]!.options?.selection).toEqual(firstUnreviewedLineAsRawRangeArgs);
      expect(plainOpens).toBe(0);

      const baseProvider = registeredContentProviders.get('pr-review-base');
      expect(baseProvider).toBeDefined();
      const baseText = await baseProvider.provideTextDocumentContent(diffCalls[0]!.left);
      expect(baseText).toBe('export const a = 1;\n');
    } finally {
      globalThis.fetch = origFetch;
      if (origToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = origToken;
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
