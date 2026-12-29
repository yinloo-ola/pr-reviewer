import * as path from 'node:path';
import * as vscode from 'vscode';
import { symbolRowsOf, type ExtractedSymbol, type ServerSymbol } from '../core/symbolExtractor';
import type { ReviewSession } from './reviewSession';

const LOOKUP_TIMEOUT_MS = 5_000;
const MAX_TIMEOUTS_IN_A_ROW = 3;
const MAX_LOOKUPS_PER_LANGUAGE = 4;
const TIMED_OUT = Symbol('timed out');

/** The provider is missing, failed, timed out, or this load is over. */
export const UNAVAILABLE = 'unavailable';

/** `empty`: a server may still be starting. */
export type SymbolAnswer = ExtractedSymbol[] | 'empty' | typeof UNAVAILABLE;

// The provider commands take no cancellation token, so a lookup that timed out keeps its slot
// until the server settles it.
interface LanguageGate {
  running: number;
  hung: number;
  timeoutsInARow: number;
  waiting: Array<() => void>;
}

const isShut = (gate: LanguageGate) =>
  gate.timeoutsInARow >= MAX_TIMEOUTS_IN_A_ROW || gate.hung >= MAX_LOOKUPS_PER_LANGUAGE;

const wakeAll = (gate: LanguageGate) => {
  for (const wake of gate.waiting.splice(0)) wake();
};

/** Asks the editor's language servers about code, for one walkthrough load. */
export class CodeLookup {
  private readonly gates = new Map<string, LanguageGate>();
  private readonly symbolTrees = new Map<string, Promise<ServerSymbol[] | 'empty' | typeof UNAVAILABLE>>();

  constructor(
    private readonly session: ReviewSession,
    private readonly isStale: () => boolean
  ) {}

  /** Functions and declarations of a file, in PR head line numbers. */
  async functionRows(filePath: string): Promise<SymbolAnswer> {
    const doc = await this.session.openFile(filePath).catch(() => undefined);
    if (!doc) return UNAVAILABLE;
    const tree = await this.symbolTree(doc);
    if (typeof tree === 'string') return tree;
    await this.session.drift.sync(doc).catch(() => undefined);
    const rows = symbolRowsOf(tree, doc.getText().split(/\r?\n/), filePath);
    return rows.flatMap((row) => {
      const inPr = this.session.drift.prRangeOf(filePath, { startLine: row.startLine, endLine: row.endLine });
      return inPr ? [{ ...row, ...inPr }] : [];
    });
  }

  /** The server's symbols for a document, in its own line numbers. */
  symbolTree(doc: vscode.TextDocument): Promise<ServerSymbol[] | 'empty' | typeof UNAVAILABLE> {
    const key = doc.uri.fsPath;
    let tree = this.symbolTrees.get(key);
    if (tree) return tree;
    tree = this.ask<Array<vscode.DocumentSymbol | vscode.SymbolInformation>>(
      doc.uri,
      'vscode.executeDocumentSymbolProvider',
      doc.uri
    ).then((answer) => {
      if (answer === UNAVAILABLE) return UNAVAILABLE;
      if (answer && answer.length > 0) return answer.map(toServerSymbol);
      this.symbolTrees.delete(key);
      return 'empty';
    });
    this.symbolTrees.set(key, tree);
    return tree;
  }

  /** Runs a provider command for the language of `uri`, at most a few at a time and 5 s each. */
  async ask<T>(uri: vscode.Uri, command: string, ...args: unknown[]): Promise<T | undefined | typeof UNAVAILABLE> {
    const language = path.extname(uri.fsPath);
    let gate = this.gates.get(language);
    if (!gate) this.gates.set(language, (gate = { running: 0, hung: 0, timeoutsInARow: 0, waiting: [] }));
    while (gate.running >= MAX_LOOKUPS_PER_LANGUAGE && !isShut(gate)) {
      await new Promise<void>((resolve) => gate.waiting.push(resolve));
    }
    if (isShut(gate) || this.isStale()) return UNAVAILABLE;

    gate.running++;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = Promise.resolve(vscode.commands.executeCommand<T>(command, ...args));
      const settle = () => {
        gate.running--;
        if (timedOut) gate.hung--;
        wakeAll(gate);
      };
      pending.then(settle, settle);
      const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(resolve, LOOKUP_TIMEOUT_MS, TIMED_OUT);
      });
      const answer = await Promise.race([pending, timeout]);
      if (answer === TIMED_OUT) {
        timedOut = true;
        gate.hung++;
        gate.timeoutsInARow++;
        if (isShut(gate)) wakeAll(gate);
        return UNAVAILABLE;
      }
      gate.timeoutsInARow = 0;
      return this.isStale() ? UNAVAILABLE : answer;
    } catch {
      // Thrown before a promise existed: nothing is left to settle.
      if (!timer) gate.running--;
      return UNAVAILABLE;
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
