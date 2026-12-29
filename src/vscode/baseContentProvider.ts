import * as vscode from 'vscode';
import { getMergeBase, readFileAtGitRef } from '../core/gitCli';
import type { GitHubClient } from '../core/githubClient';
import type { PrContext, PrMergeBase } from '../core/types';

export const PR_BASE_SCHEME = 'pr-review-base';
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

interface BaseFileRequest {
  filePath: string;
  owner: string;
  repo: string;
  pull: number;
  baseRef: string;
  baseSha: string;
  headSha: string;
  mergeBaseSha?: string;
  mergeBaseBase?: string;
  mergeBaseHead?: string;
}

export interface PrBaseContentProviderOptions {
  getActivePr?: () => PrContext | undefined;
  onMergeBaseResolved?: (owner: string, repo: string, pull: number, mergeBase: PrMergeBase) => void;
}

// A renamed file's base content lives at its old path.
function pathOnBaseSide(pr: PrContext, filePath: string): string {
  return pr.files.get(filePath)?.previousPath ?? filePath;
}

export function buildPrBaseUri(
  pr: PrContext,
  filePath: string,
  options: { empty?: boolean; status?: string } = {}
): vscode.Uri {
  const params = new URLSearchParams({
    owner: pr.owner,
    repo: pr.repo,
    pull: String(pr.pullNumber),
    baseRef: pr.baseRef,
    baseSha: pr.baseSha ?? '',
    headSha: pr.headSha,
    basePath: pathOnBaseSide(pr, filePath),
    status: options.status ?? 'modified',
    empty: options.empty ? '1' : '0',
  });
  const base = pr.baseSha || pr.baseRef;
  if (
    pr.mergeBase &&
    HEX_SHA_RE.test(pr.mergeBase.sha) &&
    pr.mergeBase.base === base &&
    pr.mergeBase.head === pr.headSha
  ) {
    params.set('mergeBaseSha', pr.mergeBase.sha);
    params.set('mergeBaseBase', pr.mergeBase.base);
    params.set('mergeBaseHead', pr.mergeBase.head);
  }
  return vscode.Uri.from({
    scheme: PR_BASE_SCHEME,
    path: `/${filePath.replace(/^\/+/, '')}`,
    query: params.toString(),
  });
}

/** The PR file whose base side `uri` shows; undefined for any other document, PR or head. */
export function baseSideFileOf(pr: PrContext, uri: vscode.Uri): string | undefined {
  if (uri.scheme !== PR_BASE_SCHEME) return undefined;
  const params = new URLSearchParams(uri.query);
  if (params.get('empty') === '1') return undefined;
  if (params.get('owner') !== pr.owner || params.get('repo') !== pr.repo) return undefined;
  if (params.get('pull') !== String(pr.pullNumber) || params.get('headSha') !== pr.headSha) return undefined;
  return uri.path.replace(/^\/+/, '');
}

function hasNoBaseSide(params: URLSearchParams): boolean {
  return params.get('empty') === '1' || params.get('status') === 'added';
}

function parseBaseFileRequest(uri: vscode.Uri, params: URLSearchParams): BaseFileRequest {
  const rawPull = Number(params.get('pull') ?? 0);
  return {
    filePath: params.get('basePath') || uri.path.replace(/^\/+/, ''),
    owner: params.get('owner') ?? '',
    repo: params.get('repo') ?? '',
    pull: Number.isFinite(rawPull) && rawPull > 0 ? rawPull : 0,
    baseRef: params.get('baseRef') ?? '',
    baseSha: params.get('baseSha') ?? '',
    headSha: params.get('headSha') ?? '',
    mergeBaseSha: params.get('mergeBaseSha') ?? undefined,
    mergeBaseBase: params.get('mergeBaseBase') ?? undefined,
    mergeBaseHead: params.get('mergeBaseHead') ?? undefined,
  };
}

function validSuppliedMergeBase(
  request: BaseFileRequest,
  getActivePr?: () => PrContext | undefined
): string | undefined {
  if (!request.mergeBaseSha || !HEX_SHA_RE.test(request.mergeBaseSha)) return undefined;
  const base = request.baseSha || request.baseRef;
  if (!base || !request.headSha) return undefined;
  if (!request.mergeBaseBase || !request.mergeBaseHead) return undefined;
  if (request.mergeBaseBase !== base || request.mergeBaseHead !== request.headSha) return undefined;
  const activePr = getActivePr?.();
  if (
    activePr &&
    activePr.owner === request.owner &&
    activePr.repo === request.repo &&
    activePr.pullNumber === request.pull &&
    ((activePr.baseSha || activePr.baseRef) !== base || activePr.headSha !== request.headSha)
  ) {
    return undefined;
  }
  return request.mergeBaseSha;
}

