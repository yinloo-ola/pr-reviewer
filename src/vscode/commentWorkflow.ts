import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { errorMessage } from '../core/errors';
import { GitHubApiError, findCommentsOutsideDiff } from '../core/githubClient';
import { prReviewKey } from '../core/reviewStore';
import type { PendingComment, PrContext, ReviewEvent } from '../core/types';
import { baseSideFileOf } from './baseContentProvider';
import { CommentHost, truncatePreview } from './commentHost';
import type { PrLoader } from './prLoader';
import type { ReviewSession } from './reviewSession';

interface Verdict {
  event: ReviewEvent;
  summary: string;
}

const HTTP_UNPROCESSABLE = 422;
const VERDICT_CHOICES: Array<{ label: string; value: ReviewEvent }> = [
  { label: 'COMMENT — General review feedback', value: 'COMMENT' },
  { label: 'APPROVE — Approve pull request', value: 'APPROVE' },
  { label: 'REQUEST_CHANGES — Request changes before merge', value: 'REQUEST_CHANGES' },
];

export class CommentWorkflow implements vscode.Disposable {
  readonly host: CommentHost;

  constructor(
    private readonly session: ReviewSession,
    private readonly loader: PrLoader,
    private readonly hooks: {
      getAiDrafts?: () => readonly import('../core/types').AiDraftComment[];
      getAiDraftById?: (draftId: string) => import('../core/types').AiDraftComment | undefined;
      onAiDraftsChanged?: () => void;
      countUnreviewedMustUnits?: () => number;
      baseUriFor: (filePath: string) => vscode.Uri | undefined;
    }
  ) {
    this.host = new CommentHost({
      resolveFileKey: (documentOrUri) => session.fileKeyOf(documentOrUri),
      resolveRepoRoot: () => session.rootOrWorkspace(),
      getActivePr: () => session.pr,
      prToEditorLines: session.drift,
      getPendingComments: () => session.shownComments(),
      getPrComments: () => session.getPrComments(),
      getAiDrafts: () => hooks.getAiDrafts?.() ?? [],
      baseUriFor: (filePath) => hooks.baseUriFor(filePath),
      baseFileOf: (uri) => (session.pr ? baseSideFileOf(session.pr, uri) : undefined),
      onDeleteComment: (commentId, reviewKey) => session.store.removePendingComment(reviewKey, commentId),
    });
  }

  async add(reply?: vscode.CommentReply): Promise<void> {
    if (reply) await this.addReply(reply);
    else await this.addAtCursor();
  }

  async addAtLine(filePath: string, prLine: number): Promise<void> {
    await this.loader.ensureDetected({ allowInteractiveAuth: true });
    if (!this.isCommentable(filePath, prLine)) return;
    const body = (await vscode.window.showInputBox({ prompt: `PR comment on ${filePath}:${prLine}` }))?.trim();
    if (body) await this.save(filePath, prLine, body);
  }

  async acceptAiDraft(arg: unknown): Promise<void> {
    const { aiDraftIdFromCommandArg } = await import('./commentHost');
    const draftId = aiDraftIdFromCommandArg(arg);
    if (!draftId) return;
    const draft = this.hooks.getAiDraftById?.(draftId);
    if (!draft) return;
    const reviewKey = this.session.reviewKey();
    const comment: PendingComment = {
      id: randomUUID(),
      filePath: draft.filePath,
      line: draft.line,
      body: draft.body,
    };
    await this.session.store.addPendingComment(reviewKey, comment);
    await this.session.store.dismissAiDraft(reviewKey, draft.id);
    this.hooks.onAiDraftsChanged?.();
    this.host.syncAll();
    vscode.window.showInformationMessage(
      `Accepted AI draft on ${draft.filePath}:L${draft.line} into pending comments. Send it with Submit Review.`
    );
  }

  async dismissAiDraft(arg: unknown): Promise<void> {
    const { aiDraftIdFromCommandArg } = await import('./commentHost');
    const draftId = aiDraftIdFromCommandArg(arg);
    if (!draftId) return;
    const reviewKey = this.session.reviewKey();
    await this.session.store.dismissAiDraft(reviewKey, draftId);
    this.hooks.onAiDraftsChanged?.();
    this.host.syncAll();
  }

  async deleteFromThread(threadComment: unknown): Promise<void> {
    await this.host.deleteFromNativeComment(threadComment);
  }

  async manage(): Promise<void> {
    const reviewKey = this.session.reviewKey();
    const comments = this.session.store.getStateView(reviewKey).pendingComments;
    if (comments.length === 0) {
      vscode.window.showInformationMessage('No pending comments in the active review.');
      return;
    }
    const picked = await vscode.window.showQuickPick(managePickItems(comments), {
      placeHolder: `Manage pending comments (${reviewKey})`,
    });
    if (picked?.clearAll) await this.clearAll(reviewKey);
    else if (picked?.comment) await this.offerDeleteOrJump(reviewKey, picked.comment, 'Delete comment');
  }

