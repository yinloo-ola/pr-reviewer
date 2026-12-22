import * as path from 'node:path';
import * as vscode from 'vscode';
import { rangesOfLines } from '../core/rangeMath';
import type { PendingComment, PrContext } from '../core/types';
import type { LocalDrift } from './localDrift';
import {
  createCommentControllerIfSupported,
  endOfLineRange,
  getAllOpenEditors,
  isDocumentClosed,
  wholeLinesRange,
  zeroWidthRangeAt,
} from './vscodeCompat';

const COMMENT_CONTROLLER_ID = 'fork-pr-reviewer';
const COMMENT_CONTROLLER_LABEL = 'PR Review';
const PREVIEW_MAX_CHARS = 40;

interface CommentHostCallbacks {
  resolveFileKey: (docOrUri: vscode.TextDocument | vscode.Uri) => string | undefined;
  resolveRepoRoot: () => string | undefined;
  getActivePr: () => PrContext | undefined;
  prToEditorLines: Pick<LocalDrift, 'editorRangesOf' | 'nearestEditorLineIndex'>;
  getPendingComments: () => { reviewKey: string; comments: readonly PendingComment[] };
  onDeleteComment: (commentId: string, reviewKey: string) => Promise<void>;
}

interface NativePendingComment extends vscode.Comment {
  commentId: string;
  reviewKey: string;
}

interface CommentsOnOneLine {
  reviewKey: string;
  filePath: string;
  line: number;
  comments: PendingComment[];
}

interface TrackedThread {
  thread: vscode.CommentThread;
  reviewKey: string;
  filePath: string;
  prLine: number;
  // What the thread shows: re-assigning comments makes VS Code redraw the thread, so it is skipped when unchanged.
  shownComments: string;
}

function shownCommentsOf(comments: readonly PendingComment[]): string {
  return JSON.stringify(comments.map((comment) => [comment.id, comment.body, Boolean(comment.url)]));
}

function threadKeyOf(reviewKey: string, comment: PendingComment): string {
  return `${reviewKey}::${comment.filePath}:${comment.line}`;
}

function groupByFileAndLine(reviewKey: string, comments: readonly PendingComment[]): Map<string, CommentsOnOneLine> {
  const groups = new Map<string, CommentsOnOneLine>();
  for (const comment of comments) {
    const threadKey = threadKeyOf(reviewKey, comment);
    const group = groups.get(threadKey) ?? {
      reviewKey,
      filePath: comment.filePath,
      line: comment.line,
      comments: [],
    };
    group.comments.push(comment);
    groups.set(threadKey, group);
  }
  return groups;
}

function toNativeComment(comment: PendingComment, reviewKey: string): NativePendingComment {
  const isPosted = Boolean(comment.url);
  return {
    commentId: comment.id,
    reviewKey,
    body: new vscode.MarkdownString(comment.body),
    mode: vscode.CommentMode.Preview,
    author: { name: isPosted ? 'You' : 'You (Pending)' },
    contextValue: isPosted ? 'postedComment' : 'pendingComment',
  };
}

function isNativePendingComment(value: unknown): value is NativePendingComment {
  return (
    typeof value === 'object' &&
    value !== null &&
    'commentId' in value &&
    typeof (value as { commentId?: unknown }).commentId === 'string' &&
    'reviewKey' in value &&
    typeof (value as { reviewKey?: unknown }).reviewKey === 'string'
  );
}

