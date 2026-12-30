import * as path from 'node:path';
import * as vscode from 'vscode';
import { errorMessage } from '../core/errors';
import { toPosixPath } from '../core/diff';
import { normalizeRepoRelativePath, readFileAtGitRef, type RepoContext } from '../core/gitCli';
import { GitHubClient } from '../core/githubClient';
import { PrCache } from '../core/prCache';
import { carryOverComments, type HeadChangeFile } from '../core/reviewCarryOver';
import { localReviewKey, prReviewKey, ReviewStore } from '../core/reviewStore';
import type { PendingComment, PrCommentsSnapshot, PrContext, PrMergeBase } from '../core/types';
import { LocalDrift } from './localDrift';
import { resolveActiveWorkspacePath } from './prSession';
import { branchKeyOf, RepoTracker } from './repoTracker';
import { createVscodeTokenResolver, type TokenResolver } from './tokenResolver';
import { isFileScheme, secretStorageIfSupported, uriOf, userSettingList } from './vscodeCompat';

export interface ReviewUi {
  refreshAll(): void;
  refreshEditors(): void;
  refreshFile(filePath: string): void;
  refreshMarksAndTree(): void;
  refreshComments(): void;
}

export class ReviewSession {
  readonly store: ReviewStore;
  readonly prCache: PrCache;
  readonly tokens: TokenResolver;
  readonly github: GitHubClient;
  readonly drift: LocalDrift;
  readonly repo = new RepoTracker(() => this.clearPr());
  // GitHub's review comments are loaded separately and kept here for the active PR.
  private prCommentsKey: string | undefined;
  private prComments: PrCommentsSnapshot | undefined;
  private fetchedUrls: Set<string> = new Set();
  // Comments posted this session before the next GitHub comments refresh catches up.
  private readonly postedThisSession = new Map<string, PendingComment[]>();
  // Last-known GitHub viewerViewedState === 'VIEWED' paths for active PR (used by Reset & markFileUnreviewed).
  private readonly lastKnownViewedPaths = new Map<string, Set<string>>();
  // Monotonic edit sequence per reviewKey/file so stale inbound viewed snapshots never overwrite newer local toggles.
  private editSeq = 0;
  private readonly lastEditedSeqByKey = new Map<string, Map<string, number>>();
  private onPrCleared: (() => void) | undefined;
  private readonly prInvalidatedListeners: Array<() => void> = [];
  private loadedPr: PrContext | undefined;
  // Menus show their PR-only buttons by this context key.
  private set _pr(pr: PrContext | undefined) {
    if (Boolean(pr) !== Boolean(this.loadedPr)) {
      void vscode.commands.executeCommand('setContext', 'prReview.hasPr', Boolean(pr));
    }
    this.loadedPr = pr;
  }
  private get _pr(): PrContext | undefined {
    return this.loadedPr;
  }
  private _lookedUpBranchKey: string | undefined;

  constructor(context: vscode.ExtensionContext, onLinesMoved: (filePath: string) => void) {
    this.store = new ReviewStore(context.workspaceState, undefined, (error) => {
      vscode.window.showWarningMessage(
        `Could not save review progress (${errorMessage(error)}). This window keeps it and saves it again with your next change.`
      );
    });
    this.prCache = new PrCache(context.workspaceState);
    void this.prCache.removeLegacyVersions();
    this.tokens = createVscodeTokenResolver(vscode, secretStorageIfSupported(context));
    this.github = new GitHubClient(
      {
        getToken: () => this.tokens.getToken(),
        onUnauthorized: () => this.tokens.handleUnauthorized(),
      },
      undefined,
      () => userSettingList('skipWrappers')
    );
    this.drift = new LocalDrift({
      getPr: () => this.pr,
      fileKeyOf: (document) => this.fileKeyOf(document),
      readPrText: (pr, filePath) => this.readFileAtPrHead(pr, filePath),
      onChanged: onLinesMoved,
    });
  }

  get pr(): PrContext | undefined {
    return this._pr;
  }

  hasLookedUp(branchKey: string): boolean {
    return this._lookedUpBranchKey === branchKey;
  }

  resetLookup(): void {
    this._lookedUpBranchKey = undefined;
  }

  markLookedUp(branchKey: string): void {
    this._lookedUpBranchKey = branchKey;
  }

  setOnPrCleared(listener: () => void): void {
    this.onPrCleared = listener;
  }

  onPrInvalidated(listener: () => void): void {
    this.prInvalidatedListeners.push(listener);
  }

  activateCachedPr(branchKey: string, pr: PrContext): void {
    this.dropIfDifferentPr(pr);
    this._pr = pr;
    this._lookedUpBranchKey = branchKey;
  }