  async submitReview(): Promise<void> {
    try {
      await this.submit();
    } catch (error) {
      await this.reportSubmitFailure(error);
    }
  }

  dispose(): void {
    this.host.dispose();
  }

  private async addReply(reply: vscode.CommentReply): Promise<void> {
    const filePath = await this.loader.prepareFileAction(reply.thread.uri);
    const body = reply.text.trim();
    if (!filePath || !body) return;
    const editorLine = reply.thread.range ? reply.thread.range.start.line + 1 : 1;
    const prLine = await this.commentablePrLine(filePath, editorLine);
    if (!prLine) return;
    // The "+" gutter opens a draft thread: drop it, the saved comment gets its own. A thread that already shows
    // saved comments must stay, or that line's comments vanish until a reload.
    const isDraftThread = !this.host.showsSavedComments(reply.thread);
    if (isDraftThread) reply.thread.dispose();
    await this.save(filePath, prLine, body);
  }

  private async addAtCursor(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const filePath = await this.loader.prepareFileAction(editor.document);
    if (!filePath) return;
    const prLine = await this.commentablePrLine(filePath, editor.selection.active.line + 1, editor.document);
    if (!prLine) return;
    const body = (await vscode.window.showInputBox({ prompt: `PR comment on ${filePath}:${prLine}` }))?.trim();
    if (body) await this.save(filePath, prLine, body);
  }

  private async commentablePrLine(
    filePath: string,
    editorLine: number,
    document?: vscode.TextDocument
  ): Promise<number | undefined> {
    const prLine = await this.prLineAt(filePath, editorLine, document);
    if (!prLine || !this.isCommentable(filePath, prLine)) return undefined;
    return prLine;
  }

  private async prLineAt(filePath: string, editorLine: number, document?: vscode.TextDocument) {
    const { drift } = this.session;
    const openDocument = document ?? this.session.openDocumentFor(filePath);
    if (openDocument) await drift.sync(openDocument);
    const prLine = drift.prRangeOf(filePath, { startLine: editorLine, endLine: editorLine })?.startLine;
    if (prLine === undefined) {
      vscode.window.showWarningMessage(`Line ${editorLine} is a local edit; it is not in the pull request yet.`);
    }
    return prLine;
  }

  private isCommentable(filePath: string, prLine: number): boolean {
    const pr = this.session.pr;
    if (!pr) return true;
    const prFile = pr.files.get(filePath);
    if (!prFile) {
      vscode.window.showWarningMessage(`${filePath} is not part of PR #${pr.pullNumber}'s diff.`);
      return false;
    }
    if (!prFile.commentableLines.has(prLine)) {
      vscode.window.showWarningMessage(`Line ${prLine} is outside PR #${pr.pullNumber}'s commentable diff hunks.`);
      return false;
    }
    return true;
  }

  private async save(filePath: string, line: number, body: string): Promise<void> {
    const reviewKey = this.session.reviewKey();
    const comment: PendingComment = { id: randomUUID(), filePath, line, body };
    const pr = this.session.pr;
    if (pr && (await this.postNow(pr, reviewKey, comment))) return;
    await this.session.store.addPendingComment(reviewKey, comment);
    this.host.syncAll();
  }

  private async postNow(pr: PrContext, reviewKey: string, comment: PendingComment): Promise<boolean> {
    try {
      const url = await this.session.github.postReviewComment(pr, comment);
      this.session.recordPostedComment(reviewKey, { ...comment, url });
      this.host.syncAll();
      offerToOpenOnGitHub(pr, url);
      return true;
    } catch (error) {
      vscode.window.showWarningMessage(
        `Could not post the comment (${errorMessage(error)}); saved as a pending comment. Send it with Submit Review.`
      );
      return false;
    }
  }

  private async clearAll(reviewKey: string): Promise<void> {
    await this.session.store.clearPendingComments(reviewKey);
    this.host.syncAll();
  }

  private async offerDeleteOrJump(reviewKey: string, comment: PendingComment, deleteLabel: string): Promise<void> {
    const picked = await vscode.window.showQuickPick(
      [
        { label: deleteLabel, action: 'delete' as const },
        { label: 'Jump to line', action: 'jump' as const },
      ],
      { placeHolder: `${comment.filePath}:L${comment.line}` }
    );
    if (picked?.action === 'jump') await this.jumpTo(comment);
    if (picked?.action !== 'delete') return;
    await this.session.store.removePendingComment(reviewKey, comment.id);
    this.host.syncAll();
  }

  private async jumpTo(comment: PendingComment): Promise<void> {
    const { drift } = this.session;
    const document = await this.session.openFile(comment.filePath);
    const editor = await vscode.window.showTextDocument(document);
    await drift.sync(document);
    const position = new vscode.Position(drift.nearestEditorLineIndex(comment.filePath, comment.line), 0);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
  }

