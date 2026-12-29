/** Stub of the VS Code provider commands, answering from the text of the opened file (brace blocks only). */

interface StubOptions {
  /** Outgoing calls by function name. Omit to leave call hierarchy unanswered. */
  calls?: Record<string, string[]>;
  /** Set false to leave document symbols unanswered. */
  symbols?: boolean;
}

interface Fn {
  name: string;
  uri: any;
  startLine: number;
  endLine: number;
  nameColumn: number;
}

export function stubLanguageServer(vscodeMock: any, options: StubOptions = {}) {
  const files = new Map<string, Fn[]>();
  const rangeOf = (fn: Fn) => new vscodeMock.Range(fn.startLine, 0, fn.endLine, 1);
  const selectionOf = (fn: Fn) =>
    new vscodeMock.Range(fn.startLine, fn.nameColumn, fn.startLine, fn.nameColumn + fn.name.length);

  async function functionsIn(uri: any): Promise<Fn[]> {
    const lines = (await vscodeMock.workspace.openTextDocument(uri)).getText().split('\n');
    const found: Fn[] = [];
    lines.forEach((line: string, index: number) => {
      const match = line.match(/^(?:export )?function (\w+)/);
      if (!match) return;
      const end = lines.findIndex((l: string, i: number) => i >= index && l.startsWith('}'));
      found.push({ name: match[1]!, uri, startLine: index, endLine: end, nameColumn: line.indexOf(match[1]!) });
    });
    files.set(uri.fsPath, found);
    return found;
  }

  const itemOf = (fn: Fn) => ({
    name: fn.name,
    kind: 11,
    uri: fn.uri,
    range: rangeOf(fn),
    selectionRange: selectionOf(fn),
  });

  if (options.symbols !== false) {
    vscodeMock.commands.registerCommand('vscode.executeDocumentSymbolProvider', async (uri: any) =>
      (await functionsIn(uri)).map((fn) => ({ ...itemOf(fn), children: [] }))
    );
  }
  if (options.calls) {
    vscodeMock.commands.registerCommand('vscode.prepareCallHierarchy', async (uri: any, position: any) => {
      const fn = (await functionsIn(uri)).find((f) => position.line >= f.startLine && position.line <= f.endLine);
      return fn ? [itemOf(fn)] : [];
    });
    vscodeMock.commands.registerCommand('vscode.provideOutgoingCalls', async (item: any) => {
      const all = files.get(item.uri.fsPath) ?? [];
      return (options.calls![item.name] ?? []).flatMap((callee, order) => {
        const fn = all.find((f) => f.name === callee);
        return fn ? [{ to: itemOf(fn), fromRanges: [new vscodeMock.Range(order, 0, order, 0)] }] : [];
      });
    });
  }
}
