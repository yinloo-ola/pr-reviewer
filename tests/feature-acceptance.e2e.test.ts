import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { createForkVscodeMock, loadBundledExtension as loadExtension, type MockOptions, type MockState } from './helpers/vscodeMock';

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

const gitSpawns: string[][] = [];
const countingChildProcess = (() => {
  const real = createRequire(import.meta.url)('node:child_process');
  const realPromisified = real.execFile[promisify.custom];
  const execFile = (...args: any[]) => real.execFile(...args);
  (execFile as any)[promisify.custom] = (file: string, args: string[], ...rest: any[]) => {
    if (file === 'git') gitSpawns.push(args);
    return realPromisified(file, args, ...rest);
  };
  return { ...real, execFile };
})();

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

  const loadBundledExtension = (vscodeMock: any) => loadExtension(vscodeMock, countingChildProcess);
  const PR_FILE = 'packages/app/src/index.ts';
  const PR_PATCH = [
    '@@ -1,5 +1,6 @@',
    ' export function greet(name: string) {',
    '   const cleaned = name.trim();',
    '-  if (!cleaned) return "hello";',
    '-  return `hello ${cleaned}`;',
    '+  if (!cleaned) return "hello world";',
    '+  const upper = cleaned.toUpperCase();',
    '+  return `hello ${upper}`;',
    ' }',
  ].join('\n');
  const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
  const PUSH_REWRITING_LINE_5 = {
    status: 'ahead',
    files: [
      {
        filename: PR_FILE,
        status: 'modified',
        patch: [
          '@@ -4,3 +4,4 @@',
          '   const upper = cleaned.toUpperCase();',
          '-  return `hello ${upper}`;',
          '+  return `hi ${upper}`;',
          '+  // pushed later',
          ' }',
        ].join('\n'),
      },
    ],
  };

  function mockGitHubWithPr42(
    headSha: string,
    opts: {
      posted?: any[];
      offline?: boolean;
      noOpenPrs?: boolean;
      listGate?: Promise<void>;
      requested?: string[];
      head?: { sha: string };
      compare?: unknown;
      compareErrorStatus?: number;
      compareGate?: Promise<void>;
      reviewErrorStatus?: number;
      openPrs?: any[];
      graphql?: any[];
      graphqlError?: string;
      postedComments?: any[];
      prFiles?: Array<{ filename: string; status: string; patch?: string }>;
    } = {}
  ) {
    globalThis.fetch = (async (input: any, init?: any) => {
      if (opts.offline) throw new TypeError('fetch failed');
      const url = typeof input === 'string' ? input : input.url;
      opts.requested?.push(url);
      const method = init?.method ?? 'GET';
      const prPayload = {
        number: 42,
        node_id: 'PR_kw42',
        title: 'Update greeting',
        state: opts.noOpenPrs ? 'closed' : 'open',
        head: { ref: 'feat/add-greeting', sha: opts.head?.sha ?? headSha, repo: { owner: { login: 'acme' } } },
        base: { ref: 'main' },
      };
      if (url.endsWith('/graphql') && method === 'POST') {
        opts.graphql?.push(JSON.parse(init.body));
        const reply = opts.graphqlError ? { errors: [{ message: opts.graphqlError }] } : { data: {} };
        return new Response(JSON.stringify(reply), { status: 200 });
      }
      if (url.includes('/compare/') && (opts.compare || opts.compareErrorStatus)) {
        await opts.compareGate;
        if (opts.compareErrorStatus) return new Response('{"message":"Server Error"}', { status: opts.compareErrorStatus });
        return new Response(JSON.stringify(opts.compare), { status: 200 });
      }
      if (url.includes('/repos/acme/widget/pulls?') && method === 'GET') {
        await opts.listGate;
        if (opts.openPrs) return new Response(JSON.stringify(opts.openPrs), { status: 200 });
        const filtered = url.includes('head=');
        const matches = url.includes(encodeURIComponent('acme:feat/add-greeting'));
        const open = !opts.noOpenPrs && (!filtered || matches);
        return new Response(JSON.stringify(open ? [prPayload] : []), { status: 200 });
      }
      if (url.endsWith('/repos/acme/widget/pulls/42') && method === 'GET') {
        return new Response(JSON.stringify(prPayload), { status: 200 });
      }
      if (url.includes('/repos/acme/widget/pulls/42/files')) {
        return new Response(JSON.stringify(opts.prFiles ?? [{ filename: PR_FILE, status: 'modified', patch: PR_PATCH }]), {
          status: 200,
        });
      }
      if (url.endsWith('/repos/acme/widget/pulls/42/comments') && method === 'POST' && opts.postedComments) {
        opts.postedComments.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ id: 9, html_url: 'https://github.com/acme/widget/pull/42#discussion_r9' }), {
          status: 201,
        });
      }
      if (url.endsWith('/repos/acme/widget/pulls/42/reviews') && method === 'POST') {
        if (opts.reviewErrorStatus) {
          return new Response('{"message":"Unprocessable Entity","errors":["line must be part of the diff"]}', {
            status: opts.reviewErrorStatus,
          });
        }
        opts.posted?.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ id: 1 }), { status: 200 });
      }
      if (url.includes('/pulls?') && method === 'GET') return new Response('[]', { status: 200 });
      if (/\/repos\/[^/]+\/[^/]+$/.test(url)) return new Response('{"default_branch":"main"}', { status: 200 });
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;
  }

  const viewedPaths = (mutation: any): string[] =>
    Object.entries(mutation.variables)
      .filter(([name]) => name !== 'id')
      .map(([, filePath]) => filePath as string);

  async function filesIn(tree: any, node: any): Promise<any[]> {
    const children = await tree.getChildren(node);
    const nested = await Promise.all(children.map((child: any) => (child.summary ? [child] : filesIn(tree, child))));
    return nested.flat();
  }

  const findCommentMarks = (state: MockState, editor: any) =>
    [...state.decorationsByEditor.get(editor)!.values()].find((ranges: any[]) => ranges[0]?.renderOptions);

  const copyPersistedState = (from: Map<string, any>, to: Map<string, any>) => {
    for (const [key, value] of from) to.set(key, structuredClone(value));
  };

  async function openPrFile(
    subWorkspace: string,
    headSha: string,
    opts: Parameters<typeof mockGitHubWithPr42>[1] & Pick<MockOptions, 'initialWorkspaceState'> = {}
  ) {
    mockGitHubWithPr42(headSha, opts);
    const mock = createForkVscodeMock(subWorkspace, { initialWorkspaceState: opts.initialWorkspaceState });
    loadBundledExtension(mock.vscodeMock).activate(mock.context);
    const doc = await mock.vscodeMock.workspace.openTextDocument(path.join(subWorkspace, 'src', 'index.ts'));
    const editor = await mock.vscodeMock.window.showTextDocument(doc);
    return { ...mock, editor };
  }

  test('Scenario 1: multi-line mark, TreeView amber clear, fallback comment, and APPROVE submit', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);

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

    await vscodeMock.commands.executeCommand(
      partialFiles[0].command.command,
      ...partialFiles[0].command.arguments
    );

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

    const commentBadges = Array.from(state.decorationsByEditor.get(editor)!.entries()).find(
      ([, ranges]) => ranges.some((r: any) => r.renderOptions?.after?.contentText?.includes('Consider handling'))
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
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);

    const posted: any[] = [];
    const outOfHunkLine = 99;
    const { vscodeMock, state, workspaceStore } = await openPrFile(subWorkspace, headSha, {
      posted,
      prFiles: [{ filename: PR_FILE, status: 'modified', patch: ['@@ -3,2 +3,2 @@', '-  old', '+  new line 3', '   line 4'].join('\n') }],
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

  test('highlights are drawn one range per line: RSCode drops the last line of a range ending at column 0', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.openUnreviewed', PR_FILE, 'unreviewed', undefined, 'diff');
    editor.selection = new vscodeMock.Selection(0, 0, 1, 1);
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    const byRuler = (id: string) =>
      state.createdDecorationTypes.find((t: any) => t.options?.overviewRulerColor?.id === id);
    const drawn = (type: any) => state.decorationsByEditor.get(editor)!.get(type) ?? [];
    for (const [id, lines] of [
      ['prReview.unreviewedForeground', [3, 4, 5]],
      ['prReview.reviewedForeground', [1, 2]],
    ] as const) {
      const ranges = drawn(byRuler(id));
      expect(ranges.map((r: any) => [r.start.line + 1, r.end.line + 1])).toEqual(lines.map((l) => [l, l]));
      expect(ranges.every((r: any) => r.end.character > 0)).toBe(true);
    }
  });

  test('highlights end at line length (or column 1 on empty lines) and skip redundant redraws when hunks do not move', async () => {
    const { repoRoot, subWorkspace } = createTempRepo();
    tempDirs.push(repoRoot);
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
    await vscodeMock.commands.executeCommand('prReview.openUnreviewed', PR_FILE, 'unreviewed', undefined, 'diff');

    const amberType = state.createdDecorationTypes.find(
      (t: any) => t.options?.overviewRulerColor?.id === 'prReview.unreviewedForeground'
    );
    const amberRanges = state.decorationsByEditor.get(editor)!.get(amberType) ?? [];
    expect(amberRanges.map((r: any) => [r.start.line + 1, r.end.line + 1, r.end.character])).toEqual([
      [2, 2, '  if (!name) {'.length],
      [3, 3, '    return "hi"'.length],
      [4, 4, '  }'.length],
      [5, 5, 1], // Empty line still uses column 1 so RSCode cannot drop it.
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

  test('local edits: highlights, marks and comments follow the code, not the PR line numbers', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.openUnreviewed', PR_FILE, 'unreviewed', undefined, 'diff');
    const amber = state.createdDecorationTypes.find((t: any) => t.options?.overviewRulerColor?.id === 'prReview.unreviewedForeground');
    const drawn = () => (state.decorationsByEditor.get(editor)!.get(amber) ?? []).map((r: any) => r.start.line + 1);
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
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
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
    writeFileSync(absFile, `// disk1\n// disk2\n// disk3\n${editor.document.text.replace(/^\/\/ one\n\/\/ two\n/, '')}`, 'utf8');
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    const fromDisk = await getRangeNodes();
    expect(fromDisk.ranges.map((r: any) => r.label)).toEqual(['Lines 6–8']);
  });

  test('inline comments are posted to the PR at once; if GitHub refuses, the text is kept as pending', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const comments: any[] = [];
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha, { postedComments: comments });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const pending = () => workspaceStore.get('prReview.state.v1')['acme/widget#42']?.pendingComments ?? [];

    editor.selection = new vscodeMock.Selection(3, 0, 3, 0);
    state.inputBoxQueue.push('posted now');
    await vscodeMock.commands.executeCommand('prReview.addComment');
    expect(comments).toEqual([{ body: 'posted now', commit_id: headSha, path: PR_FILE, line: 4, side: 'RIGHT' }]);
    expect(pending()).toEqual([]);
    expect(state.infoMessages.some((m: string) => m.includes('posted to PR #42'))).toBe(true);
    const marksShownThisSession = findCommentMarks(state, editor)!;
    expect(marksShownThisSession.map((o: any) => [o.range.start.line + 1, o.renderOptions.after.contentText])).toEqual([[4, '  💬 posted now']]);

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
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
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

  test('#6: an offline background revalidate keeps the cached PR instead of deleting it', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const first = await openPrFile(subWorkspace, headSha);
    await first.vscodeMock.commands.executeCommand('prReview.selectPr');
    const cache = first.workspaceStore.get('prReview.prCache.v2');
    expect(Object.keys(cache ?? {}).length).toBe(1);

    const second = await openPrFile(subWorkspace, headSha, { offline: true });
    copyPersistedState(first.workspaceStore, second.workspaceStore);
    const tree = second.state.treeProviders.get('prReview.reviewTree');
    await tree.getChildren();
    await tick();

    expect(second.workspaceStore.get('prReview.prCache.v2')).toEqual(cache);
    expect(second.state.warningMessages).toEqual([]);
    expect(second.state.infoMessages).toEqual([]);
    const groups = await tree.getChildren();
    const files = (await Promise.all(groups.map((g: any) => filesIn(tree, g)))).flat();
    expect(files.length).toBe(1);
  });

  test('b2: when GitHub confirms the PR is gone, its cache entry and comment-free review state are dropped', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const first = await openPrFile(subWorkspace, headSha);
    await first.vscodeMock.commands.executeCommand('prReview.selectPr');
    first.editor.selection = new first.vscodeMock.Selection(0, 0, 1, 0);
    await first.vscodeMock.commands.executeCommand('prReview.markReviewed');
    expect(first.workspaceStore.get('prReview.state.v1')['acme/widget#42']).toBeDefined();

    const second = await openPrFile(subWorkspace, headSha, { noOpenPrs: true });
    copyPersistedState(first.workspaceStore, second.workspaceStore);
    await second.state.treeProviders.get('prReview.reviewTree').getChildren();
    await tick(100);

    expect(Object.keys(second.workspaceStore.get('prReview.prCache.v2') ?? {})).toEqual([]);
    expect(second.workspaceStore.get('prReview.state.v1')['acme/widget#42']).toBeUndefined();
  });

  test('c1: after `git checkout` of another branch, marks go to that branch, not the old PR', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { vscodeMock, workspaceStore, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');

    const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
    git(['checkout', '-b', 'other']);
    git(['commit', '--allow-empty', '-m', 'diverge']);

    editor.selection = new vscodeMock.Selection(0, 0, 1, 0);
    await vscodeMock.commands.executeCommand('prReview.markReviewed');

    const all = workspaceStore.get('prReview.state.v1');
    expect(all['local:other']?.reviewedByFile[PR_FILE]).toEqual([{ startLine: 1, endLine: 1 }]);
    expect(all['acme/widget#42']?.reviewedByFile[PR_FILE]).toBeUndefined();
  });

  test('c2: switching repos while PR detection is in flight does not apply the old repo PR', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const other = createTempRepo();
    tempDirs.push(other.repoRoot);
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/zed/other.git'], { cwd: other.repoRoot });
    execFileSync('git', ['checkout', 'main'], { cwd: other.repoRoot });

    let release!: () => void;
    const listGate = new Promise<void>((r) => (release = r));
    const { vscodeMock, state, workspaceStore } = await openPrFile(subWorkspace, headSha, { listGate });
    const tree = state.treeProviders.get('prReview.reviewTree');
    const detectionBlockedOnListGate = tree.getChildren();

    const otherFile = path.join(other.subWorkspace, 'src', 'index.ts');
    const otherEditor = await vscodeMock.window.showTextDocument(
      await vscodeMock.workspace.openTextDocument(otherFile)
    );
    const waitForOtherRepoLookup = () => tick(500);
    await waitForOtherRepoLookup();
    release();
    await detectionBlockedOnListGate;

    otherEditor.selection = new vscodeMock.Selection(0, 0, 1, 0);
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    const all = workspaceStore.get('prReview.state.v1');
    expect(all['acme/widget#42']).toBeUndefined();
    expect(all['local:main']?.reviewedByFile[PR_FILE]).toEqual([{ startLine: 1, endLine: 1 }]);
  });

  async function withoutNonInteractiveToken(run: () => Promise<void>) {
    const saved = { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN };
    const binDir = mkdtempSync(path.join(tmpdir(), 'fork-pr-bin-'));
    tempDirs.push(binDir);
    writeFileSync(path.join(binDir, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH}`;
    try {
      await run();
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  test('a1: a PR command with no stored token prompts for a PAT and uses the PR, not local drafts', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    await withoutNonInteractiveToken(async () => {
      const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha);
      await state.treeProviders.get('prReview.reviewTree').getChildren();
      expect(state.inputBoxQueue.length).toBe(0);

      state.inputBoxQueue.push('typed-pat');
      editor.selection = new vscodeMock.Selection(0, 0, 1, 0);
      await vscodeMock.commands.executeCommand('prReview.markReviewed');

      const unusedPromptAnswers = state.inputBoxQueue;
      expect(unusedPromptAnswers.length).toBe(0);
      const all = workspaceStore.get('prReview.state.v1');
      expect(all['acme/widget#42']?.reviewedByFile[PR_FILE]).toEqual([{ startLine: 1, endLine: 1 }]);
      expect(all['local:feat/add-greeting']).toBeUndefined();
    });
  });

  test('c5: offline Select All + mark reviewed makes the file Reviewed, open or closed', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha, { offline: true });
    const emptyLineAfterTrailingNewline = editor.document.lineCount - 1;
    const selectAll = new vscodeMock.Selection(0, 0, emptyLineAfterTrailingNewline, 0);
    editor.selection = selectAll;
    await vscodeMock.commands.executeCommand('prReview.markReviewed');

    const tree = state.treeProviders.get('prReview.reviewTree');
    const labels = async () => (await tree.getChildren()).map((g: any) => String(g.label));
    expect(await labels()).toEqual(['Reviewed (1)']);

    const closeFileSoLineCountComesFromDisk = () => state.openDocuments.clear();
    closeFileSoLineCountComesFromDisk();
    expect(await labels()).toEqual(['Reviewed (1)']);
  });

  test('S3: opening a file in a new subfolder of the active repo starts no git process', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { vscodeMock } = await openPrFile(subWorkspace, headSha, { offline: true });
    const waitForStartupRepoDetection = () => tick(100);
    await waitForStartupRepoDetection();
    mkdirSync(path.join(subWorkspace, 'lib'));
    writeFileSync(path.join(subWorkspace, 'lib', 'b.ts'), 'export const b = 1;\n');

    gitSpawns.length = 0;
    await vscodeMock.window.showTextDocument(
      await vscodeMock.workspace.openTextDocument(path.join(subWorkspace, 'lib', 'b.ts'))
    );
    await tick(100);
    expect(gitSpawns).toEqual([]);
  });

  test('S3: a nested repository inside the active repo is still detected as its own repo', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const nested = path.join(subWorkspace, 'vendor');
    mkdirSync(nested);
    writeFileSync(path.join(nested, 'v.ts'), 'export const v = 1;\n');
    for (const args of [['init', '-b', 'trunk'], ['add', '.'], ['-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '-m', 'v']]) {
      execFileSync('git', args, { cwd: nested });
    }
    const { vscodeMock, workspaceStore } = await openPrFile(subWorkspace, headSha, { offline: true });
    await tick(100);

    const nestedEditor = await vscodeMock.window.showTextDocument(
      await vscodeMock.workspace.openTextDocument(path.join(nested, 'v.ts'))
    );
    nestedEditor.selection = new vscodeMock.Selection(0, 0, 0, 1);
    await vscodeMock.commands.executeCommand('prReview.markReviewed');
    expect(workspaceStore.get('prReview.state.v1')['local:trunk']?.reviewedByFile['v.ts']).toEqual([
      { startLine: 1, endLine: 1 },
    ]);
  });

  test('S5: concurrent repo lookups for the same folder share one git run', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    gitSpawns.length = 0;
    const { state } = await openPrFile(subWorkspace, headSha);
    await state.treeProviders.get('prReview.reviewTree').getChildren();
    await tick(100);
    const toplevelLookups = gitSpawns.filter((args) => args.join(' ') === 'rev-parse --show-toplevel');
    const oneForWorkspaceFolderOneForSrc = 2;
    expect(toplevelLookups.length).toBeLessThanOrEqual(oneForWorkspaceFolderOneForSrc);
  });

  test('S8: Select PR lists PRs of the active editor repo, not its enclosing workspace folder', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const nestedGitHubRepo = path.join(subWorkspace, 'vendor');
    mkdirSync(nestedGitHubRepo);
    writeFileSync(path.join(nestedGitHubRepo, 'v.ts'), 'export const v = 1;\n');
    for (const args of [
      ['init', '-b', 'trunk'],
      ['remote', 'add', 'origin', 'https://github.com/zed/other.git'],
      ['add', '.'],
      ['-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '-m', 'v'],
    ]) {
      execFileSync('git', args, { cwd: nestedGitHubRepo });
    }
    const requested: string[] = [];
    const { vscodeMock } = await openPrFile(subWorkspace, headSha, { requested });
    await vscodeMock.window.showTextDocument(await vscodeMock.workspace.openTextDocument(path.join(nestedGitHubRepo, 'v.ts')));
    await tick(100);

    requested.length = 0;
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    expect(requested[0]).toContain('/repos/zed/other/pulls');
  });

  test('offline drafts are announced once per branch, not on every PR reload', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { vscodeMock, state, workspaceStore } = await openPrFile(subWorkspace, headSha);
    workspaceStore.set('prReview.state.v1', {
      'local:feat/add-greeting': {
        reviewedByFile: {},
        wholeFileReviewed: {},
        pendingComments: [{ id: 'd1', filePath: PR_FILE, line: 1, body: 'draft' }],
      },
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    expect(state.infoMessages.filter((m: string) => m.includes('offline draft')).length).toBe(1);
  });

  test('S11: toggling the diff view flips the setting that is in effect, even when set per workspace', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha);
    state.settings.workspace['prReview.openInDiffView'] = false;
    const effective = () => vscodeMock.workspace.getConfiguration('prReview').get('openInDiffView', true);

    await vscodeMock.commands.executeCommand('prReview.toggleDiffView');
    expect(effective()).toBe(true);
    expect(state.infoMessages.at(-1)).toContain('enabled');

    await vscodeMock.commands.executeCommand('prReview.toggleDiffView');
    expect(effective()).toBe(false);
    expect(state.infoMessages.at(-1)).toContain('disabled');
  });

  test('S14: opening a file from the tree draws its amber highlights once', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');

    const amberType = state.createdDecorationTypes.find((t: any) => t.options?.overviewRulerColor?.id === 'prReview.unreviewedForeground');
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
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const head = { sha: headSha };
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha, { head, compare: PUSH_REWRITING_LINE_5 });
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

  const pr42 = (store: Map<string, any>) => store.get('prReview.state.v1')?.['acme/widget#42'];
  const gitIn = (repoRoot: string) => (args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();

  test('bug 1: when GitHub cannot compare a new PR head, review marks are kept and the next refresh carries them over', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const head = { sha: headSha };
    const gh: Parameters<typeof mockGitHubWithPr42>[1] = { head, compare: PUSH_REWRITING_LINE_5, compareErrorStatus: 502 };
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
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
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
      files: [{ filename: PR_FILE, status: 'modified', patch: '@@ -1,1 +1,2 @@\n+// pushed\n export function greet(name: string) {' }],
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

  test('bug 2 + R2: a PR picked from another branch ("Continue on Local Files") keeps its marks after a restart', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const git = gitIn(repoRoot);
    git(['checkout', '-b', 'other']);
    git(['commit', '--allow-empty', '-m', 'diverge']);

    const first = await openPrFile(subWorkspace, headSha);
    first.state.nextWarningButton = 'Continue on Local Files';
    await first.vscodeMock.commands.executeCommand('prReview.selectPr');
    expect(first.state.warningMessages.some((m) => m.includes('differs from PR #42'))).toBe(true);
    expect(first.state.infoMessages.some((m) => m.includes('Connected to PR #42'))).toBe(true);
    const branchAfterSelectingPr = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    expect(branchAfterSelectingPr).toBe('other');
    first.editor.selection = new first.vscodeMock.Selection(2, 0, 3, 0);
    await first.vscodeMock.commands.executeCommand('prReview.markReviewed');
    expect(pr42(first.workspaceStore).reviewedByFile[PR_FILE]).toEqual([{ startLine: 3, endLine: 3 }]);

    const second = await openPrFile(subWorkspace, headSha);
    copyPersistedState(first.workspaceStore, second.workspaceStore);
    await second.state.treeProviders.get('prReview.reviewTree').getChildren();
    await tick(100);

    expect(pr42(second.workspaceStore)?.reviewedByFile[PR_FILE]).toEqual([{ startLine: 3, endLine: 3 }]);
    expect(Object.keys(second.workspaceStore.get('prReview.prCache.v2') ?? {})).toHaveLength(1);
  });

  test('R2: "Fetch & Checkout PR" fetches refs/pull/<n>/head into pr-<n> and switches to it', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const origin = mkdtempSync(path.join(tmpdir(), 'fork-pr-origin-'));
    tempDirs.push(origin);
    const git = gitIn(repoRoot);
    execFileSync('git', ['init', '--bare', origin]);
    git(['push', origin, `${headSha}:refs/pull/42/head`]);
    const fetchFromLocalOrigin = ['config', `url.${origin}.insteadOf`, 'https://github.com/acme/widget.git'];
    git(fetchFromLocalOrigin);
    git(['checkout', 'main']);

    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha);
    state.nextWarningButton = 'Fetch & Checkout PR';
    await vscodeMock.commands.executeCommand('prReview.selectPr');

    expect(state.warningMessages.some((m) => m.includes('differs from PR #42'))).toBe(true);
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('pr-42');
    expect(git(['rev-parse', 'HEAD'])).toBe(headSha);
    expect(state.infoMessages.some((m) => m.includes('Connected to PR #42'))).toBe(true);
  });

  test('R2: several fork PRs from the same branch name are offered in a picker', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const forkPr = (n: number, owner: string) => ({
      number: n,
      title: `Fork ${owner}`,
      state: 'open',
      head: { ref: 'feat/add-greeting', sha: `${owner}-sha`, repo: { owner: { login: owner } } },
      base: { ref: 'main' },
    });
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, { openPrs: [forkPr(42, 'alice'), forkPr(43, 'bob')] });
    let offered: any[] = [];
    state.quickPickQueue.push((items) => ((offered = items), items[0]));
    await vscodeMock.commands.executeCommand('prReview.refreshTree');

    expect(offered.map((i) => i.label)).toEqual(['#42: Fork alice', '#43: Fork bob']);
    const tree = state.treeProviders.get('prReview.reviewTree');
    const loadedPr42Files = (await Promise.all((await tree.getChildren()).map((g: any) => filesIn(tree, g)))).flat();
    expect(loadedPr42Files.map((f: any) => f.summary.filePath)).toEqual([PR_FILE]);
  });

  test('R4: a comment outside the PR diff is refused with a warning and not posted or queued', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const comments: any[] = [];
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha, { postedComments: comments });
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
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const requested: string[] = [];
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha, { requested, reviewErrorStatus: 422 });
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
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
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
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { vscodeMock, state, workspaceStore, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    for (const [line, body] of [[2, 'one'], [4, 'two']] as const) {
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

  test('bug 6: comments posted this session move with their code when the PR gets new commits', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const head = { sha: headSha };
    const comments: any[] = [];
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha, { head, compare: PUSH_REWRITING_LINE_5, postedComments: comments });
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

  test('R2-2: marking only the added lines makes the file Reviewed; context lines still take comments', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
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
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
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
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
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

  const MULTI_FILES = [
    { filename: 'packages/app/src/index.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
    { filename: 'packages/app/src/util.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
    { filename: 'packages/app/model/a.go', status: 'added', patch: '@@ -0,0 +1,2 @@\n+a\n+b' },
    { filename: 'README.md', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
  ];
  const labels = (nodes: any[]) => nodes.map((n) => `${n.label}${n.description ? ` [${n.description}]` : ''}`);

  test('sidebar: files sit in a folder tree with per-folder progress; the header shows PR totals', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, { prFiles: MULTI_FILES });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', 'packages/app/src/index.ts');

    const tree = state.treeProviders.get('prReview.reviewTree');
    const groups = await tree.getChildren();
    expect(groups.map((g: any) => String(g.label))).toEqual(['Not Reviewed (3)', 'Reviewed (1)']);

    const topLevel = await tree.getChildren(groups[0]);
    const collapsedFolderChainThenFile = ['packages/app [1/3]', 'README.md [0% (1 unreviewed)]'];
    expect(labels(topLevel)).toEqual(collapsedFolderChainThenFile);
    expect(topLevel[0].contextValue).toBe('reviewFolder');
    expect(labels(await tree.getChildren(topLevel[0]))).toEqual(['model [0/1]', 'src [1/2]']);
    expect(labels(await tree.getChildren(groups[1]))).toEqual(['packages/app/src [1/2]']);

    const view = state.createdTreeViews.get('prReview.reviewTree');
    expect(view.options.canSelectMany).toBe(true);
    expect(view.description).toBe('PR #42 · 1/4 files reviewed');
    expect(view.badge).toEqual({ value: 3, tooltip: '3 files left to review' });
  });

  test('a PR at the GitHub 3000-file cap warns, once, that files beyond it are missing', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const files = Array.from({ length: 3000 }, (_, i) => ({ filename: `gen/f${i}.ts`, status: 'added', patch: '@@ -0,0 +1 @@\n+a' }));
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, { prFiles: files });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    await tick();
    expect(state.warningMessages.filter((m: string) => m.includes('3,000'))).toHaveLength(1);
  });

  test('sidebar: toggling a folder or a multi-selection marks every file in it, in one store write', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const graphql: any[] = [];
    const { vscodeMock, state, workspaceStore } = await openPrFile(subWorkspace, headSha, { prFiles: MULTI_FILES, graphql });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = state.treeProviders.get('prReview.reviewTree');
    const reviewed = () => Object.keys(workspaceStore.get('prReview.state.v1')['acme/widget#42'].reviewedByFile).sort();

    const [notReviewed] = await tree.getChildren();
    const [appFolder] = await tree.getChildren(notReviewed);
    let writes = 0;
    const update = workspaceStore.set.bind(workspaceStore);
    workspaceStore.set = (k: string, v: any) => {
      if (k === 'prReview.state.v1') writes++;
      return update(k, v);
    };
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', appFolder);
    expect(writes).toBe(1);
    expect(reviewed()).toEqual(['packages/app/model/a.go', 'packages/app/src/index.ts', 'packages/app/src/util.ts']);
    const oneBatchedMutation = 1;
    expect(graphql).toHaveLength(oneBatchedMutation);
    expect(viewedPaths(graphql[0]).sort()).toEqual(reviewed());

    const [, reviewedGroup] = await tree.getChildren();
    const reviewedFiles = await filesIn(tree, reviewedGroup);
    const twoSelected = reviewedFiles.filter((f: any) => f.summary.filePath.includes('/src/'));
    const rightClicked = twoSelected[0];
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', rightClicked, twoSelected);
    expect(reviewed()).toEqual(['packages/app/model/a.go']);

    const unreviewedFiles = async () => filesIn(tree, (await tree.getChildren())[0]);
    const tickedReadme = (await unreviewedFiles()).find((f: any) => f.summary.filePath === 'README.md');
    const selectionWithoutReadme = (await unreviewedFiles()).filter((f: any) => f !== tickedReadme);
    await vscodeMock.commands.executeCommand('prReview.toggleFileReviewed', tickedReadme, selectionWithoutReadme);
    expect(reviewed()).toEqual(['README.md', 'packages/app/model/a.go']);
  });

  test('sidebar title button opens the loaded PR in the system browser', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.openPrOnGitHub');
    expect(state.openedExternalUrls).toEqual(['https://github.com/acme/widget/pull/42']);
  });

  test('amber unreviewed lines: a left bar and ruler mark, no inline label unless the setting asks for it', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { vscodeMock, state, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = state.treeProviders.get('prReview.reviewTree');
    const [file] = await filesIn(tree, (await tree.getChildren())[0]);
    await vscodeMock.commands.executeCommand(file.command.command, ...file.command.arguments);

    const amber = state.createdDecorationTypes.find((t: any) => t.options.overviewRulerColor?.id === 'prReview.unreviewedForeground');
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

  test('S4: opening an editor during startup does not fire an extra tree refresh', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { state } = await openPrFile(subWorkspace, headSha);
    const tree = state.treeProviders.get('prReview.reviewTree');
    let refreshes = 0;
    tree.onDidChangeTreeData(() => refreshes++);
    await tree.getChildren();
    await tick(200);
    expect(refreshes).toBe(0);
  });

  test('decorations: an editor re-shown with the same host id is redrawn', async () => {
    const { repoRoot, subWorkspace, headSha } = createTempRepo();
    tempDirs.push(repoRoot);
    const { vscodeMock, state, editor, makeEditor } = await openPrFile(subWorkspace, headSha);
    editor.id = 'editor-1';
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    editor.selection = new vscodeMock.Selection(0, 0, 1, 0);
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
