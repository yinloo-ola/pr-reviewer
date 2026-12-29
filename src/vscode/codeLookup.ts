import * as path from 'node:path';
import * as vscode from 'vscode';
import { symbolRowsOf, type ExtractedSymbol, type ServerSymbol } from '../core/symbolExtractor';
import type { ReviewSession } from './reviewSession';

export const LOOKUP_TIMEOUT_MS = 5_000;
const MAX_TIMEOUTS_IN_A_ROW = 3;
const TIMED_OUT = Symbol('timed out');

/** `empty`: a server may still be starting. `unavailable`: asking again now will not help. */
export type SymbolAnswer = ExtractedSymbol[] | 'empty' | 'unavailable';

/** Asks the editor's language servers about code, for one walkthrough load. */
export class CodeLookup {
  private readonly timeoutsByLanguage = new Map<string, number>();

  constructor(private readonly session: ReviewSession) {}

  /** Functions and declarations of a file, in PR head line numbers. */
  async functionRows(filePath: string): Promise<SymbolAnswer> {
    const language = path.extname(filePath);
    const doc = await this.session.openFile(filePath).catch(() => undefined);
    if (!doc) return 'unavailable';
    const answer = await this.ask<Array<vscode.DocumentSymbol | vscode.SymbolInformation>>(
      language,
      'vscode.executeDocumentSymbolProvider',
      doc.uri
    );
    if (answer === 'unavailable') return 'unavailable';
    if (!answer || answer.length === 0) return 'empty';
    await this.session.drift.sync(doc).catch(() => undefined);
    const rows = symbolRowsOf(answer.map(toServerSymbol), doc.getText().split(/\r?\n/));
    return rows.flatMap((row) => {
      const inPr = this.session.drift.prRangeOf(filePath, { startLine: row.startLine, endLine: row.endLine });
      return inPr ? [{ ...row, ...inPr }] : [];
    });
  }

  private async ask<T>(language: string, command: string, ...args: unknown[]): Promise<T | undefined | 'unavailable'> {
    if ((this.timeoutsByLanguage.get(language) ?? 0) >= MAX_TIMEOUTS_IN_A_ROW) return 'unavailable';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(resolve, LOOKUP_TIMEOUT_MS, TIMED_OUT);
    });
    try {
      const answer = await Promise.race([vscode.commands.executeCommand<T>(command, ...args), timeout]);
      if (answer === TIMED_OUT) {
        this.timeoutsByLanguage.set(language, (this.timeoutsByLanguage.get(language) ?? 0) + 1);
        return 'unavailable';
      }
      this.timeoutsByLanguage.set(language, 0);
      return answer;
    } catch {
      return 'unavailable';
    } finally {
      clearTimeout(timer);
    }
  }
}

// Hosts answer with DocumentSymbol trees or with the older flat SymbolInformation list.
function toServerSymbol(symbol: vscode.DocumentSymbol | vscode.SymbolInformation): ServerSymbol {
  const range = 'location' in symbol ? symbol.location.range : symbol.range;
  const endsBeforeLastLine = range.end.character === 0 && range.end.line > range.start.line;
  return {
    name: symbol.name,
    kind: symbol.kind,
    ...('containerName' in symbol && symbol.containerName ? { container: symbol.containerName } : {}),
    startLine: range.start.line + 1,
    endLine: range.end.line + (endsBeforeLastLine ? 0 : 1),
    children: 'children' in symbol ? (symbol.children ?? []).map(toServerSymbol) : [],
  };
}
