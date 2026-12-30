import { classifyPrFile, toPosixPath, type GitHubPullFileDto } from './diff';
import type { HeadChangeFile } from './reviewCarryOver';
import type {
  PendingComment,
  PrCommentEntry,
  PrCommentsSnapshot,
  PrContext,
  PrFileDiff,
  PrGeneralComment,
  PrReviewThread,
  PrSummary,
  ReviewEvent,
  ViewedFilesSnapshot,
} from './types';

const GITHUB_API_ORIGIN = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 15_000;
const GITHUB_COMPARE_MAX_LISTED_FILES = 300;
export const GITHUB_PR_MAX_LISTED_FILES = 3000;
// One request per batch instead of per file, kept small enough for GraphQL limits.
const FILES_PER_VIEWED_MUTATION = 50;
const VIEWED_FILES_PER_PAGE = 100;
const VIEWED_FILES_MAX_PAGES = GITHUB_PR_MAX_LISTED_FILES / VIEWED_FILES_PER_PAGE;
const PAGES_FETCHED_IN_PARALLEL = 4;
const PRS_PER_PAGE = 100;
// Looking for a fork PR pages through every open PR: past 1,000 it costs too much of the rate limit per branch.
const FORK_SCAN_MAX_PAGES = 10;
const COMMENTS_PER_PAGE = 100;
const COMMENTS_EXTRA_MAX_PAGES = 5;
const MAX_PARALLEL_PAGE_SPAN = 50;
const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
const DEFAULT_RATE_LIMIT_WAIT_MS = MS_PER_MINUTE;

const DEFAULT_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'fork-pr-reviewer',
};

interface GitHubPullDto {
  number: number;
  node_id?: string;
  title?: string;
  body?: string | null;
  head?: {
    ref?: string;
    sha?: string;
    repo?: { owner?: { login?: string } } | null;
    user?: { login?: string } | null;
  };
  base?: { ref?: string; sha?: string };
  state?: string;
}

interface GitHubCompareDto {
  status?: string;
  files?: GitHubPullFileDto[];
  merge_base_commit?: { sha?: string };
}

interface GraphQlRequest {
  query: string;
  variables: Record<string, unknown>;
}

interface GraphQlPageInfo {
  hasNextPage?: boolean;
  endCursor?: string | null;
}

interface GraphQlConnection<TNode> {
  pageInfo?: GraphQlPageInfo;
  nodes?: Array<TNode | null>;
}

interface GraphQlCommentNode {
  id?: string;
  body?: string | null;
  url?: string | null;
  createdAt?: string | null;
  author?: { login?: string | null } | null;
}

interface GraphQlReviewThreadNode {
  id?: string;
  isResolved?: boolean;
  isOutdated?: boolean;
  path?: string | null;
  line?: number | null;
  originalLine?: number | null;
  diffSide?: 'LEFT' | 'RIGHT' | null;
  subjectType?: 'LINE' | 'FILE' | null;
  comments?: { nodes?: Array<GraphQlCommentNode | null> };
}

interface GraphQlReviewNode {
  id?: string;
  state?: string | null;
  body?: string | null;
  url?: string | null;
  submittedAt?: string | null;
  author?: { login?: string | null } | null;
}

interface GraphQlPullCommentsData {
  viewer?: { login?: string | null } | null;
  repository?: {
    pullRequest?: {
      reviewThreads?: GraphQlConnection<GraphQlReviewThreadNode>;
      comments?: GraphQlConnection<GraphQlCommentNode>;
      reviews?: GraphQlConnection<GraphQlReviewNode>;
    } | null;
  } | null;
}

interface GraphQlPullFileNode {
  path?: string | null;
  viewerViewedState?: string | null;
}

interface GraphQlPullViewedFilesData {
  repository?: {
    pullRequest?: {
      headRefOid?: string | null;
      files?: GraphQlConnection<GraphQlPullFileNode> | null;
    } | null;
  } | null;
}

