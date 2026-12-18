import * as path from 'node:path';
import * as vscode from 'vscode';
import { getRepoContext, normalizeRepoRelativePath, resolveRepoRoot } from './core/gitCli';
import { GitHubClient } from './core/githubClient';
import { computeFileSummary, normalizeSelectionToOneBased } from './core/rangeMath';
import { localReviewKey, prReviewKey, ReviewStore } from './core/reviewStore';
import type { PrContext } from './core/types';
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

  const resolveFileKeySync = (doc: vscode.TextDocument): string | undefined => {
    const fsPath = doc.uri.fsPath;
    if (!fsPath) return undefined;
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath ?? path.dirname(fsPath);
    const root = repoRootByDir.get(folder) ?? activeRepoRoot;
    if (root) return normalizeRepoRelativePath(root, fsPath);
    return vscode.workspace.asRelativePath(doc.uri).replace(/\\/g, '/');
  };

  const warmRepoForPath = async (fsPath: string | undefined): Promise<string | undefined> => {
    const target = fsPath ?? resolveActiveWorkspacePath();
    if (!target) return activeRepoRoot;
    const dir = target.endsWith('.ts') || target.includes('.') ? path.dirname(target) : target;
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

  const decorations = new DecorationManager(resolveFileKeySync, {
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
      const openDoc = vscode.workspace.textDocuments.find((d) => resolveFileKeySync(d) === filePath);
      if (!openDoc) return [];
      const lines = Array.from({ length: openDoc.lineCount }, (_, i) => i + 1);
      return computeFileSummary(filePath, reviewed, lines, { classification: 'offline' }).unreviewedRanges;
    },
  });
  context.subscriptions.push(decorations);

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
  };

  const treeProvider = new PlaceholderTreeProvider();
  const treeView = vscode.window.createTreeView('prReview.reviewTree', {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      void warmRepoForPath(editor?.document.uri.fsPath).then(() => decorations.refreshAllVisible());
      decorations.refreshEditor(editor);
    }),
    vscode.window.onDidChangeVisibleTextEditors(() => {
      decorations.refreshAllVisible();
    })
  );

  void warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath).then(() =>
    decorations.refreshAllVisible()
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('prReview.selectPr', async () => {
      try {
        const res = await selectPrInteractively(githubClient);
        if (res) {
          await applyPrSession(res.pr, res.repo.repoRoot, res.repo.branch);
          decorations.refreshAllVisible();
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
      const filePath = resolveFileKeySync(editor.document);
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
    vscode.commands.registerCommand('prReview.addComment', () => {}),
    vscode.commands.registerCommand('prReview.managePendingComments', () => {}),
    vscode.commands.registerCommand('prReview.submitReview', async () => {
      if (!activePr) {
        const res = await detectPrSession(githubClient);
        if (res) {
          await applyPrSession(res.pr, res.repo.repoRoot, res.repo.branch);
          decorations.refreshAllVisible();
        }
      }
    }),
    vscode.commands.registerCommand('prReview.refreshTree', () => {}),
    vscode.commands.registerCommand('prReview.openUnreviewed', () => {}),
    vscode.commands.registerCommand('prReview.toggleFileReviewed', () => {})
  );
}

export function deactivate(): void {}
