import type * as vscode from 'vscode';
import { ReviewSessionController } from './vscode/sessionController';

export function activate(context: vscode.ExtensionContext): void {
  const controller = new ReviewSessionController(context);
  context.subscriptions.push(controller, ...controller.registerCommands());
}

export function deactivate(): void {}
