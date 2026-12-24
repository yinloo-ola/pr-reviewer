import * as vscode from 'vscode';
import { errorMessage } from '../core/errors';
import type { HeadChangeFile } from '../core/reviewCarryOver';
import { prReviewKey, localReviewKey } from '../core/reviewStore';
import type { PrCommentsSnapshot, PrContext, ViewedFilesSnapshot } from '../core/types';
import { detectPrSession, type PrSessionResult, selectPrInteractively } from './prSession';
import { branchKeyOf } from './repoTracker';
import type { RepoContext } from '../core/gitCli';
import { GITHUB_PR_MAX_LISTED_FILES } from '../core/githubClient';
import type { ReviewSession, ReviewUi } from './reviewSession';
import { uriOf } from './vscodeCompat';

export interface HeadChanges {
  fromSha: string;
  files: readonly HeadChangeFile[];
}

interface HeadSync {
  headChanged: boolean;
  carriedOver?: boolean;
  preservedCount?: number;
  preservedExactPaths?: Set<string>;
}

const GITHUB_FILE_LIST_LIMIT = GITHUB_PR_MAX_LISTED_FILES.toLocaleString('en-US');

function sameMergeBaseTarget(a: PrContext, b: PrContext): boolean {
  return (
    a.owner === b.owner &&
    a.repo === b.repo &&
    a.pullNumber === b.pullNumber &&
    (a.baseSha || a.baseRef) === (b.baseSha || b.baseRef) &&
    a.headSha === b.headSha
  );
}

function commentsSignature(snapshot: PrCommentsSnapshot | undefined): string {
  if (!snapshot || (snapshot.threads.length === 0 && snapshot.generalComments.length === 0)) return '';
  return JSON.stringify({
    t: snapshot.threads.map((thread) => [
      thread.id,
      thread.line,
      thread.isOutdated,
      thread.comments.map((comment) => [comment.id, comment.body, comment.createdAt]),
    ]),
    g: snapshot.generalComments.map((comment) => [comment.id, comment.state, comment.body, comment.createdAt]),
  });
}

export class PrLoader {
  private runningLookup: Promise<void> | undefined;
  private runningCommentsLoad: { key: string; promise: Promise<void> } | undefined;
  private commentsLoadSeq = 0;
  private viewedLoadSeq = 0;
  private onManualRefresh: (() => void) | undefined;
  private readonly announcedDrafts = new Set<string>();
  private readonly announcedTruncation = new Set<string>();

  constructor(
    private readonly session: ReviewSession,
    private readonly ui: ReviewUi
  ) {
    this.session.setOnPrCleared(() => this.invalidateViewedLoad());
    this.session.onPrInvalidated(() => this.invalidateCommentsLoad());
  }

  setOnManualRefresh(listener: () => void): void {
    this.onManualRefresh = listener;
  }

  invalidateViewedLoad(): void {
    this.viewedLoadSeq++;
  }

  invalidateCommentsLoad(): void {
    this.commentsLoadSeq++;
    this.runningCommentsLoad = undefined;
  }

  async ensureDetected(options: { allowInteractiveAuth: boolean }): Promise<void> {
    if (this.runningLookup) return this.waitForRunningLookup(options);
    this.runningLookup = this.lookUpPr(options).finally(() => {
      this.runningLookup = undefined;
    });
    await this.runningLookup;
  }

  async prepareFileAction(docOrUri: vscode.TextDocument | vscode.Uri): Promise<string | undefined> {
    await this.session.switchToUriRepo(uriOf(docOrUri));
    await this.ensureDetected({ allowInteractiveAuth: true });
    return this.session.fileKeyOf(docOrUri);
  }

  async lookUpAgain(): Promise<void> {
    this.session.resetLookup();
    await this.ensureDetected({ allowInteractiveAuth: true });
    this.ui.refreshAll();
  }

