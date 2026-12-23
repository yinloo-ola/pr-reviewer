import { describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { classifyPrFile, parsePatchLineSets } from '../src/core/diff';
import {
  checkoutPrBranch,
  getMergeBase,
  getRepoContext,
  normalizeRepoRelativePath,
  parseGitHubRemoteUrl,
  readFileAtGitRef,
  resolveRepoRoot,
} from '../src/core/gitCli';
import { GitHubApiError, GitHubClient, matchOpenPr } from '../src/core/githubClient';
import { TokenResolver } from '../src/vscode/tokenResolver';

const makeClient = (fetchImpl: (input: any, init?: any) => Promise<Response>) =>
  new GitHubClient({ getToken: async () => 'tok', onUnauthorized: async () => undefined }, fetchImpl as unknown as typeof fetch);

const makeResolver = (overrides: Partial<ConstructorParameters<typeof TokenResolver>[0]>) =>
  new TokenResolver({
    getEnvToken: () => undefined,
    getGhToken: async () => undefined,
    promptForToken: async () => undefined,
    notify: () => {},
    ...overrides,
  });

describe('R2: git remote/root, diff parsing, PR matching, and token resolution', () => {
  test('parses SSH, ssh://, and HTTPS remotes including dotted repo names and resolves repo root POSIX paths', async () => {
    expect(parseGitHubRemoteUrl('git@github.com:acme/my.repo.git')).toEqual({ owner: 'acme', repo: 'my.repo' });
    expect(parseGitHubRemoteUrl('ssh://git@github.com/acme/my.repo.git')).toEqual({ owner: 'acme', repo: 'my.repo' });
    expect(parseGitHubRemoteUrl('https://github.com/acme/my.repo')).toEqual({ owner: 'acme', repo: 'my.repo' });

    const tmp = mkdtempSync(path.join(tmpdir(), 'git-root-'));
    try {
      const sub = path.join(tmp, 'packages', 'sub');
      mkdirSync(sub, { recursive: true });
      writeFileSync(path.join(sub, 'a.ts'), 'export {};\n');
      execFileSync('git', ['init', '-b', 'main'], { cwd: tmp });

      const root = await resolveRepoRoot(sub);
      const realpathSafeName = (dir: string) => path.basename(dir);
      expect(realpathSafeName(root)).toBe(realpathSafeName(tmp));
      expect(normalizeRepoRelativePath(root, path.join(root, 'packages', 'sub', 'a.ts'))).toBe('packages/sub/a.ts');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('parses unified diff hunks into 1-based RIGHT lines and classifies 0-line files', () => {
    const patch = [
      '@@ -10,4 +12,5 @@',
      ' context 12',
      '-deleted',
      '+added 13',
      '+added 14',
      '\\ No newline at end of file',
      ' context 15',
    ].join('\n');
    expect(Array.from(parsePatchLineSets(patch).commentableLines)).toEqual([12, 13, 14, 15]);

    expect(classifyPrFile({ filename: 'a\\b.ts', status: 'removed', changes: 5 }).classification).toBe('removed');
    expect(classifyPrFile({ filename: 'a\\b.ts', status: 'removed', changes: 5 }).filePath).toBe('a/b.ts');
    expect(classifyPrFile({ filename: 'logo.png', status: 'added', additions: 0, deletions: 0, changes: 0 }).classification).toBe('binary');
    expect(classifyPrFile({ filename: 'big.json', status: 'modified', additions: 200, deletions: 10, changes: 210 }).classification).toBe('patch-omitted');
    expect(classifyPrFile({ filename: 'old.ts', status: 'renamed', additions: 0, deletions: 0, changes: 0 }).classification).toBe('renamed');
    expect(
      classifyPrFile({ filename: 'del.ts', status: 'modified', patch: '@@ -1,2 +1,0 @@\n-a\n-b' }).classification
    ).toBe('deletions-only');

    const contextAroundOneAddedLine = classifyPrFile({
      filename: 'mixed.ts',
      status: 'modified',
      patch: ['@@ -10,4 +10,4 @@', ' context 10', '-old', '+added 11', ' context 12'].join('\n'),
    });
    expect(Array.from(contextAroundOneAddedLine.changedLines)).toEqual([11]);
    expect(Array.from(contextAroundOneAddedLine.commentableLines)).toEqual([10, 11, 12]);
  });

  test('matches open PRs by headSha -> same-owner headRef -> fork headRef disambiguation', () => {
    const prs = [
      { pullNumber: 1, title: 'Fork A', headRef: 'fix', headSha: 'sha-1', baseRef: 'main', headOwner: 'contrib-a' },
      { pullNumber: 2, title: 'Fork B', headRef: 'fix', headSha: 'sha-2', baseRef: 'main', headOwner: 'contrib-b' },
      { pullNumber: 3, title: 'Upstream', headRef: 'fix', headSha: 'sha-3', baseRef: 'main', headOwner: 'acme' },
    ];

    expect(matchOpenPr(prs, { owner: 'acme', branch: 'fix', headSha: 'sha-2' }).matched?.pullNumber).toBe(2);
    expect(matchOpenPr(prs, { owner: 'acme', branch: 'fix', headSha: 'local-new' }).matched?.pullNumber).toBe(3);

    const forksOnly = prs.slice(0, 2);
    const ambiguous = matchOpenPr(forksOnly, { owner: 'acme', branch: 'fix', headSha: 'local-new' });
    expect(ambiguous.matched).toBeUndefined();
    expect(ambiguous.candidates.map((c) => c.pullNumber)).toEqual([1, 2]);
  });

  test('c6: readFileAtGitRef returns base files larger than execFile\'s 1 MB default buffer', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'fork-pr-big-'));
    try {
      const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
      git(['init', '-b', 'main']);
      git(['config', 'user.email', 't@example.com']);
      git(['config', 'user.name', 'T']);
      const hundredByteLine = 'x'.repeat(99) + '\n';
      const twoMegabytes = hundredByteLine.repeat(20_000);
      writeFileSync(path.join(root, 'big.txt'), twoMegabytes);
      git(['add', '.']);
      git(['commit', '-m', 'big']);
      expect((await readFileAtGitRef(root, ['HEAD'], 'big.txt'))?.length).toBe(2_000_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('c6: normalizeRepoRelativePath skips realpath syscalls for plain paths inside the root', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'fork-pr-rel-'));
    const linked = `${root}-link`;
    symlinkSync(root, linked);
    const spy = spyOn(fs, 'realpathSync');
    try {
      expect(normalizeRepoRelativePath(root, path.join(root, 'src', 'a.ts'))).toBe('src/a.ts');
      expect(spy).not.toHaveBeenCalled();
      mkdirSync(path.join(root, 'src'));
      writeFileSync(path.join(root, 'src', 'a.ts'), '');
      const pathThroughSymlink = path.join(linked, 'src', 'a.ts');
      expect(normalizeRepoRelativePath(root, pathThroughSymlink)).toBe('src/a.ts');
    } finally {
      spy.mockRestore();
      rmSync(linked, { force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('S5: concurrent token lookups start `gh auth token` once', async () => {
    let ghCalls = 0;
    const resolver = makeResolver({
      getGhToken: async () => {
        ghCalls++;
        await new Promise((r) => setTimeout(r, 10));
        return 'gh-token';
      },
    });
    const tokens = await Promise.all([resolver.getToken(), resolver.getToken(), resolver.hasNonInteractiveToken()]);
    expect(tokens).toEqual(['gh-token', 'gh-token', true]);
    expect(ghCalls).toBe(1);
  });

  test('setFilesViewed ticks / unticks many files in one aliased GraphQL mutation per 50 files and surfaces errors', async () => {
    const calls: any[] = [];
    let reply: any = { data: {} };
    const client = makeClient(async (input, init) => {
      calls.push({ url: String(input), method: init?.method, body: JSON.parse(init.body) });
      return new Response(JSON.stringify(reply), { status: 200 });
    });
    const pr = { nodeId: 'PR_node', owner: 'acme', repo: 'repo', pullNumber: 1 } as any;
    await client.setFilesViewed(pr, ['src/a.ts', 'src/b.ts'], true);
    await client.setFilesViewed(pr, ['src/a.ts'], false);
    expect(calls.map((c) => [c.url, c.method])).toEqual([
      ['https://api.github.com/graphql', 'POST'],
      ['https://api.github.com/graphql', 'POST'],
    ]);
    expect(calls[0].body.query.match(/markFileAsViewed/g)).toHaveLength(2);
    expect(calls[0].body.variables).toEqual({ id: 'PR_node', p0: 'src/a.ts', p1: 'src/b.ts' });
    expect(calls[1].body.query).toContain('unmarkFileAsViewed');

    calls.length = 0;
    await client.setFilesViewed(pr, Array.from({ length: 120 }, (_, i) => `f${i}.ts`), true);
    expect(calls.map((c) => Object.keys(c.body.variables).length - 1)).toEqual([50, 50, 20]);

    const graphqlErrorWithHttp200 = { errors: [{ message: 'Resource not accessible by integration' }] };
    reply = graphqlErrorWithHttp200;
    await expect(client.setFilesViewed(pr, ['src/a.ts'], true)).rejects.toThrow('Resource not accessible');
  });

  test('postReviewComment sends one inline comment straight to the PR (no pending review)', async () => {
    const calls: any[] = [];
    const client = makeClient(async (input, init) => {
      calls.push({ url: String(input), method: init?.method, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ id: 9, html_url: 'https://github.com/acme/repo/pull/1#discussion_r9' }), {
        status: 201,
      });
    });
    const pr = { owner: 'acme', repo: 'repo', pullNumber: 1, headSha: 'abc' } as any;
    const url = await client.postReviewComment(pr, { filePath: 'src/a.ts', line: 7, body: 'nit' });
    expect(url).toBe('https://github.com/acme/repo/pull/1#discussion_r9');
    expect(calls).toEqual([
      {
        url: 'https://api.github.com/repos/acme/repo/pulls/1/comments',
        method: 'POST',
        body: { body: 'nit', commit_id: 'abc', path: 'src/a.ts', line: 7, side: 'RIGHT' },
      },
    ]);
  });

  test('rate limits fail with a plain "try again in N min" message instead of the raw response', async () => {
    let res: () => Response = () => new Response('{}');
    const client = makeClient(async () => res());
    const load = () => client.listOpenPrs('acme', 'repo');
    const resetIn = (s: number) => String(Math.floor(Date.now() / 1000) + s);

    res = () => new Response('{"message":"API rate limit exceeded"}', {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': resetIn(600) },
    });
    await expect(load()).rejects.toThrow(/rate limit.*try again in 10 min/i);

    res = () => new Response('{}', { status: 429, headers: { 'retry-after': '120' } });
    await expect(load()).rejects.toThrow(/try again in 2 min/i);

    res = () => new Response('{"message":"You have exceeded a secondary rate limit."}', { status: 403 });
    await expect(load()).rejects.toThrow(/try again in 1 min/i);

    res = () => new Response('{"message":"Resource not accessible"}', { status: 403 });
    await expect(load()).rejects.toThrow('GitHub API error (403)');
  });

  test('loadPrContext flags a PR whose file list hit GitHub\'s 3000-file cap', async () => {
    let count = 0;
    const client = makeClient(async () =>
      new Response(JSON.stringify(Array.from({ length: count }, (_, i) => ({ filename: `f${i}`, status: 'added' }))))
    );
    const summary = { pullNumber: 1, title: 't', headRef: 'h', headSha: 's', baseRef: 'main' };
    count = 2999;
    expect((await client.loadPrContext('acme', 'repo', summary)).filesTruncated).toBeUndefined();
    count = 3000;
    expect((await client.loadPrContext('acme', 'repo', summary)).filesTruncated).toBe(true);
  });

  test('compareHeads returns the old→new head diff only for a fast-forward, untruncated compare', async () => {
    let body: any = {};
    const client = makeClient(async (input) => {
      expect(String(input)).toContain('/repos/acme/repo/compare/old...new');
      return new Response(JSON.stringify(body), { status: 200 });
    });
    body = {
      status: 'ahead',
      files: [{ filename: 'b.ts', previous_filename: 'a.ts', status: 'renamed', patch: '@@ -1 +1 @@', changes: 2 }],
    };
    expect(await client.compareHeads('acme', 'repo', 'old', 'new')).toEqual([
      { filePath: 'b.ts', previousPath: 'a.ts', status: 'renamed', patch: '@@ -1 +1 @@', changes: 2 },
    ]);
    const forcePushed = { status: 'diverged', files: [] };
    body = forcePushed;
    expect(await client.compareHeads('acme', 'repo', 'old', 'new')).toBeUndefined();
    const githubTruncationLimit = 300;
    const truncatedFiles = Array.from({ length: githubTruncationLimit }, (_, i) => ({
      filename: `f${i}`,
      status: 'modified',
    }));
    body = { status: 'ahead', files: truncatedFiles };
    expect(await client.compareHeads('acme', 'repo', 'old', 'new')).toBeUndefined();
  });

  test('c4: a fork PR whose head branch is named like your base branch is never matched by name', () => {
    const contributorMain = [
      { pullNumber: 7, title: 'Fork main', headRef: 'main', headSha: 'sha-7', baseRef: 'main', headOwner: 'contrib' },
    ];
    const onMain = matchOpenPr(contributorMain, { owner: 'acme', branch: 'main', headSha: 'local-main' });
    expect(onMain.matched).toBeUndefined();
    expect(onMain.candidates).toEqual([]);
    const checkedOutAtForkHead = { owner: 'acme', branch: 'main', headSha: 'sha-7' };
    expect(matchOpenPr(contributorMain, checkedOutAtForkHead).matched?.pullNumber).toBe(7);
  });

  test('the fork-PR scan stops at 10 pages of open PRs and says so instead of paging on', async () => {
    const requested: string[] = [];
    let lastPage = 11;
    const client = makeClient(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      requested.push(url);
      if (url.endsWith('/repos/acme/repo')) return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
      if (url.includes('pulls?state=open&per_page=100') && !url.includes('&page=')) {
        const page = (n: number) => `<https://api.github.com/repos/acme/repo/pulls?state=open&per_page=100&page=${n}>`;
        return new Response('[]', {
          status: 200,
          headers: { Link: `${page(2)}; rel="next", ${page(lastPage)}; rel="last"` },
        });
      }
      return new Response('[]', { status: 200 });
    });
    await expect(client.findOpenPrsForBranch('acme', 'repo', 'feature')).rejects.toThrow(
      'acme/repo has over 1,000 open PRs to search for a fork PR; pick it with Select PR'
    );
    expect(requested.filter((u) => u.includes('&page='))).toEqual([]);

    lastPage = 10;
    requested.length = 0;
    expect(await client.findOpenPrsForBranch('acme', 'repo', 'feature')).toEqual([]);
    expect(requested.filter((u) => u.includes('&page='))).toHaveLength(9);
  });

  test('c4: on the default branch, findOpenPrsForBranch does not page through every open PR', async () => {
    const requested: string[] = [];
    const client = makeClient(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      requested.push(url);
      if (url.endsWith('/repos/acme/repo')) {
        return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
      }
      return new Response('[]', { status: 200 });
    });
    expect(await client.findOpenPrsForBranch('acme', 'repo', 'main')).toEqual([]);
    expect(requested.some((u) => u.includes('pulls?state=open&per_page=100'))).toBe(false);

    requested.length = 0;
    await client.findOpenPrsForBranch('acme', 'repo', 'feature');
    expect(requested.some((u) => u.includes('pulls?state=open&per_page=100'))).toBe(true);
  });

  test('paginates PR files, retries once on 401 with session override, and preserves credentials on 403', async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    let fail401Once = true;

    const mockFetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url;
      const auth = init?.headers?.Authorization ?? null;
      calls.push({ url, auth });

      if (fail401Once && url.includes('/pulls/5/files')) {
        fail401Once = false;
        return new Response('Bad credentials', { status: 401 });
      }
      if (url.includes('/pulls/5') && !url.includes('/files')) {
        return new Response(
          JSON.stringify({ number: 5, title: 'PR 5', head: { ref: 'feat', sha: 'abc', repo: { owner: { login: 'acme' } } }, base: { ref: 'main' } }),
          { status: 200 }
        );
      }
      if (url.includes('/pulls/5/files') && !url.includes('page=2')) {
        return new Response(
          JSON.stringify([{ filename: 'a.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+hi' }]),
          { status: 200, headers: { Link: '<https://api.github.com/repos/acme/repo/pulls/5/files?page=2>; rel="next"' } }
        );
      }
      if (url.includes('page=2')) {
        return new Response(
          JSON.stringify([{ filename: 'b.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+yo' }]),
          { status: 200 }
        );
      }
      return new Response('Forbidden rate limit', { status: 403 });
    }) as typeof fetch;

    let currentToken = 'env-bad-token';
    let onUnauthorizedCalls = 0;
    const client = new GitHubClient(
      {
        getToken: async () => currentToken,
        onUnauthorized: async () => {
          onUnauthorizedCalls++;
          currentToken = 'fresh-pat-token';
          return currentToken;
        },
      },
      mockFetch
    );

    const pr = await client.loadPrContext('acme', 'repo', 5);
    expect(onUnauthorizedCalls).toBe(1);
    expect(Array.from(pr.files.keys())).toEqual(['a.ts', 'b.ts']);
    expect(calls.some((c) => c.auth === 'Bearer fresh-pat-token')).toBe(true);

    const forbiddenRequest = client.listOpenPrs('acme', 'repo');
    await expect(forbiddenRequest).rejects.toBeInstanceOf(GitHubApiError);
    const unchangedBy403 = 1;
    expect(onUnauthorizedCalls).toBe(unchangedBy403);
  });

  test('TokenResolver cascades sources, overrides failed env token on 401, and keeps PAT in memory when secrets missing', async () => {
    const prompts: string[] = [];

    const resolver = makeResolver({
      getEnvToken: () => 'env-stale',
      promptForToken: async (prompt) => {
        prompts.push(prompt);
        return 'pat-entered-by-user';
      },
    });

    expect(await resolver.getToken()).toBe('env-stale');
    const override = await resolver.handleUnauthorized();
    expect(override).toBe('pat-entered-by-user');
    expect(await resolver.getToken()).toBe('pat-entered-by-user');
    expect(prompts.length).toBe(1);
  });

  test('TokenResolver: when secrets throws, an entered PAT is kept in memory for the session and the user is told', async () => {
    const notes: string[] = [];
    let storeAttempts = 0;
    const resolver = makeResolver({
      secrets: {
        get: async () => {
          throw new Error('SecretStorage unavailable');
        },
        store: async () => {
          storeAttempts++;
          throw new Error('SecretStorage unavailable');
        },
        delete: async () => {},
      } as any,
      promptForToken: async () => 'typed-pat',
      notify: (m) => notes.push(m),
    });

    expect(await resolver.getToken()).toBe('typed-pat');
    expect(storeAttempts).toBe(1);
    expect(notes.some((m) => m.includes('in memory for this session only'))).toBe(true);
    const tokenWithoutSecondPrompt = await resolver.getToken();
    expect(tokenWithoutSecondPrompt).toBe('typed-pat');
  });

  test('checkoutPrBranch fetches refs/pull/<n>/head and switches to pr-<n>, and getRepoContext reads repo metadata', async () => {
    const calls: string[][] = [];
    const runner = async (_cwd: string, args: string[]) => {
      calls.push(args);
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return '/repo';
      if (args[0] === 'config') return 'git@github.com:acme/widget.git';
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'main';
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return 'deadbeef';
      return '';
    };

    const ctx = await getRepoContext('/repo/sub', runner);
    expect(ctx).toEqual({
      repoRoot: '/repo',
      owner: 'acme',
      repo: 'widget',
      branch: 'main',
      headSha: 'deadbeef',
    });

    calls.length = 0;
    await checkoutPrBranch('/repo', 42, runner);
    expect(calls[0]).toEqual(['fetch', 'origin', '+refs/pull/42/head']);
    expect(calls.at(-1)).toEqual(['checkout', '-B', 'pr-42', 'FETCH_HEAD']);
  });

  test('checkoutPrBranch never resets an existing pr-<n> that has commits the PR lacks', async () => {
    const calls: string[][] = [];
    let localCommitsNotInPr = true;
    const runner = async (_cwd: string, args: string[]) => {
      calls.push(args);
      if (args[0] === 'merge-base' && localCommitsNotInPr) throw new Error('not an ancestor');
      return '';
    };
    await expect(checkoutPrBranch('/repo', 42, runner)).rejects.toThrow(
      'Branch pr-42 has commits that are not in PR #42, so it was not overwritten.'
    );
    expect(calls.some((args) => args[0] === 'checkout')).toBe(false);

    localCommitsNotInPr = false;
    await checkoutPrBranch('/repo', 42, runner);
    expect(calls.at(-1)).toEqual(['checkout', '-B', 'pr-42', 'FETCH_HEAD']);
  });

  test('refs that git would read as options are never passed to it', async () => {
    const calls: string[][] = [];
    const runner = async (_cwd: string, args: string[]) => {
      calls.push(args);
      return 'content';
    };
    expect(await getMergeBase('/repo', '--output=/tmp/x', 'main', runner)).toBeUndefined();
    expect(await readFileAtGitRef('/repo', ['--output=/tmp/x', 'main'], 'a.ts', runner)).toBe('content');
    expect(calls).toEqual([['show', 'main:a.ts']]);
  });

  test('diff parser ignores trailing newlines and --- lines inside hunks, git redacts credentials, and client ignores untrusted Link origins', async () => {
    const patchWithDashesAndTrailingNewline = [
      '@@ -1,4 +1,3 @@',
      '--- frontmatter',
      '-old',
      '+new',
      ' context',
      '',
    ].join('\n');
    expect(Array.from(parsePatchLineSets(patchWithDashesAndTrailingNewline).commentableLines)).toEqual([1, 2]);

    expect(() => parseGitHubRemoteUrl('https://user:supersecret@gitlab.example.com/a/b.git')).toThrow(
      'https://***@gitlab.example.com/a/b.git'
    );

    const requestedUrls: string[] = [];
    const client = makeClient(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      requestedUrls.push(url);
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { Link: '<https://evil.example.com/steal>; rel="next"' },
      });
    });
    await client.listOpenPrs('acme', 'repo');
    expect(requestedUrls).toEqual(['https://api.github.com/repos/acme/repo/pulls?state=open&per_page=100']);
  });

  test('TokenResolver: a rejected env token falls back to the saved PAT without prompting; concurrent 401s share one re-auth', async () => {
    let secretValue: string | undefined = 'valid-stored-secret';
    let promptCalls = 0;
    const resolver = makeResolver({
      getEnvToken: () => 'bad-env-token',
      secrets: {
        get: async () => secretValue,
        store: async (_k, v) => {
          secretValue = v;
        },
        delete: async () => {
          secretValue = undefined;
        },
      },
      promptForToken: async () => {
        promptCalls++;
        await new Promise((r) => setTimeout(r, 10));
        return 'new-override-pat';
      },
    });

    expect(await resolver.getToken()).toBe('bad-env-token');
    const [r1, r2] = await Promise.all([resolver.handleUnauthorized(), resolver.handleUnauthorized()]);
    expect([r1, r2]).toEqual(['valid-stored-secret', 'valid-stored-secret']);
    expect(promptCalls).toBe(0);
    expect(secretValue).toBe('valid-stored-secret');

    // The saved PAT rejected too: it is cleared and the user is asked, once.
    const [r3, r4] = await Promise.all([resolver.handleUnauthorized(), resolver.handleUnauthorized()]);
    expect([r3, r4]).toEqual(['new-override-pat', 'new-override-pat']);
    expect(promptCalls).toBe(1);
    expect(secretValue).toBe('new-override-pat');
  });

  test('findOpenPrsForBranch fast-paths head filter and fetchAllPages parallelizes rel=last pages', async () => {
    const requested: string[] = [];
    const client = makeClient(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      requested.push(url);
      if (url.includes('head=acme%3Afeat')) {
        return new Response(
          JSON.stringify([{ number: 88, title: 'Direct', head: { ref: 'feat', sha: 's88' }, base: { ref: 'main' } }]),
          { status: 200 }
        );
      }
      if (url.includes('/pulls/88/files') && !url.includes('&page=')) {
        return new Response(JSON.stringify([{ filename: '1.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+a' }]), {
          status: 200,
          headers: {
            Link: '<https://api.github.com/repos/acme/repo/pulls/88/files?per_page=100&page=2>; rel="next", <https://api.github.com/repos/acme/repo/pulls/88/files?per_page=100&page=3>; rel="last"',
          },
        });
      }
      if (url.includes('page=2')) {
        return new Response(JSON.stringify([{ filename: '2.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+b' }]), {
          status: 200,
        });
      }
      if (url.includes('page=3')) {
        return new Response(JSON.stringify([{ filename: '3.ts', status: 'added', patch: '@@ -0,0 +1,1 @@\n+c' }]), {
          status: 200,
        });
      }
      return new Response('[]', { status: 200 });
    });

    const prs = await client.findOpenPrsForBranch('acme', 'repo', 'feat');
    expect(prs.map((p) => p.pullNumber)).toEqual([88]);
    expect(requested.length).toBe(1);

    const pr = await client.loadPrContext('acme', 'repo', prs[0]!);
    expect(Array.from(pr.files.keys())).toEqual(['1.ts', '2.ts', '3.ts']);

    const rawClient = makeClient(async (_url, init) => {
      expect(init.headers.Accept).toBe('application/vnd.github.raw+json');
      return new Response('base line 1\nbase line 2\n', { status: 200 });
    });
    expect(await rawClient.getFileContentAtRef('acme', 'repo', 'src/a.ts', 'main')).toBe('base line 1\nbase line 2\n');

    const runner = async (_cwd: string, args: string[]) => {
      if (args[1] === 'origin/main:src/a.ts') return 'from origin/main';
      throw new Error('not found');
    };
    expect(await readFileAtGitRef('/repo', ['deadbeef', 'origin/main', 'main'], 'src/a.ts', runner)).toBe(
      'from origin/main'
    );
    expect(await readFileAtGitRef('/repo', ['missing'], 'src/a.ts', runner)).toBeUndefined();
  });

  test('R3: fetchViewedFilePaths paginates, separates VIEWED and DISMISSED, checks headRefOid consistency, and guards incomplete responses', async () => {
    const page = (
      headRefOid: string | undefined,
      nodes: Array<{ path: string; viewerViewedState: string }>,
      hasNextPage: boolean,
      endCursor: string | null
    ) => ({
      data: {
        repository: {
          pullRequest: {
            headRefOid,
            files: { pageInfo: { hasNextPage, endCursor }, nodes },
          },
        },
      },
    });

    // Multi-page happy path
    const client = makeClient(async (_url, init) => {
      const body = JSON.parse(init.body);
      if (!body.variables.after) {
        return new Response(
          JSON.stringify(
            page(
              'sha-1',
              [
                { path: '/src\\a.ts', viewerViewedState: 'VIEWED' },
                { path: 'src/b.ts', viewerViewedState: 'UNVIEWED' },
              ],
              true,
              'cursor-1'
            )
          ),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify(page('sha-1', [{ path: 'src/c.ts', viewerViewedState: 'DISMISSED' }], false, null)),
        { status: 200 }
      );
    });

    const ok = await client.fetchViewedFilePaths('acme', 'repo', 42);
    expect(ok.headSha).toBe('sha-1');
    expect([...ok.viewedPaths]).toEqual(['src/a.ts']);
    expect([...ok.dismissedPaths]).toEqual(['src/c.ts']);
    expect(ok.complete).toBe(true);

    // hasNextPage: true with null endCursor => incomplete
    const missingCursorClient = makeClient(
      async () =>
        new Response(
          JSON.stringify(page('sha-1', [{ path: 'src/a.ts', viewerViewedState: 'VIEWED' }], true, null)),
          { status: 200 }
        )
    );
    const missingCursor = await missingCursorClient.fetchViewedFilePaths('acme', 'repo', 42);
    expect(missingCursor.complete).toBe(false);
    expect([...missingCursor.viewedPaths]).toEqual(['src/a.ts']);

    // Null pullRequest => incomplete
    const nullPrClient = makeClient(async () => new Response(JSON.stringify({ data: {} }), { status: 200 }));
    const nullPr = await nullPrClient.fetchViewedFilePaths('acme', 'repo', 42);
    expect(nullPr.complete).toBe(false);
    expect(nullPr.viewedPaths.size).toBe(0);

    // Explicit files: null => incomplete
    const nullFilesClient = makeClient(
      async () =>
        new Response(JSON.stringify({ data: { repository: { pullRequest: { headRefOid: 'sha-1', files: null } } } }), {
          status: 200,
        })
    );
    expect((await nullFilesClient.fetchViewedFilePaths('acme', 'repo', 42)).complete).toBe(false);

    // Missing pageInfo or non-array nodes => incomplete
    const badPageInfoClient = makeClient(
      async () =>
        new Response(
          JSON.stringify({
            data: { repository: { pullRequest: { headRefOid: 'sha-1', files: { nodes: [] } } } },
          }),
          { status: 200 }
        )
    );
    expect((await badPageInfoClient.fetchViewedFilePaths('acme', 'repo', 42)).complete).toBe(false);

    // Missing headRefOid on page 0 followed by SHA on page 1 => incomplete
    const nullHeadClient = makeClient(
      async () =>
        new Response(
          JSON.stringify(page(undefined, [{ path: 'src/a.ts', viewerViewedState: 'VIEWED' }], false, null)),
          { status: 200 }
        )
    );
    expect((await nullHeadClient.fetchViewedFilePaths('acme', 'repo', 42)).complete).toBe(false);

    // Stuck cursor (endCursor === previous cursor) => stops immediately as incomplete
    let stuckCalls = 0;
    const stuckCursorClient = makeClient(async () => {
      stuckCalls++;
      return new Response(
        JSON.stringify(page('sha-1', [{ path: 'src/a.ts', viewerViewedState: 'VIEWED' }], true, 'same')),
        { status: 200 }
      );
    });
    const stuck = await stuckCursorClient.fetchViewedFilePaths('acme', 'repo', 42);
    expect(stuck.complete).toBe(false);
    expect(stuckCalls).toBe(2);

    // headRefOid changed mid-pagination => incomplete
    let call = 0;
    const headChangedClient = makeClient(async () => {
      call++;
      return new Response(
        JSON.stringify(
          call === 1
            ? page('sha-1', [{ path: 'src/a.ts', viewerViewedState: 'VIEWED' }], true, 'c1')
            : page('sha-2', [{ path: 'src/b.ts', viewerViewedState: 'VIEWED' }], false, null)
        ),
        { status: 200 }
      );
    });
    const headChanged = await headChangedClient.fetchViewedFilePaths('acme', 'repo', 42);
    expect(headChanged.complete).toBe(false);

    // Cap at 30 pages (3,000 files)
    let pageCalls = 0;
    const cappedClient = makeClient(async () => {
      pageCalls++;
      return new Response(
        JSON.stringify(
          page('sha-1', [{ path: `src/f${pageCalls}.ts`, viewerViewedState: 'VIEWED' }], true, `c${pageCalls}`)
        ),
        { status: 200 }
      );
    });
    const capped = await cappedClient.fetchViewedFilePaths('acme', 'repo', 42);
    expect(pageCalls).toBe(30);
    expect(capped.complete).toBe(false);
    expect(capped.viewedPaths.size).toBe(30);
  });
});
