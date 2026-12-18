import * as path from 'node:path';
import * as vscode from 'vscode';
import { getRepoContext, normalizeRepoRelativePath, resolveRepoRoot } from './core/gitCli';
import { GitHubApiError, GitHubClient, validateCommentsAgainstPr } from './core/githubClient';
import { computeFileSummary, normalizeSelectionToOneBased } from './core/rangeMath';
import { localReviewKey, prReviewKey, ReviewStore } from './core/reviewStore';
import type { PendingComment, PrContext, ReviewEvent } from './core/types';
import { CommentHost } from './vscode/commentHost';
import { DecorationManager } from './vscode/decorations';
import { detectPrSession, resolveActiveWorkspacePath, selectPrInteractively } from './vscode/prSession';
import { createVscodeTokenResolver } from './vscode/tokenResolver';

class PlaceholderTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private readonly emitter = new vscode.EventEmitter<vscode.TreeItem | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): vscode.TreeItem[] {
    return [];
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const store = new ReviewStore(context.workspaceState);
  const tokenResolver = createVscodeTokenResolver(vscode, context);
  const githubClient = new GitHubClient({
    getToken: () => tokenResolver.getToken(),
    onUnauthorized: () => tokenResolver.handleUnauthorized(),
  });

  let activePr: PrContext | undefined;
  let activeRepoRoot: string | undefined;
  let activeBranch = 'HEAD';
  const repoRootByDir = new Map<string, string>();

  const activeKey = (): string => (activePr ? prReviewKey(activePr) : localReviewKey(activeBranch));

  const resolveUriFileKey = (docOrUri: vscode.TextDocument | vscode.Uri): string | undefined => {
    const uri = 'uri' in docOrUri ? docOrUri.uri : docOrUri;
    const fsPath = uri.fsPath;
    if (!fsPath) return undefined;
    const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath ?? path.dirname(fsPath);
    const root = repoRootByDir.get(folder) ?? activeRepoRoot;
    if (root) return normalizeRepoRelativePath(root, fsPath);
    return vscode.workspace.asRelativePath(uri).replace(/\\/g, '/');
  };

  const warmRepoForPath = async (fsPath: string | undefined): Promise<string | undefined> => {
    const target = fsPath ?? resolveActiveWorkspacePath();
    if (!target) return activeRepoRoot;
    const dir = target.endsWith('.ts') || path.extname(target) ? path.dirname(target) : target;
    const cached = repoRootByDir.get(dir);
    if (cached) {
      activeRepoRoot = cached;
      return cached;
    }
    try {
      const ctx = await getRepoContext(target);
      activeRepoRoot = ctx.repoRoot;
      activeBranch = ctx.branch;
      repoRootByDir.set(dir, ctx.repoRoot);
      const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (wsFolder) repoRootByDir.set(wsFolder, ctx.repoRoot);
      return ctx.repoRoot;
    } catch {
      try {
        const root = await resolveRepoRoot(target);
        activeRepoRoot = root;
        repoRootByDir.set(dir, root);
        return root;
      } catch {
        return undefined;
      }
    }
  };

  const decorations = new DecorationManager(resolveUriFileKey, {
    getReviewedRanges: (filePath) => store.getState(activeKey()).reviewedByFile[filePath] ?? [],
    getUnreviewedRanges: (filePath) => {
      const state = store.getState(activeKey());
      const reviewed = state.reviewedByFile[filePath] ?? [];
      const prFile = activePr?.files.get(filePath);
      if (prFile) {
        return computeFileSummary(filePath, reviewed, Array.from(prFile.commentableLines), {
          classification: prFile.classification,
          wholeFileReviewed: state.wholeFileReviewed[filePath],
        }).unreviewedRanges;
      }
      const openDoc = vscode.workspace.textDocuments.find((d) => resolveUriFileKey(d) === filePath);
      if (!openDoc) return [];
      const lines = Array.from({ length: openDoc.lineCount }, (_, i) => i + 1);
      return computeFileSummary(filePath, reviewed, lines, { classification: 'offline' }).unreviewedRanges;
    },
  });
  context.subscriptions.push(decorations);

  const commentHost = new CommentHost({
    resolveFileKey: resolveUriFileKey,
    resolveRepoRoot: () => activeRepoRoot ?? resolveActiveWorkspacePath(),
    getActivePr: () => activePr,
    getPendingComments: () => store.getState(activeKey()).pendingComments,
    onDeleteComment: async (commentId) => {
      await store.removePendingComment(activeKey(), commentId);
    },
  });
  context.subscriptions.push(commentHost);

  const refreshAllUi = () => {
    decorations.refreshAllVisible();
    commentHost.syncAll();
  };

  const jumpToComment = async (comment: PendingComment): Promise<void> => {
    const root = activeRepoRoot ?? resolveActiveWorkspacePath();
    if (!root) return;
    const uri = vscode.Uri.file(path.join(root, comment.filePath));
    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc);
    const lineZero = Math.max(0, comment.line - 1);
    const pos = new vscode.Position(lineZero, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
  };

