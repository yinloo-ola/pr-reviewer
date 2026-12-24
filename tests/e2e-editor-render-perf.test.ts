import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { tick } from './helpers/e2eHarness';
import { createForkVscodeMock, loadBundledExtension } from './helpers/vscodeMock';

function makeTwoFilePrRepo() {
  const repoRoot = mkdtempSync(path.join(tmpdir(), 'fork-pr-perf-e2e-'));
  const subWorkspace = path.join(repoRoot, 'packages', 'app');
  mkdirSync(path.join(subWorkspace, 'src'), { recursive: true });

  const fileA = path.join(subWorkspace, 'src', 'alpha.ts');
  const fileB = path.join(subWorkspace, 'src', 'beta.ts');
  const baseA = ['export const a1 = 1;', 'export const a2 = 2;', '', 'export const a3 = 3;', 'export const a4 = 4;', ''];
  const baseB = ['export const b1 = 1;', 'export const b2 = 2;', 'export const b3 = 3;', ''];
  writeFileSync(fileA, baseA.join('\n'));
  writeFileSync(fileB, baseB.join('\n'));

  const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  git(['remote', 'add', 'origin', 'https://github.com/acme/widget.git']);
  git(['add', '.']);
  git(['commit', '-m', 'base']);
  const baseSha = git(['rev-parse', 'HEAD']);

  git(['checkout', '-b', 'feat/perf']);
  const headA = ['export const a1 = 10;', 'export const a2 = 2;', '', 'export const a3 = 30;', 'export const a4 = 4;', ''];
  const headB = ['export const b1 = 10;', 'export const b2 = 2;', 'export const b3 = 30;', ''];
  writeFileSync(fileA, headA.join('\n'));
  writeFileSync(fileB, headB.join('\n'));
  git(['add', '.']);
  git(['commit', '-m', 'feat']);
  const headSha = git(['rev-parse', 'HEAD']);

  // Also create another branch with no PR to test branch-switch invalidation while hidden.
  git(['branch', 'other-branch', baseSha]);

  const patchA = git(['diff', 'main', '--', 'packages/app/src/alpha.ts']);
  const patchB = git(['diff', 'main', '--', 'packages/app/src/beta.ts']);

  return {
    repoRoot,
    subWorkspace,
    baseSha,
    headSha,
    fileA,
    fileB,
    relA: 'packages/app/src/alpha.ts',
    relB: 'packages/app/src/beta.ts',
    patchA: patchA.slice(patchA.indexOf('@@')),
    patchB: patchB.slice(patchB.indexOf('@@')),
    git,
    cleanup: () => rmSync(repoRoot, { recursive: true, force: true }),
  };
}

function makeControlledGitMock() {
  const real = createRequire(import.meta.url)('node:child_process');
  const realPromisified = real.execFile[promisify.custom];
  const spawns: string[][] = [];
  let delayPredicate: ((args: string[]) => Promise<void> | undefined) | undefined;

  const execFile = (...args: any[]) => real.execFile(...args);
  (execFile as any)[promisify.custom] = async (file: string, args: string[], ...rest: any[]) => {
    if (file === 'git') {
      spawns.push([...args]);
      const gate = delayPredicate?.(args);
      if (gate) await gate;
    }
    return realPromisified(file, args, ...rest);
  };

  return {
    childProcess: { ...real, execFile },
    spawns,
    setDelay: (fn: typeof delayPredicate) => {
      delayPredicate = fn;
    },
  };
}

