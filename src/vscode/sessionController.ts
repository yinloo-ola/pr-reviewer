import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { intersectSortedRanges, rangesOfLines } from '../core/rangeMath';
import type { FileReviewSummary, LineRange } from '../core/types';
import { PR_BASE_SCHEME } from './baseContentProvider';
import { PR_COMMENTS_SCHEME } from './prCommentsProvider';
import { CommentWorkflow } from './commentWorkflow';
import { DecorationManager } from './decorations';
import { FileOpener } from './fileOpener';
import { PrLoader } from './prLoader';
import { ReviewMarking, type ReviewTarget } from './reviewMarking';
import { ReviewProgress } from './reviewProgress';
import { ReviewSession, type ReviewUi } from './reviewSession';
import { ReviewTreeProvider, type PrCommentOpenTarget } from './reviewTree';
import {
  getActiveTabInputsIfSupported,
  getAllOpenEditors,
  isFileScheme,
  onDidChangeTabsIfSupported,
  partialWorkspaceApi,
  treeViewHasVisibilityApi,
} from './vscodeCompat';

function isDiffTabWithBaseScheme(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false;
  const candidate = input as { original?: { scheme?: string }; modified?: { scheme?: string } };
  return candidate.original?.scheme === PR_BASE_SCHEME || candidate.modified?.scheme === PR_BASE_SCHEME;
}

function modifiedUriOfDiffTab(input: unknown): vscode.Uri | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const candidate = input as { original?: { scheme?: string }; modified?: vscode.Uri };
  return candidate.original?.scheme === PR_BASE_SCHEME ? candidate.modified : undefined;
}

export class ReviewSessionController implements ReviewUi, vscode.Disposable {
  readonly treeProvider: ReviewTreeProvider;
  private readonly session: ReviewSession;
  private readonly loader: PrLoader;
  private readonly progress: ReviewProgress;
  private readonly decorations: DecorationManager;
  private readonly comments: CommentWorkflow;
  private readonly marking: ReviewMarking;
  private readonly opener: FileOpener;
  private readonly treeView: vscode.TreeView<unknown>;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly plainReviewFiles = new Set<string>();
  private readonly tracksTreeVisibility: boolean;
  private treeVisible: boolean;
  private active: boolean;
  private clearedTree = false;
  private inFlightFileOpens = 0;
  private activitySeq = 0;
  private pendingResumePromise: Promise<void> | undefined;

  constructor(context: vscode.ExtensionContext) {
    this.session = new ReviewSession(context, (filePath) => this.redrawMovedLines(filePath));
    this.loader = new PrLoader(this.session, this);
    // Tree loads run unprompted at startup; only user commands may ask for a token.
    this.progress = new ReviewProgress(this.session, () => this.loader.ensureDetected({ allowInteractiveAuth: false }));
    this.decorations = this.createDecorations();
    this.comments = new CommentWorkflow(this.session, this.loader);
    this.marking = new ReviewMarking(this.session, this.loader, this.progress, this);
    this.treeProvider = new ReviewTreeProvider(
      () => this.progress.allSummaries(),
      (summaries) => this.showProgressInTreeHeader(summaries),
      {
        displayRangesOf: (filePath, prRanges) => this.session.drift.displayRangesOf(filePath, prRanges),
        ensureFileMapped: (filePath) => this.ensureFileMapped(filePath),
      },
      () => this.session.getPrComments()
    );
    this.opener = new FileOpener(this.session, this.progress, this.decorations, {
      beforeOpen: () => this.ensureBranchSyncedBeforeOpen(),
      beginEditorSwitch: () => this.beginEditorSwitch(),
      onPlainEditorPreparing: (filePath) => {
        const wasPresent = this.plainReviewFiles.has(filePath);
        this.plainReviewFiles.add(filePath);
        this.syncActivityState();
        return !wasPresent;
      },
      onPlainEditorFailed: (filePath, wasNewlyAdded) => {
        if (wasNewlyAdded) this.plainReviewFiles.delete(filePath);
        this.syncActivityState();
      },
    });
    this.session.onPrInvalidated(() => this.opener.clearBaseCache());
    this.loader.setOnManualRefresh(() => this.opener.clearBaseCache());
    this.treeView = vscode.window.createTreeView('prReview.reviewTree', {
      treeDataProvider: this.treeProvider,
      showCollapseAll: true,
      canSelectMany: true,
    });
    // Hosts/mocks without TreeView.visible cannot report when the view hides, so stay active there.
    this.tracksTreeVisibility = treeViewHasVisibilityApi(this.treeView);
    this.treeVisible = this.tracksTreeVisibility ? this.treeView.visible : true;
    this.active = this.computeIsActive();
    this.followLabelSetting();
    this.disposables.push(this.opener, this.decorations, this.comments, this.session.drift, this.treeView);
    this.followActivity();
    this.followEditors();
    if (this.active) {
      void this.session.switchToActiveEditorRepo().then(() => {
        if (this.active) this.refreshEditors();
      });
      this.comments.host.syncAll();
    } else {
      this.comments.host.suspend();
    }
  }