  activatePr(repo: RepoContext, pr: PrContext): void {
    this.dropIfDifferentPr(pr);
    this.repo.setActive(repo.repoRoot, repo.branch, repo);
    this._pr = pr;
    this._lookedUpBranchKey = branchKeyOf(repo.repoRoot, repo.branch);
  }

  recordMergeBase(owner: string, repo: string, pullNumber: number, mergeBase: PrMergeBase): void {
    const active = this._pr;
    if (!active) return;
    if (active.owner !== owner || active.repo !== repo || active.pullNumber !== pullNumber) return;
    const base = active.baseSha || active.baseRef;
    if (mergeBase.base !== base || mergeBase.head !== active.headSha) return;
    const activeBranchKey = this.repo.branchKey();
    if (!activeBranchKey || this._lookedUpBranchKey !== activeBranchKey) return;
    this._pr = { ...active, mergeBase };
    void this.prCache.set(activeBranchKey, this._pr).catch(() => undefined);
  }

  activateLocalMode(repo: RepoContext): void {
    this.repo.setActive(repo.repoRoot, repo.branch, repo);
    this._pr = undefined;
    this.clearActivePrData();
    this._lookedUpBranchKey = branchKeyOf(repo.repoRoot, repo.branch);
  }

  clearPr({ keepLookup = false } = {}): void {
    this._pr = undefined;
    this.clearActivePrData();
    if (!keepLookup) this._lookedUpBranchKey = undefined;
  }

  getPrComments(): PrCommentsSnapshot | undefined {
    if (!this._pr || this.prCommentsKey !== prReviewKey(this._pr)) return undefined;
    return this.prComments;
  }

  setPrComments(reviewKey: string, snapshot: PrCommentsSnapshot): void {
    if (!this._pr || prReviewKey(this._pr) !== reviewKey) return;
    this.prCommentsKey = reviewKey;
    this.prComments = snapshot;
    this.fetchedUrls = collectCommentUrls(snapshot);
  }

  clearPrComments(): void {
    this.prCommentsKey = undefined;
    this.prComments = undefined;
    this.fetchedUrls.clear();
  }

  private clearActivePrData(options?: { preserveEditSeq?: boolean }): void {
    this.clearPrComments();
    this.lastKnownViewedPaths.clear();
    if (!options?.preserveEditSeq) this.lastEditedSeqByKey.clear();
    this.onPrCleared?.();
    for (const listener of this.prInvalidatedListeners) listener();
  }

  private dropIfDifferentPr(pr: PrContext): void {
    const nextKey = prReviewKey(pr);
    const activeKey = this._pr ? prReviewKey(this._pr) : undefined;
    const headChanged = Boolean(this._pr && this._pr.headSha !== pr.headSha);
    if (this.prCommentsKey && (this.prCommentsKey !== nextKey || headChanged)) this.clearPrComments();
    if (activeKey && (activeKey !== nextKey || headChanged)) {
      this.clearActivePrData({ preserveEditSeq: activeKey === nextKey });
    }
  }

  getLastKnownViewedPaths(reviewKey: string): ReadonlySet<string> | undefined {
    return this.lastKnownViewedPaths.get(reviewKey);
  }

  setLastKnownViewedPaths(reviewKey: string, viewedPaths: ReadonlySet<string>): void {
    if (!this._pr || prReviewKey(this._pr) !== reviewKey) return;
    this.lastKnownViewedPaths.set(reviewKey, new Set(viewedPaths));
  }

  mergeLastKnownViewedPaths(
    reviewKey: string,
    snapshot: { viewedPaths: ReadonlySet<string>; complete: boolean },
    skipPaths: ReadonlySet<string>
  ): void {
    if (!this._pr || prReviewKey(this._pr) !== reviewKey) return;
    const previous = this.lastKnownViewedPaths.get(reviewKey);
    if (snapshot.complete) {
      const next = new Set<string>();
      for (const filePath of snapshot.viewedPaths) {
        if (!skipPaths.has(filePath)) next.add(filePath);
      }
      if (previous) {
        for (const filePath of previous) {
          if (skipPaths.has(filePath)) next.add(filePath);
        }
      }
      this.lastKnownViewedPaths.set(reviewKey, next);
      return;
    }
    const merged = new Set(previous);
    for (const filePath of snapshot.viewedPaths) {
      if (!skipPaths.has(filePath)) merged.add(filePath);
    }
    this.lastKnownViewedPaths.set(reviewKey, merged);
  }

  removeLastKnownViewedPaths(reviewKey: string, filePaths: Iterable<string>): void {
    const known = this.lastKnownViewedPaths.get(reviewKey);
    if (!known) return;
    for (const filePath of filePaths) known.delete(filePath);
  }

  clearLastKnownViewedPaths(reviewKey: string): void {
    this.lastKnownViewedPaths.delete(reviewKey);
  }

  currentEditSeq(): number {
    return this.editSeq;
  }

