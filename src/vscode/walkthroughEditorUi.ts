import * as vscode from 'vscode';
import { reviewOrder } from '../core/callTree';
import { intersectSortedRanges, rangesOfLines, subtractSortedRanges } from '../core/rangeMath';
import { coversLine, spansOf } from '../core/walkthroughGuide';
import type { TriageTier, WalkthroughUnit } from '../core/types';
import { truncatePreview } from './commentHost';
import type { ReviewSession } from './reviewSession';
import type { WalkthroughController } from './walkthroughController';
import {
  createStatusBarItemIfSupported,
  isFileScheme,
  registerCodeLensProviderIfSupported,
  registerHoverProviderIfSupported,
  zeroWidthRangeAt,
} from './vscodeCompat';

const TIER_LABELS: Record<TriageTier, string> = {
  must: 'Must Review',
  review: 'Review',
  skip: 'Safe to Skip',
};

export interface UnitProgressInfo {
  totalLines: number;
  reviewedLines: number;
  isReviewed: boolean;
}

export function computeUnitProgress(session: ReviewSession, unit: WalkthroughUnit): UnitProgressInfo {
  const reviewKey = session.reviewKey();
  const state = session.store.getStateView(reviewKey);
  if (unit.changedRanges.length === 0) {
    let done = Boolean(state.wholeFileReviewed[unit.filePath]);
    // A note on unchanged code is done when it is ticked, or along with every change in its file.
    if (!done && unit.noteLines) {
      const marked = state.reviewedByFile[unit.filePath] ?? [];
      const changed = session.pr?.files.get(unit.filePath)?.changedLines ?? new Set<number>();
      done =
        subtractSortedRanges([unit.noteLines], marked).length === 0 ||
        (changed.size > 0 && subtractSortedRanges(rangesOfLines(changed), marked).length === 0);
    }
    return { totalLines: 0, reviewedLines: 0, isReviewed: done };
  }
  const reviewed = state.reviewedByFile[unit.filePath] ?? [];
  const totalLines = unit.changedRanges.reduce((sum, r) => sum + (r.endLine - r.startLine + 1), 0);
  const covered = intersectSortedRanges(reviewed, unit.changedRanges);
  const reviewedLines = covered.reduce((sum, r) => sum + (r.endLine - r.startLine + 1), 0);
  return { totalLines, reviewedLines, isReviewed: totalLines > 0 && reviewedLines === totalLines };
}

export class WalkthroughEditorUi implements vscode.Disposable {
  private readonly _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
  private readonly codeLensRegistration: vscode.Disposable | undefined;
  private readonly hoverRegistration: vscode.Disposable | undefined;
  private readonly statusBarItem: vscode.StatusBarItem | undefined;
  private active = true;
  private activeUnitId: string | undefined;

  constructor(
    private readonly session: ReviewSession,
    private readonly walkthrough: WalkthroughController
  ) {
    const selector: vscode.DocumentSelector = { scheme: 'file' };
    this.codeLensRegistration = registerCodeLensProviderIfSupported(selector, {
      onDidChangeCodeLenses: this._onDidChangeCodeLenses.event,
      provideCodeLenses: (document) => this.provideCodeLenses(document),
    });
    this.hoverRegistration = registerHoverProviderIfSupported(selector, {
      provideHover: (document, position) => this.provideHover(document, position),
    });
    const alignment = (vscode as Partial<typeof vscode>).StatusBarAlignment?.Right;
    this.statusBarItem = createStatusBarItemIfSupported(alignment, 100);
    if (this.statusBarItem) {
      this.statusBarItem.command = 'prReview.markUnitReviewedAndNext';
    }
  }

  setActiveUnitId(unitId: string | undefined): void {
    this.activeUnitId = unitId;
    this.updateStatusBar();
  }

  getActiveUnitId(): string | undefined {
    return this.activeUnitId;
  }

  refresh(): void {
    if (!this.active) return;
    this._onDidChangeCodeLenses.fire();
    this.updateStatusBar();
  }

  suspend(): void {
    this.active = false;
    this.activeUnitId = undefined;
    this.statusBarItem?.hide();
    this._onDidChangeCodeLenses.fire();
  }

  resume(): void {
    this.active = true;
    this.refresh();
  }

  dispose(): void {
    this.active = false;
    this.codeLensRegistration?.dispose();
    this.hoverRegistration?.dispose();
    this.statusBarItem?.dispose();
    this._onDidChangeCodeLenses.dispose();
  }

