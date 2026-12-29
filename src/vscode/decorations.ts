import * as vscode from 'vscode';
import { intersectSortedRanges, mergeRanges, subtractSortedRanges } from '../core/rangeMath';
import type { LineRange, TriageRange } from '../core/types';
import { endOfLineRange, getAllOpenEditors, isDocumentClosed, lineLengthOf, wholeLinesRange } from './vscodeCompat';

const UNREVIEWED_LABEL_TEXT = '  ← unreviewed';

interface EditorDecorationProvider {
  getReviewedRanges(filePath: string): readonly LineRange[];
  getUnreviewedRanges(filePath: string): readonly LineRange[];
  toEditorRanges(filePath: string, prRanges: readonly LineRange[]): readonly LineRange[];
  getTriageRanges?(filePath: string): readonly TriageRange[];
}

// One range per block, ending past column 0 so RSCode (column-0 ends are exclusive) keeps the last line.
// An empty line has no column past 0, so trailing empty lines get one range each.
export function oneRangePerBlock(document: vscode.TextDocument, ranges: readonly LineRange[]): vscode.Range[] {
  if (ranges.length === 0) return [];
  const lineCount = document.lineCount;
  const blocks: vscode.Range[] = [];
  for (const range of ranges) {
    const start = range.startLine - 1;
    let end = range.endLine - 1;
    const trailingEmpty: vscode.Range[] = [];
    while (end > start && lineLengthOf(document, end, lineCount) === 0) {
      trailingEmpty.unshift(wholeLinesRange(document, end, end, lineCount));
      end--;
    }
    blocks.push(wholeLinesRange(document, start, end, lineCount), ...trailingEmpty);
  }
  return blocks;
}

function createReviewedDecoration(): vscode.TextEditorDecorationType {
  return vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('prReview.reviewedBackground'),
    isWholeLine: true,
    overviewRulerColor: new vscode.ThemeColor('prReview.reviewedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });
}

// A left-edge bar instead of inline text, which collided with GitLens blame annotations.
function createLeftBarDecoration(bgColorId: string, fgColorId: string): vscode.TextEditorDecorationType {
  return vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor(bgColorId),
    isWholeLine: true,
    borderColor: new vscode.ThemeColor(fgColorId),
    borderStyle: 'solid',
    borderWidth: '0 0 0 3px',
    overviewRulerColor: new vscode.ThemeColor(fgColorId),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });
}

function createUnreviewedEndOfRangeLabel(): vscode.TextEditorDecorationType {
  return vscode.window.createTextEditorDecorationType({
    after: {
      contentText: UNREVIEWED_LABEL_TEXT,
      color: new vscode.ThemeColor('prReview.unreviewedForeground'),
      fontStyle: 'italic',
    },
  });
}

interface EditorDrawState {
  stateKey: string;
  focusSig?: string;
  reviewedSig?: string;
  unreviewedSig?: string;
  mustSig?: string;
  skipSig?: string;
  labelSig?: string;
}

export function rangesSignature(ranges: readonly LineRange[]): string {
  if (ranges.length === 0) return '';
  let sig = '';
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]!;
    sig += i === 0 ? `${r.startLine}-${r.endLine}` : `,${r.startLine}-${r.endLine}`;
  }
  return sig;
}

function partitionUnreviewedByTier(
  unreviewedPr: readonly LineRange[],
  triage: readonly TriageRange[] | undefined
): { must: LineRange[]; review: LineRange[]; skip: LineRange[] } {
  if (unreviewedPr.length === 0 || !triage || triage.length === 0) {
    return { must: [], review: [...unreviewedPr], skip: [] };
  }
  const mustMask = mergeRanges(triage.filter((r) => r.tier === 'must'));
  const skipMask = mergeRanges(triage.filter((r) => r.tier === 'skip'));
  const must = intersectSortedRanges(unreviewedPr, mustMask);
  const afterMust = must.length > 0 ? subtractSortedRanges(unreviewedPr, must) : [...unreviewedPr];
  const skip = intersectSortedRanges(afterMust, skipMask);
  const review = skip.length > 0 ? subtractSortedRanges(afterMust, skip) : afterMust;
  return { must, review, skip };
}

