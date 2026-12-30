import * as vscode from 'vscode';

export const partialWorkspaceApi = () => vscode.workspace as Partial<typeof vscode.workspace>;

/** A `prReview.*` value from the user's own settings: a repository's `.vscode/settings.json` is never read. */
export function userSetting(key: string): string {
  const value = partialWorkspaceApi().getConfiguration?.('prReview').inspect?.<string>(key)?.globalValue;
  return typeof value === 'string' ? value.trim() : '';
}

/** As `userSetting`, for a list of strings. */
export function userSettingList(key: string): string[] {
  const value = partialWorkspaceApi().getConfiguration?.('prReview').inspect?.<unknown>(key)?.globalValue;
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => (typeof item === 'string' && item.trim() ? [item.trim()] : []));
}

export function uriOf(target: vscode.TextDocument | vscode.Uri): vscode.Uri {
  return 'uri' in target ? target.uri : target;
}

export function isFileScheme(uri: Pick<vscode.Uri, 'scheme'> | undefined): boolean {
  return uri !== undefined && (!uri.scheme || uri.scheme === 'file');
}

export function isDocumentClosed(document: vscode.TextDocument): boolean {
  return (document as { isClosed?: boolean }).isClosed === true;
}

export function zeroWidthRangeAt(zeroBasedLine: number): vscode.Range {
  return new vscode.Range(zeroBasedLine, 0, zeroBasedLine, 0);
}

export function lineLengthOf(
  document: vscode.TextDocument,
  lineIndex: number,
  lineCount = document.lineCount
): number {
  return typeof document.lineAt === 'function' && lineIndex >= 0 && lineIndex < lineCount
    ? document.lineAt(lineIndex).text.length
    : 0;
}

export function endOfLineRange(
  document: vscode.TextDocument,
  lineIndex: number,
  lineCount = document.lineCount
): vscode.Range {
  const end = lineLengthOf(document, lineIndex, lineCount);
  return new vscode.Range(lineIndex, end, lineIndex, end);
}

// End past column 0 so hosts that treat column-0 ends on multi-line/whole-line ranges as exclusive (RSCode) keep the last line.
export function wholeLinesRange(
  document: vscode.TextDocument,
  startLineIndex: number,
  endLineIndex: number,
  lineCount = document.lineCount
): vscode.Range {
  return new vscode.Range(
    startLineIndex,
    0,
    endLineIndex,
    Math.max(1, lineLengthOf(document, endLineIndex, lineCount))
  );
}

export function getAllOpenEditors(): vscode.TextEditor[] {
  const editors = new Set<vscode.TextEditor>(vscode.window.visibleTextEditors);
  if (vscode.window.activeTextEditor) {
    editors.add(vscode.window.activeTextEditor);
  }
  return Array.from(editors);
}

export function createCommentControllerIfSupported(
  id: string,
  label: string
): vscode.CommentController | undefined {
  const commentsApi = (vscode as Partial<typeof vscode>).comments;
  if (typeof commentsApi?.createCommentController !== 'function') return undefined;
  return commentsApi.createCommentController(id, label);
}

export function secretStorageIfSupported(context: vscode.ExtensionContext): vscode.SecretStorage | undefined {
  return (context as Partial<vscode.ExtensionContext>).secrets;
}

export function treeViewHasVisibilityApi(treeView: vscode.TreeView<unknown>): boolean {
  return typeof treeView.visible === 'boolean' && typeof treeView.onDidChangeVisibility === 'function';
}

export function getActiveTabInputsIfSupported(): unknown[] | undefined {
  const tabGroups = (vscode.window as Partial<typeof vscode.window>).tabGroups;
  if (!Array.isArray(tabGroups?.all)) return undefined;
  return tabGroups.all.map((group) => group.activeTab?.input).filter((input) => input !== undefined);
}

export function onDidChangeTabsIfSupported(
  listener: (closedInputs: unknown[]) => void
): vscode.Disposable | undefined {
  const tabGroups = (vscode.window as Partial<typeof vscode.window>).tabGroups;
  if (typeof tabGroups?.onDidChangeTabs !== 'function') return undefined;
  return tabGroups.onDidChangeTabs((event) => listener(event?.closed?.map((tab) => tab.input) ?? []));
}

export function registerCodeLensProviderIfSupported(
  selector: vscode.DocumentSelector,
  provider: vscode.CodeLensProvider
): vscode.Disposable | undefined {
  const languages = (vscode as Partial<typeof vscode>).languages;
  if (typeof languages?.registerCodeLensProvider !== 'function') return undefined;
  return languages.registerCodeLensProvider(selector, provider);
}

export function registerHoverProviderIfSupported(
  selector: vscode.DocumentSelector,
  provider: vscode.HoverProvider
): vscode.Disposable | undefined {
  const languages = (vscode as Partial<typeof vscode>).languages;
  if (typeof languages?.registerHoverProvider !== 'function') return undefined;
  return languages.registerHoverProvider(selector, provider);
}

export function createStatusBarItemIfSupported(
  alignment?: vscode.StatusBarAlignment,
  priority?: number
): vscode.StatusBarItem | undefined {
  const win = vscode.window as Partial<typeof vscode.window>;
  if (typeof win.createStatusBarItem !== 'function') return undefined;
  return win.createStatusBarItem(alignment, priority);
}

export function createFileSystemWatcherIfSupported(
  globPattern: vscode.GlobPattern
): vscode.FileSystemWatcher | undefined {
  const workspaceApi = partialWorkspaceApi();
  if (typeof workspaceApi.createFileSystemWatcher !== 'function') return undefined;
  try {
    return workspaceApi.createFileSystemWatcher(globPattern);
  } catch {
    return undefined;
  }
}

export async function writeClipboardIfSupported(text: string): Promise<boolean> {
  const clipboard = (vscode as Partial<typeof vscode>).env?.clipboard;
  if (typeof clipboard?.writeText !== 'function') return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
