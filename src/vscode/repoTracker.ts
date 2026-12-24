import { existsSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getHeadSha, getLocalBranch, getRepoContext, resolveRepoRoot, type RepoContext } from '../core/gitCli';
import { resolveActiveWorkspacePath } from './prSession';

const NO_BRANCH = 'HEAD';

interface RepoLookup {
  repoRoot: string;
  branch: string;
  repoContext?: RepoContext;
  headStamp?: string;
}

export function branchKeyOf(repoRoot: string, branch: string): string {
  return `${repoRoot}:${branch}`;
}

function directoryOf(targetPath: string): string {
  try {
    return statSync(targetPath).isDirectory() ? targetPath : path.dirname(targetPath);
  } catch {
    return path.dirname(targetPath);
  }
}

function hasOwnGitEntry(dir: string): boolean {
  return existsSync(path.join(dir, '.git'));
}

// Git rewrites HEAD (new inode) whenever the checkout changes branch or detached commit.
function headStampOf(repoRoot: string): string | undefined {
  try {
    const dotGit = path.join(repoRoot, '.git');
    // A worktree or submodule has a .git file: "gitdir: <path>".
    const gitDir = statSync(dotGit).isDirectory()
      ? dotGit
      : path.resolve(repoRoot, readFileSync(dotGit, 'utf8').replace(/^gitdir:/, '').trim());
    const head = statSync(path.join(gitDir, 'HEAD'));
    // Inode/mtime/size is symlink-independent (e.g. /var vs /private/var on macOS); activeRoot guards repo identity.
    return `${head.ino}|${head.mtimeMs}|${head.size}`;
  } catch {
    return undefined;
  }
}

// Find the nearest enclosing .git/HEAD stamp without spawning git, safe to call before getRepoContext(dir).
function nearestHeadStamp(dir: string): string | undefined {
  for (let candidate = dir; ; candidate = path.dirname(candidate)) {
    const stamp = headStampOf(candidate);
    if (stamp) return stamp;
    if (hasOwnGitEntry(candidate) || isFilesystemRoot(candidate)) return undefined;
  }
}

function isFilesystemRoot(dir: string): boolean {
  return path.dirname(dir) === dir;
}

function isSameOrInside(dir: string, folder: string): boolean {
  return dir === folder || dir.startsWith(`${folder}${path.sep}`);
}

// Always re-read the branch: the active branch belongs to whichever repo was active before.
async function lookupWithFreshBranch(repoRoot: string): Promise<RepoLookup> {
  const headStamp = headStampOf(repoRoot);
  const branch = await getLocalBranch(repoRoot).catch(() => NO_BRANCH);
  return { repoRoot, branch, headStamp };
}

async function lookupRepo(dir: string, knownRoot: string | undefined): Promise<RepoLookup | undefined> {
  try {
    if (knownRoot) return await lookupWithFreshBranch(knownRoot);
    const preReadStamp = nearestHeadStamp(dir);
    const repoContext = await getRepoContext(dir).catch(() => undefined);
    if (repoContext) {
      return {
        repoRoot: repoContext.repoRoot,
        branch: repoContext.branch,
        repoContext,
        // Never fall back to a post-read stamp: a checkout during getRepoContext would mask the switch.
        headStamp: preReadStamp,
      };
    }
    return await lookupWithFreshBranch(await resolveRepoRoot(dir));
  } catch {
    return undefined;
  }
}

export class RepoTracker {
  private activeRoot: string | undefined;
  private activeBranch = NO_BRANCH;
  private cachedGithubContext: RepoContext | undefined;
  private latestSwitchId = 0;
  // HEAD as it was when the active branch was last read from git.
  private headWhenBranchRead: string | undefined;
  private lastFreshHeadStamp: { repoRoot: string; branch: string; stamp: string } | undefined;
  private branchSeq = 0;
  private inFlightBranchSync: { root: string; head: string | undefined; seq: number; promise: Promise<boolean> } | undefined;
  private readonly rootByDir = new Map<string, string>();
  private readonly inFlightLookupByDir = new Map<string, Promise<RepoLookup | undefined>>();

  constructor(private readonly onRepoOrBranchChanged: () => void) {}

  get root(): string | undefined {
    return this.activeRoot;
  }

  get branch(): string {
    return this.activeBranch;
  }

  branchKey(): string | undefined {
    return this.activeRoot ? branchKeyOf(this.activeRoot, this.activeBranch) : undefined;
  }

  isInActiveRepo(fsPath: string): boolean {
    const root = this.knownRootFor(path.dirname(fsPath));
    return root !== undefined && root === this.activeRoot;
  }

  async switchTo(fsPath: string | undefined): Promise<string | undefined> {
    const target = fsPath ?? resolveActiveWorkspacePath();
    if (!target) return this.activeRoot;
    const dir = directoryOf(target);
    // Latest call wins: a slow lookup for an editor the user already left must not switch the repo back.
    const switchId = ++this.latestSwitchId;
    const knownRoot = this.knownRootFor(dir);
    if (knownRoot && knownRoot === this.activeRoot) return knownRoot;

    const found = await this.sharedLookup(dir, knownRoot);
    if (!found) return undefined;
    this.remember(dir, found.repoRoot);
    if (this.isLatestSwitch(switchId)) {
      this.branchSeq++;
      const changed = this.updateActive(found.repoRoot, found.branch, found.repoContext);
      if (found.headStamp) this.headWhenBranchRead = found.headStamp;
      else if (changed) this.headWhenBranchRead = undefined;
      this.lastFreshHeadStamp = undefined;
      if (changed) this.onRepoOrBranchChanged();
    }
    return found.repoRoot;
  }

