import * as vscode from 'vscode';
import type { PrCommentsSnapshot, PrContext, PrGeneralComment } from '../core/types';

export const PR_COMMENTS_SCHEME = 'pr-review-comments';

export function isHttpsUrl(url: string | undefined): url is string {
  return typeof url === 'string' && url.startsWith('https://');
}

function formatHeading(comment: PrGeneralComment): string {
  const author = comment.isMine ? `${comment.author} (you)` : comment.author;
  const verdict = comment.kind === 'review' && comment.state ? ` · ${comment.state.replace(/_/g, ' ')}` : '';
  const date = comment.createdAt ? ` · ${comment.createdAt.slice(0, 10)}` : '';
  return `### ${author}${verdict}${date}`;
}

export function buildPrCommentsUri(pr: PrContext): vscode.Uri {
  const params = new URLSearchParams({
    owner: pr.owner,
    repo: pr.repo,
    pull: String(pr.pullNumber),
  });
  return vscode.Uri.from({
    scheme: PR_COMMENTS_SCHEME,
    path: `/PR-${pr.pullNumber}-comments.md`,
    query: params.toString(),
  });
}

export function renderGeneralCommentsMarkdown(
  pr: PrContext,
  snapshot: PrCommentsSnapshot | undefined
): { text: string; lineByCommentId: Map<string, number> } {
  const lineByCommentId = new Map<string, number>();
  const comments = snapshot?.generalComments ?? [];
  const noun = comments.length === 1 ? 'general comment' : 'general comments';
  const lines: string[] = [
    `# PR #${pr.pullNumber} — ${pr.title}`,
    '',
    `_${pr.owner}/${pr.repo} · ${comments.length} ${noun}_`,
  ];

  if (comments.length === 0) {
    lines.push('', 'No general comments on this pull request.');
  } else {
    for (const comment of comments) {
      lines.push('', '---', '');
      lineByCommentId.set(comment.id, lines.length);
      lines.push(formatHeading(comment));
      if (isHttpsUrl(comment.url)) lines.push(`[Open on GitHub](${comment.url})`);
      lines.push('');
      const cleanedBody = comment.body.replace(/\r\n/g, '\n').trim();
      lines.push(...(cleanedBody ? cleanedBody.split('\n') : ['_No comment text._']));
    }
  }

  lines.push('');
  return { text: lines.join('\n'), lineByCommentId };
}

interface RenderedComments {
  pr: PrContext;
  snapshot: PrCommentsSnapshot | undefined;
  text: string;
  lineByCommentId: Map<string, number>;
}

export class PrCommentsContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChange.event;
  private lastRendered: RenderedComments | undefined;

  constructor(
    private readonly getPr: () => PrContext | undefined,
    private readonly getSnapshot: () => PrCommentsSnapshot | undefined
  ) {}

  provideTextDocumentContent(_uri: vscode.Uri): string {
    const rendered = this.rendered();
    return rendered ? rendered.text : '# No pull request loaded\n';
  }

  lineOfComment(commentId: string | undefined): number | undefined {
    if (!commentId) return undefined;
    return this.rendered()?.lineByCommentId.get(commentId);
  }

  notifyChanged(uri: vscode.Uri): void {
    this.lastRendered = undefined;
    this._onDidChange.fire(uri);
  }

  clear(): void {
    this.lastRendered = undefined;
  }

  dispose(): void {
    this.lastRendered = undefined;
    this._onDidChange.dispose();
  }

  private rendered(): RenderedComments | undefined {
    const pr = this.getPr();
    if (!pr) {
      this.lastRendered = undefined;
      return undefined;
    }
    const snapshot = this.getSnapshot();
    if (this.lastRendered && this.lastRendered.pr === pr && this.lastRendered.snapshot === snapshot) {
      return this.lastRendered;
    }
    const { text, lineByCommentId } = renderGeneralCommentsMarkdown(pr, snapshot);
    this.lastRendered = { pr, snapshot, text, lineByCommentId };
    return this.lastRendered;
  }
}
