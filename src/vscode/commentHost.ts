import * as path from 'node:path';
import * as vscode from 'vscode';
import { isInlineThread } from '../core/githubClient';
import { rangesOfLines } from '../core/rangeMath';
import type {
  AiDraftComment,
  PendingComment,
  PrCommentEntry,
  PrCommentsSnapshot,
  PrContext,
  PrReviewThread,
} from '../core/types';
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
  getPrComments: () => PrCommentsSnapshot | undefined;
  getAiDrafts?: () => readonly AiDraftComment[];
  /** The base document of a file's diff, where LEFT-side threads live. */
  baseUriFor: (filePath: string) => vscode.Uri | undefined;
  baseFileOf: (uri: vscode.Uri) => string | undefined;
  onDeleteComment: (commentId: string, reviewKey: string) => Promise<void>;
}

interface NativePendingComment extends vscode.Comment {
  commentId: string;
  reviewKey: string;
}

interface NativeAiDraftComment extends vscode.Comment {
  aiDraftId: string;
}

interface CommentsOnOneLine {
  reviewKey: string;
  filePath: string;
  line: number;
  comments: PendingComment[];
}

type PendingCommentTuple = readonly [id: string, body: string, isPosted: boolean];
type GitHubCommentTuple = readonly [id: string, body: string, author: string, isMine: boolean, createdAt: string];
type AiDraftTuple = readonly [id: string, body: string, severity: string];
type ShownCommentTuple = PendingCommentTuple | GitHubCommentTuple | AiDraftTuple;

interface TrackedThread {
  thread: vscode.CommentThread;
  reviewKey: string;
  filePath: string;
  prLine: number;
  // prLine is then a line of the base document, which never drifts.
  onBaseSide?: boolean;
  // Copied scalar tuples: re-assigning comments makes VS Code redraw the thread, so skip when unchanged.
  shownComments: readonly ShownCommentTuple[];
}

interface DesiredThread {
  threadKey: string;
  reviewKey: string;
  filePath: string;
  prLine: number;
  onBaseSide?: boolean;
  shownComments: readonly ShownCommentTuple[];
  canReply: boolean;
  buildComments: () => vscode.Comment[];
}

function shownCommentsOf(comments: readonly PendingComment[]): readonly PendingCommentTuple[] {
  return comments.map((comment) => [comment.id, comment.body, Boolean(comment.url)] as const);
}

function shownThreadCommentsOf(comments: readonly PrCommentEntry[]): readonly GitHubCommentTuple[] {
  return comments.map(
    (comment) => [comment.id, comment.body, comment.author, comment.isMine, comment.createdAt] as const
  );
}

function shownTuplesEqual(
  first: readonly ShownCommentTuple[],
  second: readonly ShownCommentTuple[]
): boolean {
  if (first.length !== second.length) return false;
  for (let i = 0; i < first.length; i++) {
    const a = first[i]!;
    const b = second[i]!;
    if (a.length !== b.length) return false;
    for (let j = 0; j < a.length; j++) {
      if (a[j] !== b[j]) return false;
    }
  }
  return true;
}

function threadKeyOf(reviewKey: string, comment: PendingComment): string {
  return `${reviewKey}::${comment.filePath}:${comment.line}`;
}

function githubThreadKeyOf(thread: PrReviewThread): string {
  return `gh::${thread.id}`;
}

