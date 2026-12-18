import { classifyPrFile } from './diff';
import type { PendingComment, PrContext, PrFileDiff, PrSummary, ReviewEvent } from './types';

const GITHUB_API_ORIGIN = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 15_000;

interface GitHubPullDto {
  number: number;
  title?: string;
  head?: {
    ref?: string;
    sha?: string;
    repo?: { owner?: { login?: string } } | null;
    user?: { login?: string } | null;
  };
  base?: { ref?: string; sha?: string };
}

interface GitHubPullFileDto {
  filename: string;
  status: string;
  patch?: string;
  additions?: number;
  deletions?: number;
  changes?: number;
}

/** Returns pending comments whose file or 1-based line is outside the PR's commentable diff hunks. */
export function validateCommentsAgainstPr(pr: PrContext, comments: PendingComment[]): PendingComment[] {
  return comments.filter((c) => !pr.files.get(c.filePath)?.commentableLines.has(c.line));
}

export interface TokenProvider {
  getToken(): Promise<string | undefined>;
  onUnauthorized(): Promise<string | undefined>;
}

export class GitHubApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
    message?: string
  ) {
    super(message ?? `GitHub API error (${status}): ${body}`);
    this.name = 'GitHubApiError';
  }
}

export interface PrMatchResult {
  matched?: PrSummary;
  candidates: PrSummary[];
}

function selectMatch(candidates: PrSummary[]): PrMatchResult | undefined {
  if (candidates.length === 1) return { matched: candidates[0], candidates };
  if (candidates.length > 1) return { candidates };
  return undefined;
}

/**
 * Matches open PRs by precedence:
 * 1. Exact `headSha` match
 * 2. Same-owner `headRef` match
 * 3. Fork `headRef` matches (single auto-selected, multiple returned as candidates for QuickPick)
 */
export function matchOpenPr(
  prs: PrSummary[],
  local: { owner: string; branch: string; headSha: string }
): PrMatchResult {
  return (
    selectMatch(prs.filter((p) => p.headSha === local.headSha)) ??
    selectMatch(prs.filter((p) => p.headRef === local.branch && p.headOwner === local.owner)) ??
    selectMatch(prs.filter((p) => p.headRef === local.branch)) ?? { candidates: [] }
  );
}

function parseLinkRel(linkHeader: string | null, rel: string): string | undefined {
  if (!linkHeader) return undefined;
  const regex = new RegExp(`<([^>]+)>;\\s*rel="${rel}"`);
  for (const part of linkHeader.split(',')) {
    const match = part.match(regex);
    if (!match?.[1]) continue;
    try {
      const parsed = new URL(match[1]);
      if (parsed.origin === GITHUB_API_ORIGIN) return parsed.toString();
    } catch {
      continue;
    }
  }
  return undefined;
}

function buildRemainingPageUrls(nextUrl: string, lastUrl: string): string[] | undefined {
  try {
    const nextParsed = new URL(nextUrl);
    const lastParsed = new URL(lastUrl);
    if (nextParsed.origin !== GITHUB_API_ORIGIN || lastParsed.origin !== GITHUB_API_ORIGIN) return undefined;
    const startPage = Number.parseInt(nextParsed.searchParams.get('page') ?? '', 10);
    const endPage = Number.parseInt(lastParsed.searchParams.get('page') ?? '', 10);
    if (!Number.isInteger(startPage) || !Number.isInteger(endPage) || endPage < startPage || endPage - startPage > 50) {
      return undefined;
    }
    const urls: string[] = [];
    for (let p = startPage; p <= endPage; p++) {
      const u = new URL(nextParsed.toString());
      u.searchParams.set('page', String(p));
      urls.push(u.toString());
    }
    return urls;
  } catch {
    return undefined;
  }
}

function mapPrSummary(raw: GitHubPullDto): PrSummary {
  return {
    pullNumber: raw.number,
    title: raw.title ?? `PR #${raw.number}`,
    headRef: raw.head?.ref ?? '',
    headSha: raw.head?.sha ?? '',
    baseRef: raw.base?.ref ?? '',
    baseSha: raw.base?.sha,
    headOwner: raw.head?.repo?.owner?.login ?? raw.head?.user?.login,
  };
}

/** GitHub REST client using `fetch`, validated pagination, request timeouts, and safe `401` single retry. */
export class GitHubClient {
  constructor(
    private readonly tokens: TokenProvider,
    private readonly fetchFn: typeof fetch = globalThis.fetch
  ) {}

