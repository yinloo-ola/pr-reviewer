import * as path from 'node:path';
import * as vscode from 'vscode';
import { errorMessage } from '../core/errors';
import type { LineRange, PrContext, ReviewStatus } from '../core/types';
import { baseSideFileOf, buildPrBaseUri, PR_BASE_SCHEME, PrBaseContentProvider } from './baseContentProvider';
import { buildPrCommentsUri, isHttpsUrl, PR_COMMENTS_SCHEME, PrCommentsContentProvider } from './prCommentsProvider';
import type { DecorationManager } from './decorations';
import type { ReviewProgress } from './reviewProgress';
import type { ReviewSession } from './reviewSession';
import { getAllOpenEditors, partialWorkspaceApi } from './vscodeCompat';

const DIFF_VIEW_SETTING = 'openInDiffView';

export class FileOpener implements vscode.Disposable {
  private readonly baseContentRegistration: vscode.Disposable | undefined;
  private readonly baseProvider: PrBaseContentProvider | undefined;
  private readonly commentsContentRegistration: vscode.Disposable | undefined;
  private readonly commentsProvider: PrCommentsContentProvider | undefined;
  // Hosts without a configuration API keep the diff-view choice in memory.
  private diffViewWhenHostHasNoSettings = true;

  constructor(
    private readonly session: ReviewSession,
    private readonly progress: ReviewProgress,
    private readonly decorations: DecorationManager,
    private readonly hooks: {
      beforeOpen?: () => Promise<void>;
      beginEditorSwitch?: () => () => void;
      onPlainEditorPreparing?: (filePath: string) => boolean;
      onPlainEditorFailed?: (filePath: string, wasNewlyAdded: boolean) => void;
      onBaseSideShown?: () => void;
    } = {}
  ) {
    const base = registerContentProvider(
      PR_BASE_SCHEME,
      new PrBaseContentProvider(session.github, () => session.repo.root, {
        getActivePr: () => session.pr,
        onMergeBaseResolved: (owner, repo, pull, mergeBase) => session.recordMergeBase(owner, repo, pull, mergeBase),
      })
    );
    this.baseContentRegistration = base?.registration;
    this.baseProvider = base?.provider;
    const comments = registerContentProvider(
      PR_COMMENTS_SCHEME,
      new PrCommentsContentProvider(
        () => session.pr,
        () => session.getPrComments()
      )
    );
    this.commentsContentRegistration = comments?.registration;
    this.commentsProvider = comments?.provider;
  }

  clearBaseCache(): void {
    this.baseProvider?.clear();
    this.commentsProvider?.clear();
  }

  refreshCommentsDocument(): void {
    const pr = this.session.pr;
    if (pr && this.commentsProvider) {
      this.commentsProvider.notifyChanged(buildPrCommentsUri(pr));
    }
  }

  private readonly openedBaseUris = new Map<string, vscode.Uri>();

  // The URI must match the diff's exactly, so prefer the one last opened or already open.
  baseUriFor(filePath: string): vscode.Uri | undefined {
    const pr = this.session.pr;
    if (!pr || !this.baseContentRegistration) return undefined;
    const shown = [this.openedBaseUris.get(filePath), ...vscode.workspace.textDocuments.map((d) => d.uri)].find(
      (uri) => uri && baseSideFileOf(pr, uri) === filePath
    );
    return shown ?? buildPrBaseUri(pr, filePath, { status: pr.files.get(filePath)?.status });
  }

  async openUnreviewed(filePath: string, focusRange?: LineRange): Promise<void> {
    await this.hooks.beforeOpen?.();
    const diffPr = this.prForDiffView();
    if (this.session.pr?.files.get(filePath)?.classification === 'removed') {
      return this.showDeletedFile(filePath, diffPr);
    }
    await this.openFileView(filePath, diffPr, () => {
      const summary = this.progress.summaryFor(filePath);
      const status: ReviewStatus = summary?.status ?? 'unreviewed';
      const unreviewedRanges = summary?.unreviewedRanges ?? [];
      const nothingToReview = status === 'reviewed' || unreviewedRanges.length === 0;
      this.showAmberHighlights(filePath, !nothingToReview);
      return {
        prRange: focusRange ?? unreviewedRanges[0],
        afterShow: (editor, jumpRange) => {
          if (nothingToReview) return showFullyReviewed(filePath, status);
          if (editor && jumpRange) revealAt(editor, jumpRange);
          const displayedRanges = this.session.drift
            .displayRangesOf(filePath, unreviewedRanges)
            .map((mapped) => mapped.displayRange);
          vscode.window.showInformationMessage(`Unreviewed in ${filePath}: ${describeRanges(displayedRanges)}`);
        },
      };
    });
  }

