import { describe, expect, test } from 'bun:test';
import { filesIn, pr42, setupE2eHooks, tick, viewedPaths } from './helpers/e2eHarness';

const { createTrackedTempRepo, openPrFile } = setupE2eHooks();

const FILE_A = 'packages/app/src/a.ts';
const FILE_B = 'packages/app/src/b.ts';
const FILE_C = 'packages/app/src/c.ts';
const FILE_D = 'packages/app/src/d.ts';

const PATCH_3_LINES = ['@@ -1,2 +1,3 @@', ' line 1', '+added 2', '+added 3', '+added 4'].join('\n');
const PATCH_D_V2 = ['@@ -1,2 +1,3 @@', ' line 1', '+added 2', '+modified 3', '+added 4'].join('\n');

function viewedResponse(
  headSha: string,
  entries: Array<{ path: string; viewerViewedState: 'VIEWED' | 'UNVIEWED' | 'DISMISSED' }>,
  hasNextPage = false,
  endCursor: string | null = null
) {
  return {
    repository: {
      pullRequest: {
        headRefOid: headSha,
        files: {
          pageInfo: { hasNextPage, endCursor },
          nodes: entries,
        },
      },
    },
  };
}

function statusOf(tree: any, filePath: string): Promise<string | undefined> {
  return tree.getChildren().then(async (groups: any[]) => {
    for (const group of groups) {
      const match = (await filesIn(tree, group)).find((f: any) => f.summary.filePath === filePath);
      if (match) return match.summary.status;
    }
    return undefined;
  });
}

async function nodeFor(tree: any, filePath: string) {
  const groups = await tree.getChildren();
  for (const group of groups) {
    const match = (await filesIn(tree, group)).find((f: any) => f.summary.filePath === filePath);
    if (match) return match;
  }
  return undefined;
}

