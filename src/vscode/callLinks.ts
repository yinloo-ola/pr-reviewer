import * as vscode from 'vscode';
import { isCallable, linkByName, nameOf, uniqueNames, type CallLink } from '../core/callTree';
import { patternSymbols, symbolRowsOf, type ServerSymbol } from '../core/symbolExtractor';
import type { WalkthroughUnit } from '../core/types';
import { coversLine } from '../core/walkthroughGuide';
import { UNAVAILABLE, type CodeLookup } from './codeLookup';
import type { ReviewSession } from './reviewSession';

const INTERFACE_KIND = 10;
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

  async linksFrom(caller: WalkthroughUnit): Promise<Found> {
    const byNameOnly = () => ({ links: this.nameLinks.filter((link) => link.from === caller.id), complete: false });
    const doc = await this.documentOf(caller.filePath);
    if (!doc) return byNameOnly();
    const lines = doc.getText().split(/\r?\n/);
    const range = {
      startLine: this.session.drift.nearestEditorLineIndex(caller.filePath, caller.range.startLine),
      endLine: this.session.drift.nearestEditorLineIndex(caller.filePath, caller.range.endLine),
    };
    const name = positionOfName(lines, range, nameOf(caller));
    if (name) {
      const outgoing = await this.outgoingCalls(doc.uri, name);
      if (outgoing !== UNAVAILABLE && outgoing !== undefined) {
        const found: Found = { links: [], complete: true };
        for (const call of outgoing) await this.follow(caller, targetOf(call.to), bareName(call.to.name), found);
        return found;
      }
    }

    const found: Found = { links: [], complete: true };
    for (const site of callSites(lines, range, nameOf(caller))) {
      const target = await this.definitionOf(doc.uri, site.position);
      if (target) await this.follow(caller, target, site.name, found);
      else this.addByName(caller, site.name, found);
    }
    return found;
  }

  private async outgoingCalls(
    uri: vscode.Uri,
    position: vscode.Position
  ): Promise<vscode.CallHierarchyOutgoingCall[] | typeof UNAVAILABLE | undefined> {
    const items = await this.lookup.ask<vscode.CallHierarchyItem[]>(uri, 'vscode.prepareCallHierarchy', uri, position);
    if (items === UNAVAILABLE || !items?.[0]) return undefined;
    return this.outgoingFrom(items[0]);
  }

  private async outgoingFrom(
    item: vscode.CallHierarchyItem
  ): Promise<vscode.CallHierarchyOutgoingCall[] | typeof UNAVAILABLE | undefined> {
    const calls = await this.lookup.ask<vscode.CallHierarchyOutgoingCall[]>(item.uri, 'vscode.provideOutgoingCalls', item);
    if (calls === UNAVAILABLE || !calls) return calls;
    const order = (call: vscode.CallHierarchyOutgoingCall) =>
      (call.fromRanges[0]?.start.line ?? 0) * 10_000 + (call.fromRanges[0]?.start.character ?? 0);
    return [...calls].sort((a, b) => order(a) - order(b));
  }

  private async definitionOf(uri: vscode.Uri, position: vscode.Position): Promise<Target | undefined> {
    return (await this.locations(uri, 'vscode.executeDefinitionProvider', position))[0];
  }

  private async locations(uri: vscode.Uri, command: string, position: vscode.Position): Promise<Target[]> {
    const answer = await this.lookup.ask<Array<vscode.Location | vscode.LocationLink>>(uri, command, uri, position);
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
    if (!doc) return;
    const answer = await this.lookup.symbolTree(doc);
    const tree = typeof answer === 'string' ? [] : answer;

    if (isInterfaceMember(tree, target.position.line + 1)) {
      const implementations = await this.locations(target.uri, 'vscode.executeImplementationProvider', target.position);
      if (implementations.length === 0) return this.addByName(caller, calledName, found);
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
    const calls = await this.outgoingFrom(item);
    if (calls === UNAVAILABLE) found.complete = false;
    else for (const call of calls ?? []) await this.addThrough(caller, targetOf(call.to), `${bareName(item.name)}()`, found);
  }

  private async hopByDefinitions(
    caller: WalkthroughUnit,
    target: Target,
    doc: vscode.TextDocument,
    tree: readonly ServerSymbol[],
    found: Found
  ): Promise<void> {
    const lines = doc.getText().split(/\r?\n/);
    const rows = tree.length > 0 ? symbolRowsOf(tree, lines) : patternSymbols(doc.uri.fsPath, doc.getText());
    const line = target.position.line + 1;
    const between = rows.find(
      (row) => (row.kind === 'function' || row.kind === 'method') && line >= row.startLine && line <= row.endLine
    );
    if (!between) return;
    const range = { startLine: between.startLine - 1, endLine: between.endLine - 1 };
    for (const site of callSites(lines, range, nameOf(between))) {
      const next = await this.definitionOf(target.uri, site.position);
      if (next) await this.addThrough(caller, next, between.shortLabel, found);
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

const bareName = (name: string) =>
  name.replace(/(?<=[\w$>])\s*\(.*\)(?:\s*:.*)?$/, '').split(/[.)]/).pop()!;

const targetOf = (item: vscode.CallHierarchyItem): Target => ({
  uri: item.uri,
  position: item.selectionRange.start,
  item,
});

// Strings and comments are blanked, not removed, so columns stay where the server expects them.
const codeColumns = (line: string) =>
  line
    .replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, (text) => ' '.repeat(text.length))
    .replace(/\/\/.*$|^\s*(?:#|\/\*|\*).*$/, (text) => ' '.repeat(text.length));

function positionOfName(
  lines: readonly string[],
  range: { startLine: number; endLine: number },
  name: string
): vscode.Position | undefined {
  const pattern = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
  for (let line = range.startLine; line <= range.endLine; line++) {
    const match = codeColumns(lines[line] ?? '').match(pattern);
    if (match) return new vscode.Position(line, match.index!);
  }
  return undefined;
}

/** Each distinct thing called in the range, such as `a.get(` and `b.get(`, at its first use. */
function callSites(
  lines: readonly string[],
  range: { startLine: number; endLine: number },
  ownName: string
): CallSite[] {
  const sites = new Map<string, CallSite>();
  let declarationSeen = false;
  for (let line = range.startLine; line <= range.endLine; line++) {
    const code = codeColumns(lines[line] ?? '');
    for (const match of code.matchAll(/([\w$.:>-]*?)(?<![\w$])([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\(/g)) {
      const [, receiver, name] = match as unknown as [string, string, string];
      if (NOT_CALLS.has(name)) continue;
      if (name === ownName && !declarationSeen) {
        declarationSeen = true;
        continue;
      }
      const key = `${receiver}${name}`;
      const column = match.index! + receiver.length;
      if (!sites.has(key)) sites.set(key, { name, position: new vscode.Position(line, column) });
    }
  }
  return [...sites.values()];
}

function isInterfaceMember(tree: readonly ServerSymbol[], line: number): boolean {
  return tree.some(
    (symbol) =>
      line >= symbol.startLine &&
      line <= symbol.endLine &&
      (symbol.kind === INTERFACE_KIND || isInterfaceMember(symbol.children, line))
  );
}
