import * as path from 'node:path';
import * as vscode from 'vscode';
import { linesToRanges } from '../core/rangeMath';
import type { PendingComment, PrContext } from '../core/types';
import { getAllOpenEditors } from './decorations';

export interface CommentHostCallbacks {
  resolveFileKey: (docOrUri: vscode.TextDocument | vscode.Uri) => string | undefined;
  resolveRepoRoot: () => string | undefined;
  getActivePr: () => PrContext | undefined;
  getPendingComments: () => readonly PendingComment[];
  onDeleteComment: (commentId: string) => Promise<void>;
}

interface NativePendingComment extends vscode.Comment {
  commentId: string;
}

/**
 * Manages inline PR comments using native `CommentController` when available in the host,
 * falling back transparently to `TextEditorDecorationType` badges + hover tooltips otherwise.
 */
export class CommentHost implements vscode.Disposable {
  private readonly controller: vscode.CommentController | undefined;
  private readonly fallbackDecoration: vscode.TextEditorDecorationType;
  private readonly threadsByKey = new Map<string, vscode.CommentThread>();
  private revision = 0;
  private readonly renderedKeyByEditor = new WeakMap<vscode.TextEditor, string>();

  constructor(private readonly callbacks: CommentHostCallbacks) {
    this.fallbackDecoration = vscode.window.createTextEditorDecorationType({
      backgroundColor: 'rgba(210, 153, 34, 0.12)',
      isWholeLine: true,
      overviewRulerColor: '#d29922',
      overviewRulerLane: vscode.OverviewRulerLane.Right,
    });

    try {
      const commentsApi = (vscode as Partial<typeof vscode>).comments;
      if (typeof commentsApi?.createCommentController === 'function') {
        this.controller = commentsApi.createCommentController('fork-pr-reviewer', 'PR Review');
        this.controller.commentingRangeProvider = {
          provideCommentingRanges: (document: vscode.TextDocument) => {
            const pr = this.callbacks.getActivePr();
            if (!pr) {
              return [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)];
            }
            const fileKey = this.callbacks.resolveFileKey(document);
            const lines = fileKey ? pr.files.get(fileKey)?.commentableLines : undefined;
            if (!lines || lines.size === 0) return [];
            // Coalesce individual lines into contiguous hunk ranges so gutter hit-testing stays O(hunks).
            return linesToRanges(Array.from(lines)).map(
              (r) => new vscode.Range(r.startLine - 1, 0, r.endLine - 1, 0)
            );
          },
        };
      }
    } catch {
      this.controller = undefined;
    }
  }

  get isNativeSupported(): boolean {
    return Boolean(this.controller);
  }

  /** Reconciles visible editors and native comment threads with persisted pending comments. */
  syncAll(markDirty = true): void {
    if (markDirty) this.revision++;
    const comments = this.callbacks.getPendingComments();
    if (this.controller) {
      if (markDirty) this.syncNativeThreads(comments);
      return;
    }
    this.syncFallbackDecorations(comments, markDirty);
  }

  /** Syncs fallback decorations for the active/visible editors only when not already rendered at current revision. */
  syncVisibleEditorsIfNeeded(): void {
    if (this.controller) return;
    this.syncFallbackDecorations(this.callbacks.getPendingComments(), false);
  }

  async deleteFromNativeComment(arg: unknown): Promise<void> {
    const candidate = arg as { comment?: NativePendingComment } | NativePendingComment | undefined;
    const commentObj = (candidate && 'comment' in candidate ? candidate.comment : candidate) as
      | NativePendingComment
      | undefined;
    if (commentObj?.commentId) {
      await this.callbacks.onDeleteComment(commentObj.commentId);
      this.syncAll();
    }
  }

  private syncNativeThreads(comments: readonly PendingComment[]): void {
    if (!this.controller) return;
    const root = this.callbacks.resolveRepoRoot();
    const desiredKeys = new Set<string>();
    const grouped = new Map<string, { filePath: string; line: number; items: PendingComment[] }>();

    for (const c of comments) {
      const key = `${c.filePath}:${c.line}`;
      desiredKeys.add(key);
      const entry = grouped.get(key) ?? { filePath: c.filePath, line: c.line, items: [] };
      entry.items.push(c);
      grouped.set(key, entry);
    }

    for (const [key, thread] of this.threadsByKey.entries()) {
      if (!desiredKeys.has(key)) {
        thread.dispose();
        this.threadsByKey.delete(key);
      }
    }

    for (const [key, group] of grouped.entries()) {
      const nativeComments: NativePendingComment[] = group.items.map((c) => ({
        commentId: c.id,
        body: new vscode.MarkdownString(c.body),
        mode: vscode.CommentMode.Preview,
        author: { name: 'You (Pending)' },
        contextValue: 'pendingComment',
      }));

      const openDoc = vscode.workspace.textDocuments.find((d) => this.callbacks.resolveFileKey(d) === group.filePath);
      const uri = openDoc?.uri ?? (root ? vscode.Uri.file(path.join(root, group.filePath)) : undefined);
      if (!uri) continue;

      const existing = this.threadsByKey.get(key);
      if (existing && existing.uri.fsPath === uri.fsPath) {
        existing.comments = nativeComments;
        continue;
      }
      if (existing) {
        existing.dispose();
        this.threadsByKey.delete(key);
      }

      const lineZero = Math.max(0, group.line - 1);
      const thread = this.controller.createCommentThread(
        uri,
        new vscode.Range(lineZero, 0, lineZero, 0),
        nativeComments
      );
      this.threadsByKey.set(key, thread);
    }
  }

  private syncFallbackDecorations(comments: readonly PendingComment[], force: boolean): void {
    for (const editor of getAllOpenEditors()) {
      if ((editor.document as { isClosed?: boolean }).isClosed) continue;
      const fileKey = this.callbacks.resolveFileKey(editor.document);
      if (!fileKey) continue;

      const renderKey = `${fileKey}:${this.revision}`;
      if (!force && this.renderedKeyByEditor.get(editor) === renderKey) {
        continue;
      }

      const fileComments = comments.filter((c) => c.filePath === fileKey);
      const options: vscode.DecorationOptions[] = fileComments.map((c) => {
        const preview = c.body.length > 40 ? `${c.body.slice(0, 37)}...` : c.body;
        const lineZero = Math.max(0, c.line - 1);
        return {
          range: new vscode.Range(lineZero, 0, lineZero, 0),
          hoverMessage: new vscode.MarkdownString(`**Pending PR Comment (L${c.line}):**\n\n${c.body}`),
          renderOptions: {
            after: {
              contentText: `  💬 ${preview}`,
              color: '#d29922',
              fontStyle: 'italic',
            },
          },
        };
      });
      editor.setDecorations(this.fallbackDecoration, options);
      this.renderedKeyByEditor.set(editor, renderKey);
    }
  }

  dispose(): void {
    for (const thread of this.threadsByKey.values()) {
      thread.dispose();
    }
    this.threadsByKey.clear();
    this.controller?.dispose();
    this.fallbackDecoration.dispose();
  }
}