describe('Feature acceptance: preserve review marks across force-pushes and sync GitHub viewed files', () => {
  test('force-push keeps unchanged full and partial files (including DISMISSED), restores GitHub VIEWED modified file without echoing, and keeps pending comments', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const head = { sha: headSha };
    const graphql: any[] = [];
    let currentFiles = [
      { filename: FILE_A, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-a' },
      { filename: FILE_B, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-b' },
      { filename: FILE_C, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-c' },
      { filename: FILE_D, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-d-v1' },
    ];
    let viewedEntries: Array<{ path: string; viewerViewedState: 'VIEWED' | 'UNVIEWED' | 'DISMISSED' }> = [
      { path: FILE_A, viewerViewedState: 'UNVIEWED' },
      { path: FILE_B, viewerViewedState: 'UNVIEWED' },
      { path: FILE_C, viewerViewedState: 'UNVIEWED' },
      { path: FILE_D, viewerViewedState: 'UNVIEWED' },
    ];

    const opts: any = {
      head,
      graphql,
      getPrFiles: () => currentFiles,
      viewedFilesData: (sha: string) => viewedResponse(sha, viewedEntries),
      initialWorkspaceState: {
        'prReview.state.v1': {
          'acme/widget#42': {
            headSha,
            reviewedByFile: {
              [FILE_B]: [{ startLine: 2, endLine: 3 }],
            },
            wholeFileReviewed: {},
            pendingComments: [{ id: 'c1', filePath: FILE_A, line: 2, body: 'keep me across force-push' }],
          },
        },
      },
    };
    const { vscodeMock, state, workspaceStore } = await openPrFile(subWorkspace, headSha, opts);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await tick(50);
    const tree = state.treeProviders.get('prReview.reviewTree');

    // Mark A fully reviewed (and reflect that VIEWED state on GitHub).
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', await nodeFor(tree, FILE_A));
    graphql.length = 0;

    // Simulate force-push: compare returns 404, A and B unchanged, D modified but marked VIEWED on GitHub, A marked DISMISSED.
    head.sha = 'force-pushed-sha';
    opts.compareErrorStatus = 404;
    currentFiles = [
      { filename: FILE_A, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-a' },
      { filename: FILE_B, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-b' },
      { filename: FILE_C, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-c' },
      { filename: FILE_D, status: 'modified', patch: PATCH_D_V2, sha: 'blob-d-v2' },
    ];
    viewedEntries = [
      { path: FILE_A, viewerViewedState: 'DISMISSED' },
      { path: FILE_B, viewerViewedState: 'UNVIEWED' },
      { path: FILE_C, viewerViewedState: 'UNVIEWED' },
      { path: FILE_D, viewerViewedState: 'VIEWED' },
    ];

    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    await tick(60);

    expect(await statusOf(tree, FILE_A)).toBe('reviewed');
    expect(await statusOf(tree, FILE_B)).toBe('partial');
    expect(pr42(workspaceStore).reviewedByFile[FILE_B]).toEqual([{ startLine: 2, endLine: 3 }]);
    expect(await statusOf(tree, FILE_C)).toBe('unreviewed');
    expect(await statusOf(tree, FILE_D)).toBe('reviewed');
    expect(pr42(workspaceStore).pendingComments).toEqual([
      { id: 'c1', filePath: FILE_A, line: 2, body: 'keep me across force-push' },
    ]);
    // Inbound VIEWED sync must not echo markFileAsViewed back to GitHub.
    expect(graphql).toHaveLength(0);
  });

  test('explicit refresh clears locally fully reviewed UNVIEWED file but keeps partial file untouched', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const graphql: any[] = [];
    const { vscodeMock, state, workspaceStore } = await openPrFile(subWorkspace, headSha, {
      graphql,
      prFiles: [
        { filename: FILE_A, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-a' },
        { filename: FILE_B, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-b' },
      ],
      viewedFilesData: viewedResponse(headSha, [
        { path: FILE_A, viewerViewedState: 'UNVIEWED' },
        { path: FILE_B, viewerViewedState: 'UNVIEWED' },
      ]),
      initialWorkspaceState: {
        'prReview.state.v1': {
          'acme/widget#42': {
            headSha,
            reviewedByFile: {
              [FILE_A]: [{ startLine: 2, endLine: 4 }],
              [FILE_B]: [{ startLine: 2, endLine: 3 }],
            },
            wholeFileReviewed: {},
            pendingComments: [],
          },
        },
      },
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await tick(50);
    const tree = state.treeProviders.get('prReview.reviewTree');

    // Initial selection is additive only: A stays reviewed.
    expect(await statusOf(tree, FILE_A)).toBe('reviewed');
    expect(await statusOf(tree, FILE_B)).toBe('partial');

    // Explicit refresh clears A (fully reviewed & UNVIEWED on GitHub) while keeping B (partial).
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    await tick(50);

    expect(await statusOf(tree, FILE_A)).toBe('unreviewed');
    expect(await statusOf(tree, FILE_B)).toBe('partial');
    expect(pr42(workspaceStore).reviewedByFile[FILE_B]).toEqual([{ startLine: 2, endLine: 3 }]);
    expect(graphql).toHaveLength(0);
  });

  test('markFileUnreviewed on a partial file clears local marks and sends unmarkFileAsViewed', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const graphql: any[] = [];
    const { vscodeMock, state, workspaceStore } = await openPrFile(subWorkspace, headSha, {
      graphql,
      prFiles: [{ filename: FILE_A, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-a' }],
      viewedFilesData: viewedResponse(headSha, [{ path: FILE_A, viewerViewedState: 'UNVIEWED' }]),
      initialWorkspaceState: {
        'prReview.state.v1': {
          'acme/widget#42': {
            headSha,
            reviewedByFile: { [FILE_A]: [{ startLine: 2, endLine: 3 }] },
            wholeFileReviewed: {},
            pendingComments: [],
          },
        },
      },
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await tick(40);
    const tree = state.treeProviders.get('prReview.reviewTree');

    const partialNode = await nodeFor(tree, FILE_A);
    expect(partialNode.summary.status).toBe('partial');
    await vscodeMock.commands.executeCommand('prReview.markFileUnreviewed', partialNode);

    expect(await statusOf(tree, FILE_A)).toBe('unreviewed');
    expect(pr42(workspaceStore).reviewedByFile[FILE_A]).toBeUndefined();
    expect(graphql).toHaveLength(1);
    expect(graphql[0].query).toContain('unmarkFileAsViewed');
    expect(viewedPaths(graphql[0])).toEqual([FILE_A]);
  });

  test('explicit refresh does not add or clear marks when viewed fetch fails, is incomplete, or mismatches headSha', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const opts: any = {
      prFiles: [{ filename: FILE_A, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-a' }],
      viewedFilesError: 'boom',
      initialWorkspaceState: {
        'prReview.state.v1': {
          'acme/widget#42': {
            headSha,
            reviewedByFile: { [FILE_A]: [{ startLine: 2, endLine: 4 }] },
            wholeFileReviewed: {},
            pendingComments: [],
          },
        },
      },
    };
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, opts);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = state.treeProviders.get('prReview.reviewTree');

    // GraphQL error
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    await tick(50);
    expect(await statusOf(tree, FILE_A)).toBe('reviewed');

    // Incomplete response (hasNextPage: true with null cursor)
    opts.viewedFilesError = undefined;
    opts.viewedFilesData = viewedResponse(headSha, [], true, null);
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    await tick(50);
    expect(await statusOf(tree, FILE_A)).toBe('reviewed');

    // Mismatched headSha
    opts.viewedFilesData = viewedResponse('different-head-sha', [], false, null);
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    await tick(50);
    expect(await statusOf(tree, FILE_A)).toBe('reviewed');
  });

  test('unmarking a file or confirming reset while viewed fetch is in flight prevents stale VIEWED from re-marking it', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    let releaseViewed!: () => void;
    const viewedFilesGate = new Promise<void>((resolve) => {
      releaseViewed = resolve;
    });
    const graphql: any[] = [];
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, {
      graphql,
      viewedFilesGate,
      prFiles: [{ filename: FILE_A, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-a' }],
      viewedFilesData: viewedResponse(headSha, [{ path: FILE_A, viewerViewedState: 'VIEWED' }]),
      initialWorkspaceState: {
        'prReview.state.v1': {
          'acme/widget#42': {
            headSha,
            reviewedByFile: { [FILE_A]: [{ startLine: 2, endLine: 4 }] },
            wholeFileReviewed: {},
            pendingComments: [],
          },
        },
      },
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = state.treeProviders.get('prReview.reviewTree');

    // User unmarks A while the initial viewed fetch (returning A = VIEWED) is still in flight.
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', await nodeFor(tree, FILE_A));
    expect(await statusOf(tree, FILE_A)).toBe('unreviewed');

    releaseViewed();
    await tick(60);
    expect(await statusOf(tree, FILE_A)).toBe('unreviewed');
  });

  test('resetPrState unmarks locally reviewed and last-known VIEWED files once and invalidates in-flight viewed snapshots', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    let releaseViewed!: () => void;
    const viewedFilesGate = new Promise<void>((resolve) => {
      releaseViewed = resolve;
    });
    const graphql: any[] = [];
    let callCount = 0;
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, {
      graphql,
      prFiles: [
        { filename: FILE_A, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-a' },
        { filename: FILE_B, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-b' },
      ],
      viewedFilesData: () => {
        callCount++;
        return viewedResponse(headSha, [
          { path: FILE_A, viewerViewedState: 'VIEWED' },
          { path: FILE_B, viewerViewedState: callCount === 1 ? 'VIEWED' : 'VIEWED' },
        ]);
      },
      initialWorkspaceState: {
        'prReview.state.v1': {
          'acme/widget#42': {
            headSha,
            reviewedByFile: { [FILE_A]: [{ startLine: 2, endLine: 4 }] },
            wholeFileReviewed: {},
            pendingComments: [],
          },
        },
      },
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await tick(50);

    // Confirm Reset: both A (locally reviewed) and B (last-known VIEWED) are unmarked on GitHub once.
    state.nextWarningButton = 'Reset';
    await vscodeMock.commands.executeCommand('prReview.resetPrState');
    expect(graphql).toHaveLength(1);
    expect(graphql[0].query).toContain('unmarkFileAsViewed');
    expect(viewedPaths(graphql[0]).sort()).toEqual([FILE_A, FILE_B]);

    // A second Reset does not re-send the already-cleared lastKnownViewedPaths.
    graphql.length = 0;
    state.nextWarningButton = 'Reset';
    await vscodeMock.commands.executeCommand('prReview.resetPrState');
    expect(graphql).toHaveLength(0);

    // Verify reset invalidates an in-flight viewedFilesPromise so it cannot re-mark A.
    const gated = createTrackedTempRepo();
    const gatedGraphql: any[] = [];
    const second = await openPrFile(gated.subWorkspace, gated.headSha, {
      graphql: gatedGraphql,
      viewedFilesGate,
      prFiles: [{ filename: FILE_A, status: 'modified', patch: PATCH_3_LINES, sha: 'blob-a' }],
      viewedFilesData: viewedResponse(gated.headSha, [{ path: FILE_A, viewerViewedState: 'VIEWED' }]),
      initialWorkspaceState: {
        'prReview.state.v1': {
          'acme/widget#42': {
            headSha: gated.headSha,
            reviewedByFile: { [FILE_A]: [{ startLine: 2, endLine: 4 }] },
            wholeFileReviewed: {},
            pendingComments: [],
          },
        },
      },
    });
    await second.vscodeMock.commands.executeCommand('prReview.selectPr');
    second.state.nextWarningButton = 'Reset';
    await second.vscodeMock.commands.executeCommand('prReview.resetPrState');
    releaseViewed();
    await tick(60);
    expect(await statusOf(second.state.treeProviders.get('prReview.reviewTree'), FILE_A)).toBe('unreviewed');
  });
});