export class DecorationManager implements vscode.Disposable {
  private readonly reviewedDecoration = createReviewedDecoration();
  private readonly unreviewedDecoration = createLeftBarDecoration(
    'prReview.unreviewedBackground',
    'prReview.unreviewedForeground'
  );
  private readonly mustReviewDecoration = createLeftBarDecoration(
    'prReview.mustReviewBackground',
    'prReview.mustReviewForeground'
  );
  private readonly safeToSkipDecoration = createLeftBarDecoration(
    'prReview.safeToSkipBackground',
    'prReview.safeToSkipForeground'
  );
  private readonly unreviewedLabelDecoration = createUnreviewedEndOfRangeLabel();
  private readonly focusDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('prReview.focusedUnitBackground'),
    isWholeLine: true,
  });
  private focus: { unitId: string; filePath: string; ranges: readonly LineRange[] } | undefined;
  private showUnreviewedLabel = false;
  private readonly filesWithAmberEnabled = new Set<string>();
  private readonly fileRevisions = new Map<string, number>();
  private globalRevision = 0;
  // A re-shown editor is a new object with its decorations cleared, so it misses here and is redrawn.
  // Never key by editor.id: it survives that reset.
  private readonly lastDrawnByEditorObject = new WeakMap<vscode.TextEditor, EditorDrawState>();

  constructor(
    private readonly resolveFileKey: (document: vscode.TextDocument) => string | undefined,
    private readonly provider: EditorDecorationProvider
  ) {}

  setShowLabel(show: boolean, redraw = true): void {
    if (this.showUnreviewedLabel === show) return;
    this.showUnreviewedLabel = show;
    if (redraw) this.refreshAllVisible(true);
  }

  get focusedFile(): string | undefined {
    return this.focus?.filePath;
  }

  get focusedUnitId(): string | undefined {
    return this.focus?.unitId;
  }

  /** Tints the lines (PR head numbers) of the walkthrough row being looked at; only one at a time. */
  setFocus(focus: { unitId: string; filePath: string; ranges: readonly LineRange[] } | undefined): void {
    for (const filePath of [this.focus?.filePath, focus?.filePath]) {
      if (filePath) this.invalidateFile(filePath);
    }
    this.focus = focus;
    this.refreshAllVisible(false);
  }

  enableAmberForFile(filePath: string): void {
    this.filesWithAmberEnabled.add(filePath);
    this.invalidateFile(filePath);
  }

  clearAmberForFile(filePath: string): void {
    this.filesWithAmberEnabled.delete(filePath);
    this.invalidateFile(filePath);
  }

  refreshFile(filePath: string): void {
    this.pruneCompletedAmber([filePath]);
    this.invalidateFile(filePath);
    for (const editor of getAllOpenEditors()) {
      if (this.resolveFileKey(editor.document) === filePath) {
        this.refreshEditor(editor, true);
      }
    }
  }

  refreshAllVisible(invalidate = false): void {
    if (invalidate) {
      this.pruneCompletedAmber(this.filesWithAmberEnabled);
      this.globalRevision++;
    }
    for (const editor of getAllOpenEditors()) {
      this.refreshEditor(editor, invalidate);
    }
  }

  clearAllVisible(): void {
    this.focus = undefined;
    this.filesWithAmberEnabled.clear();
    this.fileRevisions.clear();
    this.globalRevision++;
    for (const editor of getAllOpenEditors()) {
      if (isDocumentClosed(editor.document)) continue;
      const cache = this.lastDrawnByEditorObject.get(editor);
      if (!cache) continue;
      if (cache.focusSig) editor.setDecorations(this.focusDecoration, []);
      if (cache.reviewedSig) editor.setDecorations(this.reviewedDecoration, []);
      if (cache.unreviewedSig) editor.setDecorations(this.unreviewedDecoration, []);
      if (cache.mustSig) editor.setDecorations(this.mustReviewDecoration, []);
      if (cache.skipSig) editor.setDecorations(this.safeToSkipDecoration, []);
      if (cache.labelSig) editor.setDecorations(this.unreviewedLabelDecoration, []);
      this.lastDrawnByEditorObject.delete(editor);
    }
  }

  dispose(): void {
    this.focusDecoration.dispose();
    this.reviewedDecoration.dispose();
    this.unreviewedDecoration.dispose();
    this.mustReviewDecoration.dispose();
    this.safeToSkipDecoration.dispose();
    this.unreviewedLabelDecoration.dispose();
  }

  private pruneCompletedAmber(filePaths: Iterable<string>): void {
    for (const filePath of [...filePaths]) {
      if (this.filesWithAmberEnabled.has(filePath) && this.provider.getUnreviewedRanges(filePath).length === 0) {
        this.filesWithAmberEnabled.delete(filePath);
      }
    }
  }

  private invalidateFile(filePath: string): void {
    this.fileRevisions.set(filePath, (this.fileRevisions.get(filePath) ?? 0) + 1);
  }

  private drawStateKey(fileKey: string): string {
    const fileRevision = this.fileRevisions.get(fileKey) ?? 0;
    const amberFlag = this.filesWithAmberEnabled.has(fileKey) ? 1 : 0;
    return `${fileKey}:${this.globalRevision}:${fileRevision}:${amberFlag}`;
  }

  private refreshEditor(editor: vscode.TextEditor, force: boolean): void {
    if (isDocumentClosed(editor.document)) return;
    const fileKey = this.resolveFileKey(editor.document);
    if (!fileKey) return;
    const stateKey = this.drawStateKey(fileKey);
    const cache = this.lastDrawnByEditorObject.get(editor);
    if (!force && cache?.stateKey === stateKey) return;

    const nextCache: EditorDrawState = cache ?? { stateKey };
    nextCache.stateKey = stateKey;
    this.drawFocus(editor, fileKey, nextCache);
    this.drawReviewed(editor, fileKey, nextCache);
    if (this.filesWithAmberEnabled.has(fileKey)) {
      this.drawUnreviewed(editor, fileKey, nextCache);
    } else {
      this.clearUnreviewed(editor, nextCache);
    }
    this.lastDrawnByEditorObject.set(editor, nextCache);
  }

  private drawFocus(editor: vscode.TextEditor, fileKey: string, cache: EditorDrawState): void {
    const prRanges = this.focus?.filePath === fileKey ? this.focus.ranges : [];
    const ranges = this.provider.toEditorRanges(fileKey, prRanges);
    const sig = rangesSignature(ranges);
    if ((cache.focusSig ?? '') === sig) return;
    cache.focusSig = sig;
    editor.setDecorations(this.focusDecoration, oneRangePerBlock(editor.document, ranges));
  }

  private drawReviewed(editor: vscode.TextEditor, fileKey: string, cache: EditorDrawState): void {
    const reviewed = this.provider.toEditorRanges(fileKey, this.provider.getReviewedRanges(fileKey));
    const sig = rangesSignature(reviewed);
    if (cache.reviewedSig === sig) return;
    cache.reviewedSig = sig;
    editor.setDecorations(this.reviewedDecoration, oneRangePerBlock(editor.document, reviewed));
  }

  private drawUnreviewed(editor: vscode.TextEditor, fileKey: string, cache: EditorDrawState): void {
    const unreviewedPr = this.provider.getUnreviewedRanges(fileKey);
    const { must: mustPr, review: reviewPr, skip: skipPr } = partitionUnreviewedByTier(
      unreviewedPr,
      this.provider.getTriageRanges?.(fileKey)
    );
    const reviewEd = this.provider.toEditorRanges(fileKey, reviewPr);
    const mustEd = this.provider.toEditorRanges(fileKey, mustPr);
    const skipEd = this.provider.toEditorRanges(fileKey, skipPr);

    const reviewSig = rangesSignature(reviewEd);
    if (cache.unreviewedSig !== reviewSig) {
      cache.unreviewedSig = reviewSig;
      editor.setDecorations(this.unreviewedDecoration, oneRangePerBlock(editor.document, reviewEd));
    }
    const mustSig = rangesSignature(mustEd);
    if (cache.mustSig !== mustSig) {
      cache.mustSig = mustSig;
      editor.setDecorations(this.mustReviewDecoration, oneRangePerBlock(editor.document, mustEd));
    }
    const skipSig = rangesSignature(skipEd);
    if (cache.skipSig !== skipSig) {
      cache.skipSig = skipSig;
      editor.setDecorations(this.safeToSkipDecoration, oneRangePerBlock(editor.document, skipEd));
    }

    const allUnreviewedEd = this.provider.toEditorRanges(fileKey, unreviewedPr);
    const labelSig = this.showUnreviewedLabel ? rangesSignature(allUnreviewedEd) : '';
    if (cache.labelSig !== labelSig) {
      cache.labelSig = labelSig;
      editor.setDecorations(this.unreviewedLabelDecoration, this.labelRangesAtEndOf(editor.document, allUnreviewedEd));
    }
  }

  private labelRangesAtEndOf(document: vscode.TextDocument, unreviewed: readonly LineRange[]): vscode.Range[] {
    if (!this.showUnreviewedLabel || unreviewed.length === 0) return [];
    const lineCount = document.lineCount;
    return unreviewed.map((range) => endOfLineRange(document, range.endLine - 1, lineCount));
  }

  private clearUnreviewed(editor: vscode.TextEditor, cache: EditorDrawState): void {
    if (cache.unreviewedSig !== '') {
      cache.unreviewedSig = '';
      editor.setDecorations(this.unreviewedDecoration, []);
    }
    if (cache.mustSig !== '') {
      cache.mustSig = '';
      editor.setDecorations(this.mustReviewDecoration, []);
    }
    if (cache.skipSig !== '') {
      cache.skipSig = '';
      editor.setDecorations(this.safeToSkipDecoration, []);
    }
    if (cache.labelSig !== '') {
      cache.labelSig = '';
      editor.setDecorations(this.unreviewedLabelDecoration, []);
    }
  }
}
