import { describe, expect, spyOn, test } from 'bun:test';
import { GitHubClient, isInlineThread } from '../src/core/githubClient';
import { PR_FILE, PR_PATCH, findCommentMarks, setupE2eHooks, tick, type MockGitHubOpts } from './helpers/e2eHarness';

const SAMPLE_COMMENTS_GRAPHQL = {
  viewer: { login: 'me' },
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            id: 'thread-active',
            isResolved: false,
            isOutdated: false,
            path: PR_FILE,
            line: 4,
            originalLine: 4,
            diffSide: 'RIGHT',
            subjectType: 'LINE',
            comments: {
              nodes: [
                {
                  id: 'rc-1',
                  body: 'Consider extracting helper',
                  url: 'https://github.com/acme/widget/pull/42#discussion_r1',
                  createdAt: '2026-12-20T10:00:00Z',
                  author: { login: 'alice' },
                },
                {
                  id: 'rc-2',
                  body: 'Good idea, will do',
                  url: 'https://github.com/acme/widget/pull/42#discussion_r2',
                  createdAt: '2026-12-20T11:00:00Z',
                  author: { login: 'me' },
                },
              ],
            },
          },
          {
            id: 'thread-resolved',
            isResolved: true,
            isOutdated: false,
            path: PR_FILE,
            line: 3,
            originalLine: 3,
            diffSide: 'RIGHT',
            subjectType: 'LINE',
            comments: {
              nodes: [
                {
                  id: 'rc-resolved',
                  body: 'Already fixed',
                  url: 'https://github.com/acme/widget/pull/42#discussion_r3',
                  createdAt: '2026-12-19T10:00:00Z',
                  author: { login: 'bob' },
                },
              ],
            },
          },
          {
            id: 'thread-outdated',
            isResolved: false,
            isOutdated: true,
            path: PR_FILE,
            line: null,
            originalLine: 2,
            diffSide: 'RIGHT',
            subjectType: 'LINE',
            comments: {
              nodes: [
                {
                  id: 'rc-outdated',
                  body: 'Old line feedback',
                  url: 'https://github.com/acme/widget/pull/42#discussion_r4',
                  createdAt: '2026-12-20T09:00:00Z',
                  author: { login: 'bob' },
                },
              ],
            },
          },
          {
            id: 'thread-file',
            isResolved: false,
            isOutdated: false,
            path: 'README.md',
            line: null,
            originalLine: null,
            diffSide: 'RIGHT',
            subjectType: 'FILE',
            comments: {
              nodes: [
                {
                  id: 'rc-file',
                  body: 'Please update changelog too',
                  url: 'https://github.com/acme/widget/pull/42#discussion_r5',
                  createdAt: '2026-12-20T12:00:00Z',
                  author: { login: 'carol' },
                },
              ],
            },
          },
        ],
      },
      comments: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            id: 'ic-1',
            body: 'Overall approach looks clean!',
            url: 'https://github.com/acme/widget/pull/42#issuecomment-1',
            createdAt: '2026-12-20T08:00:00Z',
            author: { login: 'alice' },
          },
        ],
      },
      reviews: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            id: 'rev-pending',
            state: 'PENDING',
            body: 'Draft review',
            url: 'https://github.com/acme/widget/pull/42#pullrequestreview-0',
            submittedAt: '2026-12-20T13:00:00Z',
            author: { login: 'me' },
          },
          {
            id: 'rev-empty-comment',
            state: 'COMMENTED',
            body: '   ',
            url: 'https://github.com/acme/widget/pull/42#pullrequestreview-1',
            submittedAt: '2026-12-20T13:30:00Z',
            author: { login: 'bob' },
          },
          {
            id: 'rev-approved',
            state: 'APPROVED',
            body: 'LGTM',
            url: 'https://github.com/acme/widget/pull/42#pullrequestreview-2',
            submittedAt: '2026-12-20T14:00:00Z',
            author: { login: 'carol' },
          },
        ],
      },
    },
  },
};