  async openAtLine(target: {
    filePath?: string;
    line?: number;
    isOutdated?: boolean;
    commentId?: string;
    url?: string;
    kind: 'thread' | 'general';
    side?: 'base';
  }): Promise<void> {
    if (target.kind === 'general') {
      await this.hooks.beforeOpen?.();
      await this.openGeneralComment(target.commentId, target.url);
      return;
    }
    if (!target.filePath) {
      await openExternalIfHttps(target.url);
      return;
    }
    await this.hooks.beforeOpen?.();
    const diffPr = this.prForDiffView();
    if (target.side === 'base' && target.line && !target.isOutdated) {
      await this.openBaseLine(target.filePath, diffPr, target.line, target.url);
      return;
    }
    if (this.session.pr?.files.get(target.filePath)?.classification === 'removed') {
      if (isHttpsUrl(target.url)) await openExternalIfHttps(target.url);
      else await this.showDeletedFile(target.filePath, diffPr);
      return;
    }
    const filePath = target.filePath;
    await this.openFileView(filePath, diffPr, () => ({
      // A base-side line number means nothing in the PR file.
      prRange: target.line && target.side !== 'base' ? { startLine: target.line, endLine: target.line } : undefined,
      afterShow: (editor, jumpRange) => {
        if (editor && jumpRange) revealAt(editor, jumpRange);
        if (target.isOutdated) {
          const where = target.line ? ` (was line ${target.line})` : '';
          vscode.window.showInformationMessage(`Outdated review comment on ${filePath}${where}.`);
        }
      },
    }));
  }

  private async openBaseLine(filePath: string, diffPr: PrContext | undefined, line: number, url?: string) {
    if (diffPr) {
      if (diffPr.files.get(filePath)?.classification === 'removed') await this.showDeletedFile(filePath, diffPr);
      else await this.openFileView(filePath, diffPr, () => ({ prRange: undefined, afterShow: () => {} }));
    }
    const editor = diffPr && getAllOpenEditors().find((e) => baseSideFileOf(diffPr, e.document.uri) === filePath);
    // Without a diff there is nowhere in the IDE to show a base line.
    if (editor) revealAt(editor, new vscode.Range(line - 1, 0, line - 1, 0));
    else await openExternalIfHttps(url);
  }

  private baseSideShown(filePath: string, baseUri: vscode.Uri): void {
    this.openedBaseUris.set(filePath, baseUri);
    this.hooks.onBaseSideShown?.();
  }

  private async openFileView(
    filePath: string,
    diffPr: PrContext | undefined,
    prepare: (document: vscode.TextDocument) => {
      prRange: LineRange | undefined;
      afterShow: (editor: vscode.TextEditor | undefined, jumpRange: vscode.Range | undefined) => void;
    }
  ): Promise<boolean> {
    const endSwitch = this.hooks.beginEditorSwitch?.() ?? (() => undefined);
    try {
      const baseUri = diffPr ? buildPrBaseUri(diffPr, filePath, { status: diffPr.files.get(filePath)?.status }) : undefined;
      if (baseUri) void this.baseProvider?.provideTextDocumentContent(baseUri).catch(() => undefined);
      const document = await this.openOrWarn(filePath);
      if (!document) return false;
      void this.session.drift.sync(document).catch(() => undefined);
      const { prRange, afterShow } = prepare(document);
      const jumpRange = this.editorRangeOf(filePath, prRange);
      const openedInDiff = diffPr && baseUri ? await this.openDiff(diffPr, filePath, document, jumpRange, baseUri) : false;
      if (openedInDiff && baseUri) this.baseSideShown(filePath, baseUri);
      let editor: vscode.TextEditor | undefined;
      if (!openedInDiff) {
        const wasNewlyAdded = this.hooks.onPlainEditorPreparing?.(filePath) ?? false;
        try {
          editor = await vscode.window.showTextDocument(document);
        } catch (error) {
          this.hooks.onPlainEditorFailed?.(filePath, wasNewlyAdded);
          throw error;
        }
        if (!editor) this.hooks.onPlainEditorFailed?.(filePath, wasNewlyAdded);
      }
      // Not forced: if the host already drew the newly shown editor, skip a second draw.
      this.decorations.refreshAllVisible(false);
      afterShow(editor, jumpRange);
      return true;
    } finally {
      endSwitch();
    }
  }

  async toggleDiffView(): Promise<void> {
    const enabled = !this.diffViewEnabled();
    const workspaceApi = partialWorkspaceApi();
    if (typeof workspaceApi.getConfiguration === 'function') {
      const config = workspaceApi.getConfiguration('prReview');
      await config.update(DIFF_VIEW_SETTING, enabled, scopeHoldingSetting(config));
    } else {
      this.diffViewWhenHostHasNoSettings = enabled;
    }
    vscode.window.showInformationMessage(`PR Review: Side-by-side diff view ${enabled ? 'enabled' : 'disabled'}.`);
  }

  dispose(): void {
    this.baseContentRegistration?.dispose();
    this.commentsContentRegistration?.dispose();
    this.commentsProvider?.dispose();
  }