  registerCommands(): vscode.Disposable[] {
    const register = <TArgs extends unknown[]>(command: string, handler: (...args: TArgs) => unknown) =>
      vscode.commands.registerCommand(command, handler as (...args: unknown[]) => unknown);
    const registerInActiveRepo = <TArgs extends unknown[]>(
      command: string,
      handler: (...args: TArgs) => unknown
    ) =>
      register(command, async (...args: TArgs) => {
        await this.session.switchToActiveEditorRepo();
        return handler(...args);
      });
    return [
      registerInActiveRepo('prReview.selectPr', () => this.loader.select()),
      register('prReview.markReviewed', () => this.marking.markSelection()),
      registerInActiveRepo('prReview.resetPrState', () => this.marking.reset()),
      register('prReview.addComment', (reply?: vscode.CommentReply) => this.comments.add(reply)),
      registerInActiveRepo('prReview.deleteThreadComment', (threadComment: unknown) =>
        this.comments.deleteFromThread(threadComment)
      ),
      registerInActiveRepo('prReview.managePendingComments', () => this.comments.manage()),
      registerInActiveRepo('prReview.submitReview', () => this.comments.submitReview()),
      registerInActiveRepo('prReview.refreshTree', () => this.loader.refresh()),
      registerInActiveRepo('prReview.openUnreviewed', (filePath: string, focusRange?: LineRange) =>
        this.opener.openUnreviewed(filePath, focusRange)
      ),
      registerInActiveRepo('prReview.toggleFileReviewed', (clicked?: ReviewTarget, selected?: ReviewTarget[]) =>
        this.marking.toggleFiles(clicked, selected)
      ),
      registerInActiveRepo('prReview.markFileReviewed', (clicked?: ReviewTarget, selected?: ReviewTarget[]) =>
        this.marking.setFilesReviewed(true, clicked, selected)
      ),
      registerInActiveRepo('prReview.markFileUnreviewed', (clicked?: ReviewTarget, selected?: ReviewTarget[]) =>
        this.marking.setFilesReviewed(false, clicked, selected)
      ),
      registerInActiveRepo('prReview.openPrOnGitHub', () => this.loader.openOnGitHub()),
      registerInActiveRepo('prReview.openPrComment', (target: PrCommentOpenTarget) => this.opener.openAtLine(target)),
      register('prReview.toggleDiffView', () => this.opener.toggleDiffView()),
    ];
  }

  refreshAll(): void {
    this.session.drift.retryFailedReads();
    this.decorations.refreshAllVisible(true);
    this.comments.host.syncAll();
    this.treeProvider.refresh();
    this.trackVisibleDocuments();
  }

  refreshEditors(): void {
    this.decorations.refreshAllVisible(false);
    this.comments.host.syncVisibleEditorsIfNeeded();
    this.trackVisibleDocuments();
  }

  refreshFile(filePath: string): void {
    this.decorations.refreshFile(filePath);
    const summary = this.progress.summaryFor(filePath);
    if (summary) this.treeProvider.refreshForFile(summary);
    else this.treeProvider.refresh();
  }

  refreshMarksAndTree(): void {
    this.decorations.refreshAllVisible(true);
    this.treeProvider.refresh();
  }

  refreshComments(): void {
    if (!this.active) return;
    this.comments.host.syncAll();
    this.opener.refreshCommentsDocument();
    this.treeProvider.refresh();
  }

  dispose(): void {
    this.active = false;
    this.activitySeq++;
    this.pendingResumePromise = undefined;
    this.loader.invalidateCommentsLoad();
    this.opener.clearBaseCache();
    this.session.clearPrComments();
    this.session.repo.clearCache();
    for (const disposable of this.disposables) disposable.dispose();
  }