  async reload(options?: {
    refreshComments?: boolean;
    syncViewedClear?: boolean;
    skipMergeBaseCarryForward?: boolean;
  }): Promise<void> {
    const pr = this.session.pr;
    const githubRepo = await this.session.repo.githubContext();
    if (!pr || !githubRepo) return;
    const refreshComments = options?.refreshComments ?? true;
    const viewedEditSeq = this.session.currentEditSeq();
    const commentsPromise = refreshComments
      ? this.session.github.fetchPrComments(pr.owner, pr.repo, pr.pullNumber)
      : undefined;
    const viewedFilesPromise = this.session.github.fetchViewedFilePaths(pr.owner, pr.repo, pr.pullNumber);
    commentsPromise?.catch(() => undefined);
    viewedFilesPromise.catch(() => undefined);
    const refreshed = await this.session.github.loadPrContext(pr.owner, pr.repo, pr.pullNumber);
    await this.adopt(
      { repo: githubRepo, pr: refreshed, commentsPromise, viewedFilesPromise },
      {
        forceComments: refreshComments,
        skipComments: !refreshComments,
        viewedEditSeq,
        syncViewedClear: options?.syncViewedClear,
        skipMergeBaseCarryForward: options?.skipMergeBaseCarryForward,
      }
    );
    this.ui.refreshAll();
  }

  ensureCommentsLoaded(): void {
    const pr = this.session.pr;
    if (!pr || this.session.getPrComments()) return;
    void this.loadCommentsFor(pr);
  }

  async refresh(): Promise<void> {
    if (!this.session.pr) return this.lookUpAgain();
    this.onManualRefresh?.();
    try {
      await this.reload({ syncViewedClear: true, skipMergeBaseCarryForward: true });
    } catch (error) {
      vscode.window.showWarningMessage(`Could not refresh PR from GitHub (${errorMessage(error)}).`);
      this.ui.refreshAll();
    }
  }

  async openOnGitHub(): Promise<void> {
    await this.ensureDetected({ allowInteractiveAuth: true });
    const pr = this.session.pr;
    if (!pr) {
      vscode.window.showInformationMessage('No pull request is loaded for this branch.');
      return;
    }
    await vscode.env.openExternal(vscode.Uri.parse(`https://github.com/${pr.owner}/${pr.repo}/pull/${pr.pullNumber}`));
  }

  async select(): Promise<void> {
    try {
      await this.selectInteractively();
    } catch (error) {
      vscode.window.showErrorMessage(errorMessage(error));
    }
  }

  private async waitForRunningLookup(options: { allowInteractiveAuth: boolean }): Promise<void> {
    await this.runningLookup;
    // A silent tree-load lookup may have skipped for lack of a token; a user command still gets its prompt.
    const silentLookupFoundNothing = options.allowInteractiveAuth && !this.session.pr;
    if (silentLookupFoundNothing) return this.ensureDetected(options);
  }

  private async lookUpPr(options: { allowInteractiveAuth: boolean }): Promise<void> {
    const { repo } = this.session;
    await this.session.switchToActiveEditorRepo();
    if (!repo.root) return;
    await repo.syncCheckedOutBranch();
    if (this.session.pr) return;
    const branchKey = repo.branchKey();
    if (!branchKey || this.session.hasLookedUp(branchKey)) return;
    if (!options.allowInteractiveAuth && !(await this.session.tokens.hasNonInteractiveToken())) return;
    // The editor may have moved to another repo during an await; never apply a result to the wrong repo.
    if (repo.branchKey() !== branchKey) return;
    if (this.useCachedPr(branchKey)) return;
    await this.detectPr(branchKey);
  }

  private useCachedPr(branchKey: string): boolean {
    // Stale-while-revalidate: show the cached PR at once, then check GitHub quietly.
    const cachedPr = this.session.prCache.get(branchKey);
    if (!cachedPr) return false;
    this.session.activateCachedPr(branchKey, cachedPr);
    void this.revalidate(branchKey).catch(() => undefined);
    return true;
  }

