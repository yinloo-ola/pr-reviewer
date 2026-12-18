import * as path from 'node:path';
import * as vscode from 'vscode';
import { checkoutPrBranch, getRepoContext, type GitRunner, type RepoContext } from '../core/gitCli';
import { GitHubClient, matchOpenPr } from '../core/githubClient';
import type { PrContext, PrSummary } from '../core/types';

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
}

function formatPrQuickPickItem(pr: PrSummary, repo: RepoContext) {
  const sameHead = pr.headSha === repo.headSha ? ' (current HEAD)' : '';
  return {
    label: `#${pr.pullNumber}: ${pr.title}`,
    description: `${pr.headOwner ?? repo.owner}:${pr.headRef} -> ${pr.baseRef}${sameHead}`,
    pr,
  };
}

async function resolveRepoOrShowError(runGit?: GitRunner, knownRepo?: RepoContext): Promise<RepoContext | undefined> {
  if (knownRepo) return knownRepo;
  const cwd = resolveActiveWorkspacePath();
  if (!cwd) {
    vscode.window.showErrorMessage('Open a git repository folder first.');
    return undefined;
  }
  try {
    return await getRepoContext(cwd, runGit);
  } catch (err) {
    vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

/**
 * Resolves the local git repository and auto-detects a matching open PR.
 * Returns `{ repo, pr: undefined }` when no open PR matches (local/offline fallback).
 */
export async function detectPrSession(
  client: GitHubClient,
  runGit?: GitRunner,
  knownRepo?: RepoContext
): Promise<PrSessionResult | undefined> {
  const repo = await resolveRepoOrShowError(runGit, knownRepo);
  if (!repo) return undefined;

  try {
    const openPrs = await client.findOpenPrsForBranch(repo.owner, repo.repo, repo.branch);
    const result = matchOpenPr(openPrs, {
      owner: repo.owner,
      branch: repo.branch,
      headSha: repo.headSha,
    });

    let chosen = result.matched;
    if (!chosen && result.candidates.length > 1) {
      const pick = await vscode.window.showQuickPick(
        result.candidates.map((p) => formatPrQuickPickItem(p, repo)),
        { placeHolder: 'Multiple fork PRs match this branch. Select one to review:' }
      );
      chosen = pick?.pr;
    }

    if (!chosen) {
      vscode.window.showInformationMessage(
        `No open PR found for "${repo.branch}" in ${repo.owner}/${repo.repo}. Using local:${repo.branch} mode.`
      );
      return { repo };
    }

    const pr = await client.loadPrContext(repo.owner, repo.repo, chosen);
    return { repo, pr };
  } catch (err) {
    vscode.window.showWarningMessage(
      `GitHub PR lookup unavailable (${err instanceof Error ? err.message : String(err)}). Using local:${repo.branch} mode.`
    );
    return { repo };
  }
}

/**
 * Prompts the user to pick an open PR in the repository.
 * If local `HEAD` differs from the selected PR's `headSha`, offers optional `git fetch` + checkout.
 */
export async function selectPrInteractively(
  client: GitHubClient,
  runGit?: GitRunner
): Promise<PrSessionResult | undefined> {
  const repo = await resolveRepoOrShowError(runGit);
  if (!repo) return undefined;

  const openPrs = await client.listOpenPrs(repo.owner, repo.repo);
  if (openPrs.length === 0) {
    vscode.window.showInformationMessage(`No open PRs found in ${repo.owner}/${repo.repo}. Using local:${repo.branch} mode.`);
    return { repo };
  }

  let selectedSummary: PrSummary | undefined;
  if (openPrs.length === 1 && openPrs[0]?.headSha === repo.headSha) {
    selectedSummary = openPrs[0];
  } else {
    const pick = await vscode.window.showQuickPick(
      openPrs.map((p) => formatPrQuickPickItem(p, repo)),
      { placeHolder: `Select an open PR in ${repo.owner}/${repo.repo}` }
    );
    selectedSummary = pick?.pr;
  }

  if (!selectedSummary) return undefined;

  if (selectedSummary.headSha !== repo.headSha) {
    const choice = await vscode.window.showWarningMessage(
      `Local HEAD (${repo.headSha.slice(0, 7)}) differs from PR #${selectedSummary.pullNumber} (${selectedSummary.headSha.slice(0, 7)}).`,
      'Fetch & Checkout PR',
      'Continue on Local Files'
    );
    if (!choice) return undefined;

    if (choice === 'Fetch & Checkout PR') {
      await checkoutPrBranch(repo.repoRoot, selectedSummary.pullNumber, runGit);
      const updatedRepo = await getRepoContext(repo.repoRoot, runGit);
      const pr = await client.loadPrContext(updatedRepo.owner, updatedRepo.repo, selectedSummary);
      return { repo: updatedRepo, pr };
    }
  }

  const pr = await client.loadPrContext(repo.owner, repo.repo, selectedSummary);
  return { repo, pr };
}
