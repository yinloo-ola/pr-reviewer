import * as vscode from 'vscode';
import type { LineRange } from '../core/types';
import { endOfLineRange, getAllOpenEditors, isDocumentClosed, lineLengthOf, wholeLinesRange } from './vscodeCompat';

const UNREVIEWED_LABEL_TEXT = '  ← unreviewed';

interface EditorDecorationProvider {
  getReviewedRanges(filePath: string): readonly LineRange[];
  getUnreviewedRanges(filePath: string): readonly LineRange[];
  toEditorRanges(filePath: string, prRanges: readonly LineRange[]): readonly LineRange[];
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
function createUnreviewedLeftBarDecoration(): vscode.TextEditorDecorationType {
  return vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('prReview.unreviewedBackground'),
    isWholeLine: true,
    borderColor: new vscode.ThemeColor('prReview.unreviewedForeground'),
    borderStyle: 'solid',
    borderWidth: '0 0 0 3px',
    overviewRulerColor: new vscode.ThemeColor('prReview.unreviewedForeground'),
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
  reviewedSig?: string;
  unreviewedSig?: string;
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

export class DecorationManager implements vscode.Disposable {
  private readonly reviewedDecoration = createReviewedDecoration();
  private readonly unreviewedDecoration = createUnreviewedLeftBarDecoration();
  private readonly unreviewedLabelDecoration = createUnreviewedEndOfRangeLabel();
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
    this.filesWithAmberEnabled.clear();
    this.fileRevisions.clear();
    this.globalRevision++;
    for (const editor of getAllOpenEditors()) {
      if (isDocumentClosed(editor.document)) continue;
      const cache = this.lastDrawnByEditorObject.get(editor);
      if (!cache) continue;
      if (cache.reviewedSig) editor.setDecorations(this.reviewedDecoration, []);
      if (cache.unreviewedSig) editor.setDecorations(this.unreviewedDecoration, []);
      if (cache.labelSig) editor.setDecorations(this.unreviewedLabelDecoration, []);
      this.lastDrawnByEditorObject.delete(editor);
    }
  }

  dispose(): void {
    this.reviewedDecoration.dispose();
    this.unreviewedDecoration.dispose();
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
    this.drawReviewed(editor, fileKey, nextCache);
    if (this.filesWithAmberEnabled.has(fileKey)) {
      this.drawUnreviewed(editor, fileKey, nextCache);
    } else {
      this.clearUnreviewed(editor, nextCache);
    }
    this.lastDrawnByEditorObject.set(editor, nextCache);
  }

  private drawReviewed(editor: vscode.TextEditor, fileKey: string, cache: EditorDrawState): void {
    const reviewed = this.provider.toEditorRanges(fileKey, this.provider.getReviewedRanges(fileKey));
    const sig = rangesSignature(reviewed);
    if (cache.reviewedSig === sig) return;
    cache.reviewedSig = sig;
    editor.setDecorations(this.reviewedDecoration, oneRangePerBlock(editor.document, reviewed));
  }

  private drawUnreviewed(editor: vscode.TextEditor, fileKey: string, cache: EditorDrawState): void {
    const unreviewed = this.provider.toEditorRanges(fileKey, this.provider.getUnreviewedRanges(fileKey));
    const unreviewedSig = rangesSignature(unreviewed);
    if (cache.unreviewedSig !== unreviewedSig) {
      cache.unreviewedSig = unreviewedSig;
      editor.setDecorations(this.unreviewedDecoration, oneRangePerBlock(editor.document, unreviewed));
    }
    const labelSig = this.showUnreviewedLabel ? unreviewedSig : '';
    if (cache.labelSig !== labelSig) {
      cache.labelSig = labelSig;
      editor.setDecorations(this.unreviewedLabelDecoration, this.labelRangesAtEndOf(editor.document, unreviewed));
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
    if (cache.labelSig !== '') {
      cache.labelSig = '';
      editor.setDecorations(this.unreviewedLabelDecoration, []);
    }
  }
}
