import { describe, expect, test } from 'bun:test';
import {
  filesIn,
  findCommentMarks,
  PR_FILE,
  pr42,
  setupE2eHooks,
  tick,
  viewedPaths,
} from './helpers/e2eHarness';

describe('E2E: review workflow, inline comments, submit, and GitHub Viewed', () => {
  const { createTrackedTempRepo, openPrFile } = setupE2eHooks();

  test('Scenario 1: multi-line mark, TreeView amber clear, fallback comment, and APPROVE submit', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();

    const postedReviews: any[] = [];
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha, { posted: postedReviews });
    const lines1To3EndingAtStartOfLine4 = new vscodeMock.Selection(0, 0, 3, 0);
    editor.selection = lines1To3EndingAtStartOfLine4;

    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.markReviewed');

    const treeProvider = state.treeProviders.get('prReview.reviewTree');
    expect(treeProvider).toBeDefined();

    const groups = await treeProvider.getChildren();
    const partialGroup = groups.find((g: any) => String(g.label).startsWith('Partially Reviewed'));
    expect(partialGroup).toBeDefined();
    const partialFiles = await filesIn(treeProvider, partialGroup);
    expect(partialFiles.length).toBe(1);

    await vscodeMock.commands.executeCommand(partialFiles[0].command.command, ...partialFiles[0].command.arguments);

    const amberRanges = () =>
      Array.from(state.decorationsByEditor.get(editor)!.entries()).find(
        ([type]) => type.options?.overviewRulerColor?.id === 'prReview.unreviewedForeground'
      )?.[1];
    const amberBeforeReviewingRest = amberRanges();
    expect(amberBeforeReviewingRest && amberBeforeReviewingRest.length > 0).toBe(true);

    const remainingLines4To6 = new vscodeMock.Selection(3, 0, 5, 1);
    editor.selection = remainingLines4To6;
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    expect(amberRanges()?.length ?? 0).toBe(0);

    const groupsAfter = await treeProvider.getChildren();
    expect(groupsAfter.some((g: any) => String(g.label).startsWith('Reviewed'))).toBe(true);

    const line4 = new vscodeMock.Selection(3, 0, 3, 0);
    editor.selection = line4;
    state.inputBoxQueue.push('Consider handling empty uppercase result');
    await vscodeMock.commands.executeCommand('prReview.addComment');

    const commentBadges = Array.from(state.decorationsByEditor.get(editor)!.entries()).find(([, ranges]) =>
      ranges.some((r: any) => r.renderOptions?.after?.contentText?.includes('Consider handling'))
    )?.[1];
    expect(commentBadges?.length).toBe(1);

    const pickApprove = (items: any[]) => items.find((i) => i.value === 'APPROVE' || i.label?.includes('APPROVE'));
    state.quickPickQueue.push(pickApprove);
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
    const { subWorkspace, headSha } = createTrackedTempRepo();

    const posted: any[] = [];
    const outOfHunkLine = 99;
    const { vscodeMock, state, workspaceStore } = await openPrFile(subWorkspace, headSha, {
      posted,
      prFiles: [
        {
          filename: PR_FILE,
          status: 'modified',
          patch: ['@@ -3,2 +3,2 @@', '-  old', '+  new line 3', '   line 4'].join('\n'),
        },
      ],
      initialWorkspaceState: {
        'prReview.state.v1': {
          'acme/widget#42': {
            headSha: 'old-sha-000',
            reviewedByFile: { [PR_FILE]: [{ startLine: 1, endLine: 4 }] },
            wholeFileReviewed: { [PR_FILE]: false },
            pendingComments: [{ id: 'c-stale', filePath: PR_FILE, line: outOfHunkLine, body: 'Stale line comment' }],
          },
        },
      },
    });

    let invalidQuickPickItems: any[] = [];
    const inspectWithoutDeleting = (items: any[]) => {
      invalidQuickPickItems = items;
      return undefined;
    };
    state.quickPickQueue.push(inspectWithoutDeleting);

    await vscodeMock.commands.executeCommand('prReview.submitReview');

    expect(posted.length).toBe(0);
    expect(invalidQuickPickItems.length).toBeGreaterThan(0);

    const savedAll = workspaceStore.get('prReview.state.v1');
    const prState = savedAll['acme/widget#42'];
    expect(prState.headSha).toBe(headSha);
    expect(prState.reviewedByFile).toEqual({});
    expect(prState.pendingComments.length).toBe(1);
    expect(prState.pendingComments[0].line).toBe(outOfHunkLine);
    expect(state.infoMessages.some((m) => m.includes('history was rewritten'))).toBe(true);
  });

  test('inline comments are posted to the PR at once; if GitHub refuses, the text is kept as pending', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const comments: any[] = [];
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha, {
      postedComments: comments,
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const pending = () => workspaceStore.get('prReview.state.v1')['acme/widget#42']?.pendingComments ?? [];

    editor.selection = new vscodeMock.Selection(3, 0, 3, 0);
    state.inputBoxQueue.push('posted now');
    await vscodeMock.commands.executeCommand('prReview.addComment');
    expect(comments).toEqual([{ body: 'posted now', commit_id: headSha, path: PR_FILE, line: 4, side: 'RIGHT' }]);
    expect(pending()).toEqual([]);
    expect(state.infoMessages.some((m: string) => m.includes('posted to PR #42'))).toBe(true);
    const marksShownThisSession = findCommentMarks(state, editor)!;
    expect(marksShownThisSession.map((o: any) => [o.range.start.line + 1, o.renderOptions.after.contentText])).toEqual([
      [4, '  💬 posted now'],
    ]);

    const noCommentsApi = await openPrFile(subWorkspace, headSha);
    await noCommentsApi.vscodeMock.commands.executeCommand('prReview.selectPr');
    noCommentsApi.editor.selection = new noCommentsApi.vscodeMock.Selection(4, 0, 4, 0);
    noCommentsApi.state.inputBoxQueue.push('kept as draft');
    await noCommentsApi.vscodeMock.commands.executeCommand('prReview.addComment');
    const kept = noCommentsApi.workspaceStore.get('prReview.state.v1')['acme/widget#42'].pendingComments;
    expect(kept.map((c: any) => [c.line, c.body])).toEqual([[5, 'kept as draft']]);
    expect(noCommentsApi.state.warningMessages.some((m: string) => m.includes('saved as a pending comment'))).toBe(true);
  });

  test('c3: a comment queued while the verdict prompt is open is kept, not silently dropped', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const posted: any[] = [];
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha, { posted });
    await vscodeMock.commands.executeCommand('prReview.selectPr');

    editor.selection = new vscodeMock.Selection(3, 0, 3, 0);
    state.inputBoxQueue.push('first');
    await vscodeMock.commands.executeCommand('prReview.addComment');

    state.quickPickQueue.push(async (items) => {
      editor.selection = new vscodeMock.Selection(4, 0, 4, 0);
      state.inputBoxQueue.push('added during prompt');
      await vscodeMock.commands.executeCommand('prReview.addComment');
      state.inputBoxQueue.push('summary');
      return items.find((i: any) => i.value === 'COMMENT');
    });
    await vscodeMock.commands.executeCommand('prReview.submitReview');

    expect(posted.length).toBe(1);
    expect(posted[0].comments.map((c: any) => c.body)).toEqual(['first']);
    const pending = workspaceStore.get('prReview.state.v1')['acme/widget#42'].pendingComments;
    expect(pending.map((c: any) => c.body)).toEqual(['added during prompt']);
  });

  test('Scenario 1, normal path: the comment is posted to the PR at once and the APPROVE review carries no comments', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const postedReviews: any[] = [];
    const postedComments: any[] = [];
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha, {
      posted: postedReviews,
      postedComments,
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    editor.selection = new vscodeMock.Selection(3, 0, 3, 0);
    state.inputBoxQueue.push('Consider handling empty uppercase result');
    await vscodeMock.commands.executeCommand('prReview.addComment');

    expect(postedComments).toEqual([
      expect.objectContaining({
        commit_id: headSha,
        path: 'packages/app/src/index.ts',
        line: 4,
        side: 'RIGHT',
        body: 'Consider handling empty uppercase result',
      }),
    ]);
    expect(pr42(workspaceStore)?.pendingComments ?? []).toEqual([]);

    state.quickPickQueue.push((items: any[]) => items.find((i) => i.value === 'APPROVE' || i.label?.includes('APPROVE')));
    state.inputBoxQueue.push('Looks clean overall');
    await vscodeMock.commands.executeCommand('prReview.submitReview');
    expect(postedReviews).toEqual([{ commit_id: headSha, event: 'APPROVE', body: 'Looks clean overall', comments: [] }]);
  });

  test('R3 AC4: Reset clears every mark, redraws the amber highlights and keeps pending comments', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.openUnreviewed', PR_FILE);
    const drawnLines = (id: string) =>
      (
        Array.from(state.decorationsByEditor.get(editor)!.entries()).find(
          ([type]) => type.options?.overviewRulerColor?.id === id
        )?.[1] ?? []
      ).map((r: any) => [r.start.line + 1, r.end.line + 1]);
    const amberBeforeMarking = drawnLines('prReview.unreviewedForeground');
    editor.selection = new vscodeMock.Selection(0, 0, 2, 1);
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    editor.selection = new vscodeMock.Selection(3, 0, 3, 0);
    state.inputBoxQueue.push('kept through the reset');
    await vscodeMock.commands.executeCommand('prReview.addComment');
    expect(drawnLines('prReview.reviewedForeground').length).toBeGreaterThan(0);
    expect(drawnLines('prReview.unreviewedForeground')).not.toEqual(amberBeforeMarking);

    state.nextWarningButton = 'Reset';
    await vscodeMock.commands.executeCommand('prReview.resetPrState');

    expect(pr42(workspaceStore).reviewedByFile).toEqual({});
    expect(pr42(workspaceStore).pendingComments.map((c: any) => c.body)).toEqual(['kept through the reset']);
    expect(drawnLines('prReview.reviewedForeground')).toEqual([]);
    expect(drawnLines('prReview.unreviewedForeground')).toEqual(amberBeforeMarking);
  });

  test('R4: a comment outside the PR diff is refused with a warning and not posted or queued', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const comments: any[] = [];
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha, {
      postedComments: comments,
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');

    const line7PastTheHunk = 6;
    editor.selection = new vscodeMock.Selection(line7PastTheHunk, 0, line7PastTheHunk, 0);
    state.inputBoxQueue.push('outside');
    await vscodeMock.commands.executeCommand('prReview.addComment');
    expect(state.warningMessages.some((m) => m.includes('Line 7 is outside PR #42'))).toBe(true);

    const other = await openPrFile(subWorkspace, headSha, {
      postedComments: comments,
      prFiles: [{ filename: 'packages/app/src/other.ts', status: 'modified', patch: '@@ -1,1 +1,1 @@\n-a\n+b' }],
    });
    await other.vscodeMock.commands.executeCommand('prReview.selectPr');
    other.editor.selection = new other.vscodeMock.Selection(0, 0, 0, 0);
    other.state.inputBoxQueue.push('not in PR');
    await other.vscodeMock.commands.executeCommand('prReview.addComment');
    expect(other.state.warningMessages.some((m) => m.includes(`${PR_FILE} is not part of PR #42`))).toBe(true);

    expect(comments).toEqual([]);
    expect(pr42(workspaceStore)?.pendingComments ?? []).toEqual([]);
    expect(pr42(other.workspaceStore)?.pendingComments ?? []).toEqual([]);
  });

  test('R4: GitHub rejecting a review (422) keeps the pending comments, shows the error and offers to reload the PR', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const requested: string[] = [];
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha, {
      requested,
      reviewErrorStatus: 422,
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    editor.selection = new vscodeMock.Selection(3, 0, 3, 0);
    state.inputBoxQueue.push('kept');
    await vscodeMock.commands.executeCommand('prReview.addComment');
    expect(pr42(workspaceStore).pendingComments).toHaveLength(1);

    state.quickPickQueue.push((items) => items.find((i: any) => i.value === 'APPROVE'));
    state.inputBoxQueue.push('');
    state.nextErrorButton = 'Reload PR';
    const prFetches = () => requested.filter((u) => u.endsWith('/pulls/42')).length;
    await vscodeMock.commands.executeCommand('prReview.submitReview');

    expect(state.errorMessages.some((m) => m.includes('GitHub rejected review submission (422)'))).toBe(true);
    expect(pr42(workspaceStore).pendingComments.map((c: any) => c.body)).toEqual(['kept']);
    const beforeSubmittingAndOnReload = 2;
    expect(prFetches()).toBe(beforeSubmittingAndOnReload);
  });

  test('R4: a COMMENT review needs a comment or a summary; nothing is sent without one', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const posted: any[] = [];
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, { posted });
    await vscodeMock.commands.executeCommand('prReview.selectPr');

    state.quickPickQueue.push((items) => items.find((i: any) => i.value === 'COMMENT'));
    state.inputBoxQueue.push('   ');
    await vscodeMock.commands.executeCommand('prReview.submitReview');
    expect(posted).toEqual([]);
    expect(state.infoMessages.some((m) => m.includes('Nothing to submit'))).toBe(true);

    state.quickPickQueue.push((items) => items.find((i: any) => i.value === 'COMMENT'));
    state.inputBoxQueue.push('LGTM overall');
    await vscodeMock.commands.executeCommand('prReview.submitReview');
    expect(posted.map((p) => [p.event, p.body, p.comments.length])).toEqual([['COMMENT', 'LGTM overall', 0]]);
  });

  test('R4: Manage Pending Comments jumps to a comment and clears them all', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    for (const [line, body] of [
      [2, 'one'],
      [4, 'two'],
    ] as const) {
      editor.selection = new vscodeMock.Selection(line - 1, 0, line - 1, 0);
      state.inputBoxQueue.push(body);
      await vscodeMock.commands.executeCommand('prReview.addComment');
    }
    expect(pr42(workspaceStore).pendingComments).toHaveLength(2);

    editor.selection = new vscodeMock.Selection(0, 0, 0, 0);
    state.quickPickQueue.push((items) => items.find((i: any) => i.comment?.body === 'two'));
    state.quickPickQueue.push((items) => items.find((i: any) => i.action === 'jump'));
    await vscodeMock.commands.executeCommand('prReview.managePendingComments');
    expect(state.activeTextEditor.selection.start.line).toBe(3);

    state.quickPickQueue.push((items) => items.find((i: any) => i.clearAll));
    await vscodeMock.commands.executeCommand('prReview.managePendingComments');
    expect(pr42(workspaceStore).pendingComments).toEqual([]);
    const marks = findCommentMarks(state, editor) ?? [];
    expect(marks).toEqual([]);
  });

  test('R2-2: marking only the added lines makes the file Reviewed; context lines still take comments', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const comments: any[] = [];
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha, { postedComments: comments });
    await vscodeMock.commands.executeCommand('prReview.selectPr');

    const addedLines3To5 = new vscodeMock.Selection(2, 0, 4, 1);
    editor.selection = addedLines3To5;
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    const groups = await state.treeProviders.get('prReview.reviewTree').getChildren();
    expect(groups.map((g: any) => String(g.label))).toEqual(['Reviewed (1)']);

    const unchangedContextLine1 = new vscodeMock.Selection(0, 0, 0, 0);
    editor.selection = unchangedContextLine1;
    state.inputBoxQueue.push('context comment');
    await vscodeMock.commands.executeCommand('prReview.addComment');
    expect(state.warningMessages).toEqual([]);
    expect(comments.map((c: any) => [c.line, c.body])).toEqual([[1, 'context comment']]);
  });

  test('GitHub "Viewed": ticked when a file becomes fully reviewed, unticked when it stops being', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const graphql: any[] = [];
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha, { graphql });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const viewedCalls = () =>
      graphql.flatMap((g) => viewedPaths(g).map((p) => [g.query.includes('unmarkFileAsViewed') ? 'unmark' : 'mark', p]));

    const partialLines3To4 = new vscodeMock.Selection(2, 0, 3, 1);
    editor.selection = partialLines3To4;
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    expect(viewedCalls()).toEqual([]);

    const line5CompletingTheFile = new vscodeMock.Selection(4, 0, 4, 1);
    editor.selection = line5CompletingTheFile;
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    expect(viewedCalls()).toEqual([['mark', PR_FILE]]);
    expect(graphql[0].variables.id).toBe('PR_kw42');

    const toggleWholeFile = () => vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', PR_FILE);
    await toggleWholeFile();
    await toggleWholeFile();
    expect(viewedCalls()).toEqual([['mark', PR_FILE], ['unmark', PR_FILE], ['mark', PR_FILE]]);

    state.nextWarningButton = 'Reset';
    await vscodeMock.commands.executeCommand('prReview.resetPrState');
    expect(viewedCalls().at(-1)).toEqual(['unmark', PR_FILE]);
    expect(viewedCalls()).toHaveLength(4);
  });

  test('GitHub "Viewed" failures warn once and never block local review marks', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state, workspaceStore } = await openPrFile(subWorkspace, headSha, {
      graphqlError: 'Resource not accessible by personal access token',
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', PR_FILE);
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', PR_FILE);
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', PR_FILE);

    expect(workspaceStore.get('prReview.state.v1')['acme/widget#42'].reviewedByFile[PR_FILE]).toEqual([
      { startLine: 3, endLine: 5 },
    ]);
    const warnings = state.warningMessages.filter((m: string) => m.includes('Viewed'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Resource not accessible');
  });

  test('a PR at the GitHub 3000-file cap warns, once, that files beyond it are missing', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const files = Array.from({ length: 3000 }, (_, i) => ({
      filename: `gen/f${i}.ts`,
      status: 'added',
      patch: '@@ -0,0 +1 @@\n+a',
    }));
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, { prFiles: files });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    await tick();
    expect(state.warningMessages.filter((m: string) => m.includes('3,000'))).toHaveLength(1);
  });
});
