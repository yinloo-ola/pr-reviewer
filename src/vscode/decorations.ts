import * as vscode from 'vscode';
import type { LineRange } from '../core/types';

const UNREVIEWED_LABEL_TEXT = '  ← unreviewed';

interface EditorDecorationProvider {
  getReviewedRanges(filePath: string): readonly LineRange[];
  getUnreviewedRanges(filePath: string): readonly LineRange[];
  toEditorRanges(filePath: string, prRanges: readonly LineRange[]): readonly LineRange[];
}

export function isDocumentClosed(document: vscode.TextDocument): boolean {
  return (document as { isClosed?: boolean }).isClosed === true;
}

function zeroWidthRangeAtLine(oneBasedLine: number): vscode.Range {
  return new vscode.Range(oneBasedLine - 1, 0, oneBasedLine - 1, 0);
}

// End at a non-zero column on each line so hosts that coalesce adjacent whole-line ranges and
// treat column-0 ends as exclusive (RSCode) never drop the last line.
function oneRangePerLine(document: vscode.TextDocument, ranges: readonly LineRange[]): vscode.Range[] {
  const perLineRanges: vscode.Range[] = [];
  for (const range of ranges) {
    for (let line = range.startLine; line <= range.endLine; line++) {
      const lineIndex = line - 1;
      const lineLength =
        typeof document.lineAt === 'function' && lineIndex >= 0 && lineIndex < document.lineCount
          ? document.lineAt(lineIndex).text.length
          : 0;
      perLineRanges.push(new vscode.Range(lineIndex, 0, lineIndex, Math.max(1, lineLength)));
    }
  }
  return perLineRanges;
}

export function getAllOpenEditors(): vscode.TextEditor[] {
  const editors = new Set<vscode.TextEditor>(vscode.window.visibleTextEditors);
  if (vscode.window.activeTextEditor) {
    editors.add(vscode.window.activeTextEditor);
  }
  return Array.from(editors);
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

function rangesSignature(ranges: readonly LineRange[]): string {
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

  setShowLabel(show: boolean): void {
    if (this.showUnreviewedLabel === show) return;
    this.showUnreviewedLabel = show;
    this.refreshAllVisible(true);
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
    this.invalidateFile(filePath);
    for (const editor of getAllOpenEditors()) {
      if (this.resolveFileKey(editor.document) === filePath) {
        this.refreshEditor(editor, true);
      }
    }
  }

  refreshAllVisible(invalidate = false): void {
    if (invalidate) this.globalRevision++;
    for (const editor of getAllOpenEditors()) {
      this.refreshEditor(editor, invalidate);
    }
  }

  dispose(): void {
    this.reviewedDecoration.dispose();
    this.unreviewedDecoration.dispose();
    this.unreviewedLabelDecoration.dispose();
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
    editor.setDecorations(this.reviewedDecoration, oneRangePerLine(editor.document, reviewed));
  }

  private drawUnreviewed(editor: vscode.TextEditor, fileKey: string, cache: EditorDrawState): void {
    const prUnreviewed = this.provider.getUnreviewedRanges(fileKey);
    if (prUnreviewed.length === 0) {
      this.filesWithAmberEnabled.delete(fileKey);
    }
    const unreviewed = this.provider.toEditorRanges(fileKey, prUnreviewed);
    const unreviewedSig = rangesSignature(unreviewed);
    if (cache.unreviewedSig !== unreviewedSig) {
      cache.unreviewedSig = unreviewedSig;
      editor.setDecorations(this.unreviewedDecoration, oneRangePerLine(editor.document, unreviewed));
    }
    const labelSig = this.showUnreviewedLabel ? unreviewedSig : '';
    if (cache.labelSig !== labelSig) {
      cache.labelSig = labelSig;
      editor.setDecorations(this.unreviewedLabelDecoration, this.labelRangesAtEndOf(unreviewed));
    }
  }

  private labelRangesAtEndOf(unreviewed: readonly LineRange[]): vscode.Range[] {
    if (!this.showUnreviewedLabel) return [];
    return unreviewed.map((range) => zeroWidthRangeAtLine(range.endLine));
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
