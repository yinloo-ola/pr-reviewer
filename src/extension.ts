import * as vscode from 'vscode';
import { GitHubClient } from './core/githubClient';
import type { PrContext } from './core/types';
import { detectPrSession, selectPrInteractively } from './vscode/prSession';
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
  const tokenResolver = createVscodeTokenResolver(vscode, context);
  const githubClient = new GitHubClient({
    getToken: () => tokenResolver.getToken(),
    onUnauthorized: () => tokenResolver.handleUnauthorized(),
  });

  let activePr: PrContext | undefined;

  const treeProvider = new PlaceholderTreeProvider();
  const treeView = vscode.window.createTreeView('prReview.reviewTree', {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);

  context.subscriptions.push(
    vscode.commands.registerCommand('prReview.selectPr', async () => {
      try {
        const res = await selectPrInteractively(githubClient);
        if (res?.pr) {
          activePr = res.pr;
          vscode.window.showInformationMessage(`Connected to PR #${activePr.pullNumber} (${activePr.owner}/${activePr.repo})`);
        }
      } catch (err) {
        vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
      }
    }),
    vscode.commands.registerCommand('prReview.markReviewed', () => {}),
    vscode.commands.registerCommand('prReview.addComment', () => {}),
    vscode.commands.registerCommand('prReview.managePendingComments', () => {}),
    vscode.commands.registerCommand('prReview.submitReview', async () => {
      if (!activePr) {
        const res = await detectPrSession(githubClient);
        activePr = res?.pr;
      }
    }),
    vscode.commands.registerCommand('prReview.resetPrState', () => {}),
    vscode.commands.registerCommand('prReview.refreshTree', () => {}),
    vscode.commands.registerCommand('prReview.openUnreviewed', () => {}),
    vscode.commands.registerCommand('prReview.toggleFileReviewed', () => {})
  );
}

export function deactivate(): void {}