  const applyPrSession = async (pr: PrContext | undefined, repoRoot: string, branch: string) => {
    activeRepoRoot = repoRoot;
    activeBranch = branch;
    activePr = pr;
    if (!pr) return;

    const key = prReviewKey(pr);
    const { resetOccurred } = await store.syncPrHead(key, pr.headSha);
    if (resetOccurred) {
      vscode.window.showInformationMessage(
        `PR #${pr.pullNumber} has new commits — reviewed markers were reset; pending comments were preserved.`
      );
    }

    const offlineComments = store.getState(localReviewKey(branch)).pendingComments;
    if (offlineComments.length > 0) {
      vscode.window.showInformationMessage(
        `Note: ${offlineComments.length} offline draft comment(s) remain saved under local:${branch}.`
      );
    }
  };

  const validateLineForComment = (filePath: string, lineOneBased: number): boolean => {
    if (!activePr) return true;
    const prFile = activePr.files.get(filePath);
    if (!prFile) {
      vscode.window.showWarningMessage(`${filePath} is not part of PR #${activePr.pullNumber}'s diff.`);
      return false;
    }
    if (!prFile.commentableLines.has(lineOneBased)) {
      vscode.window.showWarningMessage(
        `Line ${lineOneBased} is outside PR #${activePr.pullNumber}'s commentable diff hunks.`
      );
      return false;
    }
    return true;
  };