  private createDecorations(): DecorationManager {
    const { session } = this;
    return new DecorationManager((document) => session.fileKeyOf(document), {
      getReviewedRanges: (filePath) => {
        const reviewed = session.store.getReviewedRanges(session.reviewKey(), filePath);
        const prFile = session.pr?.files.get(filePath);
        if (!prFile) return reviewed;
        return intersectSortedRanges(reviewed, rangesOfLines(prFile.changedLines));
      },
      getUnreviewedRanges: (filePath) => this.progress.unreviewedRanges(filePath),
      toEditorRanges: (filePath, ranges) => session.drift.editorRangesOf(filePath, ranges),
    });
  }

  private redrawMovedLines(filePath: string): void {
    this.decorations.refreshFile(filePath);
    this.comments.host.refreshPositions(filePath);
    if (!this.treeProvider.hasLoaded || this.treeProvider.isExpanding(filePath)) return;
    const summary = this.progress.summaryFor(filePath);
    if (summary) this.treeProvider.refreshForFile(summary, { onlyIfDisplayChanged: true });
  }

  private async ensureFileMapped(filePath: string): Promise<void> {
    const prFile = this.session.pr?.files.get(filePath);
    if (!prFile || prFile.classification === 'removed') return;
    const openDoc = this.session.openDocumentFor(filePath);
    if (openDoc) {
      await this.session.drift.sync(openDoc);
      return;
    }
    const root = this.session.rootOrWorkspace();
    if (!root) return;
    try {
      const diskText = await readFile(path.join(root, filePath), 'utf8');
      await this.session.drift.syncText(filePath, diskText);
    } catch {
      // Missing or unreadable file on disk: PR line numbers pass through.
    }
  }

  private trackVisibleDocuments(): void {
    if (!this.active) return;
    for (const editor of getAllOpenEditors()) this.session.drift.track(editor.document, 0);
  }

  private computeIsActive(): boolean {
    return this.treeVisible || this.isExtensionEditorVisible();
  }

  private isExtensionEditorVisible(): boolean {
    const activeTabInputs = getActiveTabInputsIfSupported();
    if (activeTabInputs?.some(isDiffTabWithBaseScheme)) return true;
    for (const editor of getAllOpenEditors()) {
      const scheme = editor.document.uri?.scheme;
      if (scheme === PR_BASE_SCHEME || scheme === PR_COMMENTS_SCHEME) return true;
      if (this.plainReviewFiles.size > 0) {
        const key = this.session.fileKeyOf(editor.document);
        if (key && this.plainReviewFiles.has(key)) return true;
      }
    }
    return false;
  }