function pairKeyOf(request: BaseFileRequest, base: string, head: string): string {
  return `${request.owner}/${request.repo}:${base}...${head}`;
}

function cacheKeyOf(request: BaseFileRequest): string {
  const base = request.baseSha || request.baseRef;
  return `${request.owner}/${request.repo}@${base}...${request.headSha}:${request.filePath}`;
}

function readFromLocalGit(repoRoot: string, mergeBase: string | undefined, request: BaseFileRequest) {
  const remoteBaseBranch = request.baseRef ? `origin/${request.baseRef}` : '';
  const refsToTry = [mergeBase ?? '', request.baseSha, remoteBaseBranch, request.baseRef].filter(Boolean);
  return readFileAtGitRef(repoRoot, refsToTry, request.filePath);
}

const MAX_CACHED_BASE_FILES = 50;
const MAX_CACHED_BASE_BYTES = 5 * 1024 * 1024;
const MAX_SINGLE_BASE_FILE_BYTES = 1 * 1024 * 1024;
const MAX_CACHED_MERGE_BASES = 30;

function setLru<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

// The base side is the merge-base of the PR's base and head (what GitHub diffs against), so commits that landed on
// the base branch after the PR branched never show up as reverse changes. Local git first, then GitHub.
export class PrBaseContentProvider implements vscode.TextDocumentContentProvider {
  private readonly cache = new Map<string, { content: string; bytes: number }>();
  private cachedBytes = 0;
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly resolvedMergeBase = new Map<string, string>();
  private readonly inFlightMergeBase = new Map<string, Promise<string | undefined>>();
  private generation = 0;

  constructor(
    private readonly githubClient: Pick<GitHubClient, 'getFileContentAtRef' | 'getMergeBase'>,
    private readonly getRepoRoot: () => string | undefined,
    private readonly options?: PrBaseContentProviderOptions
  ) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const params = new URLSearchParams(uri.query);
    if (hasNoBaseSide(params)) return '';

    const request = parseBaseFileRequest(uri, params);
    const cacheKey = cacheKeyOf(request);
    const cached = this.cache.get(cacheKey);
    if (cached !== undefined) {
      this.touchCachedBase(cacheKey, cached);
      return cached.content;
    }