function nativeCommentFromCommandArg(arg: unknown): NativePendingComment | undefined {
  if (typeof arg !== 'object' || arg === null) return undefined;
  if ('comment' in arg) {
    const nested = (arg as { comment?: unknown }).comment;
    return isNativePendingComment(nested) ? nested : undefined;
  }
  return isNativePendingComment(arg) ? arg : undefined;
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
  private readonly threadsByKey = new Map<string, TrackedThread>();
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
    const { reviewKey, comments } = this.callbacks.getPendingComments();
    if (this.nativeController) {
      this.syncNativeThreads(this.nativeController, reviewKey, comments);
      return;
    }
    this.syncFallbackDecorations(reviewKey, comments, true);
  }

  // VS Code also opens draft threads of its own; those are not ours.
  showsSavedComments(thread: vscode.CommentThread): boolean {
    for (const tracked of this.threadsByKey.values()) {
      if (tracked.thread === thread) return true;
    }
    return false;
  }

  refreshPositions(filePath?: string): void {
    if (this.callbacks.getActivePr()) this.askHostToRequeryCommentingRanges();
    if (!filePath) {
      this.syncAll();
      return;
    }
    const { reviewKey, comments } = this.callbacks.getPendingComments();
    if (this.nativeController) {
      this.repositionFileThreads(reviewKey, filePath);
      return;
    }
    const fileComments = comments.filter((comment) => comment.filePath === filePath);
    if (fileComments.length === 0) return;
    this.revision++;
    for (const editor of getAllOpenEditors()) {
      if (this.callbacks.resolveFileKey(editor.document) === filePath) {
        this.syncFallbackEditor(editor, reviewKey, fileComments, true);
      }
    }
  }

  syncVisibleEditorsIfNeeded(): void {
    if (this.nativeController) return;
    const { reviewKey, comments } = this.callbacks.getPendingComments();
    this.syncFallbackDecorations(reviewKey, comments, false);
  }

  async deleteFromNativeComment(arg: unknown): Promise<void> {
    const comment = nativeCommentFromCommandArg(arg);
    if (!comment?.commentId) return;
    await this.callbacks.onDeleteComment(comment.commentId, comment.reviewKey);
    this.syncAll();
  }

  suspend(): void {
    if (this.nativeController) {
      this.nativeController.commentingRangeProvider = undefined;
    }
    this.disposeThreads();
    this.revision++;
    for (const editor of getAllOpenEditors()) {
      if (isDocumentClosed(editor.document)) continue;
      if (!this.lastDrawnByEditorObject.has(editor)) continue;
      editor.setDecorations(this.fallbackDecoration, []);
      this.lastDrawnByEditorObject.delete(editor);
    }
  }

  resume(): void {
    if (this.nativeController) {
      this.nativeController.commentingRangeProvider = this.commentingRanges;
    }
    this.syncAll();
  }

  dispose(): void {
    this.disposeThreads();
    this.nativeController?.dispose();
    this.fallbackDecoration.dispose();
  }

  private disposeThreads(): void {
    for (const tracked of this.threadsByKey.values()) {
      tracked.thread.dispose();
    }
    this.threadsByKey.clear();
  }

  private createNativeControllerOrFallBack(): vscode.CommentController | undefined {
    try {
      const controller = createCommentControllerIfSupported(COMMENT_CONTROLLER_ID, COMMENT_CONTROLLER_LABEL);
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
      return [wholeLinesRange(document, 0, Math.max(0, document.lineCount - 1))];
    }
    const commentable = pr.files.get(repoFileKey)?.commentableLines;
    if (!commentable || commentable.size === 0) return [];
    // Coalesced into hunk ranges so gutter hit-testing stays O(hunks), ending past column 0 for RSCode.
    return this.callbacks.prToEditorLines
      .editorRangesOf(repoFileKey, rangesOfLines(commentable))
      .map((range) => wholeLinesRange(document, range.startLine - 1, range.endLine - 1));
  }

  private repositionFileThreads(reviewKey: string, filePath: string): void {
    for (const tracked of this.threadsByKey.values()) {
      if (tracked.reviewKey !== reviewKey || tracked.filePath !== filePath) continue;
      const lineIndex = this.callbacks.prToEditorLines.nearestEditorLineIndex(filePath, tracked.prLine);
      if (tracked.thread.range?.start.line !== lineIndex) tracked.thread.range = zeroWidthRangeAt(lineIndex);
    }
  }

  private syncNativeThreads(
    controller: vscode.CommentController,
    reviewKey: string,
    comments: readonly PendingComment[]
  ): void {
    const repoRoot = this.callbacks.resolveRepoRoot();
    const groups = groupByFileAndLine(reviewKey, comments);
    this.disposeThreadsNotIn(groups);
    const openUris = this.openDocumentUrisByFile();
    for (const [threadKey, group] of groups) {
      const uri = openUris.get(group.filePath) ?? (repoRoot && vscode.Uri.file(path.join(repoRoot, group.filePath)));
      if (uri) this.syncThread(controller, threadKey, group, uri);
    }
  }

  // One pass over the open documents, not one per thread.
  private openDocumentUrisByFile(): Map<string, vscode.Uri> {
    const uris = new Map<string, vscode.Uri>();
    for (const document of vscode.workspace.textDocuments) {
      const fileKey = this.callbacks.resolveFileKey(document);
      if (fileKey && !uris.has(fileKey)) uris.set(fileKey, document.uri);
    }
    return uris;
  }

  private disposeThreadsNotIn(groups: Map<string, CommentsOnOneLine>): void {
    for (const [threadKey, tracked] of this.threadsByKey) {
      if (groups.has(threadKey)) continue;
      tracked.thread.dispose();
      this.threadsByKey.delete(threadKey);
    }
  }

  private syncThread(
    controller: vscode.CommentController,
    threadKey: string,
    group: CommentsOnOneLine,
    uri: vscode.Uri
  ): void {
    const nativeComments = () => group.comments.map((comment) => toNativeComment(comment, group.reviewKey));
    const shownComments = shownCommentsOf(group.comments);
    const lineIndex = this.callbacks.prToEditorLines.nearestEditorLineIndex(group.filePath, group.line);
    const tracked = this.threadsByKey.get(threadKey);
    if (tracked && tracked.thread.uri.fsPath === uri.fsPath) {
      if (tracked.shownComments !== shownComments) {
        tracked.thread.comments = nativeComments();
        tracked.shownComments = shownComments;
      }
      if (tracked.thread.range?.start.line !== lineIndex) tracked.thread.range = zeroWidthRangeAt(lineIndex);
      return;
    }
    tracked?.thread.dispose();
    const thread = controller.createCommentThread(uri, zeroWidthRangeAt(lineIndex), nativeComments());
    this.threadsByKey.set(threadKey, {
      thread,
      reviewKey: group.reviewKey,
      filePath: group.filePath,
      prLine: group.line,
      shownComments,
    });
  }

  private syncFallbackDecorations(
    reviewKey: string,
    comments: readonly PendingComment[],
    force: boolean
  ): void {
    for (const editor of getAllOpenEditors()) {
      this.syncFallbackEditor(editor, reviewKey, comments, force);
    }
  }

  private syncFallbackEditor(
    editor: vscode.TextEditor,
    reviewKey: string,
    comments: readonly PendingComment[],
    force: boolean
  ): void {
    if (isDocumentClosed(editor.document)) return;
    const fileKey = this.callbacks.resolveFileKey(editor.document);
    if (!fileKey) return;

    const drawStateKey = `${reviewKey}:${fileKey}:${this.revision}`;
    if (!force && this.lastDrawnByEditorObject.get(editor) === drawStateKey) return;

    const fileComments = comments.filter((comment) => comment.filePath === fileKey);
    const badges = fileComments.map((comment) => this.fallbackBadge(editor.document, fileKey, comment));
    editor.setDecorations(this.fallbackDecoration, badges);
    this.lastDrawnByEditorObject.set(editor, drawStateKey);
  }

  private fallbackBadge(
    document: vscode.TextDocument,
    fileKey: string,
    comment: PendingComment
  ): vscode.DecorationOptions {
    const lineIndex = this.callbacks.prToEditorLines.nearestEditorLineIndex(fileKey, comment.line);
    return {
      range: endOfLineRange(document, lineIndex),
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
