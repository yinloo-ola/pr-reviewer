import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { toPosixPath } from './diff';

const execFileAsync = promisify(execFile);
// execFile's 1 MB default would silently push larger files to the GitHub API fallback.
const GIT_SHOW_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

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

export function parseGitHubRemoteUrl(remoteUrl: string): { owner: string; repo: string } {
  const cleaned = remoteUrl.trim().replace(/\/+$/, '');
  const match = cleaned.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (!match?.[1] || !match[2]) {
    throw new Error(`Could not parse GitHub owner/repo from remote URL: ${redactRemoteCredentials(remoteUrl)}`);
  }
  return { owner: match[1], repo: match[2] };
}

function resolveSymlinks(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function toForwardSlashes(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function isInsideRoot(relativePath: string): boolean {
  return relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
}

export function normalizeRepoRelativePath(repoRoot: string, targetPath: string): string {
  if (!path.isAbsolute(targetPath)) {
    return toPosixPath(targetPath.replace(/^\.\//, ''));
  }
  // Hot path: plain paths inside the root need no filesystem calls.
  const relativePath = path.relative(repoRoot, targetPath);
  if (isInsideRoot(relativePath)) return toForwardSlashes(relativePath);
  // Outside the root as written: one side may sit behind a symlink (/var vs /private/var on macOS).
  return toForwardSlashes(path.relative(resolveSymlinks(repoRoot), resolveSymlinks(targetPath)));
}

export async function resolveRepoRoot(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<string> {
  return runGit(cwd, ['rev-parse', '--show-toplevel']);
}

export async function getLocalBranch(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<string> {
  return runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
}

export async function getRepoContext(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<RepoContext> {
  const repoRoot = await resolveRepoRoot(cwd, runGit);
  const [remoteUrl, branch, headSha] = await Promise.all([
    runGit(repoRoot, ['config', '--get', 'remote.origin.url']),
    getLocalBranch(repoRoot, runGit),
    runGit(repoRoot, ['rev-parse', 'HEAD']),
  ]);
  const { owner, repo } = parseGitHubRemoteUrl(remoteUrl);
  return { repoRoot, owner, repo, branch, headSha };
}

export async function getMergeBase(
  repoRoot: string,
  firstCommit: string,
  secondCommit: string,
  runGit: GitRunner = defaultGitRunner
): Promise<string | undefined> {
  return runGit(repoRoot, ['merge-base', firstCommit, secondCommit]).catch(() => undefined);
}

export async function checkoutPrBranch(
  repoRoot: string,
  pullNumber: number,
  runGit: GitRunner = defaultGitRunner
): Promise<void> {
  const localBranch = `pr-${pullNumber}`;
  await runGit(repoRoot, ['fetch', 'origin', `+refs/pull/${pullNumber}/head`]);
  await runGit(repoRoot, ['checkout', '-B', localBranch, 'FETCH_HEAD']);
}

export async function readFileAtGitRef(
  repoRoot: string,
  refs: string[],
  filePath: string,
  runGit: GitRunner = defaultGitRunner
): Promise<string | undefined> {
  for (const ref of refs.filter(Boolean)) {
    try {
      return await showFileAtRef(repoRoot, ref, filePath, runGit);
    } catch {
      continue;
    }
  }
  return undefined;
}

async function showFileAtRef(repoRoot: string, ref: string, filePath: string, runGit: GitRunner): Promise<string> {
  const args = ['show', `${ref}:${filePath}`];
  if (runGit !== defaultGitRunner) return runGit(repoRoot, args);
  const { stdout } = await execFileAsync('git', args, { cwd: repoRoot, maxBuffer: GIT_SHOW_MAX_OUTPUT_BYTES });
  return stdout;
}