  private beginEditorSwitch(): () => void {
    this.inFlightFileOpens++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightFileOpens = Math.max(0, this.inFlightFileOpens - 1);
      this.syncActivityState();
    };
  }

  private async ensureBranchSyncedBeforeOpen(): Promise<void> {
    if (this.pendingResumePromise) {
      await this.pendingResumePromise;
      return;
    }
    await this.session.repo.syncCheckedOutBranch();
  }

  private syncActivityState(): void {
    const nextActive = this.computeIsActive();
    if (nextActive === this.active) return;
    if (nextActive) {
      this.resume();
      return;
    }
    // Suppress transient suspend during openFileView transitions without forcing resume when inactive.
    if (this.inFlightFileOpens > 0) return;
    this.suspend();
  }

  private suspend(): void {
    this.activitySeq++;
    this.pendingResumePromise = undefined;
    this.active = false;
    this.plainReviewFiles.clear();
    this.session.drift.clear();
    this.comments.host.suspend();
    this.decorations.clearAllVisible();
    if (this.treeProvider.hasLoaded) this.clearedTree = true;
    this.treeProvider.clearCache();
    this.session.store.clearCache();
  }

  private resume(): void {
    this.active = true;
    const seq = ++this.activitySeq;
    const promise = this.finishResume(seq).finally(() => {
      if (this.pendingResumePromise === promise) this.pendingResumePromise = undefined;
    });
    this.pendingResumePromise = promise;
  }

  private async finishResume(seq: number): Promise<void> {
    await this.session.repo.syncCheckedOutBranch();
    if (seq !== this.activitySeq || !this.active) return;
    this.restoreAmberForVisibleDiffTabs();
    this.comments.host.resume();
    this.loader.ensureCommentsLoaded();
    if (this.treeVisible && this.clearedTree) {
      this.clearedTree = false;
      this.treeProvider.refresh();
    }
    await this.session.switchToActiveEditorRepo();
    if (seq === this.activitySeq && this.active) this.refreshEditors();
  }

  private restoreAmberForVisibleDiffTabs(): void {
    const pr = this.session.pr;
    if (!pr) return;
    const activeTabInputs = getActiveTabInputsIfSupported();
    if (!activeTabInputs) return;
    for (const input of activeTabInputs) {
      const modified = modifiedUriOfDiffTab(input);
      if (!modified || !isFileScheme(modified)) continue;
      const filePath = this.session.fileKeyOf(modified);
      if (filePath && pr.files.has(filePath) && this.progress.unreviewedRanges(filePath).length > 0) {
        this.decorations.enableAmberForFile(filePath);
      }
    }
  }

  private followActivity(): void {
    if (this.tracksTreeVisibility) {
      this.disposables.push(
        this.treeView.onDidChangeVisibility((event) => {
          const resuming = Boolean(this.pendingResumePromise);
          this.treeVisible = event.visible;
          this.syncActivityState();
          // If already active with no resume branch-sync in flight, refresh immediately;
          // otherwise finishResume refreshes after syncCheckedOutBranch() settles.
          if (this.active && !resuming && !this.pendingResumePromise && this.treeVisible && this.clearedTree) {
            this.clearedTree = false;
            this.treeProvider.refresh();
          }
        })
      );
    }
    const tabListener = onDidChangeTabsIfSupported(() => this.syncActivityState());
    if (tabListener) this.disposables.push(tabListener);
  }

  private showProgressInTreeHeader(summaries: readonly FileReviewSummary[]): void {
    const reviewedCount = summaries.filter((summary) => summary.status === 'reviewed').length;
    const leftCount = summaries.length - reviewedCount;
    const pr = this.session.pr;
    const scope = pr ? `PR #${pr.pullNumber}` : `local:${this.session.repo.branch}`;
    const prComments = this.session.getPrComments();
    const commentTotal = prComments ? prComments.threads.length + prComments.generalComments.length : 0;
    const commentSuffix = commentTotal > 0 ? ` · ${commentTotal} comment${commentTotal === 1 ? '' : 's'}` : '';
    const progressText = `${scope} · ${reviewedCount}/${summaries.length} files reviewed${commentSuffix}`;
    this.treeView.description = summaries.length > 0 ? progressText : undefined;
    this.treeView.badge = leftCount > 0 ? { value: leftCount, tooltip: `${leftCount} files left to review` } : undefined;
  }

  private followLabelSetting(): void {
    const workspaceApi = partialWorkspaceApi();
    const applyLabelSetting = () => {
      const showLabel = workspaceApi.getConfiguration?.('prReview').get<boolean>('showUnreviewedLabel', false);
      this.decorations.setShowLabel(showLabel ?? false, this.active);
    };
    applyLabelSetting();
    if (typeof workspaceApi.onDidChangeConfiguration !== 'function') return;
    const listener = workspaceApi.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('prReview.showUnreviewedLabel')) applyLabelSetting();
    });
    this.disposables.push(listener);
  }

  private followEditors(): void {
    const workspaceApi = partialWorkspaceApi();
    if (typeof workspaceApi.onDidChangeTextDocument === 'function') {
      const listener = workspaceApi.onDidChangeTextDocument((event) => {
        if (!this.active || this.pendingResumePromise || !isFileScheme(event.document.uri)) return;
        this.session.drift.track(event.document, undefined, event.contentChanges);
      });
      this.disposables.push(listener);
    }
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => this.followActiveEditor(editor)),
      vscode.window.onDidChangeVisibleTextEditors(() => {
        this.syncActivityState();
        if (this.active && !this.pendingResumePromise) this.refreshEditors();
      })
    );
  }

  private followActiveEditor(editor: vscode.TextEditor | undefined): void {
    if (!this.active || this.pendingResumePromise) return;
    const uri = editor?.document.uri;
    if (!isFileScheme(uri) || !uri?.fsPath || this.session.repo.isInActiveRepo(uri.fsPath)) return;
    const previousRoot = this.session.repo.root;
    void this.session.repo.switchTo(uri.fsPath).then((newRoot) => {
      if (!this.active) return;
      this.refreshEditors();
      // No previous root means the first repo of the session: the tree's initial load already covers it.
      const movedToAnotherRepo = Boolean(previousRoot && newRoot && newRoot !== previousRoot);
      if (movedToAnotherRepo) this.treeProvider.refresh();
    });
  }
}
