import * as path from 'node:path';
import * as vscode from 'vscode';
import { errorMessage } from '../core/errors';
import type { LineRange, PrContext, ReviewStatus } from '../core/types';
import { buildPrBaseUri, PR_BASE_SCHEME, PrBaseContentProvider } from './baseContentProvider';
import type { DecorationManager } from './decorations';
import type { ReviewProgress } from './reviewProgress';
import type { ReviewSession } from './reviewSession';
import { partialWorkspaceApi } from './vscodeCompat';

const DIFF_VIEW_SETTING = 'openInDiffView';

export class FileOpener implements vscode.Disposable {
  private readonly baseContentRegistration: vscode.Disposable | undefined;
  private readonly baseProvider: PrBaseContentProvider | undefined;
  // Hosts without a configuration API keep the diff-view choice in memory.
  private diffViewWhenHostHasNoSettings = true;

  constructor(
    private readonly session: ReviewSession,
    private readonly progress: ReviewProgress,
    private readonly decorations: DecorationManager,
    private readonly onPlainEditorOpened?: (filePath: string) => void
  ) {
    const base = registerBaseContentProvider(session);
    this.baseContentRegistration = base?.registration;
    this.baseProvider = base?.provider;
  }

  clearBaseCache(): void {
    this.baseProvider?.clear();
  }

  async openUnreviewed(filePath: string, focusRange?: LineRange): Promise<void> {
    const diffPr = this.prForDiffView();
    if (this.session.pr?.files.get(filePath)?.classification === 'removed') {
      return this.showDeletedFile(filePath, diffPr);
    }
    const baseUri = diffPr ? buildPrBaseUri(diffPr, filePath, { status: diffPr.files.get(filePath)?.status }) : undefined;
    if (baseUri) void this.baseProvider?.provideTextDocumentContent(baseUri).catch(() => undefined);
    const document = await this.openOrWarn(filePath);
    if (!document) return;
    await this.session.drift.sync(document);
    const summary = this.progress.summaryFor(filePath);
    const status: ReviewStatus = summary?.status ?? 'unreviewed';
    const unreviewedRanges = summary?.unreviewedRanges ?? [];
    const nothingToReview = status === 'reviewed' || unreviewedRanges.length === 0;
    this.showAmberHighlights(filePath, !nothingToReview);
    const jumpRange = this.editorRangeOf(filePath, focusRange ?? unreviewedRanges[0]);
    const openedInDiff = diffPr && baseUri ? await this.openDiff(diffPr, filePath, document, jumpRange, baseUri) : false;
    const editor = openedInDiff ? undefined : await vscode.window.showTextDocument(document);
    if (!openedInDiff && editor) this.onPlainEditorOpened?.(filePath);
    // Not forced: if the host already drew the newly shown editor, skip a second draw.
    this.decorations.refreshAllVisible(false);
    if (nothingToReview) return showFullyReviewed(filePath, status);
    if (editor && jumpRange) revealAt(editor, jumpRange);
    const displayedRanges = this.session.drift
      .displayRangesOf(filePath, unreviewedRanges)
      .map((mapped) => mapped.displayRange);
    vscode.window.showInformationMessage(`Unreviewed in ${filePath}: ${describeRanges(displayedRanges)}`);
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
    if (diffPr && (await openDeletedFileDiff(diffPr, filePath))) return;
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

function registerBaseContentProvider(
  session: ReviewSession
): { registration: vscode.Disposable; provider: PrBaseContentProvider } | undefined {
  const workspaceApi = partialWorkspaceApi();
  if (typeof workspaceApi.registerTextDocumentContentProvider !== 'function') return undefined;
  if (typeof vscode.Uri?.from !== 'function') return undefined;
  const provider = new PrBaseContentProvider(session.github, () => session.repo.root);
  return {
    registration: workspaceApi.registerTextDocumentContentProvider(PR_BASE_SCHEME, provider),
    provider,
  };
}

function openDeletedFileDiff(pr: PrContext, filePath: string): Promise<boolean> {
  const before = buildPrBaseUri(pr, filePath, { status: 'removed' });
  const after = buildPrBaseUri(pr, filePath, { empty: true });
  return runDiffCommand(before, after, `${path.posix.basename(filePath)} (PR #${pr.pullNumber} Deleted)`);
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
