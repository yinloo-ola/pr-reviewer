import * as vscode from 'vscode';
import { readFileAtGitRef } from '../core/gitCli';
import type { GitHubClient } from '../core/githubClient';
import type { PrContext } from '../core/types';

export const PR_BASE_SCHEME = 'pr-review-base';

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
    status: options.status ?? 'modified',
    empty: options.empty ? '1' : '0',
  });
  return vscode.Uri.from({
    scheme: PR_BASE_SCHEME,
    path: `/${filePath.replace(/^\/+/, '')}`,
    query: params.toString(),
  });
}

/**
 * Read-only virtual document provider serving base-branch file content for built-in `vscode.diff` views.
 * Resolves locally from git first (`baseSha`, `origin/<baseRef>`, `<baseRef>`), falling back to GitHub raw contents.
 */
export class PrBaseContentProvider implements vscode.TextDocumentContentProvider {
  private readonly cache = new Map<string, string>();

  constructor(
    private readonly githubClient: GitHubClient,
    private readonly getRepoRoot: () => string | undefined
  ) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const params = new URLSearchParams(uri.query);
    if (params.get('empty') === '1' || params.get('status') === 'added') {
      return '';
    }

    const filePath = uri.path.replace(/^\/+/, '');
    const owner = params.get('owner') ?? '';
    const repo = params.get('repo') ?? '';
    const baseRef = params.get('baseRef') ?? '';
    const baseSha = params.get('baseSha') ?? '';
    const cacheKey = `${owner}/${repo}@${baseSha || baseRef}:${filePath}`;

    const cached = this.cache.get(cacheKey);
    if (cached !== undefined) return cached;

    const repoRoot = this.getRepoRoot();
    if (repoRoot) {
      const refs = [baseSha, baseRef ? `origin/${baseRef}` : '', baseRef].filter(Boolean);
      const localContent = await readFileAtGitRef(repoRoot, refs, filePath);
      if (localContent !== undefined) {
        this.cache.set(cacheKey, localContent);
        return localContent;
      }
    }

    if (owner && repo && (baseSha || baseRef)) {
      try {
        const remoteContent = await this.githubClient.getFileContentAtRef(owner, repo, filePath, baseSha || baseRef);
        this.cache.set(cacheKey, remoteContent);
        return remoteContent;
      } catch {
        return '';
      }
    }

    return '';
  }
}
