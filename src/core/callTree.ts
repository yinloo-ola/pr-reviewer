import { isTestFilePath, tierRank } from './triageRules';
import type { TriageTier, WalkthroughUnit } from './types';

/** A call from one changed function to another. Links are listed in the order the calls are written. */
export interface CallLink {
  from: string;
  to: string;
  /** Found by matching a unique name, not reported by a language server. */
  byName?: boolean;
}

export interface CallRow {
  unit: WalkthroughUnit;
  children: CallRow[];
  /** 'recursive', 'shared by 2', 'by name'. */
  notes: string[];
  /** False for the places a shared or recursive function is only mentioned. */
  home: boolean;
}

export interface CallGroup {
  tier: TriageTier;
  /** Rows of this priority, each once, wherever they sit. */
  count: number;
  rows: CallRow[];
}

const TIERS: readonly TriageTier[] = ['must', 'review', 'skip'];

const startOf = (unit: WalkthroughUnit) => (unit.spans ?? [unit.range])[0]!.startLine;

const inFileOrder = (units: readonly WalkthroughUnit[]) =>
  [...units].sort((a, b) => a.filePath.localeCompare(b.filePath) || startOf(a) - startOf(b));

/** Only functions outside test files call and get called; every other row stands alone. */
const isCallable = (unit: WalkthroughUnit) =>
  (unit.kind === 'function' || unit.kind === 'method') && !isTestFilePath(unit.filePath);

/**
 * Nests functions under their callers. A shared function is listed under every caller, and its own
 * callees only at its "home": its first caller by file and line. A tree sits in the group of its most
 * serious function.
 */
export function buildCallTrees(units: readonly WalkthroughUnit[], links: readonly CallLink[]): CallGroup[] {
  const ordered = inFileOrder(units);
  const functions = ordered.filter(isCallable);
  const position = new Map(functions.map((unit, index) => [unit.id, index]));
  const callees = new Map<string, CallLink[]>();
  const callers = new Map<string, string[]>();
  for (const link of links) {
    if (link.from === link.to || !position.has(link.from) || !position.has(link.to)) continue;
    const out = callees.get(link.from) ?? [];
    if (out.some((known) => known.to === link.to)) continue;
    callees.set(link.from, [...out, link]);
    callers.set(link.to, [...(callers.get(link.to) ?? []), link.from]);
  }

  const home = new Map<string, string>();
  const isAbove = (target: string, from: string) => {
    for (let id: string | undefined = from; id !== undefined; id = home.get(id)) {
      if (id === target) return true;
    }
    return false;
  };
  // Backwards, so that in a loop of calls the first function in file order is the one left on top.
  for (const unit of [...functions].reverse()) {
    const first = (callers.get(unit.id) ?? [])
      .sort((a, b) => position.get(a)! - position.get(b)!)
      .find((caller) => !isAbove(unit.id, caller));
    if (first !== undefined) home.set(unit.id, first);
  }

  const rowOf = (unit: WalkthroughUnit, link: CallLink | undefined, above: Set<string>): CallRow => {
    const recursive = above.has(unit.id);
    const isHome = !recursive && home.get(unit.id) === link?.from;
    const callerCount = callers.get(unit.id)?.length ?? 0;
    const notes = [
      ...(recursive ? ['recursive'] : []),
      ...(!recursive && callerCount > 1 ? [`shared by ${callerCount}`] : []),
      ...(link?.byName ? ['by name'] : []),
    ];
    let children: CallRow[] = [];
    if (isHome) {
      above.add(unit.id);
      children = (callees.get(unit.id) ?? []).map((call) => rowOf(functions[position.get(call.to)!]!, call, above));
      above.delete(unit.id);
    }
    return { unit, children, notes, home: isHome };
  };
  const mostSerious = (row: CallRow): number =>
    Math.min(tierRank(row.unit.tier), ...row.children.filter((child) => child.home).map(mostSerious));

  const trees = functions.filter((unit) => !home.has(unit.id)).map((unit) => rowOf(unit, undefined, new Set()));
  const others = ordered.filter((unit) => !isCallable(unit));
  const tests = others.filter((unit) => unit.kind === 'test' || isTestFilePath(unit.filePath));
  const alone = [...tests, ...others.filter((unit) => !tests.includes(unit))];

  return TIERS.map((tier) => ({
    tier,
    count: units.filter((unit) => unit.tier === tier).length,
    rows: [
      ...trees.filter((tree) => mostSerious(tree) === tierRank(tier)),
      ...alone
        .filter((unit) => unit.tier === tier)
        .map((unit): CallRow => ({ unit, children: [], notes: [], home: true })),
    ],
  })).filter((group) => group.count > 0);
}

const nameOf = (unit: WalkthroughUnit) => unit.shortLabel.replace(/\(\)$/, '').split(/[.)]/).pop()!;

// Calls mentioned in comments and strings are not calls.
function codeOnly(filePath: string, body: string): string {
  const comments = /\.py$/i.test(filePath) ? /#.*$/gm : /\/\*[\s\S]*?\*\/|\/\/.*$/gm;
  return body.replace(/(['"`])(?:\\.|(?!\1)[^\\\n])*\1/g, '""').replace(comments, '');
}

/** Links a call to a changed function when only one changed function has the called name. */
export function linkByName(
  units: readonly WalkthroughUnit[],
  textByFile: ReadonlyMap<string, string>
): CallLink[] {
  const functions = units.filter(isCallable);
  const idByName = new Map<string, string | undefined>();
  for (const unit of functions) {
    const name = nameOf(unit);
    idByName.set(name, idByName.has(name) ? undefined : unit.id);
  }

  const links: CallLink[] = [];
  const linesByFile = new Map<string, string[]>();
  for (const caller of functions) {
    let lines = linesByFile.get(caller.filePath);
    if (!lines) {
      lines = textByFile.get(caller.filePath)?.split(/\r?\n/) ?? [];
      linesByFile.set(caller.filePath, lines);
    }
    const body = lines.slice(caller.range.startLine - 1, caller.range.endLine).join('\n');
    const called = new Set<string>();
    for (const [, name] of codeOnly(caller.filePath, body).matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
      const id = idByName.get(name!);
      if (id !== undefined && id !== caller.id) called.add(id);
    }
    for (const to of called) links.push({ from: caller.id, to, byName: true });
  }
  return links;
}