function aiDraftThreadKeyOf(draft: AiDraftComment): string {
  return `ai::${draft.id}`;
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

function toNativeGitHubComment(entry: PrCommentEntry): vscode.Comment {
  const authorName = entry.isMine ? `${entry.author} (You)` : entry.author;
  const dateLabel = entry.createdAt ? entry.createdAt.slice(0, 10) : undefined;
  return {
    body: new vscode.MarkdownString(entry.body),
    mode: vscode.CommentMode.Preview,
    author: { name: authorName },
    contextValue: 'githubComment',
    ...(dateLabel ? { label: dateLabel } : {}),
  };
}

function toNativeAiDraftComment(draft: AiDraftComment): NativeAiDraftComment {
  return {
    aiDraftId: draft.id,
    body: new vscode.MarkdownString(draft.body),
    mode: vscode.CommentMode.Preview,
    author: { name: '✦ AI Draft (Not Posted)' },
    contextValue: 'aiDraftComment',
    ...(draft.severity === 'risk' ? { label: 'risk' } : draft.severity ? { label: draft.severity } : {}),
  };
}

function inlineGitHubThreads(snapshot: PrCommentsSnapshot | undefined): Array<PrReviewThread & { line: number }> {
  if (!snapshot) return [];
  return snapshot.threads.filter((thread): thread is PrReviewThread & { line: number } => isInlineThread(thread));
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

export function aiDraftIdFromCommandArg(arg: unknown): string | undefined {
  if (typeof arg === 'string') return arg;
  if (typeof arg !== 'object' || arg === null) return undefined;
  if ('aiDraftId' in arg && typeof (arg as { aiDraftId?: unknown }).aiDraftId === 'string') {
    return (arg as { aiDraftId: string }).aiDraftId;
  }
  if ('comment' in arg) return aiDraftIdFromCommandArg((arg as { comment?: unknown }).comment);
  return undefined;
}

export function truncatePreview(body: string, maxChars = PREVIEW_MAX_CHARS): string {
  if (body.length <= maxChars) return body;
  return `${body.slice(0, maxChars - 3)}...`;
}

function fallbackHoverMessage(comment: PendingComment): vscode.MarkdownString {
  const state = comment.url ? 'Posted' : 'Pending';
  return new vscode.MarkdownString(`**${state} PR Comment (L${comment.line}):**\n\n${comment.body}`);
}

function fallbackThreadHoverMessage(thread: PrReviewThread & { line: number }): vscode.MarkdownString {
  const sections = thread.comments.map((entry) => {
    const author = entry.isMine ? `${entry.author} (You)` : entry.author;
    const date = entry.createdAt ? ` (${entry.createdAt.slice(0, 10)})` : '';
    return `**${author}**${date}\n\n${entry.body}`;
  });
  return new vscode.MarkdownString(sections.join('\n\n---\n\n'));
}

function fallbackAiDraftHoverMessage(draft: AiDraftComment): vscode.MarkdownString {
  return new vscode.MarkdownString(`**✦ AI Draft (Not Posted · L${draft.line}):**\n\n${draft.body}`);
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
    const ghThreads = inlineGitHubThreads(this.callbacks.getPrComments());
    const aiDrafts = this.callbacks.getAiDrafts?.() ?? [];
    if (this.nativeController) {
      this.syncNativeThreads(this.nativeController, reviewKey, comments, ghThreads, aiDrafts);
      return;
    }
    this.syncFallbackDecorations(reviewKey, comments, ghThreads, aiDrafts, true);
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
    const fileThreads = inlineGitHubThreads(this.callbacks.getPrComments()).filter(
      (thread) => thread.filePath === filePath
    );
    const fileDrafts = (this.callbacks.getAiDrafts?.() ?? []).filter((draft) => draft.filePath === filePath);
    if (fileComments.length === 0 && fileThreads.length === 0 && fileDrafts.length === 0) return;
    this.revision++;
    // Base editors are not listed here: their lines never move.
    for (const editor of getAllOpenEditors()) {
      if (this.callbacks.resolveFileKey(editor.document) === filePath) {
        this.syncFallbackEditor(editor, reviewKey, fileComments, fileThreads, fileDrafts, true);
      }
    }
  }

  syncVisibleEditorsIfNeeded(): void {
    if (this.nativeController) return;
    const { reviewKey, comments } = this.callbacks.getPendingComments();
    const ghThreads = inlineGitHubThreads(this.callbacks.getPrComments());
    const aiDrafts = this.callbacks.getAiDrafts?.() ?? [];
    this.syncFallbackDecorations(reviewKey, comments, ghThreads, aiDrafts, false);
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
    const lineCount = document.lineCount;
    if (!pr) {
      return [wholeLinesRange(document, 0, Math.max(0, lineCount - 1), lineCount)];
    }
    const commentable = pr.files.get(repoFileKey)?.commentableLines;
    if (!commentable || commentable.size === 0) return [];
    // Coalesced into hunk ranges so gutter hit-testing stays O(hunks), ending past column 0 for RSCode.
    return this.callbacks.prToEditorLines
      .editorRangesOf(repoFileKey, rangesOfLines(commentable))
      .map((range) => wholeLinesRange(document, range.startLine - 1, range.endLine - 1, lineCount));
  }

  private repositionFileThreads(reviewKey: string, filePath: string): void {
    for (const tracked of this.threadsByKey.values()) {
      if (tracked.reviewKey !== reviewKey || tracked.filePath !== filePath || tracked.onBaseSide) continue;
      const lineIndex = this.callbacks.prToEditorLines.nearestEditorLineIndex(filePath, tracked.prLine);
      if (tracked.thread.range?.start.line !== lineIndex) tracked.thread.range = zeroWidthRangeAt(lineIndex);
    }
  }

  private syncNativeThreads(
    controller: vscode.CommentController,
    reviewKey: string,
    comments: readonly PendingComment[],
    ghThreads: readonly (PrReviewThread & { line: number })[],
    aiDrafts: readonly AiDraftComment[]
  ): void {
    const repoRoot = this.callbacks.resolveRepoRoot();
    const desired = this.buildDesiredThreads(reviewKey, comments, ghThreads, aiDrafts);
    this.disposeThreadsNotIn(desired);
    const openUris = this.openDocumentUrisByFile();
    for (const [threadKey, spec] of desired) {
      const uri = spec.onBaseSide
        ? this.callbacks.baseUriFor(spec.filePath)
        : openUris.get(spec.filePath) ?? (repoRoot && vscode.Uri.file(path.join(repoRoot, spec.filePath)));
      if (uri) this.syncThread(controller, threadKey, spec, uri);
    }
  }

  private buildDesiredThreads(
    reviewKey: string,
    comments: readonly PendingComment[],
    ghThreads: readonly (PrReviewThread & { line: number })[],
    aiDrafts: readonly AiDraftComment[]
  ): Map<string, DesiredThread> {
    const desired = new Map<string, DesiredThread>();
    for (const [threadKey, group] of groupByFileAndLine(reviewKey, comments)) {
      desired.set(threadKey, {
        threadKey,
        reviewKey: group.reviewKey,
        filePath: group.filePath,
        prLine: group.line,
        shownComments: shownCommentsOf(group.comments),
        canReply: true,
        buildComments: () => group.comments.map((comment) => toNativeComment(comment, group.reviewKey)),
      });
    }
    for (const thread of ghThreads) {
      const threadKey = githubThreadKeyOf(thread);
      desired.set(threadKey, {
        threadKey,
        reviewKey,
        filePath: thread.filePath,
        prLine: thread.line,
        onBaseSide: thread.diffSide === 'LEFT',
        shownComments: shownThreadCommentsOf(thread.comments),
        canReply: false,
        buildComments: () => thread.comments.map(toNativeGitHubComment),
      });
    }
    for (const draft of aiDrafts) {
      const threadKey = aiDraftThreadKeyOf(draft);
      desired.set(threadKey, {
        threadKey,
        reviewKey,
        filePath: draft.filePath,
        prLine: draft.line,
        shownComments: [[draft.id, draft.body, draft.severity ?? ''] as const],
        canReply: false,
        buildComments: () => [toNativeAiDraftComment(draft)],
      });
    }
    return desired;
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

  private disposeThreadsNotIn(desired: Map<string, DesiredThread>): void {
    for (const [threadKey, tracked] of this.threadsByKey) {
      if (desired.has(threadKey)) continue;
      tracked.thread.dispose();
      this.threadsByKey.delete(threadKey);
    }
  }

  private syncThread(
    controller: vscode.CommentController,
    threadKey: string,
    spec: DesiredThread,
    uri: vscode.Uri
  ): void {
    const lineIndex = spec.onBaseSide
      ? spec.prLine - 1
      : this.callbacks.prToEditorLines.nearestEditorLineIndex(spec.filePath, spec.prLine);
    const tracked = this.threadsByKey.get(threadKey);
    // The query tells base documents of one file apart.
    if (tracked && tracked.thread.uri.fsPath === uri.fsPath && tracked.thread.uri.query === uri.query) {
      if (!shownTuplesEqual(tracked.shownComments, spec.shownComments)) {
        tracked.thread.comments = spec.buildComments();
        tracked.shownComments = spec.shownComments;
      }
      if (tracked.thread.range?.start.line !== lineIndex) tracked.thread.range = zeroWidthRangeAt(lineIndex);
      return;
    }
    tracked?.thread.dispose();
    const thread = controller.createCommentThread(uri, zeroWidthRangeAt(lineIndex), spec.buildComments());
    thread.canReply = spec.canReply;
    this.threadsByKey.set(threadKey, {
      thread,
      reviewKey: spec.reviewKey,
      filePath: spec.filePath,
      prLine: spec.prLine,
      onBaseSide: spec.onBaseSide,
      shownComments: spec.shownComments,
    });
  }

  private syncFallbackDecorations(
    reviewKey: string,
    comments: readonly PendingComment[],
    ghThreads: readonly (PrReviewThread & { line: number })[],
    aiDrafts: readonly AiDraftComment[],
    force: boolean
  ): void {
    for (const editor of getAllOpenEditors()) {
      this.syncFallbackEditor(editor, reviewKey, comments, ghThreads, aiDrafts, force);
    }
  }

  private syncFallbackEditor(
    editor: vscode.TextEditor,
    reviewKey: string,
    comments: readonly PendingComment[],
    ghThreads: readonly (PrReviewThread & { line: number })[],
    aiDrafts: readonly AiDraftComment[],
    force: boolean
  ): void {
    if (isDocumentClosed(editor.document)) return;
    const baseKey = this.callbacks.baseFileOf(editor.document.uri);
    const fileKey = baseKey ?? this.callbacks.resolveFileKey(editor.document);
    if (!fileKey) return;
    const onBaseSide = baseKey !== undefined;

    const drawStateKey = `${reviewKey}:${fileKey}:${onBaseSide}:${this.revision}`;
    if (!force && this.lastDrawnByEditorObject.get(editor) === drawStateKey) return;

    // Pending comments and AI drafts are only ever on the PR side.
    const fileComments = onBaseSide ? [] : comments.filter((comment) => comment.filePath === fileKey);
    const fileThreads = ghThreads.filter(
      (thread) => thread.filePath === fileKey && (thread.diffSide === 'LEFT') === onBaseSide
    );
    const fileDrafts = onBaseSide ? [] : aiDrafts.filter((draft) => draft.filePath === fileKey);
    const lineCount =
      fileComments.length > 0 || fileThreads.length > 0 || fileDrafts.length > 0 ? editor.document.lineCount : 0;
    const badges = [
      ...fileComments.map((comment) => this.fallbackBadge(editor.document, fileKey, comment, lineCount)),
      ...fileThreads.map((thread) => this.fallbackThreadBadge(editor.document, fileKey, thread, lineCount)),
      ...fileDrafts.map((draft) => this.fallbackAiDraftBadge(editor.document, fileKey, draft, lineCount)),
    ];
    editor.setDecorations(this.fallbackDecoration, badges);
    this.lastDrawnByEditorObject.set(editor, drawStateKey);
  }

  private fallbackBadge(
    document: vscode.TextDocument,
    fileKey: string,
    comment: PendingComment,
    lineCount: number
  ): vscode.DecorationOptions {
    const lineIndex = this.callbacks.prToEditorLines.nearestEditorLineIndex(fileKey, comment.line);
    return {
      range: endOfLineRange(document, lineIndex, lineCount),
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

  private fallbackThreadBadge(
    document: vscode.TextDocument,
    fileKey: string,
    thread: PrReviewThread & { line: number },
    lineCount: number
  ): vscode.DecorationOptions {
    const lineIndex =
      thread.diffSide === 'LEFT'
        ? thread.line - 1
        : this.callbacks.prToEditorLines.nearestEditorLineIndex(fileKey, thread.line);
    const first = thread.comments[0]!;
    const author = first.isMine ? 'You' : `@${first.author}`;
    const previewText = first.body.replace(/\s+/g, ' ').trim();
    const replySuffix = thread.comments.length > 1 ? ` (+${thread.comments.length - 1})` : '';
    return {
      range: endOfLineRange(document, lineIndex, lineCount),
      hoverMessage: fallbackThreadHoverMessage(thread),
      renderOptions: {
        after: {
          contentText: `  💬 ${author}: ${truncatePreview(previewText, 32)}${replySuffix}`,
          color: new vscode.ThemeColor('prReview.unreviewedForeground'),
          fontStyle: 'italic',
        },
      },
    };
  }

  private fallbackAiDraftBadge(
    document: vscode.TextDocument,
    fileKey: string,
    draft: AiDraftComment,
    lineCount: number
  ): vscode.DecorationOptions {
    const lineIndex = this.callbacks.prToEditorLines.nearestEditorLineIndex(fileKey, draft.line);
    return {
      range: endOfLineRange(document, lineIndex, lineCount),
      hoverMessage: fallbackAiDraftHoverMessage(draft),
      renderOptions: {
        after: {
          contentText: `  ✦ AI Draft: ${truncatePreview(draft.body, 32)}`,
          color: new vscode.ThemeColor('prReview.mustReviewForeground'),
          fontStyle: 'italic',
        },
      },
    };
  }
}