  private async detectPr(branchKey: string): Promise<void> {
    const githubRepo = await this.session.repo.githubContext();
    const viewedEditSeq = this.session.currentEditSeq();
    const detected = githubRepo ? await detectPrSession(this.session.github, githubRepo) : undefined;
    if (this.session.repo.branchKey() !== branchKey) return;
    this.session.markLookedUp(branchKey);
    if (!detected) return;
    try {
      await this.adopt(detected, { viewedEditSeq });
    } catch (error) {
      vscode.window.showWarningMessage(
        `Could not load PR #${detected.pr?.pullNumber} (${errorMessage(error)}). Your review marks are kept; refresh to try again.`
      );
      return;
    }
    this.ui.refreshEditors();
  }

  private isStillActiveSession(branchKey: string, expectedPullNumber: number | undefined): boolean {
    return this.session.repo.branchKey() === branchKey && this.session.pr?.pullNumber === expectedPullNumber;
  }

  private async revalidate(branchKey: string): Promise<void> {
    const previous = this.session.pr;
    const githubRepo = await this.session.repo.githubContext();
    if (!githubRepo) return;
    const viewedEditSeq = this.session.currentEditSeq();
    const detected = await detectPrSession(this.session.github, githubRepo, { quiet: true });
    if (!this.isStillActiveSession(branchKey, previous?.pullNumber) || !detected) return;
    // The branch leading to no PR does not mean it closed: it may have been picked from another branch.
    const branchFoundNoPr = !detected.pr && !detected.lookupFailed;
    const reloaded = branchFoundNoPr ? await this.reloadIfStillOpen(previous, branchKey) : undefined;
    const pr = branchFoundNoPr ? reloaded?.pr : detected.pr;
    const viewedFilesPromise = branchFoundNoPr ? reloaded?.viewedFilesPromise : detected.viewedFilesPromise;
    if (pr && this.isStillActiveSession(branchKey, previous?.pullNumber)) {
      await this.adoptInBackground(detected.repo, pr, previous, detected.commentsPromise, viewedFilesPromise, viewedEditSeq);
    }
  }

  private async reloadIfStillOpen(
    previous: PrContext | undefined,
    branchKey: string
  ): Promise<{ pr: PrContext; viewedFilesPromise?: Promise<ViewedFilesSnapshot> } | undefined> {
    if (!previous) return undefined;
    const { github } = this.session;
    const openPr = await github.getOpenPr(previous.owner, previous.repo, previous.pullNumber);
    if (!this.isStillActiveSession(branchKey, previous.pullNumber)) return undefined;
    if (openPr) {
      const viewedFilesPromise = github.fetchViewedFilePaths(previous.owner, previous.repo, previous.pullNumber);
      viewedFilesPromise.catch(() => undefined);
      const pr = await github.loadPrContext(previous.owner, previous.repo, openPr);
      return { pr, viewedFilesPromise };
    }
    await this.forgetClosedPr(previous, branchKey);
    return undefined;
  }

  // Unsent comments are kept even when the PR is gone.
  private async forgetClosedPr(closedPr: PrContext, branchKey: string): Promise<void> {
    const reviewKey = prReviewKey(closedPr);
    this.invalidateViewedLoad();
    this.session.clearPr({ keepLookup: true });
    this.session.clearPostedComments(reviewKey);
    await this.session.prCache.delete(branchKey);
    await this.session.store.deleteIfNoPendingComments(reviewKey);
    this.ui.refreshAll();
  }

  private async adoptInBackground(
    repo: RepoContext,
    pr: PrContext,
    previous: PrContext | undefined,
    commentsPromise?: Promise<PrCommentsSnapshot>,
    viewedFilesPromise?: Promise<ViewedFilesSnapshot>,
    viewedEditSeq?: number
  ): Promise<void> {
    const changed = pr.headSha !== previous?.headSha || pr.files.size !== previous?.files.size;
    await this.adopt({ repo, pr, commentsPromise, viewedFilesPromise }, { viewedEditSeq });
    if (changed) this.ui.refreshAll();
  }

