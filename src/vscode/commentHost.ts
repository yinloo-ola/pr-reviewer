import * as path from 'node:path';
import * as vscode from 'vscode';
import { rangesOfLines } from '../core/rangeMath';
import type { PendingComment, PrContext } from '../core/types';
import { getAllOpenEditors, isDocumentClosed } from './decorations';
import type { LocalDrift } from './localDrift';

const COMMENT_CONTROLLER_ID = 'fork-pr-reviewer';
const COMMENT_CONTROLLER_LABEL = 'PR Review';
const PREVIEW_MAX_CHARS = 40;

interface CommentHostCallbacks {
  resolveFileKey: (docOrUri: vscode.TextDocument | vscode.Uri) => string | undefined;
  resolveRepoRoot: () => string | undefined;
  getActivePr: () => PrContext | undefined;
  prToEditorLines: Pick<LocalDrift, 'editorRangesOf' | 'nearestEditorLineIndex'>;
  getPendingComments: () => readonly PendingComment[];
  onDeleteComment: (commentId: string) => Promise<void>;
}

interface NativePendingComment extends vscode.Comment {
  commentId: string;
}

interface CommentsOnOneLine {
  filePath: string;
  line: number;
  comments: PendingComment[];
}

function zeroWidthRangeAt(zeroBasedLine: number): vscode.Range {
  return new vscode.Range(zeroBasedLine, 0, zeroBasedLine, 0);
}

function createCommentControllerIfSupported(): vscode.CommentController | undefined {
  const commentsApi = (vscode as Partial<typeof vscode>).comments;
  if (typeof commentsApi?.createCommentController !== 'function') return undefined;
  return commentsApi.createCommentController(COMMENT_CONTROLLER_ID, COMMENT_CONTROLLER_LABEL);
}

function threadKeyOf(comment: PendingComment): string {
  return `${comment.filePath}:${comment.line}`;
}

function groupByFileAndLine(comments: readonly PendingComment[]): Map<string, CommentsOnOneLine> {
  const groups = new Map<string, CommentsOnOneLine>();
  for (const comment of comments) {
    const threadKey = threadKeyOf(comment);
    const group = groups.get(threadKey) ?? { filePath: comment.filePath, line: comment.line, comments: [] };
    group.comments.push(comment);
    groups.set(threadKey, group);
  }
  return groups;
}

function toNativeComment(comment: PendingComment): NativePendingComment {
  const isPosted = Boolean(comment.url);
  return {
    commentId: comment.id,
    body: new vscode.MarkdownString(comment.body),
    mode: vscode.CommentMode.Preview,
    author: { name: isPosted ? 'You' : 'You (Pending)' },
    contextValue: isPosted ? 'postedComment' : 'pendingComment',
  };
}

function nativeCommentFromCommandArg(arg: unknown): NativePendingComment | undefined {
  const candidate = arg as { comment?: NativePendingComment } | NativePendingComment | undefined;
  if (candidate && 'comment' in candidate) return candidate.comment;
  return candidate as NativePendingComment | undefined;
}

export function truncatePreview(body: string, maxChars = PREVIEW_MAX_CHARS): string {
  if (body.length <= maxChars) return body;
  return `${body.slice(0, maxChars - 3)}...`;
}

function fallbackHoverMessage(comment: PendingComment): vscode.MarkdownString {
  const state = comment.url ? 'Posted' : 'Pending';
  return new vscode.MarkdownString(`**${state} PR Comment (L${comment.line}):**\n\n${comment.body}`);
}

export class CommentHost implements vscode.Disposable {
  private readonly nativeController: vscode.CommentController | undefined;
  private readonly fallbackDecoration: vscode.TextEditorDecorationType;
  private readonly threadsByKey = new Map<string, vscode.CommentThread>();
  private revision = 0;
  private readonly lastDrawnByEditorObject = new WeakMap<vscode.TextEditor, string>();
  private readonly commentingRanges: vscode.CommentingRangeProvider = {
    provideCommentingRanges: (document: vscode.TextDocument) => this.commentingRangesFor(document),
  };