  knownRootFor(dir: string): string | undefined {
    for (let candidate = dir; ; candidate = path.dirname(candidate)) {
      const root = this.rootByDir.get(candidate);
      if (root) {
        this.rootByDir.set(dir, root);
        return root;
      }
      // An unmapped .git is a nested repo or submodule not resolved yet.
      if (hasOwnGitEntry(candidate) || isFilesystemRoot(candidate)) return undefined;
    }
  }

  setActive(repoRoot: string, branch: string, repoCtx?: RepoContext): void {
    this.branchSeq++;
    const freshStamp =
      this.lastFreshHeadStamp?.repoRoot === repoRoot && this.lastFreshHeadStamp.branch === branch
        ? this.lastFreshHeadStamp.stamp
        : undefined;
    this.lastFreshHeadStamp = undefined;
    if (freshStamp) {
      this.headWhenBranchRead = freshStamp;
    } else if (repoRoot !== this.activeRoot || branch !== this.activeBranch) {
      this.headWhenBranchRead = undefined;
    }
    this.updateActive(repoRoot, branch, repoCtx);
  }

  clearCache(): void {
    this.branchSeq++;
    this.rootByDir.clear();
    this.cachedGithubContext = undefined;
    this.lastFreshHeadStamp = undefined;
    this.inFlightBranchSync = undefined;
  }

  // Runs before every command, resume, and tree load, so git runs only when HEAD changed since the last read.
  async syncCheckedOutBranch(): Promise<boolean> {
    const root = this.activeRoot;
    if (!root) return false;
    const head = headStampOf(root);
    if (head && head === this.headWhenBranchRead) return false;
    const seq = this.branchSeq;
    if (
      this.inFlightBranchSync &&
      this.inFlightBranchSync.root === root &&
      this.inFlightBranchSync.head === head &&
      this.inFlightBranchSync.seq === seq
    ) {
      return this.inFlightBranchSync.promise;
    }
    const promise = (async () => {
      const branch = await getLocalBranch(root).catch(() => undefined);
      if (!branch || this.activeRoot !== root || this.branchSeq !== seq) return false;
      this.headWhenBranchRead = head;
      this.lastFreshHeadStamp = undefined;
      const changed = this.updateActive(root, branch);
      if (changed) this.onRepoOrBranchChanged();
      return changed;
    })().finally(() => {
      if (this.inFlightBranchSync?.promise === promise) this.inFlightBranchSync = undefined;
    });
    this.inFlightBranchSync = { root, head, seq, promise };
    return promise;
  }

  private updateActive(repoRoot: string, branch: string, repoCtx?: RepoContext): boolean {
    const changed = this.activeRoot !== repoRoot || this.activeBranch !== branch;
    this.updateCachedGithubContext(repoRoot, branch, repoCtx);
    this.activeRoot = repoRoot;
    this.activeBranch = branch;
    return changed;
  }

  // Always the active repo, never whichever workspace folder is open.
  async githubContext(): Promise<RepoContext | undefined> {
    const root = this.activeRoot;
    if (!root) return undefined;
    const cached = this.cachedGithubContext;
    // Commits and pulls move HEAD without changing the branch: re-read it for every PR lookup.
    if (cached?.repoRoot === root) {
      const headSha = await getHeadSha(root).catch(() => cached.headSha);
      return { ...cached, headSha };
    }
    const preReadStamp = headStampOf(root);
    const repoContext = await getRepoContext(root).catch(() => undefined);
    if (repoContext && this.activeRoot === root) {
      this.cachedGithubContext = repoContext;
      if (preReadStamp) {
        this.lastFreshHeadStamp = { repoRoot: repoContext.repoRoot, branch: repoContext.branch, stamp: preReadStamp };
      }
    }
    return repoContext;
  }

  private isLatestSwitch(switchId: number): boolean {
    return switchId === this.latestSwitchId;
  }

  // Concurrent lookups for one folder (startup, editor change, detection) share one git run.
  private sharedLookup(dir: string, knownRoot: string | undefined): Promise<RepoLookup | undefined> {
    const inFlight = this.inFlightLookupByDir.get(dir);
    if (inFlight) return inFlight;
    const lookup = lookupRepo(dir, knownRoot).finally(() => this.inFlightLookupByDir.delete(dir));
    this.inFlightLookupByDir.set(dir, lookup);
    return lookup;
  }

  private remember(dir: string, repoRoot: string): void {
    this.rootByDir.set(dir, repoRoot);
    this.rootByDir.set(repoRoot, repoRoot);
    for (const workspaceFolder of vscode.workspace.workspaceFolders ?? []) {
      const folderPath = workspaceFolder.uri.fsPath;
      if (isSameOrInside(dir, folderPath)) this.rootByDir.set(folderPath, repoRoot);
    }
  }

  private updateCachedGithubContext(repoRoot: string, branch: string, freshContext: RepoContext | undefined): void {
    if (freshContext) {
      this.cachedGithubContext = freshContext;
      return;
    }
    const cached = this.cachedGithubContext;
    if (cached?.repoRoot !== repoRoot || cached?.branch !== branch) this.cachedGithubContext = undefined;
  }
}