  recordFileEdit(filePath: string, reviewKey = this.reviewKey()): void {
    let map = this.lastEditedSeqByKey.get(reviewKey);
    if (!map) {
      map = new Map();
      this.lastEditedSeqByKey.set(reviewKey, map);
    }
    map.set(filePath, ++this.editSeq);
  }

  recordFilesEdited(filePaths: Iterable<string>, reviewKey = this.reviewKey()): void {
    for (const filePath of filePaths) this.recordFileEdit(filePath, reviewKey);
  }

  filesEditedSince(reviewKey: string, seq: number): Set<string> {
    const edited = new Set<string>();
    const map = this.lastEditedSeqByKey.get(reviewKey);
    if (!map) return edited;
    for (const [filePath, fileSeq] of map) {
      if (fileSeq > seq) edited.add(filePath);
    }
    return edited;
  }

  reviewKey(): string {
    return this._pr ? prReviewKey(this._pr) : localReviewKey(this.repo.branch);
  }

  shownComments(reviewKey = this.reviewKey()): { reviewKey: string; comments: readonly PendingComment[] } {
    const pending = this.store.getPendingComments(reviewKey);
    const posted = this.postedThisSession.get(reviewKey);
    if (!posted || posted.length === 0) return { reviewKey, comments: pending };
    const urls = this.prCommentsKey === reviewKey ? this.fetchedUrls : undefined;
    const unreflectedPosted =
      !urls || urls.size === 0 ? posted : posted.filter((comment) => !comment.url || !urls.has(comment.url));
    if (unreflectedPosted.length === 0) return { reviewKey, comments: pending };
    return { reviewKey, comments: [...pending, ...unreflectedPosted] };
  }

  recordPostedComment(reviewKey: string, comment: PendingComment): void {
    const posted = this.postedThisSession.get(reviewKey) ?? [];
    this.postedThisSession.set(reviewKey, [...posted, comment]);
  }

  movePostedComments(reviewKey: string, changes: readonly HeadChangeFile[]): void {
    const posted = this.postedThisSession.get(reviewKey);
    if (posted) this.postedThisSession.set(reviewKey, carryOverComments(posted, changes));
  }

  clearPostedComments(reviewKey: string): void {
    this.postedThisSession.delete(reviewKey);
  }

  fileKeyOf(documentOrUri: vscode.TextDocument | vscode.Uri): string | undefined {
    const uri = uriOf(documentOrUri);
    if (!isFileScheme(uri)) return undefined;
    if (!uri.fsPath) return undefined;
    const root = this.repo.knownRootFor(path.dirname(uri.fsPath)) ?? this.repo.root;
    if (!root) return toPosixPath(vscode.workspace.asRelativePath(uri));
    return pathInsideRepo(root, uri.fsPath);
  }

  rootOrWorkspace(): string | undefined {
    return this.repo.root ?? resolveActiveWorkspacePath();
  }

  openDocuments(): readonly vscode.TextDocument[] {
    return vscode.workspace.textDocuments;
  }

  openDocumentFor(filePath: string): vscode.TextDocument | undefined {
    return this.openDocuments().find((document) => this.fileKeyOf(document) === filePath);
  }

  async openFile(filePath: string): Promise<vscode.TextDocument> {
    const alreadyOpen = this.openDocumentFor(filePath);
    if (alreadyOpen) return alreadyOpen;
    const root = this.rootOrWorkspace();
    if (!root) throw new Error('No repository root available to open file.');
    return vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, filePath)));
  }

  async switchToActiveEditorRepo(): Promise<void> {
    await this.switchToUriRepo(vscode.window.activeTextEditor?.document.uri);
  }

  async switchToUriRepo(uri: vscode.Uri | undefined): Promise<void> {
    if (!isFileScheme(uri)) {
      if (!this.repo.root) await this.repo.switchTo(undefined);
      return;
    }
    await this.repo.switchTo(uri!.fsPath);
  }

  /** From local git, or from GitHub when the commit is not fetched; never the working copy. */
  async readFileAtPrHead(pr: PrContext, filePath: string): Promise<string> {
    const localCopy = this.repo.root ? await readFileAtGitRef(this.repo.root, [pr.headSha], filePath) : undefined;
    return localCopy ?? this.github.getFileContentAtRef(pr.owner, pr.repo, filePath, pr.headSha);
  }
}

function pathInsideRepo(root: string, fsPath: string): string | undefined {
  const relativePath = normalizeRepoRelativePath(root, fsPath);
  const isOutsideRepo = relativePath === '..' || relativePath.startsWith('../');
  return isOutsideRepo ? undefined : relativePath;
}

function collectCommentUrls(snapshot: PrCommentsSnapshot): Set<string> {
  const urls = new Set<string>();
  for (const thread of snapshot.threads) {
    for (const comment of thread.comments) {
      if (comment.url) urls.add(comment.url);
    }
  }
  return urls;
}
