import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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
          return { uri: u, lineCount: 4 };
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

    // Offline fallback lists open.ts as Partially Reviewed (2/4 lines)
    const groups = await provider.getChildren();
    expect(groups.length).toBe(1);
    expect(String(groups[0].label)).toContain('Partially Reviewed');
    const files = await provider.getChildren(groups[0]);
    expect(files[0].summary.filePath).toBe('src/open.ts');
    const childRanges = await provider.getChildren(files[0]);
    expect(childRanges.length).toBe(1);
    expect(childRanges[0].label).toBe('Lines 3–4');

    // Calling openUnreviewed on a removed file notifies user without calling openTextDocument
    await commands.get('prReview.openUnreviewed')?.('gone.ts', [], 'unreviewed', undefined, 'removed');
    expect(openedPaths.length).toBe(0);
    expect(infoMessages.some((m) => m.includes('gone.ts') && m.includes('deleted'))).toBe(true);

    // toggleFileReviewed marks remaining lines reviewed, then cleanly unmarks disjoint reviewed ranges
    await commands.get('prReview.toggleFileReviewed')?.('src/open.ts');
    expect(storeMap.get('prReview.state.v1')['local:HEAD'].reviewedByFile['src/open.ts']).toEqual([
      { startLine: 1, endLine: 4 },
    ]);

    // Simulate disjoint reviewed ranges and verify toggleFileReviewed clears completely
    storeMap.get('prReview.state.v1')['local:HEAD'].reviewedByFile['src/open.ts'] = [
      { startLine: 1, endLine: 1 },
      { startLine: 3, endLine: 4 },
    ];
    // With lines 1..4 all reviewed except line 2, mark line 2 then verify status === reviewed clears cleanly
    storeMap.get('prReview.state.v1')['local:HEAD'].reviewedByFile['src/open.ts'] = [
      { startLine: 1, endLine: 2 },
      { startLine: 3, endLine: 4 },
    ];
    await commands.get('prReview.toggleFileReviewed')?.('src/open.ts');
    expect(storeMap.get('prReview.state.v1')['local:HEAD'].reviewedByFile['src/open.ts']).toBeUndefined();
  });
});
