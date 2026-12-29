import * as vscode from 'vscode';
import { errorMessage } from '../core/errors';
import { normalizeSelectionToOneBased } from '../core/rangeMath';
import { hasAnyMarksForFile } from '../core/reviewStore';
import { createSerialQueue } from '../core/serialQueue';
import type { LineRange, PrFileDiff, PrReviewState } from '../core/types';
import type { PrLoader } from './prLoader';
import type { ReviewProgress } from './reviewProgress';
import type { ReviewSession, ReviewUi } from './reviewSession';
import { FileNode, FolderNode } from './reviewTree';

export type ReviewTarget = string | FileNode | FolderNode;

interface FileToggle {
  filePath: string;
  ranges: readonly LineRange[] | undefined;
  isReviewed: boolean;
  file?: PrFileDiff;
}

export class ReviewMarking {
  // In order, so quick toggles never leave GitHub's "Viewed" box on a stale state.
  private readonly viewedUpdatesInOrder = createSerialQueue();
  private viewedFailureShown = false;

  constructor(
    private readonly session: ReviewSession,
    private readonly loader: PrLoader,
    private readonly progress: ReviewProgress,
    private readonly ui: ReviewUi
  ) {}

  async markSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const filePath = await this.loader.prepareFileAction(editor.document);
    if (!filePath) return;
    await this.session.drift.sync(editor.document);
    const isEmptyLine = (line: number) => editor.document.lineAt(line).text.trim() === '';
    const selectedLines = normalizeSelectionToOneBased(editor.selection, isEmptyLine);
    const prLines = this.session.drift.prRangeOf(filePath, selectedLines);
    if (!prLines) {
      vscode.window.showInformationMessage('The selected lines are local edits; they are not in the pull request yet.');
      return;
    }
    const reviewKey = this.session.reviewKey();
    this.session.recordFileEdit(filePath);
    const prFile = this.session.pr?.files.get(filePath);
    await this.applyChange([filePath], () => this.session.store.toggleFileRange(reviewKey, filePath, prLines, prFile));
  }

  async toggleFiles(clicked?: ReviewTarget, selected?: readonly ReviewTarget[]): Promise<void> {
    await this.updateFiles(undefined, clicked, selected);
  }

  async setFilesReviewed(
    reviewed: boolean,
    clicked?: ReviewTarget,
    selected?: readonly ReviewTarget[]
  ): Promise<void> {
    await this.updateFiles(reviewed, clicked, selected);
  }

  async setUnitReviewed(unit: import('../core/types').WalkthroughUnit, reviewed: boolean): Promise<void> {
    await this.markUnitsReviewed([unit], reviewed);
  }

  async markUnitsReviewed(
    units: readonly import('../core/types').WalkthroughUnit[],
    reviewed: boolean
  ): Promise<void> {
    if (units.length === 0) return;
    const reviewKey = this.session.reviewKey();
    const byFile = new Map<string, LineRange[] | undefined>();
    for (const unit of units) {
      const marked = unit.noteLines ? [unit.noteLines] : unit.changedRanges;
      if (marked.length === 0) {
        byFile.set(unit.filePath, undefined);
        continue;
      }
      const existing = byFile.get(unit.filePath);
      if (existing === undefined && byFile.has(unit.filePath)) continue;
      byFile.set(unit.filePath, [...(existing ?? []), ...marked]);
    }

    const filePaths = [...byFile.keys()];
    this.session.recordFilesEdited(filePaths);
    const pr = this.session.pr;
    await this.applyChange(filePaths, async () => {
      if (reviewed) {
        const entries = filePaths.map((filePath) => ({
          filePath,
          ranges: byFile.get(filePath),
          file: pr?.files.get(filePath),
        }));
        await this.session.store.setFilesReviewed(reviewKey, true, entries);
        return;
      }
      // Unmarking specific unit ranges: subtract only those ranges from each file.
      for (const filePath of filePaths) {
        const ranges = byFile.get(filePath);
        const file = pr?.files.get(filePath);
        if (!ranges) {
          await this.session.store.setFilesReviewed(reviewKey, false, [{ filePath, file }]);
          continue;
        }
        for (const range of ranges) {
          await this.session.store.toggleFileRange(reviewKey, filePath, range, file);
        }
      }
    });
  }

  private async updateFiles(
    forcedReviewed: boolean | undefined,
    clicked?: ReviewTarget,
    selected?: readonly ReviewTarget[]
  ): Promise<void> {
    const targets = targetsOfClick(clicked, selected);
    const filePaths = [...new Set(targets.flatMap((target) => this.filePathsOf(target)))];
    if (filePaths.length === 0) return;
    const reviewKey = this.session.reviewKey();
    this.session.recordFilesEdited(filePaths);
    const state = this.session.store.getStateView(reviewKey);
    const toggles = filePaths.map((filePath) => this.toggleOf(filePath, state));
    const markAsReviewed = forcedReviewed ?? !toggles.every((toggle) => toggle.isReviewed);
    const knownViewed = this.session.getLastKnownViewedPaths(reviewKey);
    const reviewedBefore = new Set(
      toggles
        .filter((toggle) => {
          if (!this.session.pr?.files.has(toggle.filePath)) return false;
          if (toggle.isReviewed) return true;
          if (forcedReviewed !== false) return false;
          return hasAnyMarksForFile(state, toggle.filePath) || Boolean(knownViewed?.has(toggle.filePath));
        })
        .map((toggle) => toggle.filePath)
    );
    await this.applyChange(filePaths, () => this.session.store.setFilesReviewed(reviewKey, markAsReviewed, toggles), {
      reviewedBefore,
    });
  }

  async reset(): Promise<void> {
    const confirm = await vscode.window.showWarningMessage(
      `Reset reviewed markers for ${this.session.reviewKey()}? (Pending comments will be preserved.)`,
      'Reset',
      'Cancel'
    );
    if (confirm !== 'Reset') return;
    const reviewKey = this.session.reviewKey();
    const pr = this.session.pr;
    const allPrFiles = pr ? [...pr.files.keys()] : [];
    const prFilesWithNodeId = pr?.nodeId ? allPrFiles : [];
    const knownViewed = this.session.getLastKnownViewedPaths(reviewKey);
    const previouslyReviewed = prFilesWithNodeId.filter(
      (filePath) => this.progress.isFullyReviewedPrFile(filePath) || Boolean(knownViewed?.has(filePath))
    );
    this.loader.invalidateViewedLoad();
    this.session.recordFilesEdited(allPrFiles, reviewKey);
    await this.session.store.resetReviewedState(reviewKey);
    this.session.clearLastKnownViewedPaths(reviewKey);
    this.ui.refreshMarksAndTree();
    await this.setViewedOnGitHub(previouslyReviewed, false);
  }

  private toggleOf(filePath: string, state: Readonly<PrReviewState>): FileToggle {
    const file = this.session.pr?.files.get(filePath);
    const hasNoChangedLines = file?.changedLines.size === 0;
    const summary = hasNoChangedLines ? undefined : this.progress.summaryFor(filePath);
    // Files with no lines to mark are reviewed as a whole.
    if (!summary || summary.totalLines === 0) {
      return { filePath, ranges: undefined, isReviewed: Boolean(state.wholeFileReviewed[filePath]), file };
    }
    return { filePath, ranges: summary.unreviewedRanges, isReviewed: summary.status === 'reviewed', file };
  }

  private filePathsOf(target: ReviewTarget | undefined): string[] {
    if (target === undefined) {
      const editor = vscode.window.activeTextEditor;
      const filePath = editor ? this.session.fileKeyOf(editor.document) : undefined;
      return filePath ? [filePath] : [];
    }
    if (typeof target === 'string') return [target];
    if (target instanceof FileNode) return [target.summary.filePath];
    if (target instanceof FolderNode) return target.files.map((file) => file.filePath);
    return [];
  }

  private reviewedPrFilesIn(filePaths: readonly string[]): Set<string> {
    return new Set(filePaths.filter((filePath) => this.progress.isFullyReviewedPrFile(filePath)));
  }

  private async applyChange(
    filePaths: readonly string[],
    change: () => Promise<unknown>,
    options: { reviewedBefore?: ReadonlySet<string> } = {}
  ): Promise<void> {
    const reviewedBefore =
      options.reviewedBefore ?? (this.session.pr?.nodeId ? this.reviewedPrFilesIn(filePaths) : undefined);
    await change();
    const [onlyFile] = filePaths;
    if (filePaths.length === 1 && onlyFile !== undefined) this.ui.refreshFile(onlyFile);
    else this.ui.refreshMarksAndTree();
    if (reviewedBefore) await this.syncViewedOnGitHub(filePaths, reviewedBefore);
  }

  private async syncViewedOnGitHub(filePaths: readonly string[], reviewedBefore: ReadonlySet<string>): Promise<void> {
    const reviewedNow = this.reviewedPrFilesIn(filePaths);
    const newlyReviewed = filePaths.filter((filePath) => reviewedNow.has(filePath) && !reviewedBefore.has(filePath));
    const noLongerReviewed = filePaths.filter((filePath) => !reviewedNow.has(filePath) && reviewedBefore.has(filePath));
    if (noLongerReviewed.length > 0) {
      this.session.removeLastKnownViewedPaths(this.session.reviewKey(), noLongerReviewed);
    }
    await Promise.all([this.setViewedOnGitHub(newlyReviewed, true), this.setViewedOnGitHub(noLongerReviewed, false)]);
  }

  private async setViewedOnGitHub(filePaths: readonly string[], viewed: boolean): Promise<void> {
    // Best effort: local marks stand even if GitHub refuses. PRs cached before node ids were stored skip this
    // until the background refresh fills the id in.
    const pr = this.session.pr;
    if (!pr?.nodeId) return;
    const update = () => this.session.github.setFilesViewed(pr, filePaths, viewed);
    await this.viewedUpdatesInOrder(update).catch((error) => this.warnViewedFailureOnce(error));
  }

  private warnViewedFailureOnce(error: unknown): void {
    if (this.viewedFailureShown) return;
    this.viewedFailureShown = true;
    vscode.window.showWarningMessage(`Could not update the "Viewed" box on GitHub: ${errorMessage(error)}`);
  }
}

function targetsOfClick(
  clicked: ReviewTarget | undefined,
  selected: readonly ReviewTarget[] | undefined
): ReadonlyArray<ReviewTarget | undefined> {
  // A tick on a row outside the selection means that row, not the selection.
  if (clicked === undefined || !selected || selected.length < 2) return [clicked];
  return selected.includes(clicked) ? selected : [clicked];
}
