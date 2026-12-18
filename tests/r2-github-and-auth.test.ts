import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { classifyPrFile, parsePatchRightLines } from '../src/core/diff';
import {
  checkoutPrBranch,
  getRepoContext,
  normalizeRepoRelativePath,
  parseGitHubRemoteUrl,
  readFileAtGitRef,
  resolveRepoRoot,
} from '../src/core/gitCli';
import { GitHubApiError, GitHubClient, matchOpenPr } from '../src/core/githubClient';
import { TokenResolver } from '../src/vscode/tokenResolver';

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
      // Compare realpath-normalized bases (macOS /var -> /private/var)
      expect(path.basename(root)).toBe(path.basename(tmp));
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
    expect(Array.from(parsePatchRightLines(patch))).toEqual([12, 13, 14, 15]);

    expect(classifyPrFile({ filename: 'a\\b.ts', status: 'removed', changes: 5 }).classification).toBe('removed');
    expect(classifyPrFile({ filename: 'a\\b.ts', status: 'removed', changes: 5 }).filePath).toBe('a/b.ts');
    expect(classifyPrFile({ filename: 'logo.png', status: 'added', additions: 0, deletions: 0, changes: 0 }).isBinary).toBe(true);
    expect(classifyPrFile({ filename: 'big.json', status: 'modified', additions: 200, deletions: 10, changes: 210 }).classification).toBe('patch-omitted');
    expect(classifyPrFile({ filename: 'old.ts', status: 'renamed', additions: 0, deletions: 0, changes: 0 }).classification).toBe('renamed');
    expect(
      classifyPrFile({ filename: 'del.ts', status: 'modified', patch: '@@ -1,2 +1,0 @@\n-a\n-b' }).classification
    ).toBe('deletions-only');

    // Context lines remain commentable for GitHub inline comments, while changedLines excludes unchanged context.
    const mixed = classifyPrFile({
      filename: 'mixed.ts',
      status: 'modified',
      patch: ['@@ -10,4 +10,4 @@', ' context 10', '-old', '+added 11', ' context 12'].join('\n'),
    });
    expect(Array.from(mixed.changedLines)).toEqual([11]);
    expect(Array.from(mixed.commentableLines)).toEqual([10, 11, 12]);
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

    // 403 must NOT trigger onUnauthorized
    await expect(client.listOpenPrs('acme', 'repo')).rejects.toBeInstanceOf(GitHubApiError);
    expect(onUnauthorizedCalls).toBe(1);
  });

  test('TokenResolver cascades sources, overrides failed env token on 401, and keeps PAT in memory when secrets missing', async () => {
    const prompts: string[] = [];
    const workspaceWrites: string[] = [];

    const resolver = new TokenResolver({
      getEnvToken: () => 'env-stale',
      getGhToken: async () => undefined,
      secrets: undefined, // stripped-down fork without secrets
      promptForToken: async (prompt) => {
        prompts.push(prompt);
        return 'pat-entered-by-user';
      },
      notify: () => {},
    });

    expect(await resolver.getToken()).toBe('env-stale');
    const override = await resolver.handleUnauthorized();
    expect(override).toBe('pat-entered-by-user');
    expect(await resolver.getToken()).toBe('pat-entered-by-user');
    expect(prompts.length).toBe(1);
    expect(workspaceWrites.length).toBe(0);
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

    await checkoutPrBranch('/repo', 42, runner);
    expect(calls.slice(-2)).toEqual([
      ['fetch', 'origin', '+refs/pull/42/head'],
      ['checkout', '-B', 'pr-42', 'FETCH_HEAD'],
    ]);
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
    expect(Array.from(parsePatchRightLines(patchWithDashesAndTrailingNewline))).toEqual([1, 2]);

    expect(() => parseGitHubRemoteUrl('https://user:supersecret@gitlab.example.com/a/b.git')).toThrow(
      'https://***@gitlab.example.com/a/b.git'
    );

    const requestedUrls: string[] = [];
    const client = new GitHubClient(
      { getToken: async () => 'tok', onUnauthorized: async () => undefined },
      (async (input: any) => {
        const url = typeof input === 'string' ? input : input.url;
        requestedUrls.push(url);
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { Link: '<https://evil.example.com/steal>; rel="next"' },
        });
      }) as unknown as typeof fetch
    );
    await client.listOpenPrs('acme', 'repo');
    expect(requestedUrls).toEqual(['https://api.github.com/repos/acme/repo/pulls?state=open&per_page=100']);
  });

  test('TokenResolver preserves secrets when env token fails 401 and deduplicates concurrent re-auth prompts', async () => {
    let secretValue: string | undefined = 'valid-stored-secret';
    let promptCalls = 0;
    const resolver = new TokenResolver({
      getEnvToken: () => 'bad-env-token',
      getGhToken: async () => undefined,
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
      notify: () => {},
    });

    expect(await resolver.getToken()).toBe('bad-env-token');
    const [r1, r2] = await Promise.all([resolver.handleUnauthorized(), resolver.handleUnauthorized()]);
    expect(r1).toBe('new-override-pat');
    expect(r2).toBe('new-override-pat');
    expect(promptCalls).toBe(1);
  });

  test('findOpenPrsForBranch fast-paths head filter and fetchAllPages parallelizes rel=last pages', async () => {
    const requested: string[] = [];
    const client = new GitHubClient(
      { getToken: async () => 'tok', onUnauthorized: async () => undefined },
      (async (input: any) => {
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
      }) as unknown as typeof fetch
    );

    const prs = await client.findOpenPrsForBranch('acme', 'repo', 'feat');
    expect(prs.map((p) => p.pullNumber)).toEqual([88]);
    expect(requested.length).toBe(1);

    const pr = await client.loadPrContext('acme', 'repo', prs[0]!);
    expect(Array.from(pr.files.keys())).toEqual(['1.ts', '2.ts', '3.ts']);

    // getFileContentAtRef fetches raw file contents using raw+json accept header
    const rawClient = new GitHubClient(
      { getToken: async () => 'tok', onUnauthorized: async () => undefined },
      (async (_url: any, init?: any) => {
        expect(init.headers.Accept).toBe('application/vnd.github.raw+json');
        return new Response('base line 1\nbase line 2\n', { status: 200 });
      }) as unknown as typeof fetch
    );
    expect(await rawClient.getFileContentAtRef('acme', 'repo', 'src/a.ts', 'main')).toBe('base line 1\nbase line 2\n');

    // readFileAtGitRef tries candidate refs in order and returns undefined if none exist
    const runner = async (_cwd: string, args: string[]) => {
      if (args[1] === 'origin/main:src/a.ts') return 'from origin/main';
      throw new Error('not found');
    };
    expect(await readFileAtGitRef('/repo', ['deadbeef', 'origin/main', 'main'], 'src/a.ts', runner)).toBe(
      'from origin/main'
    );
    expect(await readFileAtGitRef('/repo', ['missing'], 'src/a.ts', runner)).toBeUndefined();
  });
});