  constructor(private readonly callbacks: CommentHostCallbacks) {
    this.fallbackDecoration = vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor('prReview.unreviewedBackground'),
      isWholeLine: true,
      overviewRulerColor: new vscode.ThemeColor('prReview.unreviewedForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Right,
    });
    this.nativeController = this.createNativeControllerOrFallBack();
  }

  syncAll(): void {
    this.revision++;
    const comments = this.callbacks.getPendingComments();
    if (this.nativeController) {
      this.syncNativeThreads(this.nativeController, comments);
      return;
    }
    this.syncFallbackDecorations(comments, true);
  }

  // VS Code also opens draft threads of its own; those are not ours.
  showsSavedComments(thread: vscode.CommentThread): boolean {
    return [...this.threadsByKey.values()].includes(thread);
  }

  refreshPositions(filePath?: string): void {
    if (this.callbacks.getActivePr()) this.askHostToRequeryCommentingRanges();
    if (!filePath) {
      this.syncAll();
      return;
    }
    if (this.nativeController) {
      this.repositionFileThreads(filePath);
      return;
    }
    const fileComments = this.callbacks.getPendingComments().filter((comment) => comment.filePath === filePath);
    if (fileComments.length === 0) return;
    this.revision++;
    for (const editor of getAllOpenEditors()) {
      if (this.callbacks.resolveFileKey(editor.document) === filePath) {
        this.syncFallbackEditor(editor, fileComments, true);
      }
    }
  }

  syncVisibleEditorsIfNeeded(): void {
    if (this.nativeController) return;
    this.syncFallbackDecorations(this.callbacks.getPendingComments(), false);
  }

  async deleteFromNativeComment(arg: unknown): Promise<void> {
    const comment = nativeCommentFromCommandArg(arg);
    if (!comment?.commentId) return;
    await this.callbacks.onDeleteComment(comment.commentId);
    this.syncAll();
  }

  dispose(): void {
    for (const thread of this.threadsByKey.values()) {
      thread.dispose();
    }
    this.threadsByKey.clear();
    this.nativeController?.dispose();
    this.fallbackDecoration.dispose();
  }

  private createNativeControllerOrFallBack(): vscode.CommentController | undefined {
    try {
      const controller = createCommentControllerIfSupported();
      if (controller) controller.commentingRangeProvider = this.commentingRanges;
      return controller;
    } catch {
      return undefined;
    }
  }

  private askHostToRequeryCommentingRanges(): void {
    if (!this.nativeController) return;
    // Re-assigning the provider makes the host ask again where comments may go after local edits.
    this.nativeController.commentingRangeProvider = this.commentingRanges;
  }

  private commentingRangesFor(document: vscode.TextDocument): vscode.Range[] {
    // Repo files only: never the git:/output/untitled documents of other editors and diffs.
    const repoFileKey = this.callbacks.resolveFileKey(document);
    if (!repoFileKey) return [];
    const pr = this.callbacks.getActivePr();
    if (!pr) {
      return [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)];
    }
    const commentable = pr.files.get(repoFileKey)?.commentableLines;
    if (!commentable || commentable.size === 0) return [];
    // Coalesced into hunk ranges so gutter hit-testing stays O(hunks).
    return this.callbacks.prToEditorLines
      .editorRangesOf(repoFileKey, rangesOfLines(commentable))
      .map((range) => new vscode.Range(range.startLine - 1, 0, range.endLine - 1, 0));
  }

  private repositionFileThreads(filePath: string): void {
    for (const [threadKey, thread] of this.threadsByKey) {
      const sep = threadKey.lastIndexOf(':');
      if (sep < 0 || threadKey.slice(0, sep) !== filePath) continue;
      const prLine = Number.parseInt(threadKey.slice(sep + 1), 10);
      const lineIndex = this.callbacks.prToEditorLines.nearestEditorLineIndex(filePath, prLine);
      if (thread.range?.start.line !== lineIndex) thread.range = zeroWidthRangeAt(lineIndex);
    }
  }

  private syncNativeThreads(controller: vscode.CommentController, comments: readonly PendingComment[]): void {
    const repoRoot = this.callbacks.resolveRepoRoot();
    const groups = groupByFileAndLine(comments);
    this.disposeThreadsNotIn(groups);
    for (const [threadKey, group] of groups) {
      this.syncThread(controller, threadKey, group, repoRoot);
    }
  }

  private disposeThreadsNotIn(groups: Map<string, CommentsOnOneLine>): void {
    for (const [threadKey, thread] of this.threadsByKey) {
      if (groups.has(threadKey)) continue;
      thread.dispose();
      this.threadsByKey.delete(threadKey);
    }
  }

  private syncThread(
    controller: vscode.CommentController,
    threadKey: string,
    group: CommentsOnOneLine,
    repoRoot: string | undefined
  ): void {
    const nativeComments = group.comments.map(toNativeComment);
    const uri = this.uriOfFile(group.filePath, repoRoot);
    if (!uri) return;

    const lineIndex = this.callbacks.prToEditorLines.nearestEditorLineIndex(group.filePath, group.line);
    const existing = this.threadsByKey.get(threadKey);
    if (existing && existing.uri.fsPath === uri.fsPath) {
      existing.comments = nativeComments;
      if (existing.range?.start.line !== lineIndex) existing.range = zeroWidthRangeAt(lineIndex);
      return;
    }
    existing?.dispose();
    const thread = controller.createCommentThread(uri, zeroWidthRangeAt(lineIndex), nativeComments);
    this.threadsByKey.set(threadKey, thread);
  }

  private uriOfFile(filePath: string, repoRoot: string | undefined): vscode.Uri | undefined {
    const isThisFile = (document: vscode.TextDocument) => this.callbacks.resolveFileKey(document) === filePath;
    const openDocument = vscode.workspace.textDocuments.find(isThisFile);
    if (openDocument) return openDocument.uri;
    if (!repoRoot) return undefined;
    return vscode.Uri.file(path.join(repoRoot, filePath));
  }

  private syncFallbackDecorations(comments: readonly PendingComment[], force: boolean): void {
    for (const editor of getAllOpenEditors()) {
      this.syncFallbackEditor(editor, comments, force);
    }
  }

  private syncFallbackEditor(editor: vscode.TextEditor, comments: readonly PendingComment[], force: boolean): void {
    if (isDocumentClosed(editor.document)) return;
    const fileKey = this.callbacks.resolveFileKey(editor.document);
    if (!fileKey) return;

    const drawStateKey = `${fileKey}:${this.revision}`;
    if (!force && this.lastDrawnByEditorObject.get(editor) === drawStateKey) return;

    const fileComments = comments.filter((comment) => comment.filePath === fileKey);
    const badges = fileComments.map((comment) => this.fallbackBadge(fileKey, comment));
    editor.setDecorations(this.fallbackDecoration, badges);
    this.lastDrawnByEditorObject.set(editor, drawStateKey);
  }

  private fallbackBadge(fileKey: string, comment: PendingComment): vscode.DecorationOptions {
    const lineIndex = this.callbacks.prToEditorLines.nearestEditorLineIndex(fileKey, comment.line);
    return {
      range: zeroWidthRangeAt(lineIndex),
      hoverMessage: fallbackHoverMessage(comment),
      renderOptions: {
        after: {
          contentText: `  💬 ${truncatePreview(comment.body)}`,
          color: new vscode.ThemeColor('prReview.unreviewedForeground'),
          fontStyle: 'italic',
        },
      },
    };
  }
}
