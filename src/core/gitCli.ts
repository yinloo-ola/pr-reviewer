import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { toPosixPath } from './diff';

const execFileAsync = promisify(execFile);
// execFile's 1 MB default would silently push larger files to the GitHub API fallback.
const GIT_SHOW_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
// A stalled `git fetch` must fail, not hang Select PR; git must never wait on a credential prompt nobody sees.
const GIT_TIMEOUT_MS = 120_000;
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

type GitRunner = (cwd: string, args: string[]) => Promise<string>;

export interface RepoContext {
  repoRoot: string;
  owner: string;
  repo: string;
  branch: string;
  headSha: string;
}

const defaultGitRunner: GitRunner = async (cwd: string, args: string[]): Promise<string> => {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout: GIT_TIMEOUT_MS, env: GIT_ENV });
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

function isInsideRoot(relativePath: string): boolean {
  return relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
}

export function normalizeRepoRelativePath(repoRoot: string, targetPath: string): string {
  if (!path.isAbsolute(targetPath)) {
    return toPosixPath(targetPath.replace(/^\.\//, ''));
  }
  // Hot path: plain paths inside the root need no filesystem calls.
  const relativePath = path.relative(repoRoot, targetPath);
  if (isInsideRoot(relativePath)) return toPosixPath(relativePath);
  // Outside the root as written: one side may sit behind a symlink (/var vs /private/var on macOS).
  return path.relative(resolveSymlinks(repoRoot), resolveSymlinks(targetPath)).replace(/\\/g, '/');
}

export async function resolveRepoRoot(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<string> {
  return runGit(cwd, ['rev-parse', '--show-toplevel']);
}

export async function resolveGitDir(repoRoot: string, runGit: GitRunner = defaultGitRunner): Promise<string> {
  const raw = await runGit(repoRoot, ['rev-parse', '--git-dir']);
  return path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
}

export async function getLocalBranch(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<string> {
  return runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
}

export async function getHeadSha(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<string> {
  return runGit(cwd, ['rev-parse', 'HEAD']);
}

export async function getRepoContext(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<RepoContext> {
  const repoRoot = await resolveRepoRoot(cwd, runGit);
  const [remoteUrl, branch, headSha] = await Promise.all([
    runGit(repoRoot, ['config', '--get', 'remote.origin.url']),
    getLocalBranch(repoRoot, runGit),
    getHeadSha(repoRoot, runGit),
  ]);
  const { owner, repo } = parseGitHubRemoteUrl(remoteUrl);
  return { repoRoot, owner, repo, branch, headSha };
}

// Refs can come from a URI's query string: one starting with "-" would be read by git as an option.
export const isSafeRef = (ref: string) => ref !== '' && !ref.startsWith('-');

export async function getMergeBase(
  repoRoot: string,
  firstCommit: string,
  secondCommit: string,
  runGit: GitRunner = defaultGitRunner
): Promise<string | undefined> {
  if (!isSafeRef(firstCommit) || !isSafeRef(secondCommit)) return undefined;
  return runGit(repoRoot, ['merge-base', firstCommit, secondCommit]).catch(() => undefined);
}

export async function checkoutPrBranch(
  repoRoot: string,
  pullNumber: number,
  runGit: GitRunner = defaultGitRunner
): Promise<void> {
  const localBranch = `pr-${pullNumber}`;
  await runGit(repoRoot, ['fetch', 'origin', `+refs/pull/${pullNumber}/head`]);
  const succeeds = (args: string[]) => runGit(repoRoot, args).then(() => true, () => false);
  const branchExists = await succeeds(['rev-parse', '--verify', '--quiet', `refs/heads/${localBranch}`]);
  if (branchExists && !(await succeeds(['merge-base', '--is-ancestor', localBranch, 'FETCH_HEAD']))) {
    throw new Error(
      `Branch ${localBranch} has commits that are not in PR #${pullNumber}, so it was not overwritten. Rename or delete it, then try again.`
    );
  }
  await runGit(repoRoot, ['checkout', '-B', localBranch, 'FETCH_HEAD']);
}

export async function readFileAtGitRef(
  repoRoot: string,
  refs: string[],
  filePath: string,
  runGit: GitRunner = defaultGitRunner
): Promise<string | undefined> {
  for (const ref of refs.filter(isSafeRef)) {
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
  const { stdout } = await execFileAsync('git', args, {
    cwd: repoRoot,
    maxBuffer: GIT_SHOW_MAX_OUTPUT_BYTES,
    timeout: GIT_TIMEOUT_MS,
    env: GIT_ENV,
  });
  return stdout;
}
