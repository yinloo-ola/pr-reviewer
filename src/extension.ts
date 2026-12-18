import * as vscode from 'vscode';
import type { LineRange, PrFileClassification, ReviewStatus } from './core/types';
import type { FileNode } from './vscode/reviewTree';
import { ReviewSessionController } from './vscode/sessionController';

export function activate(context: vscode.ExtensionContext): void {
  const controller = new ReviewSessionController(context);
  context.subscriptions.push(controller);

  context.subscriptions.push(
    vscode.commands.registerCommand('prReview.selectPr', () => controller.selectPr()),
    vscode.commands.registerCommand('prReview.markReviewed', () => controller.markReviewed()),
    vscode.commands.registerCommand('prReview.resetPrState', () => controller.resetPrState()),
    vscode.commands.registerCommand('prReview.addComment', (reply?: vscode.CommentReply) => controller.addComment(reply)),
    vscode.commands.registerCommand('prReview.deleteThreadComment', (arg: unknown) =>
      controller.deleteThreadComment(arg)
    ),
    vscode.commands.registerCommand('prReview.managePendingComments', () => controller.managePendingComments()),
    vscode.commands.registerCommand('prReview.submitReview', () => controller.submitReview()),
    vscode.commands.registerCommand('prReview.refreshTree', () => controller.refreshTree()),
    vscode.commands.registerCommand(
      'prReview.openUnreviewed',
      (
        filePath: string,
        unreviewedRanges: LineRange[] | undefined,
        status: ReviewStatus,
        focusRange?: LineRange,
        classification?: PrFileClassification | 'offline'
      ) => controller.openUnreviewed(filePath, unreviewedRanges, status, focusRange, classification)
    ),
    vscode.commands.registerCommand('prReview.toggleFileReviewed', (arg?: FileNode | string) =>
      controller.toggleFileReviewed(arg)
    ),
    vscode.commands.registerCommand('prReview.toggleDiffView', () => controller.toggleDiffView())
  );
}

export function deactivate(): void {}