  private provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!this.active || !this.session.pr || !isFileScheme(document.uri)) return [];
    const filePath = this.session.fileKeyOf(document);
    if (!filePath) return [];
    const units = this.walkthrough.getUnitsForFile(filePath);
    if (units.length === 0) return [];

    const lenses: vscode.CodeLens[] = [];
    for (const unit of units) {
      const lineIndex = this.session.drift.nearestEditorLineIndex(filePath, spansOf(unit)[0]!.startLine);
      const lensRange = zeroWidthRangeAt(Math.max(0, Math.min(lineIndex, Math.max(0, document.lineCount - 1))));
      const progress = computeUnitProgress(this.session, unit);
      lenses.push(
        new vscode.CodeLens(lensRange, {
          title: progress.isReviewed ? '$(check) Reviewed' : '$(check) Mark reviewed & next',
          command: 'prReview.markUnitReviewedAndNext',
          arguments: [unit.id],
        }),
        new vscode.CodeLens(lensRange, {
          title: '$(comment) Comment',
          command: 'prReview.addCommentAtLine',
          arguments: [unit.filePath, unit.changedRanges[0]?.startLine ?? unit.range.startLine],
        }),
        new vscode.CodeLens(lensRange, {
          title: `$(sparkle) ${truncatePreview(unit.reason, 56)}`,
          command: 'prReview.showUnitAiNote',
          arguments: [unit.id],
        })
      );
    }
    return lenses;
  }

  private provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    if (!this.active || !this.session.pr || !isFileScheme(document.uri)) return undefined;
    const filePath = this.session.fileKeyOf(document);
    if (!filePath) return undefined;
    const prFile = this.session.pr.files.get(filePath);
    if (!prFile) return undefined;

    const editorLine = position.line + 1;
    const mapped = this.session.drift.prRangeOf(filePath, { startLine: editorLine, endLine: editorLine });
    const prLine = mapped?.startLine;
    if (!prLine || !prFile.changedLines.has(prLine)) return undefined;

    const triage = this.walkthrough.getTriageForLine(filePath, prLine);
    const reviewedRanges = this.session.store.getReviewedRanges(this.session.reviewKey(), filePath);
    const isReviewed = reviewedRanges.some((r) => prLine >= r.startLine && prLine <= r.endLine);

    const heading = isReviewed
      ? '**✓ Reviewed**'
      : `**${TIER_LABELS[triage?.tier ?? 'review']}**${
          triage?.source === 'ai' && triage.confidence !== undefined
            ? ` · AI (${Math.round(triage.confidence * 100)}%)`
            : triage?.source === 'rule'
              ? ' · Deterministic rule'
              : ''
        }`;
    const notes = this.walkthrough
      .getUnitsForFile(filePath)
      .filter((unit) => coversLine(unit, prLine))
      .flatMap((unit) => unit.notes ?? []);
    const body = [...new Set([triage?.reason ?? 'Changed in this pull request.', ...notes])].join('\n\n');
    return new vscode.Hover(new vscode.MarkdownString(`${heading}\n\n${body}`));
  }

  private updateStatusBar(): void {
    if (!this.statusBarItem) return;
    const plan = this.active ? this.walkthrough.getPlan() : undefined;
    if (!plan || plan.units.length === 0) {
      this.statusBarItem.hide();
      return;
    }

    const active = this.resolveCurrentUnit(plan.units);
    const remainingCritical = plan.units.filter(
      (unit) => unit.tier !== 'skip' && !computeUnitProgress(this.session, unit).isReviewed
    ).length;
    const remainingSkip = plan.units.filter(
      (unit) => unit.tier === 'skip' && !computeUnitProgress(this.session, unit).isReviewed
    ).length;

    if (!active) {
      if (remainingSkip > 0) {
        this.statusBarItem.text = `$(check) Mark ${remainingSkip} safe-to-skip reviewed`;
        this.statusBarItem.tooltip = 'Only Safe to Skip items remain in this PR.';
        this.statusBarItem.command = 'prReview.markSafeToSkipReviewed';
        this.statusBarItem.show();
        return;
      }
      this.statusBarItem.hide();
      return;
    }

    const prog = computeUnitProgress(this.session, active);
    this.statusBarItem.command = 'prReview.markUnitReviewedAndNext';
    this.statusBarItem.text = prog.isReviewed
      ? `$(check) Reviewed: ${active.shortLabel}`
      : `$(check) Reviewed & Next (${remainingCritical} left): ${active.shortLabel}`;
    this.statusBarItem.tooltip = `${TIER_LABELS[active.tier]} — ${active.reason}`;
    this.statusBarItem.show();
  }

  private resolveCurrentUnit(units: readonly WalkthroughUnit[]): WalkthroughUnit | undefined {
    const activeEditor = vscode.window.activeTextEditor;
    if (activeEditor && isFileScheme(activeEditor.document.uri)) {
      const filePath = this.session.fileKeyOf(activeEditor.document);
      if (filePath) {
        const line = activeEditor.selection.active.line + 1;
        const prLine = this.session.drift.prRangeOf(filePath, { startLine: line, endLine: line })?.startLine ?? line;
        const containing = units.find((unit) => unit.filePath === filePath && coversLine(unit, prLine));
        if (containing) return containing;
      }
    }
    if (this.activeUnitId) {
      const tracked = units.find((u) => u.id === this.activeUnitId);
      if (tracked && !computeUnitProgress(this.session, tracked).isReviewed) return tracked;
    }
    const links = this.walkthrough.getPlan()?.links ?? [];
    return reviewOrder(units, links).order.find(
      (u) => u.tier !== 'skip' && !computeUnitProgress(this.session, u).isReviewed
    );
  }
}