const PR_VIEWED_FILES_QUERY = `
query($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefOid
      files(first: ${VIEWED_FILES_PER_PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { path viewerViewedState }
      }
    }
  }
}`.trim();

const PR_COMMENTS_INITIAL_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: ${COMMENTS_PER_PAGE}) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line originalLine diffSide subjectType
          comments(first: ${COMMENTS_PER_PAGE}) {
            nodes { id body url createdAt author { login } }
          }
        }
      }
      comments(first: ${COMMENTS_PER_PAGE}) {
        pageInfo { hasNextPage endCursor }
        nodes { id body url createdAt author { login } }
      }
      reviews(first: ${COMMENTS_PER_PAGE}) {
        pageInfo { hasNextPage endCursor }
        nodes { id state body url submittedAt author { login } }
      }
    }
  }
}`.trim();

const PR_REVIEW_THREADS_PAGE_QUERY = `
query($owner: String!, $repo: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: ${COMMENTS_PER_PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line originalLine diffSide subjectType
          comments(first: ${COMMENTS_PER_PAGE}) {
            nodes { id body url createdAt author { login } }
          }
        }
      }
    }
  }
}`.trim();

const PR_ISSUE_COMMENTS_PAGE_QUERY = `
query($owner: String!, $repo: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      comments(first: ${COMMENTS_PER_PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id body url createdAt author { login } }
      }
    }
  }
}`.trim();

const PR_REVIEWS_PAGE_QUERY = `
query($owner: String!, $repo: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviews(first: ${COMMENTS_PER_PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id state body url submittedAt author { login } }
      }
    }
  }
}`.trim();

interface TokenProvider {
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

interface PrMatchResult {
  matched?: PrSummary;
  candidates: PrSummary[];
}

export function findCommentsOutsideDiff(pr: PrContext, comments: readonly PendingComment[]): PendingComment[] {
  return comments.filter((comment) => comment.lineChanged || !isCommentableLine(pr, comment));
}

/** Drawn in an editor: on the PR file, or for a LEFT-side thread on the base side of its diff. */
export function isInlineThread(thread: PrReviewThread): boolean {
  return !thread.isOutdated && thread.subjectType !== 'FILE' && thread.line !== undefined;
}

function isCommentableLine(pr: PrContext, comment: PendingComment): boolean {
  return pr.files.get(comment.filePath)?.commentableLines.has(comment.line) ?? false;
}

export function matchOpenPr(
  prs: PrSummary[],
  local: { owner: string; branch: string; headSha: string }
): PrMatchResult {
  const atLocalCommit = prs.filter((pr) => pr.headSha === local.headSha);
  const fromLocalBranch = prs.filter((pr) => pr.headRef === local.branch);
  const fromOwnBranch = fromLocalBranch.filter((pr) => pr.headOwner === local.owner);
  // A reviewer on main is not reviewing a fork's main PR.
  const fromForkBranchNotTargetingIt = fromLocalBranch.filter((pr) => pr.baseRef !== local.branch);
  return (
    toMatchResult(atLocalCommit) ??
    toMatchResult(fromOwnBranch) ??
    toMatchResult(fromForkBranchNotTargetingIt) ?? { candidates: [] }
  );
}

function toMatchResult(candidates: PrSummary[]): PrMatchResult | undefined {
  if (candidates.length === 1) return { matched: candidates[0], candidates };
  if (candidates.length > 1) return { candidates };
  return undefined;
}

function retryAfterSeconds(response: Response): number {
  return Number(response.headers.get('retry-after'));
}

function isQuotaExhausted(response: Response): boolean {
  return response.headers.get('x-ratelimit-remaining') === '0';
}

function isRateLimited(response: Response, body: string): boolean {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  return Boolean(retryAfterSeconds(response)) || isQuotaExhausted(response) || /rate limit/i.test(body);
}

// Order follows GitHub's guidance: retry-after, then the primary-limit reset time, else a minute.
function rateLimitWaitMs(response: Response, body: string): number | undefined {
  if (!isRateLimited(response, body)) return undefined;
  const retryAfter = retryAfterSeconds(response);
  if (retryAfter) return retryAfter * MS_PER_SECOND;
  const quotaResetEpochSeconds = Number(response.headers.get('x-ratelimit-reset'));
  if (isQuotaExhausted(response) && quotaResetEpochSeconds) {
    return Math.max(0, quotaResetEpochSeconds * MS_PER_SECOND - Date.now());
  }
  return DEFAULT_RATE_LIMIT_WAIT_MS;
}

async function toApiError(response: Response): Promise<GitHubApiError> {
  const body = await response.text();
  const waitMs = rateLimitWaitMs(response, body);
  if (waitMs === undefined) return new GitHubApiError(response.status, body);
  const waitMinutes = Math.max(1, Math.ceil(waitMs / MS_PER_MINUTE));
  return new GitHubApiError(response.status, body, `GitHub rate limit reached; try again in ${waitMinutes} min.`);
}

function defaultTimeoutSignal(): AbortSignal | undefined {
  if (typeof AbortSignal.timeout !== 'function') return undefined;
  return AbortSignal.timeout(REQUEST_TIMEOUT_MS);
}

function buildHeaders(token: string, extraHeaders: RequestInit['headers']) {
  return { Authorization: `Bearer ${token}`, ...DEFAULT_HEADERS, ...(extraHeaders ?? {}) };
}

function parseGitHubApiUrl(text: string): URL | undefined {
  try {
    const url = new URL(text);
    return url.origin === GITHUB_API_ORIGIN ? url : undefined;
  } catch {
    return undefined;
  }
}

function findLinkUrl(linkHeader: string | null, rel: string): string | undefined {
  if (!linkHeader) return undefined;
  const linkPattern = new RegExp(`<([^>]+)>;\\s*rel="${rel}"`);
  for (const link of linkHeader.split(',')) {
    const linkTarget = link.match(linkPattern)?.[1];
    const githubUrl = linkTarget ? parseGitHubApiUrl(linkTarget) : undefined;
    if (githubUrl) return githubUrl.toString();
  }
  return undefined;
}

function pageNumber(url: URL): number {
  return Number.parseInt(url.searchParams.get('page') ?? '', 10);
}

function isParallelizablePageSpan(firstPage: number, lastPage: number): boolean {
  if (!Number.isInteger(firstPage) || !Number.isInteger(lastPage)) return false;
  return lastPage >= firstPage && lastPage - firstPage <= MAX_PARALLEL_PAGE_SPAN;
}

function withPage(url: URL, page: number): string {
  const pageUrl = new URL(url.toString());
  pageUrl.searchParams.set('page', String(page));
  return pageUrl.toString();
}

function buildRemainingPageUrls(nextUrl: string, lastUrl: string): string[] | undefined {
  const next = parseGitHubApiUrl(nextUrl);
  const last = parseGitHubApiUrl(lastUrl);
  if (!next || !last) return undefined;
  const firstPage = pageNumber(next);
  const lastPage = pageNumber(last);
  if (!isParallelizablePageSpan(firstPage, lastPage)) return undefined;
  const urls: string[] = [];
  for (let page = firstPage; page <= lastPage; page++) urls.push(withPage(next, page));
  return urls;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
}

function repoUrl(owner: string, repo: string): string {
  return `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}`;
}

function compareUrl(owner: string, repo: string, base: string, head: string): string {
  return `${repoUrl(owner, repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
}

function pullUrl(pr: PrContext): string {
  return `${repoUrl(pr.owner, pr.repo)}/pulls/${pr.pullNumber}`;
}

function encodeFilePath(filePath: string): string {
  return filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function mapPrSummary(pull: GitHubPullDto): PrSummary {
  return {
    pullNumber: pull.number,
    title: pull.title ?? `PR #${pull.number}`,
    headRef: pull.head?.ref ?? '',
    headSha: pull.head?.sha ?? '',
    baseRef: pull.base?.ref ?? '',
    baseSha: pull.base?.sha,
    headOwner: pull.head?.repo?.owner?.login ?? pull.head?.user?.login,
    ...(pull.node_id ? { nodeId: pull.node_id } : {}),
  };
}

function classifyFiles(fileDtos: GitHubPullFileDto[], skipWrappers: readonly string[]): Map<string, PrFileDiff> {
  const files = new Map<string, PrFileDiff>();
  for (const fileDto of fileDtos) {
    const classified = classifyPrFile(fileDto, skipWrappers);
    files.set(classified.filePath, classified);
  }
  return files;
}

function toHeadChangeFile(file: GitHubPullFileDto): HeadChangeFile {
  return {
    filePath: file.filename,
    ...(file.previous_filename ? { previousPath: file.previous_filename } : {}),
    status: file.status,
    ...(file.patch !== undefined ? { patch: file.patch } : {}),
    ...(file.changes !== undefined ? { changes: file.changes } : {}),
  };
}

function buildViewedMutation(
  mutationName: string,
  pullRequestId: string,
  filePaths: string[]
): GraphQlRequest {
  const params = filePaths.map((_, i) => `$p${i}: String!`).join(', ');
  const fields = filePaths
    .map((_, i) => `f${i}: ${mutationName}(input: { pullRequestId: $id, path: $p${i} }) { clientMutationId }`)
    .join(' ');
  const pathVariables = Object.fromEntries(filePaths.map((filePath, i) => [`p${i}`, filePath]));
  return {
    query: `mutation($id: ID!, ${params}) { ${fields} }`,
    variables: { id: pullRequestId, ...pathVariables },
  };
}

function toReviewCommentDto(comment: PendingComment) {
  return { path: comment.filePath, line: comment.line, side: 'RIGHT', body: comment.body };
}

function presentNodes<TNode>(connection?: GraphQlConnection<TNode>): TNode[] {
  return (connection?.nodes ?? []).filter((node): node is TNode => node !== null && node !== undefined);
}

export function stripHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

function toCommentEntry(node: GraphQlCommentNode, viewerLogin: string | undefined): PrCommentEntry | undefined {
  if (!node.id) return undefined;
  const author = node.author?.login ?? 'ghost';
  return {
    id: node.id,
    author,
    body: stripHtmlComments(node.body ?? '').trim(),
    url: node.url ?? '',
    createdAt: node.createdAt ?? '',
    isMine: Boolean(viewerLogin && author === viewerLogin),
  };
}

function toReviewThread(node: GraphQlReviewThreadNode, viewerLogin: string | undefined): PrReviewThread | undefined {
  if (!node.id || !node.path || node.isResolved) return undefined;
  const comments = (node.comments?.nodes ?? [])
    .filter((comment): comment is GraphQlCommentNode => Boolean(comment))
    .map((comment) => toCommentEntry(comment, viewerLogin))
    .filter((comment): comment is PrCommentEntry => Boolean(comment));
  if (comments.length === 0) return undefined;
  return {
    id: node.id,
    filePath: toPosixPath(node.path),
    ...(typeof node.line === 'number' ? { line: node.line } : {}),
    ...(typeof node.originalLine === 'number' ? { originalLine: node.originalLine } : {}),
    ...(node.diffSide ? { diffSide: node.diffSide } : {}),
    ...(node.subjectType ? { subjectType: node.subjectType } : {}),
    isResolved: Boolean(node.isResolved),
    isOutdated: Boolean(node.isOutdated),
    comments,
  };
}

function toGeneralIssueComment(node: GraphQlCommentNode, viewerLogin: string | undefined): PrGeneralComment | undefined {
  const entry = toCommentEntry(node, viewerLogin);
  return entry ? { ...entry, kind: 'comment' } : undefined;
}

function toGeneralReview(node: GraphQlReviewNode, viewerLogin: string | undefined): PrGeneralComment | undefined {
  if (!node.id || node.state === 'PENDING') return undefined;
  const body = stripHtmlComments(node.body ?? '').trim();
  const isVerdict = node.state === 'APPROVED' || node.state === 'CHANGES_REQUESTED';
  if (!body && !isVerdict) return undefined;
  const author = node.author?.login ?? 'ghost';
  return {
    id: node.id,
    kind: 'review',
    ...(node.state ? { state: node.state } : {}),
    author,
    body,
    url: node.url ?? '',
    createdAt: node.submittedAt ?? '',
    isMine: Boolean(viewerLogin && author === viewerLogin),
  };
}

export class GitHubClient {
  constructor(
    private readonly tokens: TokenProvider,
    private readonly fetchFn: typeof fetch = globalThis.fetch,
    private readonly skipWrappers: () => readonly string[] = () => []
  ) {}

  private async request(url: string, init: RequestInit = {}, canRetryUnauthorized = true): Promise<Response> {
    const token = await this.tokens.getToken();
    if (!token) {
      throw new Error('GitHub authentication token is required.');
    }
    const response = await this.fetchFn(url, {
      ...init,
      signal: init.signal ?? defaultTimeoutSignal(),
      headers: buildHeaders(token, init.headers),
    });
    if (response.status === 401 && canRetryUnauthorized && (await this.tokens.onUnauthorized())) {
      return this.request(url, init, false);
    }
    if (!response.ok) throw await toApiError(response);
    return response;
  }

  private postJson(url: string, payload: unknown): Promise<Response> {
    return this.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  private async fetchJson<T>(url: string): Promise<T> {
    const response = await this.request(url);
    return (await response.json()) as T;
  }

  private async requestUnlessNotFound(url: string): Promise<Response | undefined> {
    try {
      return await this.request(url);
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return undefined;
      throw error;
    }
  }

  // With maxPages: undefined, and nothing past page 1 fetched, when the listing is longer.
  private fetchAllPages<T>(initialUrl: string): Promise<T[]>;
  private fetchAllPages<T>(initialUrl: string, maxPages: number): Promise<T[] | undefined>;
  private async fetchAllPages<T>(initialUrl: string, maxPages = Infinity): Promise<T[] | undefined> {
    const firstResponse = await this.request(initialUrl);
    const firstPage = (await firstResponse.json()) as T[];
    const linkHeader = firstResponse.headers.get('link');
    const nextUrl = findLinkUrl(linkHeader, 'next');
    if (!nextUrl) return firstPage;
    const lastUrl = findLinkUrl(linkHeader, 'last');
    if (lastUrl && pageNumber(new URL(lastUrl)) > maxPages) return undefined;
    const remainingUrls = lastUrl ? buildRemainingPageUrls(nextUrl, lastUrl) : undefined;
    if (remainingUrls && remainingUrls.length > 0) {
      return [...firstPage, ...(await this.fetchPagesInParallel<T>(remainingUrls))];
    }
    const laterPages = await this.fetchPagesFollowingLinks<T>(nextUrl, maxPages - 1);
    return laterPages && [...firstPage, ...laterPages];
  }

  private async fetchPagesInParallel<T>(urls: string[]): Promise<T[]> {
    const items: T[] = [];
    for (const batch of chunk(urls, PAGES_FETCHED_IN_PARALLEL)) {
      const pages = await Promise.all(batch.map((url) => this.fetchJson<T[]>(url)));
      for (const page of pages) items.push(...page);
    }
    return items;
  }

  private async fetchPagesFollowingLinks<T>(firstUrl: string, maxPages: number): Promise<T[] | undefined> {
    const items: T[] = [];
    let pageUrl: string | undefined = firstUrl;
    for (let fetched = 0; pageUrl; fetched++) {
      if (fetched === maxPages) return undefined;
      const response = await this.request(pageUrl);
      items.push(...((await response.json()) as T[]));
      pageUrl = findLinkUrl(response.headers.get('link'), 'next');
    }
    return items;
  }

  async findOpenPrsForBranch(owner: string, repo: string, branch: string): Promise<PrSummary[]> {
    const sameOwnerPrs = await this.listOpenPrsFromOwnerBranch(owner, repo, branch);
    if (sameOwnerPrs.length > 0) return sameOwnerPrs;
    // The full scan only finds fork PRs; on the default branch it would page every open PR for nothing.
    if (await this.isDefaultBranch(owner, repo, branch)) return [];
    const pulls = await this.fetchAllPages<GitHubPullDto>(
      `${repoUrl(owner, repo)}/pulls?state=open&per_page=${PRS_PER_PAGE}`,
      FORK_SCAN_MAX_PAGES
    );
    if (!pulls) {
      const limit = (FORK_SCAN_MAX_PAGES * PRS_PER_PAGE).toLocaleString('en-US');
      throw new Error(`${owner}/${repo} has over ${limit} open PRs to search for a fork PR; pick it with Select PR`);
    }
    return pulls.map(mapPrSummary);
  }

  private async listOpenPrsFromOwnerBranch(owner: string, repo: string, branch: string): Promise<PrSummary[]> {
    const headFilter = encodeURIComponent(`${owner}:${branch}`);
    const pulls = await this.fetchJson<GitHubPullDto[]>(
      `${repoUrl(owner, repo)}/pulls?state=open&head=${headFilter}&per_page=20`
    );
    return pulls.map(mapPrSummary);
  }

  private async isDefaultBranch(owner: string, repo: string, branch: string): Promise<boolean> {
    const { default_branch } = await this.fetchJson<{ default_branch?: string }>(repoUrl(owner, repo));
    return default_branch === branch;
  }

  async listOpenPrs(owner: string, repo: string): Promise<PrSummary[]> {
    const pulls = await this.fetchAllPages<GitHubPullDto>(`${repoUrl(owner, repo)}/pulls?state=open&per_page=${PRS_PER_PAGE}`);
    return pulls.map(mapPrSummary);
  }

  private fetchPull(owner: string, repo: string, pullNumber: number): Promise<GitHubPullDto> {
    return this.fetchJson<GitHubPullDto>(`${repoUrl(owner, repo)}/pulls/${pullNumber}`);
  }

  async getOpenPr(owner: string, repo: string, pullNumber: number): Promise<PrSummary | undefined> {
    const pull = await this.fetchPull(owner, repo, pullNumber);
    return pull.state === 'open' ? mapPrSummary(pull) : undefined;
  }

  private async resolveSummary(
    owner: string,
    repo: string,
    pullNumberOrSummary: number | PrSummary
  ): Promise<PrSummary> {
    if (typeof pullNumberOrSummary !== 'number') return pullNumberOrSummary;
    return mapPrSummary(await this.fetchPull(owner, repo, pullNumberOrSummary));
  }

  async loadPrContext(owner: string, repo: string, pullNumberOrSummary: number | PrSummary): Promise<PrContext> {
    const pullNumber = typeof pullNumberOrSummary === 'number' ? pullNumberOrSummary : pullNumberOrSummary.pullNumber;
    const [summary, fileDtos] = await Promise.all([
      this.resolveSummary(owner, repo, pullNumberOrSummary),
      this.fetchAllPages<GitHubPullFileDto>(`${repoUrl(owner, repo)}/pulls/${pullNumber}/files?per_page=100`),
    ]);
    const files = classifyFiles(fileDtos, this.skipWrappers());
    const isTruncated = fileDtos.length >= GITHUB_PR_MAX_LISTED_FILES;
    return { ...summary, owner, repo, files, ...(isTruncated ? { filesTruncated: true } : {}) };
  }

  /** The head, description and patches as they are now; a loaded PR keeps no patch text. */
  async getPrChanges(
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<{ headSha: string; description: string; patches: Map<string, string> }> {
    const files = await this.fetchAllPages<GitHubPullFileDto>(
      `${repoUrl(owner, repo)}/pulls/${pullNumber}/files?per_page=100`
    );
    // Read after the files, so a push in between shows as a head that moved.
    const pull = await this.fetchPull(owner, repo, pullNumber);
    const patches = new Map(files.flatMap((file) => (file.patch ? [[toPosixPath(file.filename), file.patch]] : [])));
    return { headSha: pull.head?.sha ?? '', description: pull.body ?? '', patches };
  }

  async compareHeads(
    owner: string,
    repo: string,
    fromSha: string,
    toSha: string
  ): Promise<HeadChangeFile[] | undefined> {
    // 404 once fromSha is gone (force-push, rebase) means rewritten history: callers reset marks.
    // Any other failure throws, as GitHub has not answered.
    const response = await this.requestUnlessNotFound(compareUrl(owner, repo, fromSha, toSha));
    if (!response) return undefined;
    const comparison = (await response.json()) as GitHubCompareDto;
    const files = comparison.files ?? [];
    const isFastForward = comparison.status === 'ahead';
    const isFileListComplete = files.length < GITHUB_COMPARE_MAX_LISTED_FILES;
    if (!isFastForward || !isFileListComplete) return undefined;
    return files.map(toHeadChangeFile);
  }

  // The commit GitHub diffs the PR against (merge-base of base and head), not the base branch tip.
  async getMergeBase(owner: string, repo: string, base: string, head: string): Promise<string> {
    const comparison = await this.fetchJson<GitHubCompareDto>(`${compareUrl(owner, repo, base, head)}?per_page=1`);
    const sha = comparison.merge_base_commit?.sha;
    if (!sha) throw new Error('GitHub compare response has no merge_base_commit');
    return sha;
  }

  async getFileContentAtRef(owner: string, repo: string, filePath: string, ref: string): Promise<string> {
    const response = await this.request(
      `${repoUrl(owner, repo)}/contents/${encodeFilePath(filePath)}?ref=${encodeURIComponent(ref)}`,
      { headers: { Accept: 'application/vnd.github.raw+json' } }
    );
    return response.text();
  }

  async setFilesViewed(pr: PrContext, filePaths: readonly string[], viewed: boolean): Promise<void> {
    if (!pr.nodeId || filePaths.length === 0) return;
    const mutationName = viewed ? 'markFileAsViewed' : 'unmarkFileAsViewed';
    for (const batch of chunk(filePaths, FILES_PER_VIEWED_MUTATION)) {
      await this.runGraphQl(buildViewedMutation(mutationName, pr.nodeId, batch));
    }
  }

  async fetchViewedFilePaths(owner: string, repo: string, pullNumber: number): Promise<ViewedFilesSnapshot> {
    const viewedPaths = new Set<string>();
    const dismissedPaths = new Set<string>();
    let headSha: string | undefined;
    let cursor: string | undefined;
    const snapshot = (complete: boolean): ViewedFilesSnapshot => ({
      ...(headSha ? { headSha } : {}),
      viewedPaths,
      dismissedPaths,
      complete,
    });

    for (let page = 0; page < VIEWED_FILES_MAX_PAGES; page++) {
      const data = await this.runGraphQl<GraphQlPullViewedFilesData>({
        query: PR_VIEWED_FILES_QUERY,
        variables: { owner, repo, number: pullNumber, ...(cursor ? { after: cursor } : {}) },
      });
      const prData = data.repository?.pullRequest;
      const filesConnection = prData?.files;
      const pageInfo = filesConnection?.pageInfo;
      if (
        !prData ||
        !filesConnection ||
        !Array.isArray(filesConnection.nodes) ||
        !pageInfo ||
        typeof pageInfo.hasNextPage !== 'boolean'
      ) {
        return snapshot(false);
      }
      const pageHeadSha = prData.headRefOid ?? undefined;
      if (!pageHeadSha) return snapshot(false);
      if (headSha === undefined) headSha = pageHeadSha;
      else if (pageHeadSha !== headSha) return snapshot(false);

      for (const node of presentNodes(filesConnection)) {
        if (!node.path) continue;
        const normalized = toPosixPath(node.path);
        if (node.viewerViewedState === 'VIEWED') viewedPaths.add(normalized);
        else if (node.viewerViewedState === 'DISMISSED') dismissedPaths.add(normalized);
      }

      if (!pageInfo.hasNextPage) return snapshot(true);
      if (!pageInfo.endCursor || pageInfo.endCursor === cursor) return snapshot(false);
      cursor = pageInfo.endCursor;
    }

    return snapshot(false);
  }

  async fetchPrComments(owner: string, repo: string, pullNumber: number): Promise<PrCommentsSnapshot> {
    const baseVars = { owner, repo, number: pullNumber };
    const data = await this.runGraphQl<GraphQlPullCommentsData>({
      query: PR_COMMENTS_INITIAL_QUERY,
      variables: baseVars,
    });
    const viewerLogin = data.viewer?.login ?? undefined;
    const prData = data.repository?.pullRequest;
    if (!prData) return { ...(viewerLogin ? { viewerLogin } : {}), threads: [], generalComments: [] };

    const [threadNodes, commentNodes, reviewNodes] = await Promise.all([
      this.collectGraphQlPages(
        prData.reviewThreads,
        PR_REVIEW_THREADS_PAGE_QUERY,
        baseVars,
        (next) => next.repository?.pullRequest?.reviewThreads
      ),
      this.collectGraphQlPages(
        prData.comments,
        PR_ISSUE_COMMENTS_PAGE_QUERY,
        baseVars,
        (next) => next.repository?.pullRequest?.comments
      ),
      this.collectGraphQlPages(
        prData.reviews,
        PR_REVIEWS_PAGE_QUERY,
        baseVars,
        (next) => next.repository?.pullRequest?.reviews
      ),
    ]);

    const threads = threadNodes
      .map((node) => toReviewThread(node, viewerLogin))
      .filter((thread): thread is PrReviewThread => Boolean(thread));
    const generalComments = [
      ...commentNodes
        .map((node) => toGeneralIssueComment(node, viewerLogin))
        .filter((item): item is PrGeneralComment => Boolean(item)),
      ...reviewNodes
        .map((node) => toGeneralReview(node, viewerLogin))
        .filter((item): item is PrGeneralComment => Boolean(item)),
    ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    return { ...(viewerLogin ? { viewerLogin } : {}), threads, generalComments };
  }

  private async collectGraphQlPages<TNode>(
    initial: GraphQlConnection<TNode> | undefined,
    query: string,
    baseVars: Record<string, unknown>,
    pick: (data: GraphQlPullCommentsData) => GraphQlConnection<TNode> | undefined
  ): Promise<TNode[]> {
    const items = presentNodes(initial);
    let pageInfo = initial?.pageInfo;
    for (let extra = 0; extra < COMMENTS_EXTRA_MAX_PAGES && pageInfo?.hasNextPage && pageInfo.endCursor; extra++) {
      const next = await this.runGraphQl<GraphQlPullCommentsData>({
        query,
        variables: { ...baseVars, after: pageInfo.endCursor },
      });
      const connection = pick(next);
      items.push(...presentNodes(connection));
      pageInfo = connection?.pageInfo;
    }
    return items;
  }

  private async runGraphQl<TData = unknown>(graphQlRequest: GraphQlRequest): Promise<TData> {
    const response = await this.postJson(`${GITHUB_API_ORIGIN}/graphql`, graphQlRequest);
    const result = (await response.json()) as { data?: TData; errors?: Array<{ message?: string }> };
    if (result.errors?.length) {
      throw new Error(result.errors.map((error) => error.message).join('; '));
    }
    return (result.data ?? {}) as TData;
  }

  async postReviewComment(pr: PrContext, comment: Pick<PendingComment, 'filePath' | 'line' | 'body'>): Promise<string> {
    const response = await this.postJson(`${pullUrl(pr)}/comments`, {
      body: comment.body,
      commit_id: pr.headSha,
      path: comment.filePath,
      line: comment.line,
      side: 'RIGHT',
    });
    return ((await response.json()) as { html_url?: string }).html_url ?? '';
  }

  async submitReview(pr: PrContext, event: ReviewEvent, body: string, comments: PendingComment[]): Promise<void> {
    await this.postJson(`${pullUrl(pr)}/reviews`, {
      commit_id: pr.headSha,
      event,
      body,
      comments: comments.map(toReviewCommentDto),
    });
  }
}