  private async selectInteractively(): Promise<void> {
    const githubRepo = await this.session.repo.githubContext();
    if (this.session.repo.root && !githubRepo) {
      vscode.window.showErrorMessage(`${this.session.repo.root} has no GitHub origin remote to list PRs from.`);
      return;
    }
    const viewedEditSeq = this.session.currentEditSeq();
    const selected = await selectPrInteractively(this.session.github, githubRepo);
    if (!selected) return;
    await this.adopt(selected, { viewedEditSeq });
    this.ui.refreshAll();
    if (selected.pr) {
      const { pullNumber, owner, repo } = selected.pr;
      vscode.window.showInformationMessage(`Connected to PR #${pullNumber} (${owner}/${repo})`);
    }
  }

  private async adopt(
    { repo, pr, commentsPromise, viewedFilesPromise }: PrSessionResult,
    options?: {
      forceComments?: boolean;
      skipComments?: boolean;
      viewedEditSeq?: number;
      syncViewedClear?: boolean;
      skipMergeBaseCarryForward?: boolean;
    }
  ): Promise<void> {
    if (!pr) {
      this.invalidateViewedLoad();
      this.session.activateLocalMode(repo);
      return;
    }
    // Marks move to the new head before it becomes active, so marks made meanwhile are not shifted twice. A
    // failed compare throws here and changes nothing: the marks wait for the next refresh instead of resetting.
    const reviewKey = prReviewKey(pr);
    const changes = await this.changesSinceReviewedHead(reviewKey, pr);
    const headSync = await this.session.store.syncPrHead(reviewKey, pr.headSha, changes, pr.files);
    if (headSync.carriedOver && changes) this.session.movePostedComments(reviewKey, changes.files);
    const livePr = this.session.pr;
    const nextPr =
      !options?.skipMergeBaseCarryForward && !pr.mergeBase && livePr?.mergeBase && sameMergeBaseTarget(livePr, pr)
        ? { ...pr, mergeBase: livePr.mergeBase }
        : pr;
    this.session.activatePr(repo, nextPr);
    await this.session.prCache.set(branchKeyOf(repo.repoRoot, repo.branch), nextPr);
    if (!options?.skipComments) {
      void this.loadCommentsFor(pr, { force: options?.forceComments, prefetched: commentsPromise });
    }
    if (viewedFilesPromise) {
      void this.applyViewedFilesFor(pr, {
        prefetched: viewedFilesPromise,
        editSeq: options?.viewedEditSeq ?? this.session.currentEditSeq(),
        clearMissingFullyReviewed: Boolean(options?.syncViewedClear),
        preservedExactPaths: headSync.preservedExactPaths,
      });
    }
    this.announceHeadSync(pr, headSync);
    this.announceTruncatedFileList(pr, reviewKey);
    this.announceOfflineDrafts(repo.branch);
  }

  private applyViewedFilesFor(
    pr: PrContext,
    options: {
      prefetched: Promise<ViewedFilesSnapshot>;
      editSeq: number;
      clearMissingFullyReviewed: boolean;
      preservedExactPaths?: ReadonlySet<string>;
    }
  ): Promise<void> {
    const reviewKey = prReviewKey(pr);
    const seq = ++this.viewedLoadSeq;
    return options.prefetched
      .then(async (snapshot) => {
        if (seq !== this.viewedLoadSeq) return;
        if (!this.session.pr || prReviewKey(this.session.pr) !== reviewKey) return;
        if (!snapshot.headSha || snapshot.headSha !== pr.headSha) return;
        const skipPaths = this.session.filesEditedSince(reviewKey, options.editSeq);
        this.session.mergeLastKnownViewedPaths(reviewKey, snapshot, skipPaths);
        const { added, cleared } = await this.session.store.syncGitHubViewedFiles(reviewKey, snapshot, pr.files, {
          clearMissingFullyReviewed: options.clearMissingFullyReviewed && snapshot.complete,
          preservedExactPaths: options.preservedExactPaths,
          skipPaths,
        });
        if (seq !== this.viewedLoadSeq) return;
        if (added.length > 0 || cleared.length > 0) {
          this.ui.refreshMarksAndTree();
        }
      })
      .catch((error) => {
        console.warn(`PR Review: could not load viewed state for PR #${pr.pullNumber}: ${errorMessage(error)}`);
      });
  }

