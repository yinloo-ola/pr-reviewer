import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { FileReviewSummary, LineRange } from '../core/types';
import { CommentWorkflow } from './commentWorkflow';
import { DecorationManager } from './decorations';
import { FileOpener } from './fileOpener';
import { PrLoader } from './prLoader';
import { ReviewMarking, type ReviewTarget } from './reviewMarking';
import { ReviewProgress } from './reviewProgress';
import { ReviewSession, type ReviewUi } from './reviewSession';
import { ReviewTreeProvider } from './reviewTree';
import { getAllOpenEditors, isFileScheme, partialWorkspaceApi } from './vscodeCompat';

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
      }
    );
    this.opener = new FileOpener(this.session, this.progress, this.decorations);
    this.treeView = vscode.window.createTreeView('prReview.reviewTree', {
      treeDataProvider: this.treeProvider,
      showCollapseAll: true,
      canSelectMany: true,
    });
    this.followLabelSetting();
    this.disposables.push(this.opener, this.decorations, this.comments, this.session.drift, this.treeView);
    this.followEditors();
    void this.session.switchToActiveEditorRepo().then(() => this.refreshEditors());
    this.comments.host.syncAll();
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
      registerInActiveRepo('prReview.openPrOnGitHub', () => this.loader.openOnGitHub()),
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

  dispose(): void {
    for (const disposable of this.disposables) disposable.dispose();
  }

  private createDecorations(): DecorationManager {
    const { session } = this;
    return new DecorationManager((document) => session.fileKeyOf(document), {
      getReviewedRanges: (filePath) => session.store.getReviewedRanges(session.reviewKey(), filePath),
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
    for (const editor of getAllOpenEditors()) this.session.drift.track(editor.document, 0);
  }

  private showProgressInTreeHeader(summaries: readonly FileReviewSummary[]): void {
    const reviewedCount = summaries.filter((summary) => summary.status === 'reviewed').length;
    const leftCount = summaries.length - reviewedCount;
    const pr = this.session.pr;
    const scope = pr ? `PR #${pr.pullNumber}` : `local:${this.session.repo.branch}`;
    const progressText = `${scope} · ${reviewedCount}/${summaries.length} files reviewed`;
    this.treeView.description = summaries.length > 0 ? progressText : undefined;
    this.treeView.badge = leftCount > 0 ? { value: leftCount, tooltip: `${leftCount} files left to review` } : undefined;
  }

  private followLabelSetting(): void {
    const workspaceApi = partialWorkspaceApi();
    const applyLabelSetting = () => {
      const showLabel = workspaceApi.getConfiguration?.('prReview').get<boolean>('showUnreviewedLabel', false);
      this.decorations.setShowLabel(showLabel ?? false);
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
        if (!isFileScheme(event.document.uri)) return;
        this.session.drift.track(event.document);
      });
      this.disposables.push(listener);
    }
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => this.followActiveEditor(editor)),
      vscode.window.onDidChangeVisibleTextEditors(() => this.refreshEditors())
    );
  }

  private followActiveEditor(editor: vscode.TextEditor | undefined): void {
    const uri = editor?.document.uri;
    if (!isFileScheme(uri) || !uri?.fsPath || this.session.repo.isInActiveRepo(uri.fsPath)) return;
    const previousRoot = this.session.repo.root;
    void this.session.repo.switchTo(uri.fsPath).then((newRoot) => {
      this.refreshEditors();
      // No previous root means the first repo of the session: the tree's initial load already covers it.
      const movedToAnotherRepo = Boolean(previousRoot && newRoot && newRoot !== previousRoot);
      if (movedToAnotherRepo) this.treeProvider.refresh();
    });
  }
}
