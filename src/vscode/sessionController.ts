import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { intersectSortedRanges, rangesOfLines } from '../core/rangeMath';
import type { FileReviewSummary, LineRange, TriageRange, WalkthroughPlan, WalkthroughUnit } from '../core/types';
import { PR_BASE_SCHEME } from './baseContentProvider';
import { PR_COMMENTS_SCHEME } from './prCommentsProvider';
import { CommentWorkflow } from './commentWorkflow';
import { DecisionRun } from './decisionRun';
import { DecisionSetup } from './decisionSetup';
import { DecorationManager } from './decorations';
import { FileOpener } from './fileOpener';
import { PrLoader } from './prLoader';
import { ReviewMarking, type ReviewTarget } from './reviewMarking';
import { ReviewProgress } from './reviewProgress';
import { ReviewSession, type ReviewUi } from './reviewSession';
import {
  ReviewTreeProvider,
  TriageGroupNode,
  WalkthroughUnitNode,
  type PrCommentOpenTarget,
  type SidebarViewMode,
} from './reviewTree';
import { reviewOrder } from '../core/callTree';
import { counterpartOf, spansOf } from '../core/walkthroughGuide';
import { WalkthroughController } from './walkthroughController';
import { computeUnitProgress, WalkthroughEditorUi } from './walkthroughEditorUi';
import {
  getActiveTabInputsIfSupported,
  getAllOpenEditors,
  isFileScheme,
  onDidChangeTabsIfSupported,
  partialWorkspaceApi,
  secretStorageIfSupported,
  treeViewHasVisibilityApi,
  zeroWidthRangeAt,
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
  private readonly walkthrough: WalkthroughController;
  private readonly editorUi: WalkthroughEditorUi;
  private readonly decorations: DecorationManager;
  private readonly comments: CommentWorkflow;
  private readonly marking: ReviewMarking;
  private readonly opener: FileOpener;
  private readonly treeView: vscode.TreeView<unknown>;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly decisionSetup: DecisionSetup;
  private readonly decisionRun: DecisionRun;
  private readonly plainReviewFiles = new Set<string>();
  private readonly tracksTreeVisibility: boolean;
  private userViewMode: SidebarViewMode | undefined;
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
    this.walkthrough = new WalkthroughController(this.session, this.loader, (previous) =>
      this.onWalkthroughUpdated(previous)
    );
    this.editorUi = new WalkthroughEditorUi(this.session, this.walkthrough);
    this.decisionSetup = new DecisionSetup(secretStorageIfSupported(context));
    this.decisionRun = new DecisionRun(this.session, this.loader, this.walkthrough, this.decisionSetup);
    this.decorations = this.createDecorations();
    this.comments = new CommentWorkflow(this.session, this.loader, {
      getAiDrafts: () => this.walkthrough.getActiveDrafts(),
      getAiDraftById: (draftId) => this.walkthrough.getDraftById(draftId),
      onAiDraftsChanged: () => {
        this.walkthrough.rebuildWithCurrentDismissals();
        this.treeProvider.refresh();
      },
      countUnreviewedMustUnits: () => this.countUnreviewedMustUnits(),
      baseUriFor: (filePath) => this.opener.baseUriFor(filePath),
    });
    this.marking = new ReviewMarking(this.session, this.loader, this.progress, this);
    this.treeProvider = new ReviewTreeProvider(
      () => this.progress.allSummaries(),
      (summaries) => this.showProgressInTreeHeader(summaries),
      {
        displayRangesOf: (filePath, prRanges) => this.session.drift.displayRangesOf(filePath, prRanges),
        ensureFileMapped: (filePath) => this.ensureFileMapped(filePath),
      },
      () => this.session.getPrComments(),
      {
        getEffectiveViewMode: () => this.effectiveViewMode(),
        ensurePlan: () => this.ensureWalkthroughPlanForTree(),
        unitProgress: (unit) => computeUnitProgress(this.session, unit),
        onWalkthroughLoaded: (plan, reviewedUnits, criticalLeft) =>
          this.showWalkthroughProgressInHeader(plan, reviewedUnits, criticalLeft),
      }
    );
    this.opener = new FileOpener(this.session, this.progress, this.decorations, {
      beforeOpen: () => this.ensureBranchSyncedBeforeOpen(),
      onBaseSideShown: () => this.comments.host.syncAll(),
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
    this.session.onPrInvalidated(() => {
      this.opener.clearBaseCache();
      this.decorations.setFocus(undefined);
    });
    this.loader.setOnManualRefresh(() => {
      this.opener.clearBaseCache();
      this.walkthrough.invalidate();
    });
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
    this.disposables.push(
      this.opener,
      this.decorations,
      this.comments,
      this.walkthrough,
      this.editorUi,
      this.session.drift,
      this.treeView
    );
    this.followActivity();
    this.followEditors();
    if (this.active) {
      void this.session.switchToActiveEditorRepo().then(() => {
        if (this.active) this.refreshEditors();
      });
      this.comments.host.syncAll();
    } else {
      this.comments.host.suspend();
      this.walkthrough.suspend();
      this.editorUi.suspend();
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
      registerInActiveRepo('prReview.addCommentAtLine', (filePath: string, prLine: number) =>
        this.comments.addAtLine(filePath, prLine)
      ),
      registerInActiveRepo('prReview.acceptAiDraft', (arg: unknown) => this.comments.acceptAiDraft(arg)),
      registerInActiveRepo('prReview.dismissAiDraft', (arg: unknown) => this.comments.dismissAiDraft(arg)),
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
      registerInActiveRepo('prReview.toggleViewMode', () => this.toggleViewMode()),
      registerInActiveRepo('prReview.triggerAiWalkthrough', () => this.walkthrough.triggerAiWalkthrough()),
      registerInActiveRepo('prReview.openWalkthroughUnit', (unitId: string, fromRow?: boolean) =>
        this.openWalkthroughUnit(unitId, fromRow)
      ),
      registerInActiveRepo('prReview.toggleUnitReviewed', (arg?: WalkthroughUnitNode | string) =>
        this.toggleUnitReviewed(arg)
      ),
      registerInActiveRepo('prReview.markUnitReviewedAndNext', (arg?: WalkthroughUnitNode | string) =>
        this.markUnitReviewedAndNext(arg)
      ),
      registerInActiveRepo('prReview.markSafeToSkipReviewed', (arg?: TriageGroupNode) =>
        this.markSafeToSkipReviewed(arg)
      ),
      registerInActiveRepo('prReview.showUnitAiNote', (arg?: WalkthroughUnitNode | string) => this.showUnitAiNote(arg)),
      registerInActiveRepo('prReview.labelRows', () => this.labelRows()),
      register('prReview.configureDecisionModel', () => this.decisionSetup.change()),
    ];
  }

  refreshAll(): void {
    this.session.drift.retryFailedReads();
    this.decorations.refreshAllVisible(true);
    this.comments.host.syncAll();
    this.treeProvider.refresh();
    this.editorUi.refresh();
    this.trackVisibleDocuments();
  }

  refreshEditors(): void {
    this.decorations.refreshAllVisible(false);
    this.comments.host.syncVisibleEditorsIfNeeded();
    this.editorUi.refresh();
    this.trackVisibleDocuments();
  }

  refreshFile(filePath: string): void {
    this.decorations.refreshFile(filePath);
    const summary = this.progress.summaryFor(filePath);
    if (summary) this.treeProvider.refreshForFile(summary);
    else this.treeProvider.refresh();
    this.editorUi.refresh();
  }

  refreshMarksAndTree(): void {
    this.decorations.refreshAllVisible(true);
    this.treeProvider.refresh();
    this.editorUi.refresh();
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
      getTriageRanges: (filePath) => this.triageRangesForFile(filePath),
    });
  }

  private triageRangesForFile(filePath: string): readonly TriageRange[] {
    const units = this.walkthrough.getUnitsForFile(filePath);
    if (units.length > 0) {
      return units.flatMap((unit) => unit.triageRanges);
    }
    return this.session.pr?.files.get(filePath)?.ruleTriage ?? [];
  }

  private redrawMovedLines(filePath: string): void {
    this.decorations.refreshFile(filePath);
    this.comments.host.refreshPositions(filePath);
    this.editorUi.refresh();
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
    this.walkthrough.suspend();
    this.editorUi.suspend();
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
    this.walkthrough.resume();
    this.editorUi.resume();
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
          // A hidden sidebar stops a labelling run from sending more.
          if (!event.visible) this.decisionRun.cancel();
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
    const tabListener = onDidChangeTabsIfSupported((closed) => {
      this.dropFocusIfClosed(closed);
      this.syncActivityState();
    });
    if (tabListener) this.disposables.push(tabListener);
  }

  private dropFocusIfClosed(closedInputs: unknown[]): void {
    const focused = this.decorations.focusedFile;
    if (!focused) return;
    const closedFocus = closedInputs.some((input) => {
      const uri = modifiedUriOfDiffTab(input) ?? (input as { uri?: vscode.Uri } | undefined)?.uri;
      return uri !== undefined && isFileScheme(uri) && this.session.fileKeyOf(uri) === focused;
    });
    if (closedFocus) this.decorations.setFocus(undefined);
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

  private showWalkthroughProgressInHeader(plan: WalkthroughPlan, reviewedUnits: number, criticalLeft: number): void {
    const pr = this.session.pr;
    const scope = pr ? `PR #${pr.pullNumber}` : `local:${this.session.repo.branch}`;
    const aiTag = plan.source === 'ai' ? (plan.guideStale ? ' · ✦ stale' : ' · ✦') : '';
    const lookupTag = plan.findingCallers ? ' · finding callers…' : '';
    this.treeView.description = `${scope} · ${reviewedUnits}/${plan.units.length} units${aiTag}${lookupTag}`;
    this.treeView.badge =
      criticalLeft > 0
        ? { value: criticalLeft, tooltip: `${criticalLeft} Must Review / Review unit(s) left` }
        : undefined;
  }

  private configuredDefaultViewMode(): 'auto' | 'walkthrough' | 'files' {
    const workspaceApi = partialWorkspaceApi();
    if (typeof workspaceApi.getConfiguration !== 'function') return 'auto';
    const raw = workspaceApi.getConfiguration('prReview').get<string>('defaultViewMode', 'auto');
    if (raw === 'walkthrough' || raw === 'files') return raw;
    return 'auto';
  }

  private effectiveViewMode(): SidebarViewMode {
    if (this.userViewMode) return this.userViewMode;
    const configured = this.configuredDefaultViewMode();
    if (configured === 'walkthrough') return 'walkthrough';
    if (configured === 'files') return 'files';
    return this.walkthrough.getPlan()?.source === 'ai' ? 'walkthrough' : 'files';
  }

  private async ensureWalkthroughPlanForTree(): Promise<WalkthroughPlan | undefined> {
    const configured = this.configuredDefaultViewMode();
    if (this.userViewMode === 'files' || (!this.userViewMode && configured === 'files')) return undefined;
    const wantSymbolsWithoutGuide = this.userViewMode === 'walkthrough' || configured === 'walkthrough';
    const plan = await this.walkthrough.ensurePlan({ onlyIfGuidePresent: !wantSymbolsWithoutGuide });
    if (plan) {
      this.comments.host.syncAll();
      this.editorUi.refresh();
    }
    return plan;
  }

  private onWalkthroughUpdated(previous: WalkthroughPlan | undefined): void {
    if (!this.active) return;
    const unitOf = (id: string | undefined) => previous?.units.find((unit) => unit.id === id);
    // The tinted, the current and the selected row can differ, so each is carried on its own.
    const tinted = unitOf(this.decorations.focusedUnitId);
    const active = unitOf(this.editorUi.getActiveUnitId());
    const selected = this.treeView.selection?.find((node) => node instanceof WalkthroughUnitNode)?.unit;
    this.decorations.refreshAllVisible(true);
    this.comments.host.syncAll();
    this.treeProvider.refresh();
    const units = this.walkthrough.getPlan()?.units ?? [];
    const now = (unit: WalkthroughUnit | undefined) => unit && counterpartOf(unit, units);
    const tintedNow = now(tinted);
    if (tintedNow) this.tint(tintedNow);
    const activeNow = now(active);
    if (activeNow) this.editorUi.setActiveUnitId(activeNow.id);
    const current = now(selected) ?? tintedNow ?? activeNow;
    if (current) this.selectRow(current.id);
    this.editorUi.refresh();
  }

  private tint(unit: WalkthroughUnit): void {
    this.decorations.setFocus({ unitId: unit.id, filePath: unit.filePath, ranges: spansOf(unit) });
  }

  private async toggleViewMode(): Promise<void> {
    await this.loader.ensureDetected({ allowInteractiveAuth: false });
    const next: SidebarViewMode = this.effectiveViewMode() === 'walkthrough' ? 'files' : 'walkthrough';
    await this.showView(next);
    vscode.window.showInformationMessage(
      `PR Review: Switched sidebar to ${next === 'walkthrough' ? 'Walkthrough (Functions)' : 'Files'} view.`
    );
  }

  private async labelRows(): Promise<void> {
    await this.loader.ensureDetected({ allowInteractiveAuth: true });
    if (this.session.pr && this.effectiveViewMode() !== 'walkthrough') await this.showView('walkthrough');
    await this.decisionRun.label();
  }

  private async showView(next: SidebarViewMode): Promise<void> {
    this.userViewMode = next;
    if (next === 'walkthrough') await this.walkthrough.ensurePlan();
    else this.decorations.setFocus(undefined);
    this.decorations.refreshAllVisible(true);
    this.comments.host.syncAll();
    this.treeProvider.refresh();
    this.editorUi.refresh();
  }

  private resolveUnitArg(arg?: WalkthroughUnitNode | string): WalkthroughUnit | undefined {
    if (typeof arg === 'string') return this.walkthrough.getUnitById(arg);
    if (arg instanceof WalkthroughUnitNode) return arg.unit;
    const activeId = this.editorUi.getActiveUnitId();
    if (activeId) {
      const active = this.walkthrough.getUnitById(activeId);
      if (active) return active;
    }
    const plan = this.walkthrough.getPlan();
    if (!plan) return undefined;
    return reviewOrder(plan.units, plan.links ?? []).find(
      (u) => u.tier !== 'skip' && !computeUnitProgress(this.session, u).isReviewed
    );
  }

  private async openWalkthroughUnit(unitId: string, fromRow = false): Promise<void> {
    const plan = await this.walkthrough.ensurePlan();
    const unit = plan?.units.find((u) => u.id === unitId);
    if (!unit) return;
    this.editorUi.setActiveUnitId(unit.id);
    const spans = spansOf(unit);
    const { startLine } = spans[0]!;
    await this.opener.openUnreviewed(unit.filePath, { startLine, endLine: startLine });
    this.tint(unit);
    await this.revealAtTop(unit.filePath, startLine);
    this.editorUi.refresh();
    if (!fromRow) this.selectRow(unit.id);
  }

  /** Selects the unit's row, opening its callers above it. */
  private selectRow(unitId: string): void {
    // `reveal` would reopen a collapsed sidebar.
    if (!this.treeVisible || typeof this.treeView.reveal !== 'function') return;
    void this.treeProvider
      .unitNode(unitId)
      .then((node) => {
        if (!node || !this.treeVisible) return;
        return this.treeView.reveal(node, { select: true, focus: false });
      })
      // The tree can be rebuilt between finding the row and showing it.
      .then(undefined, () => undefined);
  }

  private async revealAtTop(filePath: string, prLine: number): Promise<void> {
    for (const editor of getAllOpenEditors()) {
      if (!isFileScheme(editor.document.uri) || this.session.fileKeyOf(editor.document) !== filePath) continue;
      // Unsaved lines above move the row; wait for the mapping before scrolling to it.
      await this.session.drift.sync(editor.document).catch(() => undefined);
      const line = this.session.drift.nearestEditorLineIndex(filePath, prLine);
      // The cursor decides which row is current, so it goes with the view.
      editor.selection = new vscode.Selection(line, 0, line, 0);
      editor.revealRange(zeroWidthRangeAt(line), vscode.TextEditorRevealType.AtTop);
    }
  }

  private async toggleUnitReviewed(arg?: WalkthroughUnitNode | string): Promise<void> {
    await this.walkthrough.ensurePlan();
    const unit = this.resolveUnitArg(arg);
    if (!unit) return;
    const progress = computeUnitProgress(this.session, unit);
    await this.marking.setUnitReviewed(unit, !progress.isReviewed);
  }

  private async markUnitReviewedAndNext(arg?: WalkthroughUnitNode | string): Promise<void> {
    const plan = await this.walkthrough.ensurePlan();
    const unit = this.resolveUnitArg(arg);
    if (!plan || !unit) {
      vscode.window.showInformationMessage('No active walkthrough unit to mark.');
      return;
    }
    const wasReviewed = computeUnitProgress(this.session, unit).isReviewed;
    await this.marking.setUnitReviewed(unit, !wasReviewed);
    if (wasReviewed) return;

    // Onwards in tree order, then round to what was passed over; Safe to Skip waits for the end.
    const order = reviewOrder(plan.units, plan.links ?? []);
    const at = order.findIndex((candidate) => candidate.id === unit.id);
    const remaining = [...order.slice(at + 1), ...order.slice(0, Math.max(at, 0))].filter(
      (candidate) => !computeUnitProgress(this.session, candidate).isReviewed
    );
    const next = remaining.find((candidate) => candidate.tier !== 'skip') ?? remaining[0];
    if (!next) {
      this.editorUi.setActiveUnitId(undefined);
      vscode.window.showInformationMessage('All PR units reviewed — ready to submit!');
      return;
    }
    if (next.tier === 'skip') {
      const skipCount = remaining.filter((u) => u.tier === 'skip').length;
      this.editorUi.setActiveUnitId(next.id);
      const choice = await vscode.window.showInformationMessage(
        `Only ${skipCount} "Safe to Skip" unit(s) remain.`,
        'Mark Safe to Skip Reviewed',
        'Inspect'
      );
      if (choice === 'Mark Safe to Skip Reviewed') await this.markSafeToSkipReviewed();
      else if (choice === 'Inspect') await this.openWalkthroughUnit(next.id);
      return;
    }
    await this.openWalkthroughUnit(next.id);
  }

  private async markSafeToSkipReviewed(group?: TriageGroupNode): Promise<void> {
    const plan = await this.walkthrough.ensurePlan();
    const candidates = group?.units ?? plan?.units.filter((unit) => unit.tier === 'skip') ?? [];
    const unreviewed = candidates.filter((unit) => !computeUnitProgress(this.session, unit).isReviewed);
    if (unreviewed.length === 0) return;
    await this.marking.markUnitsReviewed(unreviewed, true);
    vscode.window.showInformationMessage(`Marked ${unreviewed.length} safe-to-skip unit(s) reviewed.`);
  }

  private async showUnitAiNote(arg?: WalkthroughUnitNode | string): Promise<void> {
    const plan = await this.walkthrough.ensurePlan();
    const unit = this.resolveUnitArg(arg);
    if (!unit) return;
    const items: Array<{ label: string; description?: string; action: 'copy' | 'jump' | 'info'; targetId?: string }> = [
      { label: `$(sparkle) ${unit.symbol}`, description: unit.reason, action: 'info' },
    ];
    if (unit.detail) items.push({ label: '$(info) Details', description: unit.detail, action: 'info' });
    for (const rel of unit.related ?? []) {
      const target = plan?.units.find((u) => u.shortLabel === rel || u.symbol === rel);
      if (target) {
        items.push({ label: `$(arrow-right) Jump to ${target.symbol}`, description: target.filePath, action: 'jump', targetId: target.id });
      }
    }
    items.push({
      label: '$(copy) Copy Question for Antigravity IDE',
      description: `Ask about ${unit.shortLabel} in chat`,
      action: 'copy',
    });
    const picked = await vscode.window.showQuickPick(items, { placeHolder: `${unit.filePath}:L${unit.range.startLine}` });
    if (!picked) return;
    if (picked.action === 'copy') await this.walkthrough.copyFunctionPrompt(unit);
    else if (picked.action === 'jump' && picked.targetId) await this.openWalkthroughUnit(picked.targetId);
  }

  private countUnreviewedMustUnits(): number {
    const plan = this.walkthrough.getPlan();
    if (!plan) return 0;
    return plan.units.filter((unit) => unit.tier === 'must' && !computeUnitProgress(this.session, unit).isReviewed).length;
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
      // The rules are applied as the PR's files are fetched.
      if (event.affectsConfiguration('prReview.skipWrappers') && this.session.pr) void this.loader.refresh();
      if (event.affectsConfiguration('prReview.defaultViewMode')) {
        this.userViewMode = undefined;
        if (this.effectiveViewMode() === 'files') this.decorations.setFocus(undefined);
        this.treeProvider.refresh();
      }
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
    this.editorUi.refresh();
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