  private loadCommentsFor(
    pr: PrContext,
    options?: { force?: boolean; prefetched?: Promise<PrCommentsSnapshot> }
  ): Promise<void> {
    const reviewKey = prReviewKey(pr);
    if (!options?.force && !options?.prefetched && this.runningCommentsLoad?.key === reviewKey) {
      return this.runningCommentsLoad.promise;
    }
    const seq = ++this.commentsLoadSeq;
    const source = options?.prefetched ?? this.session.github.fetchPrComments(pr.owner, pr.repo, pr.pullNumber);
    const promise = source
      .then((snapshot) => {
        if (seq !== this.commentsLoadSeq) return;
        if (!this.session.pr || prReviewKey(this.session.pr) !== reviewKey) return;
        const previousSig = commentsSignature(this.session.getPrComments());
        this.session.setPrComments(reviewKey, snapshot);
        if (commentsSignature(snapshot) !== previousSig) {
          this.ui.refreshComments();
        }
      })
      .catch((error) => {
        // Comments are supplementary: keep the PR loaded and retry on the next refresh.
        console.warn(`PR Review: could not load comments for PR #${pr.pullNumber}: ${errorMessage(error)}`);
      })
      .finally(() => {
        if (this.runningCommentsLoad?.promise === promise) {
          this.runningCommentsLoad = undefined;
        }
      });
    this.runningCommentsLoad = { key: reviewKey, promise };
    return promise;
  }

  private async changesSinceReviewedHead(reviewKey: string, pr: PrContext): Promise<HeadChanges | undefined> {
    const reviewedSha = this.session.store.getStateView(reviewKey).headSha;
    if (!reviewedSha || reviewedSha === pr.headSha) return undefined;
    const files = await this.session.github.compareHeads(pr.owner, pr.repo, reviewedSha, pr.headSha);
    return files && { fromSha: reviewedSha, files };
  }

  private announceHeadSync(pr: PrContext, { headChanged, carriedOver, preservedCount }: HeadSync): void {
    if (!headChanged) return;
    if (carriedOver) {
      vscode.window.showInformationMessage(
        `PR #${pr.pullNumber} has new commits — review marks and pending comments moved with unchanged code; changed lines need review again.`
      );
      return;
    }
    const preserved = preservedCount ?? 0;
    const message =
      preserved > 0
        ? `PR #${pr.pullNumber} history was rewritten — kept marks for ${preserved} unchanged file(s); changed files were reset and pending comments were preserved.`
        : `PR #${pr.pullNumber} history was rewritten (or its new commits could not be compared) — reviewed markers were reset; pending comments were preserved.`;
    vscode.window.showInformationMessage(message);
  }

  private announceTruncatedFileList(pr: PrContext, reviewKey: string): void {
    if (!pr.filesTruncated || this.announcedTruncation.has(reviewKey)) return;
    this.announcedTruncation.add(reviewKey);
    vscode.window.showWarningMessage(
      `PR #${pr.pullNumber} changes more than ${GITHUB_FILE_LIST_LIMIT} files. GitHub only lists the first ${GITHUB_FILE_LIST_LIMIT}, so the rest are not shown here; review them on GitHub.`
    );
  }

  private announceOfflineDrafts(branch: string): void {
    const localKey = localReviewKey(branch);
    const offlineComments = this.session.store.getPendingComments(localKey);
    if (offlineComments.length === 0 || this.announcedDrafts.has(localKey)) return;
    this.announcedDrafts.add(localKey);
    vscode.window.showInformationMessage(
      `Note: ${offlineComments.length} offline draft comment(s) remain saved under local:${branch}.`
    );
  }
}
