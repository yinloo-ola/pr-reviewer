import * as vscode from 'vscode';
import { isCallable, linkByName, nameOf, uniqueNames, type CallLink } from '../core/callTree';
import {
  INTERFACE_KIND,
  bareName,
  codeText,
  patternSymbols,
  symbolRowsOf,
  type ServerSymbol,
} from '../core/symbolExtractor';
import type { WalkthroughUnit } from '../core/types';
import { coversLine, spansOf } from '../core/walkthroughGuide';
import { UNAVAILABLE, type CodeLookup } from './codeLookup';
import type { ReviewSession } from './reviewSession';

const METHOD_KINDS = new Set([5 /* method */, 11 /* function */]);
const NOT_CALLS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'func', 'function', 'fn', 'def', 'elif', 'match']);

/** A place in a file that a server pointed at, in editor positions. */
interface Target {
  uri: vscode.Uri;
  position: vscode.Position;
  /** Set when call hierarchy reported it, so its own calls can be asked for. */
  item?: vscode.CallHierarchyItem;
}

interface CallSite {
  name: string;
  position: vscode.Position;
}

interface Found {
  links: CallLink[];
  /** False when a fallback or a missing answer was involved, so it is worth asking again. */
  complete: boolean;
}

/**
 * Calls between changed functions: from call hierarchy, else "go to definition" on each call, else
 * unique names. A server-reported link may pass through one unchanged function.
 */
export class CallLinkFinder {
  private readonly functions: WalkthroughUnit[];
  private readonly idByName: Map<string, string | undefined>;
  private readonly nameLinks: CallLink[];
  private readonly synced = new Map<string, Promise<vscode.TextDocument | undefined>>();
  // Several callers pass through the same unchanged code; each question is asked once.
  private readonly answers = new Map<string, Promise<unknown>>();

  constructor(
    private readonly session: ReviewSession,
    private readonly lookup: CodeLookup,
    units: readonly WalkthroughUnit[],
    textByFile: ReadonlyMap<string, string>
  ) {
    this.functions = units.filter(isCallable);
    this.idByName = uniqueNames(this.functions);
    this.nameLinks = linkByName(units, textByFile);
  }

  get callers(): readonly WalkthroughUnit[] {
    return this.functions;
  }

  /** Unique names alone, for when asking the server failed. */
  byNameFrom(caller: WalkthroughUnit): CallLink[] {
    return this.nameLinks.filter((link) => link.from === caller.id);
  }

  async linksFrom(caller: WalkthroughUnit): Promise<Found> {
    const doc = await this.documentOf(caller.filePath);
    if (!doc) return { links: this.byNameFrom(caller), complete: false };
    const code = codeText(caller.filePath, doc.getText()).split(/\r?\n/);
    const editorLine = (line: number) => this.session.drift.nearestEditorLineIndex(caller.filePath, line);
    // The row's own lines: a blank line joined to it can stretch `range` over unchanged code.
    const ranges = spansOf(caller).map((span) => ({
      startLine: editorLine(span.startLine),
      endLine: editorLine(span.endLine),
    }));
    const found: Found = { links: [], complete: true };
    const name = positionOfName(code, ranges, nameOf(caller));
    if (name) {
      const outgoing = await this.outgoingCalls(doc.uri, name);
      if (outgoing === UNAVAILABLE) found.complete = false;
      else if (outgoing !== undefined) {
        for (const call of outgoing) await this.follow(caller, targetOf(call.to), bareName(call.to.name), found);
        return found;
      }
    }

    for (const site of callSites(code, ranges, name)) {
      const targets = await this.locations(doc.uri, 'vscode.executeDefinitionProvider', site.position, found);
      if (targets[0]) await this.follow(caller, targets[0], site.name, found);
      else {
        found.complete = false;
        this.addByName(caller, site.name, found);
      }
    }
    return found;
  }

  private once<T>(command: string, uri: vscode.Uri, position: vscode.Position, ask: () => Promise<T>): Promise<T> {
    const key = `${command}\0${uri.fsPath}\0${position.line}:${position.character}`;
    let answer = this.answers.get(key) as Promise<T> | undefined;
    if (!answer) this.answers.set(key, (answer = ask()));
    return answer;
  }

