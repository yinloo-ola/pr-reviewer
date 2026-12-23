import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  filesIn,
  findCommentMarks,
  gitIn,
  PR_FILE,
  pr42,
  PUSH_REWRITING_LINE_5,
  setupE2eHooks,
  tick,
} from './helpers/e2eHarness';

describe('E2E: editor decorations, local drift, and head carry-over', () => {
  const { createTrackedTempRepo, openPrFile } = setupE2eHooks();

  test('highlights are drawn one range per block ending past column 0: RSCode drops a last line ending at column 0', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.openUnreviewed', PR_FILE);
    editor.selection = new vscodeMock.Selection(2, 0, 3, 1);
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    const byRuler = (id: string) =>
      state.createdDecorationTypes.find((t: any) => t.options?.overviewRulerColor?.id === id);
    const drawn = (type: any) => state.decorationsByEditor.get(editor)!.get(type) ?? [];
    for (const [id, lines] of [
      ['prReview.unreviewedForeground', [5, 5]],
      ['prReview.reviewedForeground', [3, 4]],
    ] as const) {
      const ranges = drawn(byRuler(id));
      expect(ranges.map((r: any) => [r.start.line + 1, r.end.line + 1])).toEqual([[...lines]]);
      expect(ranges.every((r: any) => r.end.character > 0)).toBe(true);
    }
  });

  test('highlights end at line length, trailing empty lines get their own range, and redraws skip unmoved hunks', async () => {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    const git = gitIn(repoRoot);
    const absFile = path.join(subWorkspace, 'src', 'index.ts');
    const hunkWithBraceAndBlankLine = [
      'export function greet(name: string) {',
      '  if (!name) {',
      '    return "hi"',
      '  }',
      '',
      '}',
      '',
    ].join('\n');
    writeFileSync(absFile, hunkWithBraceAndBlankLine, 'utf8');
    git(['commit', '-am', 'brace and empty line']);
    const updatedSha = git(['rev-parse', 'HEAD']);

    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, updatedSha, {
      prFiles: [
        {
          filename: PR_FILE,
          status: 'modified',
          patch: '@@ -1,2 +1,6 @@\n export function greet(name: string) {\n+  if (!name) {\n+    return "hi"\n+  }\n+\n }',
        },
      ],
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.openUnreviewed', PR_FILE);

    const amberType = state.createdDecorationTypes.find(
      (t: any) => t.options?.overviewRulerColor?.id === 'prReview.unreviewedForeground'
    );
    const amberRanges = state.decorationsByEditor.get(editor)!.get(amberType) ?? [];
    expect(amberRanges.map((r: any) => [r.start.line + 1, r.end.line + 1, r.end.character])).toEqual([
      [2, 4, '  }'.length],
      [5, 5, 1], // An empty last line has no column past 0, so it is drawn alone with column 1.
    ]);

    let decorationCalls = 0;
    const origSetDecorations = editor.setDecorations;
    editor.setDecorations = (type: any, ranges: any[]) => {
      decorationCalls++;
      origSetDecorations.call(editor, type, ranges);
    };

    // Typing below the hunk does not move lines 2..5, so no decoration IPC is sent.
    editor.document.text = `${editor.document.text}// trailing note\n`;
    for (const listener of state.textChangeListeners) listener({ document: editor.document, contentChanges: [] });
    await tick(300);
    expect(decorationCalls).toBe(0);
  });

  test('marking a selection that ends on an empty line marks that line too', async () => {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    const git = gitIn(repoRoot);
    const hunkEndingInEmptyLine = ['export function greet(name: string) {', '  if (!name) {', '  }', '', '}', ''].join('\n');
    writeFileSync(path.join(subWorkspace, 'src', 'index.ts'), hunkEndingInEmptyLine, 'utf8');
    git(['commit', '-am', 'hunk ending in an empty line']);
    const { vscodeMock, workspaceStore, editor } = await openPrFile(subWorkspace, git(['rev-parse', 'HEAD']), {
      prFiles: [
        {
          filename: PR_FILE,
          status: 'modified',
          patch: '@@ -1,2 +1,5 @@\n export function greet(name: string) {\n+  if (!name) {\n+  }\n+\n }',
        },
      ],
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.openUnreviewed', PR_FILE);

    editor.selection = new vscodeMock.Selection(1, 0, 3, 0);
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    expect(pr42(workspaceStore).reviewedByFile[PR_FILE]).toEqual([{ startLine: 2, endLine: 4 }]);
  });

  test('local edits: highlights, marks and comments follow the code, not the PR line numbers', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.openUnreviewed', PR_FILE);
    const amber = state.createdDecorationTypes.find(
      (t: any) => t.options?.overviewRulerColor?.id === 'prReview.unreviewedForeground'
    );
    const drawn = () =>
      (state.decorationsByEditor.get(editor)!.get(amber) ?? []).flatMap((r: any) =>
        Array.from({ length: r.end.line - r.start.line + 1 }, (_, i) => r.start.line + 1 + i)
      );
    const prChangedLines = [3, 4, 5];
    expect(drawn()).toEqual(prChangedLines);

    const twoUnsavedTypedLines = '// one\n// two\n';
    editor.document.text = `${twoUnsavedTypedLines}${editor.document.text}`;
    for (const listener of state.textChangeListeners) listener({ document: editor.document, contentChanges: [] });
    await tick(400);
    const prChangedLinesShiftedByTwo = [5, 6, 7];
    expect(drawn()).toEqual(prChangedLinesShiftedByTwo);

    const editorLines5To6 = new vscodeMock.Selection(4, 0, 5, 1);
    editor.selection = editorLines5To6;
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    const prState = () => workspaceStore.get('prReview.state.v1')['acme/widget#42'];
    const storedAsPrLines3To4 = { startLine: 3, endLine: 4 };
    expect(prState().reviewedByFile[PR_FILE]).toEqual([storedAsPrLines3To4]);
    expect(drawn()).toEqual([7]);

    const editorLine7IsPrLine5 = new vscodeMock.Selection(6, 0, 6, 0);
    editor.selection = editorLine7IsPrLine5;
    state.inputBoxQueue.push('on line 5');
    await vscodeMock.commands.executeCommand('prReview.addComment');
    expect(prState().pendingComments.map((c: any) => c.line)).toEqual([5]);

    const typedLineNotInPr = new vscodeMock.Selection(0, 0, 0, 0);
    editor.selection = typedLineNotInPr;
    state.inputBoxQueue.push('nowhere');
    await vscodeMock.commands.executeCommand('prReview.addComment');
    expect(prState().pendingComments).toHaveLength(1);
    expect(state.warningMessages.some((m: string) => m.includes('local edit'))).toBe(true);

    const commentMarks = findCommentMarks(state, editor)!;
    const lineCommentWasWrittenOn = 7;
    expect(commentMarks.map((o: any) => o.range.start.line + 1)).toEqual([lineCommentWasWrittenOn]);
  });

  test('TreeView range line numbers match local/editor lines through local drift, closed files, and refresh', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');

    const tree = state.treeProviders.get('prReview.reviewTree');
    const getRangeNodes = async () => {
      const groups = await tree.getChildren();
      const [file] = await filesIn(tree, groups[0]);
      return { file, ranges: await tree.getChildren(file) };
    };

    const initial = await getRangeNodes();
    expect(initial.file.collapsibleState).toBe(vscodeMock.TreeItemCollapsibleState.Collapsed);
    expect(initial.ranges.map((r: any) => r.label)).toEqual(['Lines 3–5']);

    // Local edits shift PR lines 3..5 down by 2 lines to 5..7.
    editor.document.text = `// one\n// two\n${editor.document.text}`;
    for (const listener of state.textChangeListeners) listener({ document: editor.document, contentChanges: [] });
    await tick(300);

    const shifted = await getRangeNodes();
    expect(shifted.ranges.map((r: any) => r.label)).toEqual(['Lines 5–7']);

    // Clicking Refresh still keeps the TreeView aligned with local lines.
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    const afterRefresh = await getRangeNodes();
    expect(afterRefresh.ranges.map((r: any) => r.label)).toEqual(['Lines 5–7']);

    // Clicking the drifted RangeNode jumps to editor line 5 (index 4), not double-shifted.
    const rangeNode = afterRefresh.ranges[0];
    await vscodeMock.commands.executeCommand(rangeNode.command.command, ...rangeNode.command.arguments);
    expect(editor.selection.start.line).toBe(4);
    expect(state.infoMessages.at(-1)).toContain('L5–7');

    // Closing the document and drifting on disk also maps accurately when expanding in the TreeView.
    state.openDocuments.clear();
    state.visibleTextEditors = [];
    const absFile = path.join(subWorkspace, 'src', 'index.ts');
    writeFileSync(
      absFile,
      `// disk1\n// disk2\n// disk3\n${editor.document.text.replace(/^\/\/ one\n\/\/ two\n/, '')}`,
      'utf8'
    );
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    const fromDisk = await getRangeNodes();
    expect(fromDisk.ranges.map((r: any) => r.label)).toEqual(['Lines 6–8']);
  });

  test('S14: opening a file from the tree draws its amber highlights once', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');

    const amberType = state.createdDecorationTypes.find(
      (t: any) => t.options?.overviewRulerColor?.id === 'prReview.unreviewedForeground'
    );
    let amberDraws = 0;
    const setDecorations = editor.setDecorations;
    editor.setDecorations = (type: any, ranges: any[]) => {
      if (type === amberType) amberDraws++;
      setDecorations.call(editor, type, ranges);
    };
    const show = vscodeMock.window.showTextDocument;
    const showAndFireVisibleEditorsChange = async (doc: any) => {
      const shown = await show(doc);
      for (const listener of state.onDidChangeVisibleEditorsListeners) await listener(state.visibleTextEditors);
      return shown;
    };
    vscodeMock.window.showTextDocument = showAndFireVisibleEditorsChange;

    const tree = state.treeProviders.get('prReview.reviewTree');
    const [group] = await tree.getChildren();
    const [file] = await filesIn(tree, group);
    await vscodeMock.commands.executeCommand(file.command.command, ...file.command.arguments);
    expect(amberDraws).toBe(1);
  });

  test('new PR head: review marks and pending comments follow code the new commits did not touch', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const head = { sha: headSha };
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha, {
      head,
      compare: PUSH_REWRITING_LINE_5,
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const addedLines3To5 = new vscodeMock.Selection(2, 0, 4, 1);
    editor.selection = addedLines3To5;
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    const closingBraceLine = 5;
    editor.selection = new vscodeMock.Selection(closingBraceLine, 0, closingBraceLine, 0);
    state.inputBoxQueue.push('brace nit');
    await vscodeMock.commands.executeCommand('prReview.addComment');

    head.sha = 'pushed-sha';
    await vscodeMock.commands.executeCommand('prReview.refreshTree');

    const pr = workspaceStore.get('prReview.state.v1')['acme/widget#42'];
    expect(pr.headSha).toBe('pushed-sha');
    expect(pr.reviewedByFile[PR_FILE]).toEqual([{ startLine: 3, endLine: 4 }]);
    expect(pr.pendingComments.map((c: any) => [c.line, c.body])).toEqual([[7, 'brace nit']]);
    expect(state.infoMessages.some((m: string) => m.includes('moved with unchanged code'))).toBe(true);
  });

  test('bug 1: when GitHub cannot compare a new PR head, review marks are kept and the next refresh carries them over', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const head = { sha: headSha };
    const gh: Parameters<typeof openPrFile>[2] = { head, compare: PUSH_REWRITING_LINE_5, compareErrorStatus: 502 };
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha, gh);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const addedLines3To5 = new vscodeMock.Selection(2, 0, 4, 1);
    editor.selection = addedLines3To5;
    await vscodeMock.commands.executeCommand('prReview.markReviewed');

    head.sha = 'pushed-sha';
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    expect(pr42(workspaceStore).headSha).toBe(headSha);
    expect(pr42(workspaceStore).reviewedByFile[PR_FILE]).toEqual([{ startLine: 3, endLine: 5 }]);
    expect(state.warningMessages.some((m) => m.includes('Could not refresh'))).toBe(true);

    gh.compareErrorStatus = undefined;
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    expect(pr42(workspaceStore).headSha).toBe('pushed-sha');
    expect(pr42(workspaceStore).reviewedByFile[PR_FILE]).toEqual([{ startLine: 3, endLine: 4 }]);
  });

  test('bug 5: lines marked while a new PR head is being compared are stored against the head on screen', async () => {
    const { repoRoot, subWorkspace, headSha } = createTrackedTempRepo();
    const git = gitIn(repoRoot);
    git(['checkout', '-b', 'pushed']);
    const file = path.join(subWorkspace, 'src', 'index.ts');
    writeFileSync(file, `// pushed\n${execFileSync('cat', [file], { encoding: 'utf8' })}`);
    git(['commit', '-am', 'push']);
    const pushedSha = git(['rev-parse', 'HEAD']);
    git(['checkout', 'feat/add-greeting']);

    let release!: () => void;
    const head = { sha: headSha };
    const compare = {
      status: 'ahead',
      files: [
        {
          filename: PR_FILE,
          status: 'modified',
          patch: '@@ -1,1 +1,2 @@\n+// pushed\n export function greet(name: string) {',
        },
      ],
    };
    const { vscodeMock, workspaceStore, editor } = await openPrFile(subWorkspace, headSha, {
      head,
      compare,
      compareGate: new Promise<void>((r) => (release = r)),
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');

    head.sha = pushedSha;
    const refreshing = vscodeMock.commands.executeCommand('prReview.refreshTree');
    const waitForNewHeadToLoad = () => tick(100);
    await waitForNewHeadToLoad();
    const line4OfOldHeadOnScreen = 3;
    editor.selection = new vscodeMock.Selection(line4OfOldHeadOnScreen, 0, line4OfOldHeadOnScreen, 0);
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    release();
    await refreshing;

    expect(pr42(workspaceStore).headSha).toBe(pushedSha);
    const oldLine4IsNewLine5 = { startLine: 5, endLine: 5 };
    expect(pr42(workspaceStore).reviewedByFile[PR_FILE]).toEqual([oldLine4IsNewLine5]);
  });

  test('bug 6: comments posted this session move with their code when the PR gets new commits', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const head = { sha: headSha };
    const comments: any[] = [];
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha, {
      head,
      compare: PUSH_REWRITING_LINE_5,
      postedComments: comments,
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const closingBraceLine = 5;
    editor.selection = new vscodeMock.Selection(closingBraceLine, 0, closingBraceLine, 0);
    state.inputBoxQueue.push('posted brace nit');
    await vscodeMock.commands.executeCommand('prReview.addComment');
    expect(comments).toHaveLength(1);

    head.sha = 'pushed-sha';
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    const marks = findCommentMarks(state, editor)!;
    expect(marks.map((o: any) => o.range.start.line + 1)).toEqual([7]);
  });

  test('amber unreviewed lines: a left bar and ruler mark, no inline label unless the setting asks for it', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = state.treeProviders.get('prReview.reviewTree');
    const [file] = await filesIn(tree, (await tree.getChildren())[0]);
    await vscodeMock.commands.executeCommand(file.command.command, ...file.command.arguments);

    const amber = state.createdDecorationTypes.find(
      (t: any) => t.options.overviewRulerColor?.id === 'prReview.unreviewedForeground'
    );
    expect(amber.options.after).toBeUndefined();
    expect(amber.options.borderWidth).toBe('0 0 0 3px');
    const label = state.createdDecorationTypes.find((t: any) => t.options.after?.contentText?.includes('unreviewed'));
    const drawn = () => state.decorationsByEditor.get(editor)!;
    expect(drawn().get(label) ?? []).toEqual([]);

    state.settings.global['prReview.showUnreviewedLabel'] = true;
    const labelSettingChanged = { affectsConfiguration: (k: string) => k === 'prReview.showUnreviewedLabel' };
    for (const listener of state.configListeners) await listener(labelSettingChanged);
    const endOfUnreviewedLines3To5 = 4;
    expect(drawn().get(label)!.map((r: any) => r.start.line)).toEqual([endOfUnreviewedLines3To5]);
  });

  test('decorations: marking a selection only highlights PR-changed lines green', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    // Changed lines in the fixture PR are 3-5 (0-based 2-4); select lines 1-6.
    editor.selection = new vscodeMock.Selection(0, 0, 5, 1);
    await vscodeMock.commands.executeCommand('prReview.markReviewed');

    const greenType = state.createdDecorationTypes.find(
      (t: any) => t.options.overviewRulerColor?.id === 'prReview.reviewedForeground'
    );
    const greenRanges = state.decorationsByEditor.get(editor)!.get(greenType)!;
    expect(greenRanges.map((r: any) => [r.start.line + 1, r.end.line + 1])).toEqual([[3, 5]]);
  });

  test('decorations: an editor re-shown with the same host id is redrawn', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state, editor, makeEditor } = await openPrFile(subWorkspace, headSha);
    editor.id = 'editor-1';
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    // Select changed line 3 (0-based 2) so a green decoration is drawn.
    editor.selection = new vscodeMock.Selection(2, 0, 3, 0);
    await vscodeMock.commands.executeCommand('prReview.markReviewed');

    const reshownWithSameId = makeEditor(editor.document);
    reshownWithSameId.id = 'editor-1';
    state.visibleTextEditors = [reshownWithSameId];
    state.activeTextEditor = reshownWithSameId;
    for (const listener of state.onDidChangeVisibleEditorsListeners) await listener([reshownWithSameId]);

    const green = Array.from(state.decorationsByEditor.get(reshownWithSameId)?.values() ?? []).find((r) => r.length > 0);
    expect(green?.length).toBeGreaterThan(0);
  });
});
