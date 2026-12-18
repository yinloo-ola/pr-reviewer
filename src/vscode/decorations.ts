import * as vscode from 'vscode';
import type { LineRange } from '../core/types';

export interface EditorDecorationProvider {
  getReviewedRanges(filePath: string): LineRange[];
  getUnreviewedRanges(filePath: string): LineRange[];
}

export function getAllOpenEditors(): vscode.TextEditor[] {
  const editors = new Set<vscode.TextEditor>(vscode.window.visibleTextEditors);
  if (vscode.window.activeTextEditor) {
    editors.add(vscode.window.activeTextEditor);
  }
  return Array.from(editors);
}

/** Manages green reviewed highlights and active amber unreviewed highlights across visible editors. */
export class DecorationManager implements vscode.Disposable {
  readonly reviewedDecoration: vscode.TextEditorDecorationType;
  readonly unreviewedDecoration: vscode.TextEditorDecorationType;
  private readonly amberActiveFiles = new Set<string>();

  constructor(
    private readonly resolveFileKey: (document: vscode.TextDocument) => string | undefined,
    private readonly provider: EditorDecorationProvider
  ) {
    this.reviewedDecoration = vscode.window.createTextEditorDecorationType({
      backgroundColor: 'rgba(46, 160, 67, 0.15)',
      isWholeLine: true,
      overviewRulerColor: '#2ea043',
      overviewRulerLane: vscode.OverviewRulerLane.Right,
    });

    this.unreviewedDecoration = vscode.window.createTextEditorDecorationType({
      backgroundColor: 'rgba(210, 153, 34, 0.14)',
      isWholeLine: true,
      overviewRulerColor: '#d29922',
      overviewRulerLane: vscode.OverviewRulerLane.Right,
      after: {
        contentText: '  ← unreviewed',
        color: '#d29922',
        fontStyle: 'italic',
      },
    });
  }

  enableAmberForFile(filePath: string): void {
    this.amberActiveFiles.add(filePath);
  }

  clearAmberForFile(filePath: string): void {
    this.amberActiveFiles.delete(filePath);
  }

  refreshEditor(editor: vscode.TextEditor | undefined): void {
    if (!editor) return;
    const fileKey = this.resolveFileKey(editor.document);
    if (!fileKey) return;

    const reviewed = this.provider.getReviewedRanges(fileKey);
    editor.setDecorations(
      this.reviewedDecoration,
      reviewed.map((r) => new vscode.Range(r.startLine - 1, 0, r.endLine - 1, Number.MAX_SAFE_INTEGER))
    );

    if (!this.amberActiveFiles.has(fileKey)) {
      editor.setDecorations(this.unreviewedDecoration, []);
      return;
    }

    const unreviewed = this.provider.getUnreviewedRanges(fileKey);
    if (unreviewed.length === 0) {
      this.amberActiveFiles.delete(fileKey);
    }
    editor.setDecorations(
      this.unreviewedDecoration,
      unreviewed.map((r) => new vscode.Range(r.startLine - 1, 0, r.endLine - 1, Number.MAX_SAFE_INTEGER))
    );
  }

  refreshAllVisible(): void {
    for (const editor of getAllOpenEditors()) {
      this.refreshEditor(editor);
    }
  }

  dispose(): void {
    this.reviewedDecoration.dispose();
    this.unreviewedDecoration.dispose();
  }
}