  private async submit(): Promise<void> {
    const pr = await this.refreshedPr();
    if (!pr) {
      vscode.window.showWarningMessage('No open PR loaded to submit a review to.');
      return;
    }
    const reviewKey = prReviewKey(pr);
    const pending = this.session.store.getState(reviewKey).pendingComments;
    const outsideDiff = findCommentsOutsideDiff(pr, pending);
    if (outsideDiff.length > 0) return this.resolveCommentsOutsideDiff(reviewKey, pr, outsideDiff);
    const unreviewedMust = this.hooks.countUnreviewedMustUnits?.() ?? 0;
    if (unreviewedMust > 0) {
      const proceed = await vscode.window.showWarningMessage(
        `${unreviewedMust} "Must Review" item(s) are still unreviewed in PR #${pr.pullNumber}. Continue submitting?`,
        'Continue',
        'Cancel'
      );
      if (proceed !== 'Continue') return;
    }
    const verdict = await askVerdict(pr);
    if (!verdict) return;
    if (verdict.event === 'COMMENT' && pending.length === 0 && !verdict.summary) {
      vscode.window.showInformationMessage('Nothing to submit: add at least one comment or a review summary.');
      return;
    }
    await this.sendReview(pr, reviewKey, verdict, pending);
  }

  private async refreshedPr(): Promise<PrContext | undefined> {
    if (this.session.pr) await this.loader.reload({ refreshComments: false });
    else await this.loader.lookUpAgain();
    return this.session.pr;
  }

  private async sendReview(pr: PrContext, reviewKey: string, verdict: Verdict, pending: PendingComment[]) {
    await this.session.github.submitReview(pr, verdict.event, verdict.summary, pending);
    // Only drop what was sent: comments added while the prompts were open stay pending.
    const sentCommentIds = new Set(pending.map((comment) => comment.id));
    await this.session.store.clearPendingComments(reviewKey, sentCommentIds);
    this.host.syncAll();
    vscode.window.showInformationMessage(
      `Submitted ${verdict.event} review (${pending.length} inline comment(s)) to PR #${pr.pullNumber}!`
    );
  }

  private async resolveCommentsOutsideDiff(reviewKey: string, pr: PrContext, outsideDiff: PendingComment[]) {
    vscode.window.showWarningMessage(
      `${outsideDiff.length} pending comment(s) fall outside PR #${pr.pullNumber}'s diff hunks, or their line changed in new commits. Inspect or delete them before submitting.`
    );
    const picked = await vscode.window.showQuickPick(
      outsideDiff.map((comment) => ({
        label: `${comment.lineChanged ? 'Line changed' : 'Invalid'}: ${comment.filePath}:L${comment.line}`,
        description: comment.body,
        comment,
      })),
      { placeHolder: 'Select an out-of-hunk comment to inspect or delete' }
    );
    if (picked) await this.offerDeleteOrJump(reviewKey, picked.comment, 'Delete invalid comment');
  }

  private async reportSubmitFailure(error: unknown): Promise<void> {
    const rejectedByGitHub = error instanceof GitHubApiError && error.status === HTTP_UNPROCESSABLE;
    if (!rejectedByGitHub || !this.session.pr) {
      vscode.window.showErrorMessage(errorMessage(error));
      return;
    }
    const choice = await vscode.window.showErrorMessage(
      `GitHub rejected review submission (422): ${error.body}`,
      'Reload PR'
    );
    if (choice !== 'Reload PR') return;
    await this.loader
      .reload({ syncViewedClear: true })
      .catch((reloadError) => vscode.window.showErrorMessage(errorMessage(reloadError)));
  }
}

function managePickItems(comments: readonly PendingComment[]) {
  return [
    ...comments.map((comment) => ({
      label: `${comment.filePath}:L${comment.line}`,
      description: truncatePreview(comment.body, 60),
      comment: comment as PendingComment | undefined,
      clearAll: false,
    })),
    {
      label: '$(trash) Clear all pending comments',
      description: `Remove all ${comments.length} queued comment(s)`,
      comment: undefined,
      clearAll: true,
    },
  ];
}

async function askVerdict(pr: PrContext): Promise<Verdict | undefined> {
  const picked = await vscode.window.showQuickPick(VERDICT_CHOICES, {
    placeHolder: `Select review verdict for PR #${pr.pullNumber}`,
  });
  if (!picked) return undefined;
  const summary = await vscode.window.showInputBox({
    prompt: `Optional review summary for PR #${pr.pullNumber} (${picked.value})`,
  });
  if (summary === undefined) return undefined;
  return { event: picked.value, summary: summary.trim() };
}

function offerToOpenOnGitHub(pr: PrContext, url: string): void {
  void vscode.window
    .showInformationMessage(`Comment posted to PR #${pr.pullNumber}.`, 'Open on GitHub')
    .then((choice) => {
      if (choice && url) void vscode.env.openExternal(vscode.Uri.parse(url));
    });
}
