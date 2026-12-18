import * as vscode from 'vscode';
import type { LineRange } from '../core/types';

export interface EditorDecorationProvider {
  getReviewedRanges(filePath: string): readonly LineRange[];
  getUnreviewedRanges(filePath: string): readonly LineRange[];
}

export function getAllOpenEditors(): vscode.TextEditor[] {
  const editors = new Set<vscode.TextEditor>(vscode.window.visibleTextEditors);
  if (vscode.window.activeTextEditor) {
    editors.add(vscode.window.activeTextEditor);
  }
  return Array.from(editors);
}

/** Tracks rendered keys per editor using `editor.id` when available (survives RPC proxy wrappers) or WeakMap fallback. */
export class EditorRenderCache {
  private readonly byId = new Map<string, string>();
  private readonly byObj = new WeakMap<vscode.TextEditor, string>();

  get(editor: vscode.TextEditor): string | undefined {
    const id = (editor as { id?: string }).id;
    return typeof id === 'string' ? this.byId.get(id) : this.byObj.get(editor);
  }

  set(editor: vscode.TextEditor, key: string): void {
    const id = (editor as { id?: string }).id;
    if (typeof id === 'string') {
      if (this.byId.size > 200) this.byId.clear();
      this.byId.set(id, key);
    } else {
      this.byObj.set(editor, key);
    }
  }
}

/**
 * Manages green reviewed highlights and active amber unreviewed highlights across visible editors.
 * Tracks per-file/global revisions to skip redundant `setDecorations` IPC calls on tab and pane switches.
 */
export class DecorationManager implements vscode.Disposable {
  readonly reviewedDecoration: vscode.TextEditorDecorationType;
  readonly unreviewedDecoration: vscode.TextEditorDecorationType;
  private readonly amberActiveFiles = new Set<string>();
  private readonly fileRevisions = new Map<string, number>();
  private globalRevision = 0;
  private readonly renderedCache = new EditorRenderCache();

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

  invalidateFile(filePath: string): void {
    this.fileRevisions.set(filePath, (this.fileRevisions.get(filePath) ?? 0) + 1);
  }

  invalidateAll(): void {
    this.globalRevision++;
  }

  enableAmberForFile(filePath: string): void {
    this.amberActiveFiles.add(filePath);
    this.invalidateFile(filePath);
  }

  clearAmberForFile(filePath: string): void {
    this.amberActiveFiles.delete(filePath);
    this.invalidateFile(filePath);
  }

  refreshEditor(editor: vscode.TextEditor | undefined, force = false): void {
    if (!editor || (editor.document as { isClosed?: boolean }).isClosed) return;
    const fileKey = this.resolveFileKey(editor.document);
    if (!fileKey) return;

    const amberFlag = this.amberActiveFiles.has(fileKey) ? 1 : 0;
    const renderKey = `${fileKey}:${this.globalRevision}:${this.fileRevisions.get(fileKey) ?? 0}:${amberFlag}`;
    if (!force && this.renderedCache.get(editor) === renderKey) {
      return;
    }

    const reviewed = this.provider.getReviewedRanges(fileKey);
    editor.setDecorations(
      this.reviewedDecoration,
      reviewed.map((r) => new vscode.Range(r.startLine - 1, 0, r.endLine - 1, 0))
    );

    if (!amberFlag) {
      editor.setDecorations(this.unreviewedDecoration, []);
      this.renderedCache.set(editor, renderKey);
      return;
    }

    const unreviewed = this.provider.getUnreviewedRanges(fileKey);
    if (unreviewed.length === 0) {
      this.amberActiveFiles.delete(fileKey);
    }
    editor.setDecorations(
      this.unreviewedDecoration,
      unreviewed.map((r) => new vscode.Range(r.startLine - 1, 0, r.endLine - 1, 0))
    );
    const updatedKey = `${fileKey}:${this.globalRevision}:${this.fileRevisions.get(fileKey) ?? 0}:${this.amberActiveFiles.has(fileKey) ? 1 : 0}`;
    this.renderedCache.set(editor, updatedKey);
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
    if (invalidate) this.invalidateAll();
    for (const editor of getAllOpenEditors()) {
      this.refreshEditor(editor, invalidate);
    }
  }

  dispose(): void {
    this.reviewedDecoration.dispose();
    this.unreviewedDecoration.dispose();
  }
}
