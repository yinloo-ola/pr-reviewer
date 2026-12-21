import { describe, expect, test } from 'bun:test';
import { GitHubApiError, GitHubClient, findCommentsOutsideDiff } from '../src/core/githubClient';
import type { PrContext } from '../src/core/types';
import { createForkVscodeMock, loadBundledExtension } from './helpers/vscodeMock';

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
    const fsPath = '/tmp/repo/src/app.ts';
    const { vscodeMock, context, state, workspaceStore, makeEditor } = createForkVscodeMock('/tmp/repo', {
      withComments: true,
      preopenedDocs: [{ fsPath, text: Array.from({ length: 20 }, () => 'x').join('\n') }],
      initialWorkspaceState: {
        'prReview.state.v1': {
          'local:HEAD': {
            reviewedByFile: {},
            wholeFileReviewed: {},
            pendingComments: [{ id: 'c1', filePath: 'src/app.ts', line: 6, body: 'Persisted comment' }],
          },
        },
      },
    });
    const editor = makeEditor(state.openDocuments.get(fsPath));
    editor.selection = new vscodeMock.Selection(5, 0, 5, 0);
    state.activeTextEditor = editor;
    state.visibleTextEditors.push(editor);

    loadBundledExtension(vscodeMock).activate(context);

    const pendingCount = () => workspaceStore.get('prReview.state.v1')['local:HEAD'].pendingComments.length;
    const addCommentFromKeyboard = () => state.commands.get('prReview.addComment')?.();

    const persistedThread = state.createdThreads[0];
    expect(state.createdThreads.length).toBe(1);
    expect(persistedThread.comments[0].body.value).toContain('Persisted comment');

    const pickPersistedComment = (items: any[]) => items.find((i) => i.comment?.id === 'c1');
    const pickDelete = (items: any[]) => items.find((i) => i.action === 'delete');
    state.quickPickQueue.push(pickPersistedComment, pickDelete);
    await state.commands.get('prReview.managePendingComments')?.();
    expect(pendingCount()).toBe(0);
    expect(persistedThread.comments.length).toBe(0);

    state.inputBoxQueue.push('Native thread delete check');
    await addCommentFromKeyboard();
    expect(pendingCount()).toBe(1);
    const activeThread = state.createdThreads.find((t) => t.comments.length > 0);
    expect(activeThread).toBeDefined();
    await state.commands.get('prReview.deleteThreadComment')?.({ comment: activeThread.comments[0] });
    expect(pendingCount()).toBe(0);

    const threadsOnScreen = () => state.createdThreads.filter((t) => !t.disposed && t.comments.length > 0);
    state.inputBoxQueue.push('first');
    await addCommentFromKeyboard();
    await state.commands.get('prReview.addComment')?.({ thread: threadsOnScreen()[0], text: 'reply' });
    expect(threadsOnScreen().flatMap((t) => t.comments.map((c: any) => c.body.value))).toEqual(['first', 'reply']);

    const commentingRangesWithNoPr = (uri: any) =>
      state.commentController.commentingRangeProvider.provideCommentingRanges({ uri, lineCount: 20 });
    const offlineRanges = commentingRangesWithNoPr({ scheme: 'file', fsPath });
    expect(offlineRanges).toHaveLength(1);
    expect(offlineRanges[0].start.line).toBe(0);
    expect(offlineRanges[0].end.line).toBe(19);
    expect(offlineRanges[0].end.character).toBeGreaterThan(0);
    expect(commentingRangesWithNoPr({ scheme: 'git', fsPath })).toEqual([]);
    expect(commentingRangesWithNoPr({ scheme: 'output', fsPath: 'extension-output-1' })).toEqual([]);
  });

  test('a comment sync re-sends only the threads whose comments changed', async () => {
    const appPath = '/tmp/repo/src/app.ts';
    const { vscodeMock, context, state, makeEditor } = createForkVscodeMock('/tmp/repo', {
      withComments: true,
      preopenedDocs: [{ fsPath: appPath, text: Array.from({ length: 20 }, () => 'x').join('\n') }],
      initialWorkspaceState: {
        'prReview.state.v1': {
          'local:HEAD': {
            reviewedByFile: {},
            wholeFileReviewed: {},
            pendingComments: [
              { id: 'c1', filePath: 'src/app.ts', line: 6, body: 'on line 6' },
              { id: 'c2', filePath: 'src/app.ts', line: 8, body: 'on line 8' },
              { id: 'c3', filePath: 'src/closed.ts', line: 3, body: 'in a file that is not open' },
            ],
          },
        },
      },
    });
    const appDocument = state.openDocuments.get(appPath);
    const editor = makeEditor(appDocument);
    editor.selection = new vscodeMock.Selection(5, 0, 5, 0);
    state.activeTextEditor = editor;
    state.visibleTextEditors.push(editor);
    loadBundledExtension(vscodeMock).activate(context);

    const [line6, line8, closed] = state.createdThreads;
    expect(line6.uri).toBe(appDocument.uri);
    expect(line8.uri).toBe(appDocument.uri);
    expect(closed.uri.fsPath).toBe('/tmp/repo/src/closed.ts');
    const assignments = countCommentAssignments(state.createdThreads);

    state.inputBoxQueue.push('second on line 6');
    await state.commands.get('prReview.addComment')?.();
    expect(line6.comments.map((c: any) => c.body.value)).toEqual(['on line 6', 'second on line 6']);
    expect([line6, line8, closed].map((t) => assignments.get(t) ?? 0)).toEqual([1, 0, 0]);

    await state.commands.get('prReview.refreshTree')?.();
    expect([line6, line8, closed].map((t) => assignments.get(t) ?? 0)).toEqual([1, 0, 0]);
    expect(line8.comments.map((c: any) => c.body.value)).toEqual(['on line 8']);
  });
});

// Each assignment to thread.comments is a redraw request to VS Code.
function countCommentAssignments(threads: any[]): Map<any, number> {
  const assignments = new Map<any, number>();
  for (const thread of threads) {
    let comments = thread.comments;
    Object.defineProperty(thread, 'comments', {
      get: () => comments,
      set: (value) => {
        comments = value;
        assignments.set(thread, (assignments.get(thread) ?? 0) + 1);
      },
    });
  }
  return assignments;
}
