import { afterEach, beforeEach } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import {
  createForkVscodeMock,
  loadBundledExtension as loadExtension,
  type MockOptions,
  type MockState,
} from './vscodeMock';

export const PR_FILE = 'packages/app/src/index.ts';

export const PR_PATCH = [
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

export const PUSH_REWRITING_LINE_5 = {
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

export interface MockGitHubOpts {
  posted?: any[];
  offline?: boolean;
  noOpenPrs?: boolean;
  listGate?: Promise<void>;
  requested?: string[];
  head?: { sha: string };
  /** The PR's description. */
  baseRef?: string;
  body?: string;
  compare?: unknown;
  compareErrorStatus?: number;
  compareGate?: Promise<void>;
  reviewErrorStatus?: number;
  openPrs?: any[];
  graphql?: any[];
  graphqlError?: string;
  prCommentsData?: unknown;
  prCommentsError?: string;
  postedComments?: any[];
  prFiles?: Array<{ filename: string; status: string; patch?: string; sha?: string; previous_filename?: string }>;
  viewedFilesData?: unknown | ((headSha: string) => unknown);
  viewedFilesError?: string;
  viewedFilesGate?: Promise<void>;
  /** Mutated dynamically in tests that switch PR files mid-test. */
  getPrFiles?: () => Array<{ filename: string; status: string; patch?: string; sha?: string; previous_filename?: string }>;
}

export const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
export const pr42 = (store: Map<string, any>) => store.get('prReview.state.v1')?.['acme/widget#42'];
export const gitIn = (repoRoot: string) => (args: string[]) =>
  execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();

export const viewedPaths = (mutation: any): string[] =>
  Object.entries(mutation.variables)
    .filter(([name]) => name !== 'id')
    .map(([, filePath]) => filePath as string);

export async function filesIn(tree: any, node: any): Promise<any[]> {
  const children = await tree.getChildren(node);
  const nested = await Promise.all(children.map((child: any) => (child.summary ? [child] : filesIn(tree, child))));
  return nested.flat();
}

export const findCommentMarks = (state: MockState, editor: any) =>
  [...state.decorationsByEditor.get(editor)!.values()].find((ranges: any[]) => ranges[0]?.renderOptions);

export const gitSpawns: string[][] = [];
export const countingChildProcess = (() => {
  const real = createRequire(import.meta.url)('node:child_process');
  const realPromisified = real.execFile[promisify.custom];
  const execFile = (...args: any[]) => real.execFile(...args);
  (execFile as any)[promisify.custom] = (file: string, args: string[], ...rest: any[]) => {
    if (file === 'git') gitSpawns.push(args);
    return realPromisified(file, args, ...rest);
  };
  return { ...real, execFile };
})();

export function createTempRepo(): { repoRoot: string; subWorkspace: string; headSha: string } {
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

export function mockGitHubWithPr42(headSha: string, opts: MockGitHubOpts = {}) {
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
      base: { ref: opts.baseRef ?? 'main' },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
    };
    if (url.endsWith('/graphql') && method === 'POST') {
      const payload = JSON.parse(init.body);
      const isViewedMutation = typeof payload.query === 'string' && /markFileAsViewed|unmarkFileAsViewed/.test(payload.query);
      if (isViewedMutation) {
        opts.graphql?.push(payload);
        const reply = opts.graphqlError ? { errors: [{ message: opts.graphqlError }] } : { data: {} };
        return new Response(JSON.stringify(reply), { status: 200 });
      }
      const isViewedQuery = typeof payload.query === 'string' && /viewerViewedState/.test(payload.query);
      if (isViewedQuery) {
        await opts.viewedFilesGate;
        if (opts.viewedFilesError) {
          return new Response(JSON.stringify({ errors: [{ message: opts.viewedFilesError }] }), { status: 200 });
        }
        const currentHead = opts.head?.sha ?? headSha;
        const raw = typeof opts.viewedFilesData === 'function' ? opts.viewedFilesData(currentHead) : opts.viewedFilesData;
        return new Response(JSON.stringify({ data: raw ?? {} }), { status: 200 });
      }
      const reply = opts.prCommentsError
        ? { errors: [{ message: opts.prCommentsError }] }
        : { data: opts.prCommentsData ?? {} };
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
      const files =
        opts.getPrFiles?.() ?? opts.prFiles ?? [{ filename: PR_FILE, status: 'modified', patch: PR_PATCH }];
      return new Response(JSON.stringify(files), {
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

export function setupE2eHooks() {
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

  const createTrackedTempRepo = () => {
    const repo = createTempRepo();
    tempDirs.push(repo.repoRoot);
    return repo;
  };

  const trackTempDir = (dir: string) => {
    tempDirs.push(dir);
    return dir;
  };

  async function openPrFile(
    subWorkspace: string,
    headSha: string,
    opts: MockGitHubOpts & Pick<MockOptions, 'initialWorkspaceState' | 'withComments' | 'withDiffView'> = {}
  ) {
    mockGitHubWithPr42(headSha, opts);
    const mock = createForkVscodeMock(subWorkspace, {
      initialWorkspaceState: opts.initialWorkspaceState,
      withComments: opts.withComments,
      withDiffView: opts.withDiffView,
    });
    loadExtension(mock.vscodeMock, countingChildProcess).activate(mock.context);
    const doc = await mock.vscodeMock.workspace.openTextDocument(path.join(subWorkspace, 'src', 'index.ts'));
    const editor = await mock.vscodeMock.window.showTextDocument(doc);
    return { ...mock, editor };
  }

  return { createTrackedTempRepo, trackTempDir, openPrFile };
}
