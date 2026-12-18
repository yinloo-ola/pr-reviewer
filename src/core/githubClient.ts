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
  base?: { ref?: string };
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

function parseNextLink(linkHeader: string | null): string | undefined {
  if (!linkHeader) return undefined;
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/);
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

function mapPrSummary(raw: GitHubPullDto): PrSummary {
  return {
    pullNumber: raw.number,
    title: raw.title ?? `PR #${raw.number}`,
    headRef: raw.head?.ref ?? '',
    headSha: raw.head?.sha ?? '',
    baseRef: raw.base?.ref ?? '',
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
    const all: T[] = [];
    let nextUrl: string | undefined = initialUrl;

    while (nextUrl) {
      const res = await this.request(nextUrl);
      const page = (await res.json()) as T[];
      all.push(...page);
      nextUrl = parseNextLink(res.headers.get('link'));
    }
    return all;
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