  /**
   * The calls made by the function at `position`; `undefined` when this server has no call hierarchy
   * there. Asked once per place, and always right after preparing: VS Code keeps only the last 10
   * hierarchies and answers nothing for older items.
   */
  private outgoingCalls(
    uri: vscode.Uri,
    position: vscode.Position
  ): Promise<vscode.CallHierarchyOutgoingCall[] | typeof UNAVAILABLE | undefined> {
    return this.once('vscode.prepareCallHierarchy', uri, position, async () => {
      const items = await this.lookup.ask<vscode.CallHierarchyItem[]>(uri, 'vscode.prepareCallHierarchy', uri, position);
      if (items === UNAVAILABLE) return UNAVAILABLE;
      if (!items?.[0]) return undefined;
      const calls = await this.lookup.ask<vscode.CallHierarchyOutgoingCall[]>(
        items[0].uri,
        'vscode.provideOutgoingCalls',
        items[0]
      );
      if (calls === UNAVAILABLE || !calls) return calls;
      const at = (call: vscode.CallHierarchyOutgoingCall) => call.fromRanges[0]?.start;
      return [...calls].sort(
        (a, b) => (at(a)?.line ?? 0) - (at(b)?.line ?? 0) || (at(a)?.character ?? 0) - (at(b)?.character ?? 0)
      );
    });
  }

  private async locations(uri: vscode.Uri, command: string, position: vscode.Position, found: Found): Promise<Target[]> {
    const answer = await this.once(command, uri, position, () =>
      this.lookup.ask<Array<vscode.Location | vscode.LocationLink>>(uri, command, uri, position)
    );
    if (answer === UNAVAILABLE) found.complete = false;
    if (answer === UNAVAILABLE || !answer) return [];
    return (Array.isArray(answer) ? answer : [answer]).map((location) =>
      'targetUri' in location
        ? { uri: location.targetUri, position: (location.targetSelectionRange ?? location.targetRange).start }
        : { uri: location.uri, position: location.range.start }
    );
  }

  private addByName(caller: WalkthroughUnit, name: string, found: Found): void {
    const to = this.idByName.get(name);
    if (to === undefined || to === caller.id) return;
    found.links.push({ from: caller.id, to, byName: true });
    found.complete = false;
  }

  /** Turns one resolved call into links: to a changed function, its implementations, or one hop on. */
  private async follow(caller: WalkthroughUnit, target: Target, calledName: string, found: Found): Promise<void> {
    const changed = await this.changedFunctionAt(target);
    if (changed) {
      found.links.push({ from: caller.id, to: changed.id });
      return;
    }
    // Library code is not followed.
    const filePath = this.repoFileOf(target.uri);
    if (filePath === undefined) return;
    const doc = await this.documentOf(filePath);
    if (!doc) {
      found.complete = false;
      return;
    }
    const answer = await this.lookup.symbolTree(doc);
    if (typeof answer === 'string') found.complete = false;
    const tree = typeof answer === 'string' ? [] : answer;

    const line = target.position.line + 1;
    if (isInterfaceMember(tree, line) || hasNoBody(tree, doc, line)) {
      const implementations = await this.locations(
        target.uri,
        'vscode.executeImplementationProvider',
        target.position,
        found
      );
      if (implementations.length === 0) {
        found.complete = false;
        return this.addByName(caller, calledName, found);
      }
      for (const implementation of implementations) {
        const unit = await this.changedFunctionAt(implementation);
        if (unit) found.links.push({ from: caller.id, to: unit.id, viaInterface: true });
      }
      return;
    }
    if (target.item) return this.hopByCallHierarchy(caller, target.item, found);
    await this.hopByDefinitions(caller, target, doc, tree, found);
  }

  private async addThrough(caller: WalkthroughUnit, next: Target, via: string, found: Found): Promise<void> {
    const unit = await this.changedFunctionAt(next);
    if (unit) found.links.push({ from: caller.id, to: unit.id, via });
  }

  /** One unchanged function between the caller and a changed one. */
  private async hopByCallHierarchy(
    caller: WalkthroughUnit,
    item: vscode.CallHierarchyItem,
    found: Found
  ): Promise<void> {
    const calls = await this.outgoingCalls(item.uri, item.selectionRange.start);
    if (calls === UNAVAILABLE || !calls) found.complete = false;
    else for (const call of calls) await this.addThrough(caller, targetOf(call.to), `${bareName(item.name)}()`, found);
  }