    let pending = this.inFlight.get(cacheKey);
    if (!pending) {
      pending = this.loadAndCache(cacheKey, request).finally(() => {
        if (this.inFlight.get(cacheKey) === pending) this.inFlight.delete(cacheKey);
      });
      this.inFlight.set(cacheKey, pending);
    }
    return pending;
  }

  clear(): void {
    this.generation++;
    this.cache.clear();
    this.cachedBytes = 0;
    this.inFlight.clear();
    this.resolvedMergeBase.clear();
    this.inFlightMergeBase.clear();
  }

  private touchCachedBase(cacheKey: string, entry: { content: string; bytes: number }): void {
    this.cache.delete(cacheKey);
    this.cache.set(cacheKey, entry);
  }

  private setCachedBase(cacheKey: string, content: string): void {
    const bytes = Buffer.byteLength(content, 'utf8');
    const existing = this.cache.get(cacheKey);
    if (existing) {
      this.cachedBytes -= existing.bytes;
      this.cache.delete(cacheKey);
    }
    if (bytes > MAX_SINGLE_BASE_FILE_BYTES) return;
    this.cache.set(cacheKey, { content, bytes });
    this.cachedBytes += bytes;
    while (this.cache.size > MAX_CACHED_BASE_FILES || this.cachedBytes > MAX_CACHED_BASE_BYTES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (oldest) this.cachedBytes -= oldest.bytes;
    }
  }

  private async loadAndCache(cacheKey: string, request: BaseFileRequest): Promise<string> {
    const generation = this.generation;
    const content = await this.readBaseSide(request);
    if (content === undefined) return '';
    if (generation === this.generation) this.setCachedBase(cacheKey, content);
    return content;
  }

  private async readBaseSide(request: BaseFileRequest): Promise<string | undefined> {
    const generation = this.generation;
    const repoRoot = this.getRepoRoot();
    const supplied = validSuppliedMergeBase(request, this.options?.getActivePr);
    if (supplied) {
      return this.readWithSuppliedMergeBase(repoRoot, request, supplied, generation);
    }
    const mergeBase = await this.resolveMergeBase(repoRoot, request);
    return this.readWithOptionalMergeBase(repoRoot, request, mergeBase);
  }

  private async readWithSuppliedMergeBase(
    repoRoot: string | undefined,
    request: BaseFileRequest,
    supplied: string,
    generation: number
  ): Promise<string | undefined> {
    // Phase 1: probe ONLY the supplied merge-base SHA (never falling straight through to baseSha).
    const hit = await this.probeExactRef(repoRoot, request, supplied);
    if (hit !== undefined) return hit;
    if (generation !== this.generation) return undefined;

    // Phase 2: supplied SHA missed — resolve fresh base...head merge-base using shared single-flight dedup.
    const base = request.baseSha || request.baseRef;
    const freshMergeBase = await this.resolveMergeBase(repoRoot, request, { bypassCache: true });
    if (generation !== this.generation) return undefined;
    if (freshMergeBase !== undefined && freshMergeBase !== supplied) {
      const freshHit = await this.probeExactRef(repoRoot, request, freshMergeBase);
      if (freshHit !== undefined) {
        this.recordResolvedMergeBase(pairKeyOf(request, base, request.headSha), request, freshMergeBase, generation);
        return freshHit;
      }
    }
    // Fall through to baseSha/baseRef only after fresh lookupMergeBase() completed.
    return this.readWithOptionalMergeBase(repoRoot, request, undefined);
  }

  private async readWithOptionalMergeBase(
    repoRoot: string | undefined,
    request: BaseFileRequest,
    mergeBase: string | undefined
  ): Promise<string | undefined> {
    if (repoRoot) {
      const localContent = await readFromLocalGit(repoRoot, mergeBase, request);
      if (localContent !== undefined) return localContent;
    }
    return this.readFromGitHub(request, mergeBase);
  }

  private async probeExactRef(
    repoRoot: string | undefined,
    request: BaseFileRequest,
    ref: string
  ): Promise<string | undefined> {
    if (repoRoot) {
      const local = await readFileAtGitRef(repoRoot, [ref], request.filePath);
      if (local !== undefined) return local;
    }
    if (!request.owner || !request.repo) return undefined;
    try {
      return await this.githubClient.getFileContentAtRef(request.owner, request.repo, request.filePath, ref);
    } catch {
      return undefined;
    }
  }

  private recordResolvedMergeBase(
    pairKey: string,
    request: BaseFileRequest,
    sha: string,
    generation: number
  ): void {
    if (generation !== this.generation) return;
    const base = request.baseSha || request.baseRef;
    setLru(this.resolvedMergeBase, pairKey, sha, MAX_CACHED_MERGE_BASES);
    this.options?.onMergeBaseResolved?.(request.owner, request.repo, request.pull, {
      sha,
      base,
      head: request.headSha,
    });
  }

  private async readFromGitHub(request: BaseFileRequest, mergeBase: string | undefined): Promise<string | undefined> {
    const remoteRef = mergeBase || request.baseSha || request.baseRef;
    if (!request.owner || !request.repo || !remoteRef) return undefined;
    try {
      return await this.githubClient.getFileContentAtRef(request.owner, request.repo, request.filePath, remoteRef);
    } catch {
      return undefined;
    }
  }

  private resolveMergeBase(
    repoRoot: string | undefined,
    request: BaseFileRequest,
    options?: { bypassCache?: boolean }
  ): Promise<string | undefined> {
    const base = request.baseSha || request.baseRef;
    const head = request.headSha;
    if (!base || !head) return Promise.resolve(undefined);
    const pairKey = pairKeyOf(request, base, head);
    if (!options?.bypassCache) {
      const cached = this.resolvedMergeBase.get(pairKey);
      if (cached !== undefined) {
        setLru(this.resolvedMergeBase, pairKey, cached, MAX_CACHED_MERGE_BASES);
        return Promise.resolve(cached);
      }
    }
    const flightKey = options?.bypassCache ? `${pairKey}#fresh` : pairKey;
    let pending = this.inFlightMergeBase.get(flightKey);
    if (!pending) {
      const generation = this.generation;
      pending = this.lookupMergeBase(repoRoot, request.owner, request.repo, base, head)
        .then((sha) => {
          if (sha !== undefined && !options?.bypassCache) {
            this.recordResolvedMergeBase(pairKey, request, sha, generation);
          }
          return sha;
        })
        .finally(() => {
          if (this.inFlightMergeBase.get(flightKey) === pending) this.inFlightMergeBase.delete(flightKey);
        });
      this.inFlightMergeBase.set(flightKey, pending);
    }
    return pending;
  }

  private async lookupMergeBase(
    repoRoot: string | undefined,
    owner: string,
    repo: string,
    base: string,
    head: string
  ): Promise<string | undefined> {
    const localMergeBase = repoRoot ? await getMergeBase(repoRoot, base, head) : undefined;
    if (localMergeBase !== undefined) return localMergeBase;
    return this.githubClient.getMergeBase(owner, repo, base, head).catch(() => undefined);
  }
}
