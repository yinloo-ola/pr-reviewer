import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

interface MockState {
  commands: Map<string, (...args: any[]) => any>;
  treeProviders: Map<string, any>;
  decorationsByEditor: WeakMap<any, Map<any, any[]>>;
  createdDecorationTypes: any[];
  inputBoxQueue: Array<string | undefined>;
  quickPickQueue: Array<(items: any[]) => any>;
  infoMessages: string[];
  warningMessages: string[];
  errorMessages: string[];
  activeTextEditor: any;
  visibleTextEditors: any[];
  openDocuments: Map<string, any>;
  onDidChangeActiveEditorListeners: Array<(e: any) => any>;
  onDidChangeVisibleEditorsListeners: Array<(e: any[]) => any>;
}

function createForkVscodeMock(workspaceRoot: string) {
  const state: MockState = {
    commands: new Map(),
    treeProviders: new Map(),
    decorationsByEditor: new WeakMap(),
    createdDecorationTypes: [],
    inputBoxQueue: [],
    quickPickQueue: [],
    infoMessages: [],
    warningMessages: [],
    errorMessages: [],
    activeTextEditor: undefined,
    visibleTextEditors: [],
    openDocuments: new Map(),
    onDidChangeActiveEditorListeners: [],
    onDidChangeVisibleEditorsListeners: [],
  };

  class Position {
    constructor(public readonly line: number, public readonly character: number) {}
  }

  class Range {
    public readonly start: Position;
    public readonly end: Position;
    constructor(
      startOrLine: Position | number,
      startCharOrEnd?: Position | number,
      endLine?: number,
      endChar?: number
    ) {
      if (typeof startOrLine === 'number' && typeof startCharOrEnd === 'number') {
        this.start = new Position(startOrLine, startCharOrEnd);
        this.end = new Position(endLine ?? startOrLine, endChar ?? 0);
      } else {
        this.start = startOrLine as Position;
        this.end = startCharOrEnd as Position;
      }
    }
  }

  class Selection extends Range {
    public readonly anchor: Position;
    public readonly active: Position;
    constructor(
      anchorOrLine: Position | number,
      activeOrChar?: Position | number,
      endLine?: number,
      endChar?: number
    ) {
      super(anchorOrLine, activeOrChar, endLine, endChar);
      this.anchor = this.start;
      this.active = this.end;
    }
  }

  class EventEmitter<T> {
    private listeners: Array<(e: T) => any> = [];
    readonly event = (listener: (e: T) => any) => {
      this.listeners.push(listener);
      return { dispose: () => {} };
    };
    fire(data: T) {
      for (const l of this.listeners) l(data);
    }
  }

  class TreeItem {
    public description?: string;
    public tooltip?: string;
    public iconPath?: any;
    public command?: any;
    public contextValue?: string;
    constructor(
      public readonly label: string,
      public readonly collapsibleState: number = 0
    ) {}
  }

  class ThemeIcon {
    constructor(public readonly id: string, public readonly color?: any) {}
  }

  class ThemeColor {
    constructor(public readonly id: string) {}
  }

  class MarkdownString {
    constructor(public readonly value: string = '') {}
  }

  const Uri = {
    file: (fsPath: string) => ({ scheme: 'file', fsPath, path: fsPath.replace(/\\/g, '/') }),
  };

  function makeDocument(fsPath: string, text: string) {
    const lines = text.split('\n');
    return {
      uri: Uri.file(fsPath),
      lineCount: lines.length,
      getText: () => text,
      lineAt: (line: number) => ({ text: lines[line] ?? '' }),
    };
  }

  function makeEditor(doc: any) {
    const editor: any = {
      document: doc,
      selection: new Selection(0, 0, 0, 0),
      selections: [new Selection(0, 0, 0, 0)],
      revealedRanges: [] as any[],
      setDecorations(type: any, ranges: any[]) {
        let map = state.decorationsByEditor.get(editor);
        if (!map) {
          map = new Map();
          state.decorationsByEditor.set(editor, map);
        }
        map.set(type, ranges);
      },
      revealRange(range: any) {
        editor.revealedRanges.push(range);
      },
    };
    return editor;
  }

  const vscodeMock = {
    Position,
    Range,
    Selection,
    EventEmitter,
    TreeItem,
    ThemeIcon,
    ThemeColor,
    MarkdownString,
    Uri,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    OverviewRulerLane: { Left: 1, Center: 2, Right: 4, Full: 7 },
    TextEditorRevealType: { Default: 0, InCenter: 1 },
    // Intentionally omit `comments` and `authentication` to simulate a stripped-down VS Code fork.
    commands: {
      registerCommand(name: string, fn: (...args: any[]) => any) {
        state.commands.set(name, fn);
        return { dispose: () => state.commands.delete(name) };
      },
      executeCommand(name: string, ...args: any[]) {
        const fn = state.commands.get(name);
        if (!fn) throw new Error(`Command not registered: ${name}`);
        return fn(...args);
      },
    },
    window: {
      get activeTextEditor() {
        return state.activeTextEditor;
      },
      set activeTextEditor(editor: any) {
        state.activeTextEditor = editor;
      },
      get visibleTextEditors() {
        return state.visibleTextEditors;
      },
      createTextEditorDecorationType(options: any) {
        const decType = { id: state.createdDecorationTypes.length, options, dispose: () => {} };
        state.createdDecorationTypes.push(decType);
        return decType;
      },
      createTreeView(viewId: string, opts: { treeDataProvider: any }) {
        state.treeProviders.set(viewId, opts.treeDataProvider);
        return { dispose: () => {} };
      },
      onDidChangeActiveTextEditor(listener: (e: any) => any) {
        state.onDidChangeActiveEditorListeners.push(listener);
        return { dispose: () => {} };
      },
      onDidChangeVisibleTextEditors(listener: (e: any[]) => any) {
        state.onDidChangeVisibleEditorsListeners.push(listener);
        return { dispose: () => {} };
      },
      async showTextDocument(doc: any) {
        let editor = state.visibleTextEditors.find((e) => e.document.uri.fsPath === doc.uri.fsPath);
        if (!editor) {
          editor = makeEditor(doc);
          state.visibleTextEditors.push(editor);
        }
        state.activeTextEditor = editor;
        for (const l of state.onDidChangeActiveEditorListeners) await l(editor);
        return editor;
      },
      async showInputBox() {
        return state.inputBoxQueue.shift();
      },
      async showQuickPick(items: any[]) {
        const picker = state.quickPickQueue.shift();
        if (picker) return picker(items);
        return items[0];
      },
      showInformationMessage(msg: string) {
        state.infoMessages.push(msg);
        return Promise.resolve(undefined);
      },
      showWarningMessage(msg: string) {
        state.warningMessages.push(msg);
        return Promise.resolve(undefined);
      },
      showErrorMessage(msg: string) {
        state.errorMessages.push(msg);
        return Promise.resolve(undefined);
      },
    },
    workspace: {
      workspaceFolders: [{ uri: Uri.file(workspaceRoot), name: path.basename(workspaceRoot), index: 0 }],
      get textDocuments() {
        return Array.from(state.openDocuments.values());
      },
      getWorkspaceFolder(uri: any) {
        if (uri.fsPath.startsWith(workspaceRoot)) {
          return { uri: Uri.file(workspaceRoot), name: path.basename(workspaceRoot), index: 0 };
        }
        return undefined;
      },
      asRelativePath(uriOrPath: any) {
        const fsPath = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
        return path.relative(workspaceRoot, fsPath).replace(/\\/g, '/');
      },
      async openTextDocument(uriOrPath: any) {
        const fsPath = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
        const existing = state.openDocuments.get(fsPath);
        if (existing) return existing;
        const fs = await import('node:fs');
        const text = fs.readFileSync(fsPath, 'utf8');
        const doc = makeDocument(fsPath, text);
        state.openDocuments.set(fsPath, doc);
        return doc;
      },
    },
  };

  const workspaceStore = new Map<string, any>();
  const context = {
    subscriptions: [] as any[],
    // Intentionally omit `secrets` to verify fork memory-only fallback safety.
    workspaceState: {
      get: <T>(key: string, defaultValue?: T): T =>
        workspaceStore.has(key) ? workspaceStore.get(key) : (defaultValue as T),
      update: async (key: string, value: any) => {
        workspaceStore.set(key, structuredClone(value));
      },
    },
  };

  return { vscodeMock, context, state, workspaceStore, makeDocument, makeEditor };
}

