import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  countingChildProcess,
  filesIn,
  gitIn,
  gitSpawns,
  mockGitHubWithPr42,
  PR_FILE,
  pr42,
  setupE2eHooks,
  tick,
} from './helpers/e2eHarness';
import { createForkVscodeMock, loadBundledExtension as loadExtension } from './helpers/vscodeMock';

describe('E2E: repo tracking, branch changes, auth, and PR selection', () => {
  const { createTrackedTempRepo, trackTempDir, openPrFile } = setupE2eHooks();

  async function withoutNonInteractiveToken(run: () => Promise<void>) {
    const saved = { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN };
    const binDir = trackTempDir(mkdtempSync(path.join(tmpdir(), 'fork-pr-bin-')));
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

  test('#6: an offline background revalidate keeps the cached PR instead of deleting it', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const first = await openPrFile(subWorkspace, headSha);
    await first.vscodeMock.commands.executeCommand('prReview.selectPr');
    const cache = first.workspaceStore.get('prReview.prCache.v2');
    expect(Object.keys(cache ?? {}).length).toBe(1);

    const second = await openPrFile(subWorkspace, headSha, {
      offline: true,
      initialWorkspaceState: Object.fromEntries(first.workspaceStore),
    });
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
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const first = await openPrFile(subWorkspace, headSha);
    await first.vscodeMock.commands.executeCommand('prReview.selectPr');
    first.editor.selection = new first.vscodeMock.Selection(0, 0, 1, 0);
    await first.vscodeMock.commands.executeCommand('prReview.markReviewed');
    expect(first.workspaceStore.get('prReview.state.v1')['acme/widget#42']).toBeDefined();

    const second = await openPrFile(subWorkspace, headSha, {
      noOpenPrs: true,
      initialWorkspaceState: Object.fromEntries(first.workspaceStore),
    });
    await second.state.treeProviders.get('prReview.reviewTree').getChildren();
    await tick(100);

    expect(Object.keys(second.workspaceStore.get('prReview.prCache.v2') ?? {})).toEqual([]);
    expect(second.workspaceStore.get('prReview.state.v1')['acme/widget#42']).toBeUndefined();
  });

  test('c1: after `git checkout` of another branch, marks go to that branch, not the old PR', async () => {
    const { repoRoot, subWorkspace, headSha } = createTrackedTempRepo();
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

  test('marking runs git for the branch only after HEAD changed (a checkout), not on every mark', async () => {
    const { repoRoot, subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, workspaceStore, editor } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const markLine = async (line: number) => {
      editor.selection = new vscodeMock.Selection(line, 0, line, 1);
      await vscodeMock.commands.executeCommand('prReview.markReviewed');
    };
    const branchReads = () => gitSpawns.filter((args) => args.join(' ') === 'rev-parse --abbrev-ref HEAD').length;
    await markLine(0);

    gitSpawns.length = 0;
    await markLine(1);
    await markLine(2);
    expect(branchReads()).toBe(0);

    execFileSync('git', ['checkout', '-b', 'other'], { cwd: repoRoot });
    execFileSync('git', ['commit', '--allow-empty', '-m', 'diverge'], { cwd: repoRoot });
    await markLine(1);
    // The new branch is read, then read again with the rest of its repo details for PR lookup.
    expect(branchReads()).toBeGreaterThan(0);
    expect(workspaceStore.get('prReview.state.v1')['local:other']?.reviewedByFile[PR_FILE]).toEqual([
      { startLine: 2, endLine: 2 },
    ]);
  });

  test('R2 AC2: with no matching PR, or GitHub unreachable, the user is told once and stays in local mode', async () => {
    const noPr = createTrackedTempRepo();
    const quiet = await openPrFile(noPr.subWorkspace, noPr.headSha, { noOpenPrs: true });
    await quiet.vscodeMock.commands.executeCommand('prReview.refreshTree');
    expect(quiet.state.infoMessages.filter((m: string) => m.includes('No open PR found for "feat/add-greeting"'))).toEqual([
      'No open PR found for "feat/add-greeting" in acme/widget. Using local:feat/add-greeting mode.',
    ]);

    const offlineRepo = createTrackedTempRepo();
    const offline = await openPrFile(offlineRepo.subWorkspace, offlineRepo.headSha, { offline: true });
    await offline.vscodeMock.commands.executeCommand('prReview.refreshTree');
    expect(offline.state.warningMessages.some((m: string) => m.startsWith('GitHub PR lookup unavailable'))).toBe(true);
    expect(offline.state.warningMessages.some((m: string) => m.endsWith('Using local:feat/add-greeting mode.'))).toBe(true);
    offline.editor.selection = new offline.vscodeMock.Selection(0, 0, 0, 1);
    await offline.vscodeMock.commands.executeCommand('prReview.markReviewed');
    expect(offline.workspaceStore.get('prReview.state.v1')['local:feat/add-greeting']).toBeDefined();
  });

  test('Select PR compares the PR head with HEAD as it is now, not as it was at the first lookup', async () => {
    const { repoRoot, subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const mismatchWarnings = () => state.warningMessages.filter((m: string) => m.includes('differs from PR #42'));
    expect(mismatchWarnings()).toEqual([]);

    gitIn(repoRoot)(['commit', '--allow-empty', '-m', 'local commit on the same branch']);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    expect(mismatchWarnings()).toHaveLength(1);
  });

  test('c2: switching repos while PR detection is in flight does not apply the old repo PR', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const other = createTrackedTempRepo();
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

  test('a1: a PR command with no stored token prompts for a PAT and uses the PR, not local drafts', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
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

  test('S3: opening a file in a new subfolder of the active repo starts no git process', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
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
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const nested = path.join(subWorkspace, 'vendor');
    mkdirSync(nested);
    writeFileSync(path.join(nested, 'v.ts'), 'export const v = 1;\n');
    for (const args of [
      ['init', '-b', 'trunk'],
      ['add', '.'],
      ['-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '-m', 'v'],
    ]) {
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
    const { subWorkspace, headSha } = createTrackedTempRepo();
    gitSpawns.length = 0;
    const { state } = await openPrFile(subWorkspace, headSha);
    await state.treeProviders.get('prReview.reviewTree').getChildren();
    await tick(100);
    const toplevelLookups = gitSpawns.filter((args) => args.join(' ') === 'rev-parse --show-toplevel');
    const oneForWorkspaceFolderOneForSrc = 2;
    expect(toplevelLookups.length).toBeLessThanOrEqual(oneForWorkspaceFolderOneForSrc);
  });

  test('S8: Select PR lists PRs of the active editor repo, not its enclosing workspace folder', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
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
    await vscodeMock.window.showTextDocument(
      await vscodeMock.workspace.openTextDocument(path.join(nestedGitHubRepo, 'v.ts'))
    );
    await tick(100);

    requested.length = 0;
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    expect(requested[0]).toContain('/repos/zed/other/pulls');
  });

  test('offline drafts are announced once per branch, not on every PR reload', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, {
      initialWorkspaceState: {
        'prReview.state.v1': {
          'local:feat/add-greeting': {
            reviewedByFile: {},
            wholeFileReviewed: {},
            pendingComments: [{ id: 'd1', filePath: PR_FILE, line: 1, body: 'draft' }],
          },
        },
      },
    });
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    await vscodeMock.commands.executeCommand('prReview.refreshTree');
    expect(state.infoMessages.filter((m: string) => m.includes('offline draft')).length).toBe(1);
  });

  test('bug 2 + R2: a PR picked from another branch ("Continue on Local Files") keeps its marks after a restart', async () => {
    const { repoRoot, subWorkspace, headSha } = createTrackedTempRepo();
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

    const second = await openPrFile(subWorkspace, headSha, {
      initialWorkspaceState: Object.fromEntries(first.workspaceStore),
    });
    await second.state.treeProviders.get('prReview.reviewTree').getChildren();
    await tick(100);

    expect(pr42(second.workspaceStore)?.reviewedByFile[PR_FILE]).toEqual([{ startLine: 3, endLine: 3 }]);
    expect(Object.keys(second.workspaceStore.get('prReview.prCache.v2') ?? {})).toHaveLength(1);
  });

  test('R2: "Fetch & Checkout PR" fetches refs/pull/<n>/head into pr-<n> and switches to it', async () => {
    const { repoRoot, subWorkspace, headSha } = createTrackedTempRepo();
    const origin = trackTempDir(mkdtempSync(path.join(tmpdir(), 'fork-pr-origin-')));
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
    const { subWorkspace, headSha } = createTrackedTempRepo();
    const forkPr = (n: number, owner: string) => ({
      number: n,
      title: `Fork ${owner}`,
      state: 'open',
      head: { ref: 'feat/add-greeting', sha: `${owner}-sha`, repo: { owner: { login: owner } } },
      base: { ref: 'main' },
    });
    const { vscodeMock, state } = await openPrFile(subWorkspace, headSha, {
      openPrs: [forkPr(42, 'alice'), forkPr(43, 'bob')],
    });
    let offered: any[] = [];
    state.quickPickQueue.push((items) => ((offered = items), items[0]));
    await vscodeMock.commands.executeCommand('prReview.refreshTree');

    expect(offered.map((i) => i.label)).toEqual(['#42: Fork alice', '#43: Fork bob']);
    const tree = state.treeProviders.get('prReview.reviewTree');
    const loadedPr42Files = (await Promise.all((await tree.getChildren()).map((g: any) => filesIn(tree, g)))).flat();
    expect(loadedPr42Files.map((f: any) => f.summary.filePath)).toEqual([PR_FILE]);
  });

  test('cold PR load fetches comments in parallel with PR files once, and reads the branch once', async () => {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    mockGitHubWithPr42(headSha, {
      prCommentsData: {
        viewer: { login: 'me' },
        repository: {
          pullRequest: {
            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'ic-1',
                  body: 'Looks good',
                  url: 'https://github.com/acme/widget/pull/42#issuecomment-1',
                  createdAt: '2026-12-22T08:00:00Z',
                  author: { login: 'alice' },
                },
              ],
            },
            reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    });

    const baseFetch = globalThis.fetch;
    let releaseFiles!: () => void;
    const filesGate = new Promise<void>((resolve) => {
      releaseFiles = resolve;
    });
    let filesStartedResolve!: () => void;
    const filesStarted = new Promise<void>((resolve) => {
      filesStartedResolve = resolve;
    });
    let filesFinished = false;
    let commentsRequests = 0;
    let viewedRequests = 0;
    let commentsStartedBeforeFilesFinished = false;
    let viewedStartedBeforeFilesFinished = false;

    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/repos/acme/widget/pulls/42/files')) {
        filesStartedResolve();
        await filesGate;
        const response = await baseFetch(input, init);
        filesFinished = true;
        return response;
      }
      if (url.endsWith('/graphql')) {
        const body = init?.body ? JSON.parse(init.body) : {};
        if (typeof body.query === 'string' && body.query.includes('viewerViewedState')) {
          viewedRequests++;
          if (!filesFinished) viewedStartedBeforeFilesFinished = true;
        } else {
          commentsRequests++;
          if (!filesFinished) commentsStartedBeforeFilesFinished = true;
        }
      }
      return baseFetch(input, init);
    }) as typeof fetch;

    const { vscodeMock, state, context } = createForkVscodeMock(subWorkspace);
    const doc = await vscodeMock.workspace.openTextDocument(path.join(subWorkspace, 'src', 'index.ts'));
    await vscodeMock.window.showTextDocument(doc);
    gitSpawns.length = 0;
    loadExtension(vscodeMock, countingChildProcess).activate(context);

    const refreshPromise = vscodeMock.commands.executeCommand('prReview.refreshTree');
    await filesStarted;
    await tick();
    expect(commentsStartedBeforeFilesFinished).toBe(true);
    expect(viewedStartedBeforeFilesFinished).toBe(true);
    expect(commentsRequests).toBe(1);
    expect(viewedRequests).toBe(1);

    releaseFiles();
    await refreshPromise;
    await tick();

    // Still only one comments and one viewed GraphQL request: adopt() reused both prefetched promises.
    expect(commentsRequests).toBe(1);
    expect(viewedRequests).toBe(1);
    const branchReads = gitSpawns.filter((args) => args.join(' ') === 'rev-parse --abbrev-ref HEAD').length;
    expect(branchReads).toBe(1);
    await state.treeProviders.get('prReview.reviewTree').getChildren();
    expect(state.createdTreeViews.get('prReview.reviewTree')?.description).toContain('1 comment');
  });
});
