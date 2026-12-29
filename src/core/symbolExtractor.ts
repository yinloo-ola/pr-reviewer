import { intersectSortedRanges } from './rangeMath';
import { isTestFilePath } from './triageRules';
import type { LineRange } from './types';

export interface ExtractedSymbol {
  name: string;
  shortLabel: string;
  startLine: number;
  endLine: number;
  kind: 'function' | 'method' | 'type' | 'test';
  exported: boolean;
}

export interface MappedSymbolUnit {
  symbol: string;
  shortLabel: string;
  range: LineRange;
  changedRanges: LineRange[];
  kind: ExtractedSymbol['kind'] | 'imports' | 'top-level';
  exported: boolean;
}

const CONTROL_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'else',
  'return',
  'throw',
  'new',
  'await',
  'typeof',
  'delete',
  'void',
  'case',
  'try',
  'finally',
  'do',
]);

function countBracesOutsideStrings(line: string): { open: number; close: number } {
  let open = 0;
  let close = 0;
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    const next = line[i + 1];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') open++;
    else if (ch === '}') close++;
  }
  return { open, close };
}

function findBraceBlockEnd(lines: readonly string[], startIndex: number): number {
  let depth = 0;
  let sawOpen = false;
  const maxScan = Math.min(lines.length, startIndex + 500);
  for (let i = startIndex; i < maxScan; i++) {
    const { open, close } = countBracesOutsideStrings(lines[i]!);
    if (open > 0) sawOpen = true;
    depth += open - close;
    if (sawOpen && depth <= 0) return i + 1;
    // One-line declaration without braces (e.g. type alias).
    if (!sawOpen && lines[i]!.trimEnd().endsWith(';')) return i + 1;
  }
  return Math.min(lines.length, startIndex + 1);
}

function extractPythonSymbols(lines: readonly string[]): ExtractedSymbol[] {
  const symbols: ExtractedSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = line.match(/^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)\b/);
    if (!match) continue;
    const indent = match[1]!.length;
    const kw = match[2]!;
    const name = match[3]!;
    let endIndex = i;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      const trimmed = next.trim();
      if (trimmed === '' || trimmed.startsWith('#')) continue;
      const nextIndent = next.length - next.trimStart().length;
      if (nextIndent <= indent) break;
      endIndex = j;
    }
    symbols.push({
      name: kw === 'def' ? `${name}()` : name,
      shortLabel: kw === 'def' ? `${name}()` : name,
      startLine: i + 1,
      endLine: endIndex + 1,
      kind: kw === 'def' ? (indent > 0 ? 'method' : 'function') : 'type',
      exported: !name.startsWith('_'),
    });
  }
  return symbols;
}

