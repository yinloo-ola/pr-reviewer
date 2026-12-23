import * as path from 'node:path';
import * as vscode from 'vscode';
import { checkoutPrBranch, getRepoContext, type RepoContext } from '../core/gitCli';
import { GitHubClient, matchOpenPr } from '../core/githubClient';
import type { PrCommentsSnapshot, PrContext, PrSummary, ViewedFilesSnapshot } from '../core/types';
import { errorMessage } from '../core/errors';

const FETCH_AND_CHECKOUT = 'Fetch & Checkout PR';
const CONTINUE_ON_LOCAL_FILES = 'Continue on Local Files';
const SHORT_SHA_LENGTH = 7;

export function resolveActiveWorkspacePath(): string | undefined {
  const activeUri = vscode.window.activeTextEditor?.document.uri;
  if (activeUri) {
    const folder = vscode.workspace.getWorkspaceFolder(activeUri);
    if (folder) return folder.uri.fsPath;
    if (activeUri.scheme === 'file') return path.dirname(activeUri.fsPath);
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

export interface PrSessionResult {
  repo: RepoContext;
  pr?: PrContext;
  /** Prefetched in parallel with the PR file list so comments do not wait for pagination. */
  commentsPromise?: Promise<PrCommentsSnapshot>;
  /** Prefetched in parallel with the PR file list to sync GitHub viewerViewedState. */
  viewedFilesPromise?: Promise<ViewedFilesSnapshot>;
  /** GitHub was unreachable, or a quiet lookup could not decide: a missing `pr` does not mean the PR is gone. */
  lookupFailed?: boolean;
}

function shortSha(sha: string): string {
  return sha.slice(0, SHORT_SHA_LENGTH);
}

function formatPrQuickPickItem(pr: PrSummary, repo: RepoContext) {
  const sameHead = pr.headSha === repo.headSha ? ' (current HEAD)' : '';
  return {
    label: `#${pr.pullNumber}: ${pr.title}`,
    description: `${pr.headOwner ?? repo.owner}:${pr.headRef} -> ${pr.baseRef}${sameHead}`,
    pr,
  };
}

async function pickPr(prs: PrSummary[], repo: RepoContext, placeHolder: string): Promise<PrSummary | undefined> {
  const items = prs.map((pr) => formatPrQuickPickItem(pr, repo));
  const pick = await vscode.window.showQuickPick(items, { placeHolder });
  return pick?.pr;
}

async function resolveRepoOrShowError(knownRepo?: RepoContext): Promise<RepoContext | undefined> {
  if (knownRepo) return knownRepo;
  const cwd = resolveActiveWorkspacePath();
  if (!cwd) {
    vscode.window.showErrorMessage('Open a git repository folder first.');
    return undefined;
  }
  try {
    return await getRepoContext(cwd);
  } catch (err) {
    vscode.window.showErrorMessage(errorMessage(err));
    return undefined;
  }
}

async function loadSession(client: GitHubClient, repo: RepoContext, summary: PrSummary): Promise<PrSessionResult> {
  const commentsPromise = client.fetchPrComments(repo.owner, repo.repo, summary.pullNumber);
  const viewedFilesPromise = client.fetchViewedFilePaths(repo.owner, repo.repo, summary.pullNumber);
  // Prevent unhandled rejections if loadPrContext throws or the caller discards either prefetch.
  commentsPromise.catch(() => undefined);
  viewedFilesPromise.catch(() => undefined);
  const pr = await client.loadPrContext(repo.owner, repo.repo, summary);
  return { repo, pr, commentsPromise, viewedFilesPromise };
}

export async function detectPrSession(
  client: GitHubClient,
  knownRepo?: RepoContext,
  { quiet = false }: { quiet?: boolean } = {}
): Promise<PrSessionResult | undefined> {
  const repo = await resolveRepoOrShowError(knownRepo);
  if (!repo) return undefined;
  try {
    return await detectPrForBranch(client, repo, quiet);
  } catch (err) {
    if (!quiet) {
      vscode.window.showWarningMessage(
        `GitHub PR lookup unavailable (${errorMessage(err)}). Using local:${repo.branch} mode.`
      );
    }
    return { repo, lookupFailed: true };
  }
}

async function detectPrForBranch(client: GitHubClient, repo: RepoContext, quiet: boolean): Promise<PrSessionResult> {
  const openPrs = await client.findOpenPrsForBranch(repo.owner, repo.repo, repo.branch);
  const match = matchOpenPr(openPrs, { owner: repo.owner, branch: repo.branch, headSha: repo.headSha });
  const isAmbiguous = !match.matched && match.candidates.length > 1;
  // Quiet (background) lookups show no notifications or pickers; an ambiguous match counts as undecided.
  if (isAmbiguous && quiet) return { repo, lookupFailed: true };

  const placeHolder = 'Multiple fork PRs match this branch. Select one to review:';
  const chosen = isAmbiguous ? await pickPr(match.candidates, repo, placeHolder) : match.matched;
  if (!chosen) {
    if (!quiet) showLocalModeNotice(repo);
    return { repo };
  }
  return loadSession(client, repo, chosen);
}

function showLocalModeNotice(repo: RepoContext): void {
  vscode.window.showInformationMessage(
    `No open PR found for "${repo.branch}" in ${repo.owner}/${repo.repo}. Using local:${repo.branch} mode.`
  );
}

export async function selectPrInteractively(
  client: GitHubClient,
  knownRepo?: RepoContext
): Promise<PrSessionResult | undefined> {
  const repo = await resolveRepoOrShowError(knownRepo);
  if (!repo) return undefined;

  const openPrs = await client.listOpenPrs(repo.owner, repo.repo);
  if (openPrs.length === 0) {
    vscode.window.showInformationMessage(
      `No open PRs found in ${repo.owner}/${repo.repo}. Using local:${repo.branch} mode.`
    );
    return { repo };
  }

  const selected = await chooseOpenPr(openPrs, repo);
  if (!selected) return undefined;
  if (selected.headSha === repo.headSha) return loadSession(client, repo, selected);
  return resolveHeadMismatch(client, repo, selected);
}

async function chooseOpenPr(openPrs: PrSummary[], repo: RepoContext): Promise<PrSummary | undefined> {
  const onlyPr = openPrs.length === 1 ? openPrs[0] : undefined;
  if (onlyPr?.headSha === repo.headSha) return onlyPr;
  return pickPr(openPrs, repo, `Select an open PR in ${repo.owner}/${repo.repo}`);
}

async function resolveHeadMismatch(
  client: GitHubClient,
  repo: RepoContext,
  selected: PrSummary
): Promise<PrSessionResult | undefined> {
  const choice = await vscode.window.showWarningMessage(
    `Local HEAD (${shortSha(repo.headSha)}) differs from PR #${selected.pullNumber} (${shortSha(selected.headSha)}).`,
    FETCH_AND_CHECKOUT,
    CONTINUE_ON_LOCAL_FILES
  );
  if (!choice) return undefined;
  if (choice !== FETCH_AND_CHECKOUT) return loadSession(client, repo, selected);

  await checkoutPrBranch(repo.repoRoot, selected.pullNumber);
  const updatedRepo = await getRepoContext(repo.repoRoot);
  return loadSession(client, updatedRepo, selected);
}