  const treeProvider = new PlaceholderTreeProvider();
  const treeView = vscode.window.createTreeView('prReview.reviewTree', {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      void warmRepoForPath(editor?.document.uri.fsPath).then(() => refreshAllUi());
      refreshAllUi();
    }),
    vscode.window.onDidChangeVisibleTextEditors(() => {
      refreshAllUi();
    })
  );

  void warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath).then(() => refreshAllUi());
  refreshAllUi();

  context.subscriptions.push(
    vscode.commands.registerCommand('prReview.selectPr', async () => {
      try {
        const res = await selectPrInteractively(githubClient);
        if (res) {
          await applyPrSession(res.pr, res.repo.repoRoot, res.repo.branch);
          refreshAllUi();
          if (res.pr) {
            vscode.window.showInformationMessage(
              `Connected to PR #${res.pr.pullNumber} (${res.pr.owner}/${res.pr.repo})`
            );
          }
        }
      } catch (err) {
        vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
      }
    }),
    vscode.commands.registerCommand('prReview.markReviewed', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      await warmRepoForPath(editor.document.uri.fsPath);
      const filePath = resolveUriFileKey(editor.document);
      if (!filePath) return;

      const range = normalizeSelectionToOneBased(editor.selection);
      await store.toggleFileRange(activeKey(), filePath, range);
      decorations.refreshAllVisible();
    }),
    vscode.commands.registerCommand('prReview.resetPrState', async () => {
      const confirm = await vscode.window.showWarningMessage(
        `Reset reviewed markers for ${activeKey()}? (Pending comments will be preserved.)`,
        'Reset',
        'Cancel'
      );
      if (confirm !== 'Reset') return;

      await store.resetReviewedState(activeKey());
      decorations.refreshAllVisible();
    }),
    vscode.commands.registerCommand('prReview.addComment', async (reply?: vscode.CommentReply) => {
      if (reply) {
        const filePath = resolveUriFileKey(reply.thread.uri);
        const lineOneBased = reply.thread.range ? reply.thread.range.start.line + 1 : 1;
        if (!filePath || !validateLineForComment(filePath, lineOneBased)) return;
        const text = reply.text.trim();
        if (!text) return;

        await store.addPendingComment(activeKey(), {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          filePath,
          line: lineOneBased,
          body: text,
        });
        commentHost.syncAll();
        return;
      }

      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      await warmRepoForPath(editor.document.uri.fsPath);
      const filePath = resolveUriFileKey(editor.document);
      if (!filePath) return;

      const lineOneBased = editor.selection.active.line + 1;
      if (!validateLineForComment(filePath, lineOneBased)) return;

      const body = (await vscode.window.showInputBox({ prompt: `PR comment on ${filePath}:${lineOneBased}` }))?.trim();
      if (!body) return;

      await store.addPendingComment(activeKey(), {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        filePath,
        line: lineOneBased,
        body,
      });
      commentHost.syncAll();
    }),
    vscode.commands.registerCommand('prReview.deleteThreadComment', async (arg: unknown) => {
      await commentHost.deleteFromNativeComment(arg);
    }),
    vscode.commands.registerCommand('prReview.managePendingComments', async () => {
      const key = activeKey();
      const comments = store.getState(key).pendingComments;
      if (comments.length === 0) {
        vscode.window.showInformationMessage('No pending comments in the active review.');
        return;
      }

      const pick = await vscode.window.showQuickPick(
        [
          ...comments.map((c) => ({
            label: `${c.filePath}:L${c.line}`,
            description: c.body.length > 60 ? `${c.body.slice(0, 57)}...` : c.body,
            comment: c,
            clearAll: false,
          })),
          {
            label: '$(trash) Clear all pending comments',
            description: `Remove all ${comments.length} queued comment(s)`,
            comment: undefined as PendingComment | undefined,
            clearAll: true,
          },
        ],
        { placeHolder: `Manage pending comments (${key})` }
      );
      if (!pick) return;

      if (pick.clearAll) {
        await store.clearPendingComments(key);
        commentHost.syncAll();
        return;
      }
      if (!pick.comment) return;

      const action = await vscode.window.showQuickPick(
        [
          { label: 'Delete comment', action: 'delete' as const },
          { label: 'Jump to line', action: 'jump' as const },
        ],
        { placeHolder: `${pick.comment.filePath}:L${pick.comment.line}` }
      );
      if (!action) return;

      if (action.action === 'delete') {
        await store.removePendingComment(key, pick.comment.id);
        commentHost.syncAll();
      } else {
        await jumpToComment(pick.comment);
      }
    }),
    vscode.commands.registerCommand('prReview.submitReview', async () => {
      try {
        if (activePr) {
          const refreshed = await githubClient.loadPrContext(activePr.owner, activePr.repo, activePr.pullNumber);
          await applyPrSession(refreshed, activeRepoRoot ?? '', activeBranch);
        } else {
          const res = await detectPrSession(githubClient);
          if (res) {
            await applyPrSession(res.pr, res.repo.repoRoot, res.repo.branch);
          }
        }
        refreshAllUi();

        if (!activePr) {
          vscode.window.showWarningMessage('No open PR loaded to submit a review to.');
          return;
        }

        const pr = activePr;
        const key = prReviewKey(pr);
        const pending = store.getState(key).pendingComments;
        const invalid = validateCommentsAgainstPr(pr, pending);

        if (invalid.length > 0) {
          vscode.window.showWarningMessage(
            `${invalid.length} pending comment(s) fall outside PR #${pr.pullNumber}'s diff hunks. Inspect or delete them before submitting.`
          );
          const pick = await vscode.window.showQuickPick(
            invalid.map((c) => ({
              label: `Invalid: ${c.filePath}:L${c.line}`,
              description: c.body,
              comment: c,
            })),
            { placeHolder: 'Select an out-of-hunk comment to inspect or delete' }
          );
          if (pick) {
            const action = await vscode.window.showQuickPick(
              [
                { label: 'Delete invalid comment', action: 'delete' as const },
                { label: 'Jump to line', action: 'jump' as const },
              ],
              { placeHolder: `${pick.comment.filePath}:L${pick.comment.line}` }
            );
            if (action?.action === 'delete') {
              await store.removePendingComment(key, pick.comment.id);
              commentHost.syncAll();
            } else if (action?.action === 'jump') {
              await jumpToComment(pick.comment);
            }
          }
          return;
        }

        const eventPick = await vscode.window.showQuickPick<{ label: string; value: ReviewEvent }>(
          [
            { label: 'COMMENT — General review feedback', value: 'COMMENT' },
            { label: 'APPROVE — Approve pull request', value: 'APPROVE' },
            { label: 'REQUEST_CHANGES — Request changes before merge', value: 'REQUEST_CHANGES' },
          ],
          { placeHolder: `Select review verdict for PR #${pr.pullNumber}` }
        );
        if (!eventPick) return;

        const bodyInput = await vscode.window.showInputBox({
          prompt: `Optional review summary for PR #${pr.pullNumber} (${eventPick.value})`,
        });
        if (bodyInput === undefined) return;
        const summaryBody = bodyInput.trim();

        if (eventPick.value === 'COMMENT' && pending.length === 0 && !summaryBody) {
          vscode.window.showInformationMessage('Nothing to submit: add at least one comment or a review summary.');
          return;
        }

        await githubClient.submitReview(pr, eventPick.value, summaryBody, pending);
        await store.clearPendingComments(key);
        commentHost.syncAll();
        vscode.window.showInformationMessage(
          `Submitted ${eventPick.value} review (${pending.length} inline comment(s)) to PR #${pr.pullNumber}!`
        );
      } catch (err) {
        if (err instanceof GitHubApiError && err.status === 422 && activePr) {
          const choice = await vscode.window.showErrorMessage(
            `GitHub rejected review submission (422): ${err.body}`,
            'Reload PR'
          );
          if (choice === 'Reload PR') {
            const reloaded = await githubClient.loadPrContext(activePr.owner, activePr.repo, activePr.pullNumber);
            await applyPrSession(reloaded, activeRepoRoot ?? '', activeBranch);
            refreshAllUi();
          }
          return;
        }
        vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
      }
    }),
    vscode.commands.registerCommand('prReview.refreshTree', () => {}),
    vscode.commands.registerCommand('prReview.openUnreviewed', () => {}),
    vscode.commands.registerCommand('prReview.toggleFileReviewed', () => {})
  );
}

export function deactivate(): void {}
