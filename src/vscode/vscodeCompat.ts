import * as vscode from 'vscode';

export const partialWorkspaceApi = () => vscode.workspace as Partial<typeof vscode.workspace>;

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

export function lineLengthOf(document: vscode.TextDocument, lineIndex: number): number {
  return typeof document.lineAt === 'function' && lineIndex >= 0 && lineIndex < document.lineCount
    ? document.lineAt(lineIndex).text.length
    : 0;
}

export function endOfLineRange(document: vscode.TextDocument, lineIndex: number): vscode.Range {
  const end = lineLengthOf(document, lineIndex);
  return new vscode.Range(lineIndex, end, lineIndex, end);
}

// End past column 0 so hosts that treat column-0 ends on multi-line/whole-line ranges as exclusive (RSCode) keep the last line.
export function wholeLinesRange(
  document: vscode.TextDocument,
  startLineIndex: number,
  endLineIndex: number
): vscode.Range {
  return new vscode.Range(startLineIndex, 0, endLineIndex, Math.max(1, lineLengthOf(document, endLineIndex)));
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
