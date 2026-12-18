import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { GitHubApiError, GitHubClient, findCommentsOutsideDiff } from '../src/core/githubClient';
import type { PrContext } from '../src/core/types';

function makePr(headSha = 'sha-1'): PrContext {
  return {
    owner: 'acme',
    repo: 'widget',
    pullNumber: 10,
    title: 'Test PR',
    headRef: 'feat',
    headSha,
    baseRef: 'main',
    files: new Map([
      [
        'src/app.ts',
        {
          filePath: 'src/app.ts',
          status: 'modified',
          classification: 'diff',
          changedLines: new Set([5, 6, 7]),
          commentableLines: new Set([5, 6, 7]),
        },
      ],
    ]),
  };
}

describe('R4: inline comments, fallback/native host, pending management, and review submission', () => {
  test('validates pending comments against PR diff hunks and submits review with side: RIGHT', async () => {
    const pr = makePr('sha-abc');
    const valid = [{ id: '1', filePath: 'src/app.ts', line: 6, body: 'Good check' }];
    const invalid = [
      { id: '2', filePath: 'src/app.ts', line: 99, body: 'Out of hunk' },
      { id: '3', filePath: 'src/other.ts', line: 1, body: 'File not in PR' },
    ];

    expect(findCommentsOutsideDiff(pr, [...valid, ...invalid]).map((c) => c.id)).toEqual(['2', '3']);
    expect(findCommentsOutsideDiff(pr, valid)).toEqual([]);

    const sent: any[] = [];
    const client = new GitHubClient(
      { getToken: async () => 'tok', onUnauthorized: async () => undefined },
      (async (_url: any, init?: any) => {
        sent.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ id: 1 }), { status: 201 });
      }) as typeof fetch
    );

    await client.submitReview(pr, 'REQUEST_CHANGES', 'Please fix line 6', valid);
    expect(sent[0]).toEqual({
      commit_id: 'sha-abc',
      event: 'REQUEST_CHANGES',
      body: 'Please fix line 6',
      comments: [{ path: 'src/app.ts', line: 6, side: 'RIGHT', body: 'Good check' }],
    });

    const unprocessableClient = new GitHubClient(
      { getToken: async () => 'tok', onUnauthorized: async () => undefined },
      (async () => new Response('Unprocessable Entity', { status: 422 })) as unknown as typeof fetch
    );
    try {
      await unprocessableClient.submitReview(pr, 'COMMENT', '', valid);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(GitHubApiError);
      expect((err as GitHubApiError).status).toBe(422);
    }
  });

  test('native CommentController hydrates persisted comments, syncs deletes, and manages pending queue', async () => {
    const bundlePath = path.resolve(import.meta.dir, '..', 'dist', 'extension.js');
    const baseRequire = createRequire(bundlePath);
    const code = readFileSync(bundlePath, 'utf8');

    const createdThreads: any[] = [];
    const commands = new Map<string, (...args: any[]) => any>();
    const quickPickQueue: Array<(items: any[]) => any> = [];
    const inputQueue: Array<string | undefined> = [];
    const warnings: string[] = [];
    let commentController: any;

    const editorDoc = {
      uri: { scheme: 'file', fsPath: '/tmp/repo/src/app.ts' },
      lineCount: 20,
    };
    const activeEditor = {
      document: editorDoc,
      selection: { start: { line: 5, character: 0 }, end: { line: 5, character: 0 }, active: { line: 5, character: 0 } },
      setDecorations: () => {},
      revealRange: () => {},
    };

    const vscodeStub = {
      Position: class {
        constructor(public line: number, public character: number) {}
      },
      Range: class {
        public start: any;
        public end: any;
        constructor(a: any, b: any, c?: any, d?: any) {
          if (typeof a === 'number') {
            this.start = { line: a, character: b };
            this.end = { line: c ?? a, character: d ?? 0 };
          } else {
            this.start = a;
            this.end = b;
          }
        }
      },
      Selection: class {
        constructor(public start: any, public end: any) {}
      },
      EventEmitter: class {
        readonly event = () => ({ dispose: () => {} });
        fire() {}
      },
      TreeItem: class {},
      ThemeIcon: class {},
      ThemeColor: class {},
      MarkdownString: class {
        constructor(public value: string = '') {}
      },
      CommentMode: { Editing: 0, Preview: 1 },
      TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
      OverviewRulerLane: { Right: 4 },
      TextEditorRevealType: { InCenter: 1 },
      Uri: { file: (p: string) => ({ scheme: 'file', fsPath: p }) },
      comments: {
        createCommentController() {
          return (commentController = {
            commentingRangeProvider: undefined,
            createCommentThread(uri: any, range: any, comments: any[]) {
              const thread = {
                uri,
                range,
                comments,
                disposed: false,
                dispose: () => {
                  thread.comments = [];
                  thread.disposed = true;
                },
              };
              createdThreads.push(thread);
              return thread;
            },
            dispose: () => {},
          });
        },
      },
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
        activeTextEditor: activeEditor,
        visibleTextEditors: [activeEditor],
        createTextEditorDecorationType: () => ({ dispose: () => {} }),
        createTreeView: () => ({ dispose: () => {} }),
        onDidChangeActiveTextEditor: () => ({ dispose: () => {} }),
        onDidChangeVisibleTextEditors: () => ({ dispose: () => {} }),
        showTextDocument: async () => activeEditor,
        showInputBox: async () => inputQueue.shift(),
        showQuickPick: async (items: any[]) => quickPickQueue.shift()?.(items) ?? items[0],
        showInformationMessage: async () => undefined,
        showWarningMessage: async (m: string) => {
          warnings.push(m);
          return undefined;
        },
        showErrorMessage: async () => undefined,
      },
      workspace: {
        workspaceFolders: [{ uri: { scheme: 'file', fsPath: '/tmp/repo' } }],
        textDocuments: [editorDoc],
        getWorkspaceFolder: () => ({ uri: { scheme: 'file', fsPath: '/tmp/repo' } }),
        asRelativePath: (u: any) => path.relative('/tmp/repo', u.fsPath ?? String(u)).replace(/\\/g, '/'),
        openTextDocument: async () => editorDoc,
      },
    };

    const storeMap = new Map<string, any>();
    storeMap.set('prReview.state.v1', {
      'local:HEAD': {
        reviewedByFile: {},
        wholeFileReviewed: {},
        pendingComments: [{ id: 'c1', filePath: 'src/app.ts', line: 6, body: 'Persisted comment' }],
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

    const pendingCount = () => storeMap.get('prReview.state.v1')['local:HEAD'].pendingComments.length;
    const addCommentFromKeyboard = () => commands.get('prReview.addComment')?.();

    const persistedThread = createdThreads[0];
    expect(createdThreads.length).toBe(1);
    expect(persistedThread.comments[0].body.value).toContain('Persisted comment');

    const pickPersistedComment = (items: any[]) => items.find((i) => i.comment?.id === 'c1');
    const pickDelete = (items: any[]) => items.find((i) => i.action === 'delete');
    quickPickQueue.push(pickPersistedComment, pickDelete);
    await commands.get('prReview.managePendingComments')?.();
    expect(pendingCount()).toBe(0);
    expect(persistedThread.comments.length).toBe(0);

    inputQueue.push('Native thread delete check');
    await addCommentFromKeyboard();
    expect(pendingCount()).toBe(1);
    const activeThread = createdThreads.find((t) => t.comments.length > 0);
    expect(activeThread).toBeDefined();
    await commands.get('prReview.deleteThreadComment')?.({ comment: activeThread.comments[0] });
    expect(pendingCount()).toBe(0);

    const threadsOnScreen = () => createdThreads.filter((t) => !t.disposed && t.comments.length > 0);
    inputQueue.push('first');
    await addCommentFromKeyboard();
    await commands.get('prReview.addComment')?.({ thread: threadsOnScreen()[0], text: 'reply' });
    expect(threadsOnScreen().flatMap((t) => t.comments.map((c: any) => c.body.value))).toEqual(['first', 'reply']);

    const commentingRangesWithNoPr = (uri: any) =>
      commentController.commentingRangeProvider.provideCommentingRanges({ uri, lineCount: 20 });
    expect(commentingRangesWithNoPr({ scheme: 'file', fsPath: '/tmp/repo/src/app.ts' })).toHaveLength(1);
    expect(commentingRangesWithNoPr({ scheme: 'git', fsPath: '/tmp/repo/src/app.ts' })).toEqual([]);
    expect(commentingRangesWithNoPr({ scheme: 'output', fsPath: 'extension-output-1' })).toEqual([]);
  });
});
