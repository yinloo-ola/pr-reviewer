import * as vscode from 'vscode';

const COMMAND_IDS = [
  'prReview.markReviewed',
  'prReview.addComment',
  'prReview.managePendingComments',
  'prReview.submitReview',
  'prReview.selectPr',
  'prReview.resetPrState',
  'prReview.refreshTree',
  'prReview.openUnreviewed',
  'prReview.toggleFileReviewed',
] as const;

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
  const treeProvider = new PlaceholderTreeProvider();
  const treeView = vscode.window.createTreeView('prReview.reviewTree', {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);

  for (const id of COMMAND_IDS) {
    context.subscriptions.push(vscode.commands.registerCommand(id, () => {}));
  }
}

export function deactivate(): void {}