  private async request(url: string, init: RequestInit = {}, canRetryUnauthorized = true): Promise<Response> {
    const token = await this.tokens.getToken();
    if (!token) {
      throw new Error('GitHub authentication token is required.');
    }

    const signal = init.signal ?? (typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined);
    const res = await this.fetchFn(url, {
      ...init,
      signal,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'fork-pr-reviewer',
        ...(init.headers ?? {}),
      },
    });

    if (res.status === 401 && canRetryUnauthorized) {
      const refreshed = await this.tokens.onUnauthorized();
      if (refreshed) {
        return this.request(url, init, false);
      }
    }

    if (!res.ok) {
      const errBody = await res.text();
      throw new GitHubApiError(res.status, errBody);
    }

    return res;
  }

  private async fetchAllPages<T>(initialUrl: string): Promise<T[]> {
    const firstRes = await this.request(initialUrl);
    const firstPage = (await firstRes.json()) as T[];
    const linkHeader = firstRes.headers.get('link');
    const nextUrl = parseLinkRel(linkHeader, 'next');
    if (!nextUrl) return firstPage;

    const lastUrl = parseLinkRel(linkHeader, 'last');
    const parallelUrls = lastUrl ? buildRemainingPageUrls(nextUrl, lastUrl) : undefined;
    if (parallelUrls && parallelUrls.length > 0) {
      const all: T[] = [...firstPage];
      for (let i = 0; i < parallelUrls.length; i += 4) {
        const batch = parallelUrls.slice(i, i + 4);
        const pages = await Promise.all(
          batch.map(async (u) => (await (await this.request(u)).json()) as T[])
        );
        for (const p of pages) all.push(...p);
      }
      return all;
    }

    const all: T[] = [...firstPage];
    let cursor: string | undefined = nextUrl;
    while (cursor) {
      const res = await this.request(cursor);
      all.push(...((await res.json()) as T[]));
      cursor = parseLinkRel(res.headers.get('link'), 'next');
    }
    return all;
  }

  /** Fast-path lookups matching `owner:branch` before falling back to full open-PR pagination (for fork PRs). */
  async findOpenPrsForBranch(owner: string, repo: string, branch: string): Promise<PrSummary[]> {
    const headFilter = encodeURIComponent(`${owner}:${branch}`);
    const res = await this.request(
      `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/pulls?state=open&head=${headFilter}&per_page=20`
    );
    const direct = ((await res.json()) as GitHubPullDto[]).map(mapPrSummary);
    if (direct.length > 0) return direct;
    return this.listOpenPrs(owner, repo);
  }

  async listOpenPrs(owner: string, repo: string): Promise<PrSummary[]> {
    const raw = await this.fetchAllPages<GitHubPullDto>(
      `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/pulls?state=open&per_page=100`
    );
    return raw.map(mapPrSummary);
  }

  async loadPrContext(owner: string, repo: string, pullNumberOrSummary: number | PrSummary): Promise<PrContext> {
    let summary: PrSummary;
    if (typeof pullNumberOrSummary === 'number') {
      const prRes = await this.request(`${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/pulls/${pullNumberOrSummary}`);
      summary = mapPrSummary((await prRes.json()) as GitHubPullDto);
    } else {
      summary = pullNumberOrSummary;
    }

    const rawFiles = await this.fetchAllPages<GitHubPullFileDto>(
      `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/pulls/${summary.pullNumber}/files?per_page=100`
    );
    const files = new Map<string, PrFileDiff>();
    for (const file of rawFiles) {
      const classified = classifyPrFile(file);
      files.set(classified.filePath, classified);
    }

    return { ...summary, owner, repo, files };
  }

  async getFileContentAtRef(owner: string, repo: string, filePath: string, ref: string): Promise<string> {
    const encodedPath = filePath
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
    const res = await this.request(
      `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
      { headers: { Accept: 'application/vnd.github.raw+json' } }
    );
    return res.text();
  }

  async submitReview(
    pr: PrContext,
    event: ReviewEvent,
    body: string,
    comments: PendingComment[]
  ): Promise<void> {
    await this.request(`${GITHUB_API_ORIGIN}/repos/${pr.owner}/${pr.repo}/pulls/${pr.pullNumber}/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        commit_id: pr.headSha,
        event,
        body,
        comments: comments.map((c) => ({
          path: c.filePath,
          line: c.line,
          side: 'RIGHT',
          body: c.body,
        })),
      }),
    });
  }
}