function mockGitHub(repo: ReturnType<typeof makeTwoFilePrRepo>) {
  const pr = {
    number: 99,
    node_id: 'PR_99',
    title: 'Perf PR',
    state: 'open',
    head: { ref: 'feat/perf', sha: repo.headSha, repo: { owner: { login: 'acme' } } },
    base: { ref: 'main', sha: repo.baseSha },
  };
  let graphqlCalls = 0;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.endsWith('/graphql')) {
      const payload = JSON.parse(init.body);
      if (/viewerViewedState/.test(payload.query ?? '')) {
        return new Response(JSON.stringify({ data: {} }), { status: 200 });
      }
      graphqlCalls++;
      return new Response(
        JSON.stringify({
          data: {
            viewer: { login: 'me' },
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'th-1',
                      isResolved: false,
                      isOutdated: false,
                      path: repo.relA,
                      line: 1,
                      originalLine: 1,
                      diffSide: 'RIGHT',
                      subjectType: 'LINE',
                      comments: {
                        nodes: [
                          {
                            id: 'c-1',
                            body: 'Check alpha',
                            url: 'https://github.com/acme/widget/pull/99#discussion_r1',
                            createdAt: '2026-12-23T00:00:00Z',
                            author: { login: 'alice' },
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
          },
        }),
        { status: 200 }
      );
    }
    if (url.includes('/pulls?')) return new Response(JSON.stringify([pr]), { status: 200 });
    if (url.endsWith('/pulls/99')) return new Response(JSON.stringify(pr), { status: 200 });
    if (url.includes('/pulls/99/files')) {
      return new Response(
        JSON.stringify([
          { filename: repo.relA, status: 'modified', patch: repo.patchA },
          { filename: repo.relB, status: 'modified', patch: repo.patchB },
        ]),
        { status: 200 }
      );
    }
    if (url.includes('/compare/')) {
      return new Response(
        JSON.stringify({ status: 'ahead', merge_base_commit: { sha: repo.baseSha }, files: [] }),
        { status: 200 }
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  return { getGraphqlCalls: () => graphqlCalls };
}

describe('Feature acceptance: editor rendering & file-switch performance', () => {
  test('R1+R2+R3: fast non-blocking switches without thread churn, warm reopen with zero git merge-base/base show, 20ms idle suspend, and branch-switch invalidation on resume', async () => {
    const repo = makeTwoFilePrRepo();
    const origFetch = globalThis.fetch;
    const origToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'perf-e2e-token';
    try {
      const gh = mockGitHub(repo);
      const gitMock = makeControlledGitMock();
      const mock = createForkVscodeMock(repo.subWorkspace, {
        withComments: true,
        withDiffView: true,
        withTreeVisibility: true,
        initialTreeVisible: true,
      });
      loadBundledExtension(mock.vscodeMock, gitMock.childProcess).activate(mock.context);

      const view = mock.state.createdTreeViews.get('prReview.reviewTree');
      const tree = mock.state.treeProviders.get('prReview.reviewTree');
      await mock.vscodeMock.commands.executeCommand('prReview.selectPr');
      await tree.getChildren();
      await tick(40);

      // Open file A once so base content & base...head merge-base are cached.
      await mock.vscodeMock.commands.executeCommand('prReview.openUnreviewed', repo.relA);
      await tick(40);
      const baseUriA = mock.state.diffCalls.at(-1)!.left;
      const providerA = mock.state.registeredContentProviders.get('pr-review-base');
      await providerA.provideTextDocumentContent(baseUriA);

      // Keep diff tab A active and hide tree view (extension stays active).
      mock.state.tabGroups.push({
        activeTab: { input: { original: { scheme: 'pr-review-base', path: `/${repo.relA}` }, modified: mock.vscodeMock.Uri.file(repo.fileA) } },
      });
      view.setVisible(false);
      await tick(20);
      const liveThreadsBefore = mock.state.createdThreads.filter((t: any) => !t.disposed);
      expect(liveThreadsBefore.length).toBeGreaterThan(0);

      // Switch to file B while simulating an intermediate empty tab event and a blocked git show for B's PR head.
      let releaseHeadB!: () => void;
      const headBGate = new Promise<void>((r) => (releaseHeadB = r));
      gitMock.setDelay((args) => (args[0] === 'show' && args[1]?.endsWith(repo.relB) ? headBGate : undefined));

      const diffCallsBeforeB = mock.state.diffCalls.length;
      let releaseDiffB!: () => void;
      const diffBGate = new Promise<void>((r) => (releaseDiffB = r));
      const origExecuteCommand = mock.vscodeMock.commands.executeCommand;
      mock.vscodeMock.commands.executeCommand = (name: string, ...args: any[]) => {
        if (name === 'vscode.diff') {
          mock.state.diffCalls.push({ left: args[0], right: args[1], title: args[2], options: args[3] });
          return diffBGate;
        }
        return origExecuteCommand(name, ...args);
      };

      const openB = mock.vscodeMock.commands.executeCommand('prReview.openUnreviewed', repo.relB);
      // Intermediate empty tab event mid-switch (while vscode.diff is in flight) must NOT dispose threads.
      await tick(15);
      mock.state.tabGroups.length = 0;
      for (const listener of mock.state.tabChangeListeners) listener();
      await tick(15);
      // vscode.diff must have been invoked BEFORE headB's git show resolved (R2).
      expect(mock.state.diffCalls.length).toBeGreaterThan(diffCallsBeforeB);
      // Comment threads must NOT have been disposed mid-switch (R1).
      expect(liveThreadsBefore.every((t: any) => !t.disposed)).toBe(true);
      // Now new tab B is active and vscode.diff resolves.
      mock.state.tabGroups.push({
        activeTab: { input: { original: { scheme: 'pr-review-base', path: `/${repo.relB}` }, modified: mock.vscodeMock.Uri.file(repo.fileB) } },
      });
      mock.vscodeMock.commands.executeCommand = origExecuteCommand;
      releaseDiffB();
      releaseHeadB();
      gitMock.setDelay(undefined);
      await openB;
      await tick(20);

      // Re-opening file A must spawn zero git merge-base and zero cached base git show calls (R1 + R3).
      gitMock.spawns.length = 0;
      const baseCallsBefore = gh.getGraphqlCalls();
      await mock.vscodeMock.commands.executeCommand('prReview.openUnreviewed', repo.relA);
      const reopenedBaseUri = mock.state.diffCalls.at(-1)!.left;
      await providerA.provideTextDocumentContent(reopenedBaseUri);
      expect(gitMock.spawns.some((args) => args[0] === 'merge-base')).toBe(false);
      expect(gitMock.spawns.some((args) => args[0] === 'show' && args[1]?.startsWith(repo.baseSha))).toBe(false);
      expect(gh.getGraphqlCalls()).toBe(baseCallsBefore);

      // Hiding all PR UI still suspends within 20ms.
      mock.state.tabGroups.length = 0;
      for (const listener of mock.state.tabChangeListeners) listener();
      await tick(20);
      expect(mock.state.commentController.commentingRangeProvider).toBeUndefined();
      expect(mock.state.createdThreads.every((t: any) => t.disposed)).toBe(true);
      expect(tree.hasLoaded).toBe(false);

      // Switching git branches while hidden invalidates warm caches on resume.
      repo.git(['checkout', '-q', 'other-branch']);
      view.setVisible(true);
      await tick(40);
      gitMock.spawns.length = 0;
      const freshBase = mock.vscodeMock.Uri.from({
        scheme: 'pr-review-base',
        path: `/${repo.relA}`,
        query: reopenedBaseUri.query,
      });
      await providerA.provideTextDocumentContent(freshBase);
      // Warm cache was invalidated on branch switch, so base content had to be re-read.
      expect(gitMock.spawns.some((args) => args[0] === 'show' || args[0] === 'merge-base')).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      if (origToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = origToken;
      repo.cleanup();
    }
  });

  test('R4: small non-overlapping contentChanges patch LineMap without getText(); empty batch falls back to full buildLineMap', async () => {
    const repo = makeTwoFilePrRepo();
    const origFetch = globalThis.fetch;
    const origToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'perf-e2e-token';
    try {
      mockGitHub(repo);
      const gitMock = makeControlledGitMock();
      const mock = createForkVscodeMock(repo.subWorkspace, {
        withComments: true,
        withDiffView: true,
        withTreeVisibility: true,
        initialTreeVisible: true,
      });
      loadBundledExtension(mock.vscodeMock, gitMock.childProcess).activate(mock.context);

      const doc: any = await mock.vscodeMock.workspace.openTextDocument(repo.fileA);
      doc.version = 1;
      await mock.vscodeMock.window.showTextDocument(doc);
      await mock.vscodeMock.commands.executeCommand('prReview.selectPr');
      await tick(40);

      // First edit establishes an active LineMap via Myers fallback.
      doc.text = `// header\n${doc.text}`;
      doc.version = 2;
      for (const listener of mock.state.textChangeListeners) listener({ document: doc, contentChanges: [] });
      await tick(260);

      // Count getText() calls during a small non-overlapping incremental edit.
      let getTextCalls = 0;
      const origGetText = doc.getText;
      doc.getText = () => {
        getTextCalls++;
        return origGetText.call(doc);
      };
      doc.text = `// second\n${doc.text}`;
      doc.version = 3;
      for (const listener of mock.state.textChangeListeners) {
        listener({
          document: doc,
          contentChanges: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
              text: '// second\n',
            },
          ],
        });
      }
      await tick(260);
      expect(getTextCalls).toBe(0);

      // Empty contentChanges must fall back to full buildLineMap (reads getText).
      doc.text = `// third\n${doc.text}`;
      doc.version = 4;
      for (const listener of mock.state.textChangeListeners) listener({ document: doc, contentChanges: [] });
      await tick(260);
      expect(getTextCalls).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = origFetch;
      if (origToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = origToken;
      repo.cleanup();
    }
  });

  test('R3+R5: bound mergeBase URI skips git merge-base, lineCount read once per commentingRangesFor pass, and CommentHost skips JSON.stringify', async () => {
    const repo = makeTwoFilePrRepo();
    const origFetch = globalThis.fetch;
    const origToken = process.env.GITHUB_TOKEN;
    const origStringify = JSON.stringify;
    process.env.GITHUB_TOKEN = 'perf-e2e-token';
    try {
      mockGitHub(repo);
      const gitMock = makeControlledGitMock();
      const mock = createForkVscodeMock(repo.subWorkspace, {
        withComments: true,
        withDiffView: true,
        withTreeVisibility: true,
        initialTreeVisible: true,
      });
      loadBundledExtension(mock.vscodeMock, gitMock.childProcess).activate(mock.context);
      await mock.vscodeMock.commands.executeCommand('prReview.selectPr');
      await tick(40);

      // First open resolves base...head merge-base lazily.
      await mock.vscodeMock.commands.executeCommand('prReview.openUnreviewed', repo.relA);
      const provider = mock.state.registeredContentProviders.get('pr-review-base');
      await provider.provideTextDocumentContent(mock.state.diffCalls.at(-1)!.left);

      // Second open encodes mergeBaseSha, mergeBaseBase, mergeBaseHead and skips git merge-base.
      gitMock.spawns.length = 0;
      await mock.vscodeMock.commands.executeCommand('prReview.openUnreviewed', repo.relB);
      const uriB = mock.state.diffCalls.at(-1)!.left;
      const paramsB = new URLSearchParams(uriB.query);
      expect(paramsB.get('mergeBaseSha')).toMatch(/^[0-9a-f]{7,40}$/i);
      expect(paramsB.get('mergeBaseBase')).toBeTruthy();
      expect(paramsB.get('mergeBaseHead')).toBe(repo.headSha);
      await provider.provideTextDocumentContent(uriB);
      expect(gitMock.spawns.some((args) => args[0] === 'merge-base')).toBe(false);

      // commentingRangesFor reads document.lineCount at most once per call.
      const doc: any = await mock.vscodeMock.workspace.openTextDocument(repo.fileA);
      let lineCountReads = 0;
      const rawLines = doc.text.split('\n').length;
      Object.defineProperty(doc, 'lineCount', {
        configurable: true,
        get() {
          lineCountReads++;
          return rawLines;
        },
      });
      const ranges = mock.state.commentController.commentingRangeProvider.provideCommentingRanges(doc);
      expect(ranges.length).toBeGreaterThan(0);
      expect(lineCountReads).toBeLessThanOrEqual(1);

      // CommentHost.syncAll() with unchanged comments makes zero JSON.stringify calls on comment tuples.
      const commentStringifyArgs: unknown[] = [];
      (JSON as any).stringify = (...args: any[]) => {
        if (Array.isArray(args[0]) && args[0].some((entry: any) => Array.isArray(entry) && entry[0] === 'c-1')) {
          commentStringifyArgs.push(args[0]);
        }
        return (origStringify as any)(...args);
      };
      await mock.vscodeMock.commands.executeCommand('prReview.refreshTree');
      await tick(40);
      expect(commentStringifyArgs.length).toBe(0);
    } finally {
      (JSON as any).stringify = origStringify;
      globalThis.fetch = origFetch;
      if (origToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = origToken;
      repo.cleanup();
    }
  });
});