function createTempRepo(): { repoRoot: string; subWorkspace: string; headSha: string } {
  const repoRoot = mkdtempSync(path.join(tmpdir(), 'fork-pr-e2e-'));
  const subWorkspace = path.join(repoRoot, 'packages', 'app');
  mkdirSync(path.join(subWorkspace, 'src'), { recursive: true });

  const filePath = path.join(subWorkspace, 'src', 'index.ts');
  writeFileSync(
    filePath,
    [
      'export function greet(name: string) {',
      '  const cleaned = name.trim();',
      '  if (!cleaned) return "hello";',
      '  return `hello ${cleaned}`;',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  git(['remote', 'add', 'origin', 'https://github.com/acme/widget.git']);
  git(['add', '.']);
  git(['commit', '-m', 'initial']);
  git(['checkout', '-b', 'feat/add-greeting']);
  writeFileSync(
    filePath,
    [
      'export function greet(name: string) {',
      '  const cleaned = name.trim();',
      '  if (!cleaned) return "hello world";',
      '  const upper = cleaned.toUpperCase();',
      '  return `hello ${upper}`;',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  git(['add', '.']);
  git(['commit', '-m', 'update greeting']);
  const headSha = git(['rev-parse', 'HEAD']);
  return { repoRoot, subWorkspace, headSha };
}

describe('Feature acceptance E2E (fork-pr-reviewer)', () => {
  const tempDirs: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;

  beforeEach(() => {
    process.env.GITHUB_TOKEN = 'test-pat-123';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalToken;
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function loadBundledExtension(vscodeMock: any) {
    const bundlePath = path.resolve(import.meta.dir, '..', 'dist', 'extension.js');
    const baseRequire = createRequire(bundlePath);
    const fs = baseRequire('node:fs');
    const code = fs.readFileSync(bundlePath, 'utf8');
    const mod = { exports: {} as any };
    const customRequire = (id: string) => (id === 'vscode' ? vscodeMock : baseRequire(id));
    const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', code);
    fn(mod.exports, customRequire, mod, bundlePath, path.dirname(bundlePath));
    return mod.exports;
  }

  test('Scenario 1: multi-line mark, TreeView amber clear, fallback comment, and APPROVE submit', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);

    const postedReviews: any[] = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url;
      const prPayload = {
        number: 42,
        title: 'Update greeting',
        head: { ref: 'feat/add-greeting', sha: headSha, repo: { owner: { login: 'acme' } } },
        base: { ref: 'main' },
      };
      if (url.includes('/repos/acme/widget/pulls?') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify([prPayload]), { status: 200 });
      }
      if (url.endsWith('/repos/acme/widget/pulls/42') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(prPayload), { status: 200 });
      }
      if (url.includes('/repos/acme/widget/pulls/42/files')) {
        return new Response(
          JSON.stringify([
            {
              filename: 'packages/app/src/index.ts',
              status: 'modified',
              patch: [
                '@@ -1,5 +1,6 @@',
                ' export function greet(name: string) {',
                '   const cleaned = name.trim();',
                '-  if (!cleaned) return "hello";',
                '-  return `hello ${cleaned}`;',
                '+  if (!cleaned) return "hello world";',
                '+  const upper = cleaned.toUpperCase();',
                '+  return `hello ${upper}`;',
                ' }',
              ].join('\n'),
            },
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith('/repos/acme/widget/pulls/42/reviews') && init?.method === 'POST') {
        postedReviews.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ id: 9001 }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const { vscodeMock, context, state } = createForkVscodeMock(subWorkspace);
    const ext = loadBundledExtension(vscodeMock);
    ext.activate(context);

    // Open target file from a subdirectory workspace and select lines 1..3 (with trailing col-0 on line index 3)
    const fileAbs = path.join(subWorkspace, 'src', 'index.ts');
    const doc = await vscodeMock.workspace.openTextDocument(fileAbs);
    const editor = await vscodeMock.window.showTextDocument(doc);
    editor.selection = new vscodeMock.Selection(0, 0, 3, 0); // 1-based lines 1..3

    // Load PR via TreeView refresh/select or command, then mark partial section reviewed
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.markReviewed');

    const treeProvider = state.treeProviders.get('prReview.reviewTree');
    expect(treeProvider).toBeDefined();

    // Verify TreeView shows Partially Reviewed group, and opening it applies amber unreviewed decorations
    const groups = await treeProvider.getChildren();
    const partialGroup = groups.find((g: any) => String(g.label).startsWith('Partially Reviewed'));
    expect(partialGroup).toBeDefined();
    const partialFiles = await treeProvider.getChildren(partialGroup);
    expect(partialFiles.length).toBe(1);

    await vscodeMock.commands.executeCommand(
      partialFiles[0].command.command,
      ...partialFiles[0].command.arguments
    );

    const editorDecs = state.decorationsByEditor.get(editor)!;
    const amberRanges = Array.from(editorDecs.entries()).find(
      ([t]) => t.options?.after?.contentText?.includes('unreviewed')
    )?.[1];
    expect(amberRanges && amberRanges.length > 0).toBe(true);

    // Mark remaining lines (1-based lines 4..6) as reviewed -> amber highlight clears and file becomes Reviewed
    editor.selection = new vscodeMock.Selection(3, 0, 5, 1);
    await vscodeMock.commands.executeCommand('prReview.markReviewed');

    const amberRangesAfter = Array.from(state.decorationsByEditor.get(editor)!.entries()).find(
      ([t]) => t.options?.after?.contentText?.includes('unreviewed')
    )?.[1];
    expect(amberRangesAfter?.length ?? 0).toBe(0);

    const groupsAfter = await treeProvider.getChildren();
    expect(groupsAfter.some((g: any) => String(g.label).startsWith('Reviewed'))).toBe(true);

    // Add a valid inline comment via fallback decoration on 1-based line 4 (0-based 3)
    editor.selection = new vscodeMock.Selection(3, 0, 3, 0);
    state.inputBoxQueue.push('Consider handling empty uppercase result');
    await vscodeMock.commands.executeCommand('prReview.addComment');

    const commentBadges = Array.from(state.decorationsByEditor.get(editor)!.entries()).find(
      ([, ranges]) => ranges.some((r: any) => r.renderOptions?.after?.contentText?.includes('Consider handling'))
    )?.[1];
    expect(commentBadges?.length).toBe(1);

    // Submit APPROVE review
    state.quickPickQueue.push((items) => items.find((i) => i.value === 'APPROVE' || i.label?.includes('APPROVE')));
    state.inputBoxQueue.push('Looks clean overall');
    await vscodeMock.commands.executeCommand('prReview.submitReview');

    expect(postedReviews.length).toBe(1);
    expect(postedReviews[0]).toEqual({
      commit_id: headSha,
      event: 'APPROVE',
      body: 'Looks clean overall',
      comments: [
        {
          path: 'packages/app/src/index.ts',
          line: 4,
          side: 'RIGHT',
          body: 'Consider handling empty uppercase result',
        },
      ],
    });
  });

  test('Scenario 2: stale headSha on submit resets reviewed ranges, preserves comments, and blocks invalid hunk', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);

    let postCount = 0;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url;
      const prPayload = {
        number: 42,
        title: 'Update greeting',
        head: { ref: 'feat/add-greeting', sha: headSha, repo: { owner: { login: 'acme' } } },
        base: { ref: 'main' },
      };
      if (url.includes('/repos/acme/widget/pulls?') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify([prPayload]), { status: 200 });
      }
      if (url.endsWith('/repos/acme/widget/pulls/42') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(prPayload), { status: 200 });
      }
      if (url.includes('/repos/acme/widget/pulls/42/files')) {
        return new Response(
          JSON.stringify([
            {
              filename: 'packages/app/src/index.ts',
              status: 'modified',
              patch: ['@@ -3,2 +3,2 @@', '-  old', '+  new line 3', '   line 4'].join('\n'),
            },
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith('/reviews') && init?.method === 'POST') {
        postCount++;
        return new Response(JSON.stringify({ id: 1 }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const { vscodeMock, context, state, workspaceStore } = createForkVscodeMock(subWorkspace);
    // Pre-populate stored state for acme/widget#42 at an older headSha with an out-of-hunk comment on line 99
    workspaceStore.set('prReview.state.v1', {
      'acme/widget#42': {
        headSha: 'old-sha-000',
        reviewedByFile: { 'packages/app/src/index.ts': [{ startLine: 1, endLine: 4 }] },
        wholeFileReviewed: { 'packages/app/src/index.ts': false },
        pendingComments: [
          {
            id: 'c-stale',
            filePath: 'packages/app/src/index.ts',
            line: 99,
            body: 'Stale line comment',
          },
        ],
      },
    });

    const ext = loadBundledExtension(vscodeMock);
    ext.activate(context);

    // Inspect invalid comment via QuickPick without deleting it
    let invalidQuickPickItems: any[] = [];
    state.quickPickQueue.push((items) => {
      invalidQuickPickItems = items;
      return undefined;
    });

    await vscodeMock.commands.executeCommand('prReview.submitReview');

    expect(postCount).toBe(0);
    expect(invalidQuickPickItems.length).toBeGreaterThan(0);

    const savedAll = workspaceStore.get('prReview.state.v1');
    const prState = savedAll['acme/widget#42'];
    expect(prState.headSha).toBe(headSha);
    expect(prState.reviewedByFile).toEqual({});
    expect(prState.pendingComments.length).toBe(1);
    expect(prState.pendingComments[0].line).toBe(99);
  });
});