  private async openGeneralComment(commentId: string | undefined, url: string | undefined): Promise<void> {
    const pr = this.session.pr;
    if (!pr || !this.commentsProvider || !this.commentsContentRegistration) {
      await openExternalIfHttps(url);
      return;
    }
    const uri = buildPrCommentsUri(pr);
    const document = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(document);
    const lineIndex = this.commentsProvider.lineOfComment(commentId);
    if (lineIndex !== undefined) revealAt(editor, new vscode.Range(lineIndex, 0, lineIndex, 0));
  }

  private diffViewEnabled(): boolean {
    const workspaceApi = partialWorkspaceApi();
    if (typeof workspaceApi.getConfiguration !== 'function') return this.diffViewWhenHostHasNoSettings;
    return workspaceApi.getConfiguration('prReview').get<boolean>(DIFF_VIEW_SETTING, true);
  }

  private prForDiffView(): PrContext | undefined {
    const pr = this.session.pr;
    return pr && this.baseContentRegistration && this.diffViewEnabled() ? pr : undefined;
  }

  private async showDeletedFile(filePath: string, diffPr: PrContext | undefined): Promise<void> {
    const baseUri = diffPr && (await openDeletedFileDiff(diffPr, filePath));
    if (baseUri) return this.baseSideShown(filePath, baseUri);
    vscode.window.showInformationMessage(`${filePath} was deleted in this PR — use Toggle File Reviewed to mark it.`);
  }

  private async openOrWarn(filePath: string): Promise<vscode.TextDocument | undefined> {
    try {
      return await this.session.openFile(filePath);
    } catch (error) {
      vscode.window.showWarningMessage(`Unable to open ${filePath} (${errorMessage(error)}).`);
      return undefined;
    }
  }

  private showAmberHighlights(filePath: string, show: boolean): void {
    if (show) this.decorations.enableAmberForFile(filePath);
    else this.decorations.clearAmberForFile(filePath);
  }

  private editorRangeOf(filePath: string, prRange: LineRange | undefined): vscode.Range | undefined {
    if (!prRange) return undefined;
    const { drift } = this.session;
    const startLine = drift.nearestEditorLineIndex(filePath, prRange.startLine);
    const endLine = drift.nearestEditorLineIndex(filePath, prRange.endLine);
    return new vscode.Range(startLine, 0, endLine, 0);
  }

  private async openDiff(
    pr: PrContext,
    filePath: string,
    document: vscode.TextDocument,
    jumpRange: vscode.Range | undefined,
    baseUri: vscode.Uri
  ): Promise<boolean> {
    const title = `${path.posix.basename(filePath)} (${pr.baseRef} ↔ PR #${pr.pullNumber})`;
    const options = jumpRange ? { selection: jumpRange } : undefined;
    return runDiffCommand(baseUri, document.uri, title, options);
  }
}

function registerContentProvider<T extends vscode.TextDocumentContentProvider>(
  scheme: string,
  provider: T
): { registration: vscode.Disposable; provider: T } | undefined {
  const workspaceApi = partialWorkspaceApi();
  if (typeof workspaceApi.registerTextDocumentContentProvider !== 'function') return undefined;
  if (typeof vscode.Uri?.from !== 'function') return undefined;
  return {
    registration: workspaceApi.registerTextDocumentContentProvider(scheme, provider),
    provider,
  };
}

async function openExternalIfHttps(url: string | undefined): Promise<void> {
  if (isHttpsUrl(url)) await vscode.env.openExternal(vscode.Uri.parse(url));
}

async function openDeletedFileDiff(pr: PrContext, filePath: string): Promise<vscode.Uri | undefined> {
  const before = buildPrBaseUri(pr, filePath, { status: 'removed' });
  const after = buildPrBaseUri(pr, filePath, { empty: true });
  const opened = await runDiffCommand(before, after, `${path.posix.basename(filePath)} (PR #${pr.pullNumber} Deleted)`);
  return opened ? before : undefined;
}

async function runDiffCommand(left: vscode.Uri, right: vscode.Uri, title: string, options?: object): Promise<boolean> {
  try {
    await vscode.commands.executeCommand('vscode.diff', left, right, title, options);
    return true;
  } catch {
    // Hosts without `vscode.diff` fall back to a plain editor.
    return false;
  }
}

function scopeHoldingSetting(config: vscode.WorkspaceConfiguration): vscode.ConfigurationTarget {
  // Write where the effective value comes from: a workspace setting would shadow a global write.
  const setInWorkspace = config.inspect<boolean>(DIFF_VIEW_SETTING)?.workspaceValue !== undefined;
  return setInWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
}

function showFullyReviewed(filePath: string, status: ReviewStatus): void {
  const reason = status === 'reviewed' ? 'fully reviewed.' : 'no changed lines to review.';
  vscode.window.showInformationMessage(`${filePath}: ${reason}`);
}

function revealAt(editor: vscode.TextEditor, range: vscode.Range): void {
  editor.selection = new vscode.Selection(range.start, range.start);
  editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
}

function describeRanges(ranges: readonly LineRange[]): string {
  return ranges
    .map((range) => (range.startLine === range.endLine ? `L${range.startLine}` : `L${range.startLine}–${range.endLine}`))
    .join(', ');
}