  private async hopByDefinitions(
    caller: WalkthroughUnit,
    target: Target,
    doc: vscode.TextDocument,
    tree: readonly ServerSymbol[],
    found: Found
  ): Promise<void> {
    const lines = doc.getText().split(/\r?\n/);
    const rows = tree.length > 0 ? symbolRowsOf(tree, lines, doc.uri.fsPath) : patternSymbols(doc.uri.fsPath, doc.getText());
    const line = target.position.line + 1;
    const between = rows.find(
      (row) => (row.kind === 'function' || row.kind === 'method') && line >= row.startLine && line <= row.endLine
    );
    if (!between) return;
    const code = codeText(doc.uri.fsPath, doc.getText()).split(/\r?\n/);
    const ranges = [{ startLine: between.startLine - 1, endLine: between.endLine - 1 }];
    for (const site of callSites(code, ranges, positionOfName(code, ranges, nameOf(between)))) {
      const [next] = await this.locations(target.uri, 'vscode.executeDefinitionProvider', site.position, found);
      if (next) await this.addThrough(caller, next, between.shortLabel, found);
      else found.complete = false;
    }
  }

  private repoFileOf(uri: vscode.Uri): string | undefined {
    const filePath = this.session.fileKeyOf(uri);
    return filePath === undefined || /(?:^|\/)(?:node_modules|vendor)\//.test(filePath) ? undefined : filePath;
  }

  private async changedFunctionAt(target: Target): Promise<WalkthroughUnit | undefined> {
    const filePath = this.repoFileOf(target.uri);
    const inFile = this.functions.filter((unit) => unit.filePath === filePath);
    if (filePath === undefined || inFile.length === 0 || !(await this.documentOf(filePath))) return undefined;
    const line = target.position.line + 1;
    const prLine = this.session.drift.prRangeOf(filePath, { startLine: line, endLine: line })?.startLine;
    return prLine === undefined ? undefined : inFile.find((unit) => coversLine(unit, prLine));
  }

  // Opened once per load, with its lines mapped to PR head numbers.
  private documentOf(filePath: string): Promise<vscode.TextDocument | undefined> {
    let doc = this.synced.get(filePath);
    if (!doc) {
      doc = this.session
        .openFile(filePath)
        .then(async (opened) => {
          await this.session.drift.sync(opened).catch(() => undefined);
          return opened;
        })
        .catch(() => undefined);
      this.synced.set(filePath, doc);
    }
    return doc;
  }
}

const targetOf = (item: vscode.CallHierarchyItem): Target => ({
  uri: item.uri,
  position: item.selectionRange.start,
  item,
});

interface Lines {
  startLine: number;
  endLine: number;
}

function positionOfName(code: readonly string[], ranges: readonly Lines[], name: string): vscode.Position | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`);
  for (const range of ranges) {
    for (let line = range.startLine; line <= range.endLine; line++) {
      const match = (code[line] ?? '').match(pattern);
      if (match) return new vscode.Position(line, match.index!);
    }
  }
  return undefined;
}

/** Each distinct thing called, such as `a.get(` and `b.get(`, at its first use; not the declaration itself. */
function callSites(code: readonly string[], ranges: readonly Lines[], declaration?: vscode.Position): CallSite[] {
  const sites = new Map<string, CallSite>();
  for (const range of ranges) {
    for (let line = range.startLine; line <= range.endLine; line++) {
      for (const match of (code[line] ?? '').matchAll(/([\w$.:>-]*?)(?<![\w$])([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\(/g)) {
        const [, receiver, name] = match as unknown as [string, string, string];
        const column = match.index! + receiver.length;
        if (NOT_CALLS.has(name) || (line === declaration?.line && column === declaration.character)) continue;
        const key = `${receiver}${name}`;
        if (!sites.has(key)) sites.set(key, { name, position: new vscode.Position(line, column) });
      }
    }
  }
  return [...sites.values()];
}

// An abstract method: Dart and others report its class as a plain class, not an interface.
function hasNoBody(tree: readonly ServerSymbol[], doc: vscode.TextDocument, line: number): boolean {
  for (const symbol of tree) {
    if (line < symbol.startLine || line > symbol.endLine) continue;
    if (hasNoBody(symbol.children, doc, line)) return true;
    if (!METHOD_KINDS.has(symbol.kind)) continue;
    const lines = doc.getText().split(/\r?\n/).slice(symbol.startLine - 1, symbol.endLine);
    const code = codeText(doc.uri.fsPath, lines.join('\n'));
    // Python marks a body with a colon, and always has one.
    return !/\.py$/i.test(doc.uri.fsPath) && !/\{|=>/.test(code) && /;\s*$/.test(code);
  }
  return false;
}

function isInterfaceMember(tree: readonly ServerSymbol[], line: number): boolean {
  return tree.some(
    (symbol) =>
      line >= symbol.startLine &&
      line <= symbol.endLine &&
      (symbol.kind === INTERFACE_KIND || isInterfaceMember(symbol.children, line))
  );
}