describe('PR comments (inline review threads and general comments)', () => {
  const { createTrackedTempRepo, openPrFile } = setupE2eHooks();

  test('fetchPrComments filters resolved threads, distinguishes viewer, paginates, and sorts general comments', async () => {
    const queries: any[] = [];
    const client = new GitHubClient(
      { getToken: async () => 'tok', onUnauthorized: async () => undefined },
      (async (_url: any, init?: any) => {
        const body = JSON.parse(init.body);
        queries.push(body);
        if (!body.variables.after) {
          return new Response(
            JSON.stringify({
              data: {
                ...SAMPLE_COMMENTS_GRAPHQL,
                repository: {
                  pullRequest: {
                    ...SAMPLE_COMMENTS_GRAPHQL.repository.pullRequest,
                    comments: {
                      pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                      nodes: SAMPLE_COMMENTS_GRAPHQL.repository.pullRequest.comments.nodes,
                    },
                  },
                },
              },
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  comments: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'ic-2',
                        body: 'Follow-up note',
                        url: 'https://github.com/acme/widget/pull/42#issuecomment-2',
                        createdAt: '2026-12-20T15:00:00Z',
                        author: { login: 'me' },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch
    );

    const snapshot = await client.fetchPrComments('acme', 'widget', 42);
    expect(queries).toHaveLength(2);
    expect(queries[1].variables.after).toBe('cursor-1');
    expect(snapshot.viewerLogin).toBe('me');

    expect(snapshot.threads.map((t) => t.id)).toEqual(['thread-active', 'thread-outdated', 'thread-file']);
    expect(snapshot.threads.map((t) => isInlineThread(t))).toEqual([true, false, false]);
    expect(snapshot.threads[0]!.comments.map((c) => [c.author, c.isMine])).toEqual([
      ['alice', false],
      ['me', true],
    ]);

    expect(snapshot.generalComments.map((c) => [c.id, c.kind, c.state, c.isMine])).toEqual([
      ['ic-1', 'comment', undefined, false],
      ['rev-approved', 'review', 'APPROVED', false],
      ['ic-2', 'comment', undefined, true],
    ]);
  });

  test('sidebar shows file comment indicators, expandable inline/outdated/file threads, and general comments', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, {
      withComments: true,
      prFiles: [
        {
          filename: PR_FILE,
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
        { filename: 'README.md', status: 'added', patch: '@@ -0,0 +1,1 @@\n+# Widget' },
      ],
      prCommentsData: SAMPLE_COMMENTS_GRAPHQL,
      initialWorkspaceState: {
        'prReview.state.v1': {
          'acme/widget#42': {
            headSha,
            reviewedByFile: { 'README.md': [{ startLine: 1, endLine: 1 }] },
            wholeFileReviewed: {},
            pendingComments: [],
          },
        },
      },
    });

    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await tick(30);

    const tree = state.treeProviders.get('prReview.reviewTree');
    const view = state.createdTreeViews.get('prReview.reviewTree');
    const roots = await tree.getChildren();

    expect(view.description).toContain('5 comments');
    expect(roots.map((n: any) => n.label)).toEqual([
      'Not Reviewed (1)',
      'Reviewed (1)',
      'General Comments (2)',
    ]);

    // Active inline thread is rendered natively (read-only) with both replies; outdated & file threads are NOT inline.
    const nativeThreads = state.createdThreads.filter((t: any) => !t.disposed);
    expect(nativeThreads).toHaveLength(1);
    expect(nativeThreads[0].canReply).toBe(false);
    expect(nativeThreads[0].range.start.line).toBe(3);
    expect(nativeThreads[0].comments.map((c: any) => [c.author.name, c.body.value])).toEqual([
      ['alice', 'Consider extracting helper'],
      ['me (You)', 'Good idea, will do'],
    ]);

    // File row under Not Reviewed shows comment badge and lists both active and outdated threads.
    const [notReviewed, reviewed, generalGroup] = roots;
    const [folder] = await tree.getChildren(notReviewed);
    expect(folder.description).toContain('💬 2');
    const [appFile] = await tree.getChildren(folder);
    expect(appFile.description).toContain('💬 2');
    const appChildren = await tree.getChildren(appFile);
    const threadNodes = appChildren.filter((c: any) => c.contextValue === 'reviewCommentThread');
    expect(threadNodes.map((n: any) => n.label)).toEqual([
      'Line 4 · alice',
      'Line 2 (outdated) · bob',
    ]);
    expect(threadNodes[0].description).toContain('(+1)');

    // Fully reviewed file with a file-level comment is still expandable to read it.
    const [readmeFile] = await tree.getChildren(reviewed);
    expect(readmeFile.description).toBe('100% · 💬 1');
    expect(readmeFile.collapsibleState).toBe(vscodeMock.TreeItemCollapsibleState.Collapsed);
    const readmeChildren = await tree.getChildren(readmeFile);
    expect(readmeChildren.map((n: any) => n.label)).toEqual(['File · carol']);

    // General Comments group shows conversation comments and review verdicts; without a content provider, clicking falls back to browser.
    const generalNodes = await tree.getChildren(generalGroup);
    expect(generalNodes.map((n: any) => n.label)).toEqual(['alice', 'carol · approved']);
    await vscodeMock.commands.executeCommand('prReview.openPrComment', generalNodes[1].command.arguments[0]);
    expect(state.openedExternalUrls).toEqual(['https://github.com/acme/widget/pull/42#pullrequestreview-2']);

    // Clicking an inline thread opens the file at that line without showing the "Unreviewed in ..." toast.
    state.infoMessages.length = 0;
    await vscodeMock.commands.executeCommand('prReview.openPrComment', threadNodes[0].command.arguments[0]);
    expect(state.activeTextEditor.selection.start.line).toBe(3);
    expect(state.infoMessages.some((m) => m.startsWith('Unreviewed in'))).toBe(false);

    // Clicking an outdated thread opens the file at originalLine and notes that it is outdated.
    await vscodeMock.commands.executeCommand('prReview.openPrComment', threadNodes[1].command.arguments[0]);
    expect(state.activeTextEditor.selection.start.line).toBe(1);
    expect(state.infoMessages.some((m) => m.includes('Outdated review comment'))).toBe(true);
  });

  test('clicking a general comment opens all general comments inside the IDE and jumps to it', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, {
      withDiffView: true,
      prCommentsData: SAMPLE_COMMENTS_GRAPHQL,
    });

    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await tick(30);

    const tree = state.treeProviders.get('prReview.reviewTree');
    const roots = await tree.getChildren();
    const generalGroup = roots.find((n: any) => n.id === 'group:generalComments');
    const generalNodes = await tree.getChildren(generalGroup);

    await vscodeMock.commands.executeCommand('prReview.openPrComment', generalNodes[1].command.arguments[0]);

    expect(state.openedExternalUrls).toEqual([]);
    const openedDoc = state.activeTextEditor.document;
    expect(openedDoc.uri.scheme).toBe('pr-review-comments');
    expect(openedDoc.text).toContain('Overall approach looks clean!');
    expect(openedDoc.text).toContain('### carol · APPROVED');
    expect(openedDoc.text).toContain('LGTM');
    expect(openedDoc.text).toContain('[Open on GitHub](https://github.com/acme/widget/pull/42#pullrequestreview-2)');
    const jumpedLine = openedDoc.lineAt(state.activeTextEditor.selection.start.line).text;
    expect(jumpedLine).toContain('### carol · APPROVED');
  });

  test('strips HTML metadata comments from bot reviews in sidebar preview and opened document', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, {
      withDiffView: true,
      prCommentsData: {
        viewer: { login: 'me' },
        repository: {
          pullRequest: {
            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            reviews: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'rev-copilot',
                  state: 'COMMENTED',
                  body: '<!-- ccr-overview-v1 -->\n### Summary\nGate Taiwan Mahjong properly.',
                  url: 'https://github.com/acme/widget/pull/42#pullrequestreview-9',
                  submittedAt: '2026-12-22T08:00:00Z',
                  author: { login: 'copilot-pull-request-reviewer' },
                },
              ],
            },
          },
        },
      },
    });

    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await tick(30);

    const tree = state.treeProviders.get('prReview.reviewTree');
    const roots = await tree.getChildren();
    const generalGroup = roots.find((n: any) => n.id === 'group:generalComments');
    const [node] = await tree.getChildren(generalGroup);

    expect(node.description).not.toContain('<!--');
    expect(node.description).toContain('Summary');
    expect(node.tooltip.value).not.toContain('<!--');

    await vscodeMock.commands.executeCommand('prReview.openPrComment', node.command.arguments[0]);
    expect(state.activeTextEditor.document.uri.scheme).toBe('pr-review-comments');
    expect(state.activeTextEditor.document.text).not.toContain('ccr-overview-v1');
    expect(state.activeTextEditor.document.text).toContain('Gate Taiwan Mahjong properly.');
  });

  test('fallback host renders inline GitHub thread badges without CommentController', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha, {
      prCommentsData: SAMPLE_COMMENTS_GRAPHQL,
    });

    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await tick(30);

    const marks = findCommentMarks(state, editor);
    expect(marks).toHaveLength(1);
    expect(marks![0].range.start.line).toBe(3);
    expect(marks![0].renderOptions.after.contentText).toContain('@alice');
    expect(marks![0].renderOptions.after.contentText).toContain('(+1)');
  });

  test('paginates reviewThreads and reviews and caps extra pages at 5', async () => {
    const queries: any[] = [];
    const client = new GitHubClient(
      { getToken: async () => 'tok', onUnauthorized: async () => undefined },
      (async (_url: any, init?: any) => {
        const body = JSON.parse(init.body);
        queries.push(body);
        const after: string | undefined = body.variables.after;
        if (!after) {
          return new Response(
            JSON.stringify({
              data: {
                viewer: { login: 'me' },
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      pageInfo: { hasNextPage: true, endCursor: 't-1' },
                      nodes: [],
                    },
                    comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                    reviews: {
                      pageInfo: { hasNextPage: true, endCursor: 'r-1' },
                      nodes: [],
                    },
                  },
                },
              },
            }),
            { status: 200 }
          );
        }
        if (after.startsWith('t-')) {
          const page = Number(after.slice(2));
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      pageInfo: { hasNextPage: true, endCursor: `t-${page + 1}` },
                      nodes: [
                        {
                          id: `thread-p${page}`,
                          isResolved: false,
                          isOutdated: false,
                          path: PR_FILE,
                          line: page,
                          diffSide: 'RIGHT',
                          subjectType: 'LINE',
                          comments: {
                            nodes: [
                              {
                                id: `c-p${page}`,
                                body: `Thread page ${page}`,
                                url: `https://github.com/acme/widget/pull/42#discussion_r${page}`,
                                createdAt: '2026-12-20T10:00:00Z',
                                author: { login: 'alice' },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviews: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'rev-p2',
                        state: 'CHANGES_REQUESTED',
                        body: 'Please address comments',
                        url: 'https://github.com/acme/widget/pull/42#pullrequestreview-99',
                        submittedAt: '2026-12-20T16:00:00Z',
                        author: { login: 'bob' },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch
    );

    const snapshot = await client.fetchPrComments('acme', 'widget', 42);
    expect(snapshot.threads.map((t) => t.id)).toEqual([
      'thread-p1',
      'thread-p2',
      'thread-p3',
      'thread-p4',
      'thread-p5',
    ]);
    expect(snapshot.generalComments.map((c) => [c.id, c.state])).toEqual([['rev-p2', 'CHANGES_REQUESTED']]);
    // 1 initial + 5 capped reviewThreads pages + 1 reviews page = 7
    expect(queries).toHaveLength(7);
  });

  test('draws LEFT-side threads on the base document, jumps to the base line, and handles removed files with URL scheme guard', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, {
      withComments: true,
      withDiffView: true,
      prFiles: [
        { filename: PR_FILE, status: 'modified', patch: PR_PATCH },
        { filename: 'old.ts', status: 'removed' },
      ],
      prCommentsData: {
        viewer: { login: 'me' },
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'thread-left',
                  isResolved: false,
                  isOutdated: false,
                  path: PR_FILE,
                  line: 3,
                  originalLine: 3,
                  diffSide: 'LEFT',
                  subjectType: 'LINE',
                  comments: {
                    nodes: [
                      {
                        id: 'rc-left',
                        body: 'Why remove this line?',
                        url: 'https://github.com/acme/widget/pull/42#discussion_r10',
                        createdAt: '2026-12-20T10:00:00Z',
                        author: { login: 'alice' },
                      },
                    ],
                  },
                },
                {
                  id: 'thread-removed-https',
                  isResolved: false,
                  isOutdated: false,
                  path: 'old.ts',
                  line: null,
                  originalLine: 1,
                  diffSide: 'LEFT',
                  subjectType: 'LINE',
                  comments: {
                    nodes: [
                      {
                        id: 'rc-removed',
                        body: 'Double check removal',
                        url: 'https://github.com/acme/widget/pull/42#discussion_r11',
                        createdAt: '2026-12-20T11:00:00Z',
                        author: { login: 'bob' },
                      },
                    ],
                  },
                },
                {
                  id: 'thread-removed-unsafe',
                  isResolved: false,
                  isOutdated: false,
                  path: 'old.ts',
                  line: null,
                  originalLine: 2,
                  diffSide: 'LEFT',
                  subjectType: 'LINE',
                  comments: {
                    nodes: [
                      {
                        id: 'rc-unsafe',
                        body: 'Unsafe url test',
                        url: 'javascript:alert(1)',
                        createdAt: '2026-12-20T12:00:00Z',
                        author: { login: 'mallory' },
                      },
                    ],
                  },
                },
                {
                  id: 'thread-removed-line',
                  isResolved: false,
                  isOutdated: false,
                  path: 'old.ts',
                  line: 4,
                  originalLine: 4,
                  diffSide: 'LEFT',
                  subjectType: 'LINE',
                  comments: {
                    nodes: [{ id: 'rc-gone', body: 'Gone', createdAt: '2026-12-20T13:00:00Z', author: { login: 'bob' } }],
                  },
                },
              ],
            },
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'ic-unsafe',
                  body: 'Bad link should be omitted',
                  url: 'javascript:alert(2)',
                  createdAt: '2026-12-20T12:00:00Z',
                  author: { login: 'mallory' },
                },
              ],
            },
            reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    });

    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await tick(30);

    // A LEFT-side thread sits on the base side of the diff, at its base line, never on the PR file.
    // (Threads without a current line stay in the sidebar only.)
    const drawn = state.createdThreads.filter((t: any) => !t.disposed);
    expect(drawn.map((t: any) => [t.uri.scheme, t.uri.path, t.range.start.line])).toEqual([
      ['pr-review-base', `/${PR_FILE}`, 2],
      ['pr-review-base', '/old.ts', 3],
    ]);

    const tree = state.treeProviders.get('prReview.reviewTree');
    const [notReviewed, generalGroup] = await tree.getChildren();
    const [folder, removedFile] = await tree.getChildren(notReviewed);
    const [appFile] = await tree.getChildren(folder);

    const appThreadNodes = (await tree.getChildren(appFile)).filter((c: any) => c.contextValue === 'reviewCommentThread');
    expect(appThreadNodes.map((n: any) => n.label)).toEqual(['Base line 3 · alice']);

    // vscode.diff shows both sides; the mock has to add the base editor itself.
    const executeCommand = vscodeMock.commands.executeCommand;
    let baseEditor: any;
    vscodeMock.commands.executeCommand = async (name: string, ...args: any[]) => {
      const result = await executeCommand(name, ...args);
      if (name === 'vscode.diff') {
        baseEditor = {
          document: { uri: args[0], lineCount: 10, getText: () => '', lineAt: () => ({ text: '' }) },
          setDecorations: () => {},
          revealRange: (range: any) => (baseEditor.revealed = range),
        };
        state.visibleTextEditors.push(baseEditor);
      }
      return result;
    };
    await executeCommand('prReview.openPrComment', appThreadNodes[0].command.arguments[0]);
    // Base line 3 must not be treated as line 3 of the PR file (the diff's selection is on that side).
    expect(state.diffCalls.at(-1)!.options).toBeUndefined();
    expect(baseEditor.revealed.start.line).toBe(2);
    expect(baseEditor.selection.start.line).toBe(2);
    // The thread follows the exact base document the diff opened.
    const live = state.createdThreads.filter((t: any) => !t.disposed);
    expect(live[0].uri.query).toBe(state.diffCalls.at(-1)!.left.query);

    const removedThreadNodes = await tree.getChildren(removedFile);
    await vscodeMock.commands.executeCommand('prReview.openPrComment', removedThreadNodes[0].command.arguments[0]);
    expect(state.openedExternalUrls).toEqual(['https://github.com/acme/widget/pull/42#discussion_r11']);

    // A removed file's thread with a current line jumps to it in the deleted-file diff.
    await vscodeMock.commands.executeCommand('prReview.openPrComment', removedThreadNodes[2].command.arguments[0]);
    expect(baseEditor.revealed.start.line).toBe(3);

    // Non-HTTPS URL on a removed file must not call openExternal.
    state.openedExternalUrls.length = 0;
    await vscodeMock.commands.executeCommand('prReview.openPrComment', removedThreadNodes[1].command.arguments[0]);
    expect(state.openedExternalUrls).toEqual([]);

    // Non-HTTPS URL on a general comment must not be rendered as a markdown link.
    const [unsafeGeneralNode] = await tree.getChildren(generalGroup);
    await vscodeMock.commands.executeCommand('prReview.openPrComment', unsafeGeneralNode.command.arguments[0]);
    expect(state.activeTextEditor.document.text).not.toContain('javascript:');
  });

  test('deduplicates comments posted this session once GitHub returns the same comment URL', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const postedComments: any[] = [];
    const ghOpts: MockGitHubOpts & { withComments: true } = {
      withComments: true,
      postedComments,
      prCommentsData: {
        viewer: { login: 'me' },
        repository: {
          pullRequest: {
            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    };
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha, ghOpts);

    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await tick(30);

    editor.selection = new vscodeMock.Selection(3, 0, 3, 0);
    state.inputBoxQueue.push('Nice helper');
    await vscodeMock.commands.executeCommand('prReview.addComment');
    expect(postedComments).toHaveLength(1);
    expect(state.createdThreads.filter((t: any) => !t.disposed)).toHaveLength(1);

    // Refresh now returns that exact posted comment URL from GraphQL.
    ghOpts.prCommentsData = {
      viewer: { login: 'me' },
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: 'thread-posted-9',
                isResolved: false,
                isOutdated: false,
                path: PR_FILE,
                line: 4,
                originalLine: 4,
                diffSide: 'RIGHT',
                subjectType: 'LINE',
                comments: {
                  nodes: [
                    {
                      id: 'rc-9',
                      body: 'Nice helper',
                      url: 'https://github.com/acme/widget/pull/42#discussion_r9',
                      createdAt: '2026-12-22T09:00:00Z',
                      author: { login: 'me' },
                    },
                  ],
                },
              },
            ],
          },
          comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        },
      },
    };
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    await tick(30);

    const activeThreads = state.createdThreads.filter((t: any) => !t.disposed);
    expect(activeThreads).toHaveLength(1);
    expect(activeThreads[0].comments.map((c: any) => [c.author.name, c.body.value])).toEqual([
      ['me (You)', 'Nice helper'],
    ]);
  });

  test('general comments jump stays accurate after new comments arrive above it', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const ghOpts: MockGitHubOpts & { withDiffView: true } = {
      withDiffView: true,
      prCommentsData: {
        viewer: { login: 'me' },
        repository: {
          pullRequest: {
            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'ic-target',
                  body: 'Target comment body',
                  url: 'https://github.com/acme/widget/pull/42#issuecomment-2',
                  createdAt: '2026-12-20T12:00:00Z',
                  author: { login: 'carol' },
                },
              ],
            },
            reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    };
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, ghOpts);

    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await tick(30);

    const tree = state.treeProviders.get('prReview.reviewTree');
    const [, firstGeneralGroup] = await tree.getChildren();
    const [firstNode] = await tree.getChildren(firstGeneralGroup);
    await vscodeMock.commands.executeCommand('prReview.openPrComment', firstNode.command.arguments[0]);
    const initialLine = state.activeTextEditor.selection.start.line;

    // Refresh inserts an older comment above ic-target, shifting its heading line down.
    ghOpts.prCommentsData = {
      viewer: { login: 'me' },
      repository: {
        pullRequest: {
          reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          comments: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: 'ic-earlier',
                body: 'Earlier\nmultiline\ncomment\nhere',
                url: 'https://github.com/acme/widget/pull/42#issuecomment-1',
                createdAt: '2026-12-20T08:00:00Z',
                author: { login: 'alice' },
              },
              {
                id: 'ic-target',
                body: 'Target comment body',
                url: 'https://github.com/acme/widget/pull/42#issuecomment-2',
                createdAt: '2026-12-20T12:00:00Z',
                author: { login: 'carol' },
              },
            ],
          },
          reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        },
      },
    };
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    await tick(30);

    const [, updatedGeneralGroup] = await tree.getChildren();
    const updatedNodes = await tree.getChildren(updatedGeneralGroup);
    await vscodeMock.commands.executeCommand('prReview.openPrComment', updatedNodes[1].command.arguments[0]);

    const newLine = state.activeTextEditor.selection.start.line;
    expect(newLine).toBeGreaterThan(initialLine);
    expect(state.activeTextEditor.document.lineAt(newLine).text).toContain('### carol');
  });

  test('comment fetch failure logs a warning without breaking PR loading', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, {
        withComments: true,
        prFiles: [{ filename: PR_FILE, status: 'modified', patch: PR_PATCH }],
        prCommentsError: 'GraphQL rate limited',
      });

      await vscodeMock.commands.executeCommand('prReview.selectPr');
      await tick(30);

      const tree = state.treeProviders.get('prReview.reviewTree');
      const roots = await tree.getChildren();
      expect(roots.map((n: any) => n.label)).toEqual(['Not Reviewed (1)']);
      expect(warnSpy).toHaveBeenCalled();
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('GraphQL rate limited');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
