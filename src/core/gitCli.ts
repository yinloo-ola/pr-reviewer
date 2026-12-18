import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { toPosixPath } from './diff';

const execFileAsync = promisify(execFile);

export type GitRunner = (cwd: string, args: string[]) => Promise<string>;

export interface RepoContext {
  repoRoot: string;
  owner: string;
  repo: string;
  branch: string;
  headSha: string;
}

const defaultGitRunner: GitRunner = async (cwd: string, args: string[]): Promise<string> => {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
};

function redactRemoteCredentials(remoteUrl: string): string {
  return remoteUrl.replace(/(https?:\/\/)([^/@\s]+)@/gi, '$1***@');
}

/** Parses owner and repository name from SSH or HTTPS GitHub remote URLs. */
export function parseGitHubRemoteUrl(remoteUrl: string): { owner: string; repo: string } {
  const cleaned = remoteUrl.trim().replace(/\/+$/, '');
  const match = cleaned.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (!match?.[1] || !match[2]) {
    throw new Error(`Could not parse GitHub owner/repo from remote URL: ${redactRemoteCredentials(remoteUrl)}`);
  }
  return { owner: match[1], repo: match[2] };
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/** Converts an absolute or relative file path into a repo-root-relative POSIX path. */
export function normalizeRepoRelativePath(repoRoot: string, targetPath: string): string {
  if (!path.isAbsolute(targetPath)) {
    return toPosixPath(targetPath.replace(/^\.\//, ''));
  }
  const realRoot = safeRealpath(repoRoot);
  const realTarget = safeRealpath(targetPath);
  return path.relative(realRoot, realTarget).replace(/\\/g, '/');
}

/** Resolves the enclosing git repository root via `git rev-parse --show-toplevel`. */
export async function resolveRepoRoot(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<string> {
  return runGit(cwd, ['rev-parse', '--show-toplevel']);
}

/** Reads the active local branch name even when no GitHub origin remote is configured. */
export async function getLocalBranch(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<string> {
  return runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
}

/** Reads repository root, GitHub owner/repo, active branch, and HEAD commit SHA. */
export async function getRepoContext(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<RepoContext> {
  const repoRoot = await resolveRepoRoot(cwd, runGit);
  const [remoteUrl, branch, headSha] = await Promise.all([
    runGit(repoRoot, ['config', '--get', 'remote.origin.url']),
    runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(repoRoot, ['rev-parse', 'HEAD']),
  ]);
  const { owner, repo } = parseGitHubRemoteUrl(remoteUrl);
  return { repoRoot, owner, repo, branch, headSha };
}

/** Fetches a PR ref (`refs/pull/<n>/head`) and resets/checks out local branch `pr-<n>`. */
export async function checkoutPrBranch(
  repoRoot: string,
  pullNumber: number,
  runGit: GitRunner = defaultGitRunner
): Promise<void> {
  const localBranch = `pr-${pullNumber}`;
  await runGit(repoRoot, ['fetch', 'origin', `+refs/pull/${pullNumber}/head`]);
  await runGit(repoRoot, ['checkout', '-B', localBranch, 'FETCH_HEAD']);
}

/** Reads a file's raw contents at the first available git ref, returning undefined if unavailable locally. */
export async function readFileAtGitRef(
  repoRoot: string,
  refs: string[],
  filePath: string,
  runGit: GitRunner = defaultGitRunner
): Promise<string | undefined> {
  for (const ref of refs) {
    if (!ref) continue;
    try {
      const { stdout } =
        runGit === defaultGitRunner
          ? await execFileAsync('git', ['show', `${ref}:${filePath}`], { cwd: repoRoot })
          : { stdout: await runGit(repoRoot, ['show', `${ref}:${filePath}`]) };
      return stdout;
    } catch {
      continue;
    }
  }
  return undefined;
}
