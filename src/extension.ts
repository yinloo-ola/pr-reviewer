import * as vscode from 'vscode';
import { ReviewSessionController } from './vscode/sessionController';

// RSCode renders `group: "inline"` items inside the right-click context menu too.
const INLINE_IN_CONTEXT_MENU_KEY = 'prReview.inlineInContextMenu';

export function activate(context: vscode.ExtensionContext): void {
  const appName = (vscode as Partial<typeof vscode>).env?.appName ?? '';
  const inlineInContextMenu = /\brscode\b/i.test(appName);
  void Promise.resolve(
    vscode.commands.executeCommand('setContext', INLINE_IN_CONTEXT_MENU_KEY, inlineInContextMenu)
  ).catch(() => {});
  const controller = new ReviewSessionController(context);
  context.subscriptions.push(controller, ...controller.registerCommands());
}

export function deactivate(): void {}