function matchBraceLanguageHeader(
  line: string,
  enclosingClass: string | undefined
): Omit<ExtractedSymbol, 'startLine' | 'endLine'> | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
    return undefined;
  }
  const exported = /^export\b/.test(trimmed);

  // Test blocks: test('...', ...) / it('...', ...)
  const testMatch = trimmed.match(/^(?:test|it)\s*\(\s*['"`]([^'"`]{1,64})['"`]/);
  if (testMatch) {
    const label = testMatch[1]!.trim();
    return { name: `test: ${label}`, shortLabel: label, kind: 'test', exported: false };
  }

  // TS/JS function declarations
  const fnMatch = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*[<(]/);
  if (fnMatch) {
    const id = fnMatch[1]!;
    return { name: `${id}()`, shortLabel: `${id}()`, kind: 'function', exported };
  }

  // TS/JS arrow function assigned to const/let
  const arrowMatch = trimmed.match(/^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/);
  if (arrowMatch) {
    const id = arrowMatch[1]!;
    return { name: `${id}()`, shortLabel: `${id}()`, kind: 'function', exported };
  }

  // Go func / Rust fn
  const goFnMatch = trimmed.match(/^func\s+(?:\([^)]+\)\s+)?([A-Za-z_]\w*)\s*[([<]/);
  if (goFnMatch) {
    const id = goFnMatch[1]!;
    return { name: `${id}()`, shortLabel: `${id}()`, kind: 'function', exported: /^[A-Z]/.test(id) };
  }
  const rustFnMatch = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)\s*[<(]/);
  if (rustFnMatch) {
    const id = rustFnMatch[1]!;
    return { name: `${id}()`, shortLabel: `${id}()`, kind: 'function', exported: /^pub\b/.test(trimmed) };
  }

  // TypeScript interface / type declarations
  const typeMatch = trimmed.match(/^(?:export\s+)?(interface|type)\s+([A-Za-z_$][\w$]*)\b/);
  if (typeMatch) {
    const id = typeMatch[2]!;
    return { name: `${typeMatch[1]} ${id}`, shortLabel: id, kind: 'type', exported };
  }

  // Class methods (indented inside a class)
  if (enclosingClass) {
    const methodMatch = trimmed.match(
      /^(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::[^{;]+)?\{/
    );
    if (methodMatch) {
      const id = methodMatch[1]!;
      if (!CONTROL_KEYWORDS.has(id)) {
        return {
          name: `${enclosingClass}.${id}()`,
          shortLabel: `${id}()`,
          kind: 'method',
          exported: !/^private\b/.test(trimmed),
        };
      }
    }
  }
  return undefined;
}

export function extractSymbols(filePath: string, text: string): ExtractedSymbol[] {
  const lines = text.split(/\r?\n/);
  if (/\.py$/i.test(filePath)) return extractPythonSymbols(lines);

  const symbols: ExtractedSymbol[] = [];
  let braceDepth = 0;
  let activeClass: { name: string; depth: number } | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    const classMatch = trimmed.match(/^(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/);
    if (classMatch && !activeClass) {
      activeClass = { name: classMatch[1]!, depth: braceDepth };
    }

    const enclosingClass = activeClass && braceDepth === activeClass.depth + 1 ? activeClass.name : undefined;
    const header = matchBraceLanguageHeader(line, enclosingClass);
    if (header) {
      const endLine = findBraceBlockEnd(lines, i);
      symbols.push({ ...header, startLine: i + 1, endLine });
    }

    const { open, close } = countBracesOutsideStrings(line);
    braceDepth = Math.max(0, braceDepth + open - close);
    if (activeClass && braceDepth <= activeClass.depth) {
      activeClass = undefined;
    }
  }
  return symbols;
}

/** A symbol as a language server reports it. `kind` is a `vscode.SymbolKind` value. */
export interface ServerSymbol {
  name: string;
  kind: number;
  container?: string;
  startLine: number;
  endLine: number;
  children: ServerSymbol[];
}

const FUNCTION_KINDS = new Set([5 /* method */, 8 /* constructor */, 11 /* function */, 24 /* operator */]);
const VALUE_KINDS = new Set([6 /* property */, 7 /* field */, 12 /* variable */, 13 /* constant */]);
const INTERFACE_KIND = 10;
const FUNCTION_VALUE = /(?:=|:)\s*(?:async\s+)?(?:function\b|func\b|(?:<[^>]*>\s*)?\([^()]*\)\s*(?::[^=]+?)?=>|[\w$]+\s*=>)/;

/**
 * One row per outermost function or method, including function-valued constants; what is written
 * inside belongs to it. Classes, namespaces, structs and `describe` blocks are only containers.
 */
export function functionRowsOf(tree: readonly ServerSymbol[], lines: readonly string[]): ExtractedSymbol[] {
  const found: Array<{ symbol: ServerSymbol; container: string | undefined }> = [];
  const isFunction = (symbol: ServerSymbol) =>
    FUNCTION_KINDS.has(symbol.kind) ||
    (VALUE_KINDS.has(symbol.kind) &&
      (FUNCTION_VALUE.test(lines.slice(symbol.startLine - 1, Math.min(symbol.endLine, symbol.startLine + 4)).join(' ')) ||
        symbol.children.some((child) => child.name.endsWith(' callback'))));
  const walk = (symbols: readonly ServerSymbol[], container: string | undefined) => {
    for (const symbol of symbols) {
      if (symbol.kind === INTERFACE_KIND) continue;
      const isDescribe = /^describe\b.* callback$/.test(symbol.name);
      if (!isDescribe && isFunction(symbol)) found.push({ symbol, container: symbol.container ?? container });
      else walk(symbol.children, symbol.name);
    }
  };
  walk(tree, undefined);

  // Servers disagree on names (`(A).Get`, `get()`, `get(String) : void`): keep receivers, drop parameters.
  const rows = found.map(({ symbol, container }) => {
    const bare = symbol.name.replace(/(?<=[\w$>])\s*\(.*\)(?:\s*:.*)?$/, '');
    const short = symbol.name.endsWith(' callback') ? symbol.name : `${bare}()`;
    return {
      raw: symbol.name,
      name: container ? `${container}.${short}` : short,
      shortLabel: short,
      startLine: symbol.startLine,
      endLine: symbol.endLine,
      kind: container ? ('method' as const) : ('function' as const),
      exported: false,
    };
  });
  const countOf = (label: string) => rows.filter((row) => row.shortLabel === label).length;
  const repeated = new Set(rows.map((row) => row.shortLabel).filter((label) => countOf(label) > 1));
  return outermostSymbols(
    rows.map(({ raw, ...row }) => {
      if (!repeated.has(row.shortLabel)) return row;
      const sameQualified = rows.filter((other) => other.name === row.name).length > 1;
      return { ...row, shortLabel: sameQualified ? raw : row.name };
    })
  );
}

function strictlyContains(outer: ExtractedSymbol, inner: ExtractedSymbol): boolean {
  if (outer.startLine > inner.startLine || outer.endLine < inner.endLine) return false;
  return outer.startLine < inner.startLine || outer.endLine > inner.endLine;
}

/** Drops symbols written inside a function. A function holding test blocks is a container instead. */
export function outermostSymbols(symbols: readonly ExtractedSymbol[]): ExtractedSymbol[] {
  const tests = symbols.filter((symbol) => symbol.kind === 'test');
  const kept = symbols.filter(
    (symbol) => symbol.kind === 'test' || !tests.some((test) => strictlyContains(symbol, test))
  );
  return kept.filter((symbol) => !kept.some((other) => other.kind !== 'type' && strictlyContains(other, symbol)));
}

/** Language servers do not list `test(…)` blocks consistently, so test files keep the pattern ones. */
export function withTestBlocks(
  filePath: string,
  text: string,
  serverRows: readonly ExtractedSymbol[]
): ExtractedSymbol[] {
  if (!isTestFilePath(filePath)) return [...serverRows];
  const tests = outermostSymbols(extractSymbols(filePath, text)).filter((symbol) => symbol.kind === 'test');
  const outsideTests = serverRows.filter(
    (row) => !tests.some((test) => row.startLine <= test.endLine && row.endLine >= test.startLine)
  );
  return [...outsideTests, ...tests];
}

function isImportsSlice(lines: readonly string[], range: LineRange): boolean {
  let sawImport = false;
  for (let lineNo = range.startLine; lineNo <= range.endLine; lineNo++) {
    const trimmed = (lines[lineNo - 1] ?? '').trim();
    if (!trimmed) continue;
    if (/^(?:import\b|export\s+(?:type\s+)?(?:\*|\{)|from\s+['"]|}\s*from\s+['"])/.test(trimmed)) {
      sawImport = true;
      continue;
    }
    return false;
  }
  return sawImport;
}

function formatLineSpan(range: LineRange): string {
  return range.startLine === range.endLine ? `L${range.startLine}` : `L${range.startLine}–${range.endLine}`;
}

export function mapChangedRangesToSymbols(
  filePath: string,
  text: string,
  changedRanges: readonly LineRange[],
  symbols: readonly ExtractedSymbol[] = outermostSymbols(extractSymbols(filePath, text))
): MappedSymbolUnit[] {
  if (changedRanges.length === 0) return [];
  const textLines = text.split(/\r?\n/);
  const units: MappedSymbolUnit[] = [];
  const coveredRanges: LineRange[] = [];

  for (const sym of symbols) {
    const symRange: LineRange = { startLine: sym.startLine, endLine: sym.endLine };
    const overlap = intersectSortedRanges(changedRanges, [symRange]);
    if (overlap.length === 0) continue;
    units.push({
      symbol: sym.name,
      shortLabel: sym.shortLabel,
      range: symRange,
      changedRanges: overlap,
      kind: sym.kind,
      exported: sym.exported,
    });
    coveredRanges.push(symRange);
  }

  for (const range of changedRanges) {
    const alreadyCovered = coveredRanges.some(
      (cov) => range.startLine >= cov.startLine && range.endLine <= cov.endLine
    );
    if (alreadyCovered) continue;
    const isImports = isImportsSlice(textLines, range);
    const span = formatLineSpan(range);
    units.push({
      symbol: isImports ? `Imports (${span})` : `Top-level (${span})`,
      shortLabel: isImports ? `Imports (${span})` : `Top-level (${span})`,
      range,
      changedRanges: [range],
      kind: isImports ? 'imports' : 'top-level',
      exported: false,
    });
  }

  return units.sort((a, b) => a.range.startLine - b.range.startLine || a.range.endLine - b.range.endLine);
}

export interface IntraPrCallInfo {
  calls: string[];
  calledBy: string[];
  isCallRoot: boolean;
  isSharedTarget: boolean;
}

function identifierOf(shortLabel: string): string | undefined {
  const cleaned = shortLabel.replace(/\(\)$/, '').trim();
  return /^[A-Za-z_$][\w$]{2,}$/.test(cleaned) ? cleaned : undefined;
}

export function analyzeIntraPrCalls(
  units: ReadonlyArray<{ id: string; filePath: string; shortLabel: string; range: LineRange; kind?: string }>,
  textByFile: ReadonlyMap<string, string>
): Map<string, IntraPrCallInfo> {
  const result = new Map<string, IntraPrCallInfo>();
  const prodUnits = units.filter((unit) => !isTestFilePath(unit.filePath) && unit.kind !== 'imports');
  const idByName = new Map<string, string[]>();
  for (const unit of prodUnits) {
    const ident = identifierOf(unit.shortLabel);
    if (!ident) continue;
    const list = idByName.get(ident) ?? [];
    list.push(unit.id);
    idByName.set(ident, list);
  }

  const callsById = new Map<string, Set<string>>();
  const calledById = new Map<string, Set<string>>();
  for (const unit of units) {
    callsById.set(unit.id, new Set());
    calledById.set(unit.id, new Set());
  }

  for (const caller of prodUnits) {
    const fileText = textByFile.get(caller.filePath);
    if (!fileText) continue;
    const body = fileText
      .split(/\r?\n/)
      .slice(Math.max(0, caller.range.startLine - 1), caller.range.endLine)
      .join('\n');
    for (const [calleeName, calleeIds] of idByName) {
      if (!new RegExp(`\\b${calleeName}\\s*\\(`).test(body)) continue;
      for (const calleeId of calleeIds) {
        if (calleeId === caller.id) continue;
        callsById.get(caller.id)!.add(calleeId);
        calledById.get(calleeId)!.add(caller.id);
      }
    }
  }

  let bestRootId: string | undefined;
  let bestRootOut = 1;
  let bestTargetId: string | undefined;
  let bestTargetIn = 2;

  for (const unit of prodUnits) {
    const outCount = callsById.get(unit.id)?.size ?? 0;
    const inCount = calledById.get(unit.id)?.size ?? 0;
    if (inCount === 0 && outCount > bestRootOut) {
      bestRootOut = outCount;
      bestRootId = unit.id;
    }
    if (inCount > bestTargetIn) {
      bestTargetIn = inCount;
      bestTargetId = unit.id;
    }
  }

  for (const unit of units) {
    result.set(unit.id, {
      calls: [...(callsById.get(unit.id) ?? [])],
      calledBy: [...(calledById.get(unit.id) ?? [])],
      isCallRoot: unit.id === bestRootId,
      isSharedTarget: unit.id === bestTargetId,
    });
  }
  return result;
}
