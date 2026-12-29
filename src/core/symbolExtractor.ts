import { intersectSortedRanges, mergeRanges, rangesOfLines, subtractSortedRanges } from './rangeMath';
import { isTestFilePath } from './triageRules';
import type { LineRange } from './types';

export interface ExtractedSymbol {
  name: string;
  shortLabel: string;
  startLine: number;
  endLine: number;
  kind: 'function' | 'method' | 'type' | 'test' | 'declaration';
  exported: boolean;
}

export interface MappedSymbolUnit {
  symbol: string;
  shortLabel: string;
  range: LineRange;
  /** The lines the row covers; no line belongs to two rows. */
  spans: LineRange[];
  changedRanges: LineRange[];
  kind: ExtractedSymbol['kind'] | 'imports' | 'other';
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
const CONTAINER_ONLY_KINDS = new Set([0 /* file */, 1 /* module */, 2 /* namespace */, 3 /* package */]);
const FUNCTION_VALUE = /(?:=|:)\s*(?:async\s+)?(?:function\b|func\b|(?:<[^>]*>\s*)?\([^()]*\)\s*(?::[^=]+?)?=>|[\w$]+\s*=>)/;

/**
 * One row per outermost function or method, including function-valued constants; what is written
 * inside belongs to it. Classes, namespaces, structs and `describe` blocks are only containers.
 * The outermost types, constants and variables come along as `declaration`s, for lines outside functions.
 */
export function symbolRowsOf(tree: readonly ServerSymbol[], lines: readonly string[]): ExtractedSymbol[] {
  const found: Array<{ symbol: ServerSymbol; container: string | undefined }> = [];
  const declarations: ExtractedSymbol[] = [];
  const isFunction = (symbol: ServerSymbol) =>
    FUNCTION_KINDS.has(symbol.kind) ||
    (VALUE_KINDS.has(symbol.kind) &&
      (FUNCTION_VALUE.test(lines.slice(symbol.startLine - 1, Math.min(symbol.endLine, symbol.startLine + 4)).join(' ')) ||
        symbol.children.some((child) => child.name.endsWith(' callback'))));
  const walk = (symbols: readonly ServerSymbol[], container: string | undefined, declared: boolean) => {
    for (const symbol of symbols) {
      const isDescribe = /^describe\b.* callback$/.test(symbol.name);
      if (!isDescribe && isFunction(symbol)) {
        found.push({ symbol, container: symbol.container ?? container });
        continue;
      }
      const declares = !isDescribe && !CONTAINER_ONLY_KINDS.has(symbol.kind);
      if (declares && !declared) {
        const { name, startLine, endLine } = symbol;
        declarations.push({ name, shortLabel: name, startLine, endLine, kind: 'declaration', exported: false });
      }
      // Interface members have no body, so they are part of the interface.
      if (symbol.kind !== INTERFACE_KIND) walk(symbol.children, symbol.name, declared || declares);
    }
  };
  walk(tree, undefined, false);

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
  const functions = rows.map(({ raw, ...row }) => {
    if (!repeated.has(row.shortLabel)) return row;
    const sameQualified = rows.filter((other) => other.name === row.name).length > 1;
    return { ...row, shortLabel: sameQualified ? raw : row.name };
  });
  return outermostSymbols([...functions, ...declarations]);
}

const isDeclaration = (symbol: ExtractedSymbol) => symbol.kind === 'type' || symbol.kind === 'declaration';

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
  return kept.filter((symbol) => !kept.some((other) => !isDeclaration(other) && strictlyContains(other, symbol)));
}

/** Language servers do not list `test(…)` blocks consistently, so test files keep the pattern ones. */
export function withTestBlocks(
  filePath: string,
  text: string,
  serverRows: readonly ExtractedSymbol[]
): ExtractedSymbol[] {
  if (!isTestFilePath(filePath)) return [...serverRows];
  const tests = patternSymbols(filePath, text).filter((symbol) => symbol.kind === 'test');
  const outsideTests = serverRows.filter(
    (row) => !tests.some((test) => row.startLine <= test.endLine && row.endLine >= test.startLine)
  );
  return [...outsideTests, ...tests];
}

const DECLARATION_LINE =
  /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:(?:public|private|protected|final|abstract|sealed|static)\s+)*(?:const\s+enum|const|let|var|type|interface|class|enum|struct|trait|static|record|mixin|typedef)\s+([A-Za-z_$][\w$]*)/;
const DECLARATION_GROUP = /^(const|var|type)\s*\($/;
const PYTHON_ASSIGNMENT = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/;

// Unindented declarations: each runs over the indented and closing-bracket lines that follow it.
function patternDeclarations(filePath: string, lines: readonly string[]): ExtractedSymbol[] {
  const python = /\.py$/i.test(filePath);
  const found: ExtractedSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const group = line.match(DECLARATION_GROUP)?.[1];
    const name = python
      ? line.match(PYTHON_ASSIGNMENT)?.[1]
      : (line.match(DECLARATION_LINE)?.[1] ?? (group ? `${group} (…)` : undefined));
    if (!name) continue;
    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j]!.trim() === '') continue;
      if (!/^[\s{)\]}]/.test(lines[j]!)) break;
      end = j;
    }
    found.push({ name, shortLabel: name, startLine: i + 1, endLine: end + 1, kind: 'declaration', exported: false });
  }
  return found;
}

/** What the built-in patterns find, for files no language server answers. */
export function patternSymbols(filePath: string, text: string): ExtractedSymbol[] {
  const symbols = extractSymbols(filePath, text);
  const startLines = new Set(symbols.map((symbol) => symbol.startLine));
  const declarations = patternDeclarations(filePath, text.split(/\r?\n/)).filter(
    (declaration) => !startLines.has(declaration.startLine)
  );
  return outermostSymbols([...symbols, ...declarations]);
}

const IMPORT_START =
  /^(?:import\b|from\s+[\w.]+\s+import\b|(?:pub\s+)?use\s|export\s+(?:type\s+)?[*{]|require(?:_once)?\b|include(?:_once)?\b|(?:const|let|var)\s+[\w{}\s,:$]+=\s*require\(|part\s|library\s)/;

/** Lines of unindented import statements, bracketed blocks included. */
function importLineNumbers(lines: readonly string[]): Set<number> {
  const numbers = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (!IMPORT_START.test(lines[i]!)) continue;
    let depth = 0;
    let end = i;
    for (; end < lines.length - 1; end++) {
      const code = lines[end]!.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '').replace(/\/\/.*$/, '');
      depth += (code.match(/[({]/g)?.length ?? 0) - (code.match(/[)}]/g)?.length ?? 0);
      if (depth <= 0) break;
    }
    // `export {` and `export *` are imports only when they name a source.
    if (!lines[i]!.startsWith('export') || /\bfrom\b/.test(lines.slice(i, end + 1).join(' '))) {
      for (let line = i; line <= end; line++) numbers.add(line + 1);
    }
    i = end;
  }
  return numbers;
}

const COMMENT_OR_ANNOTATION = /^\s*(?:\/\/|\/\*|\*|#|@)/;

// A changed doc comment or decorator belongs to what it documents.
function documentedStart(lines: readonly string[], startLine: number, changed: readonly LineRange[]): number {
  let first = startLine;
  while (first > 1 && COMMENT_OR_ANNOTATION.test(lines[first - 2]!)) first--;
  return changed.some((range) => range.startLine < startLine && range.endLine >= first) ? first : startLine;
}

const hullOf = (spans: readonly LineRange[]): LineRange => ({
  startLine: spans[0]!.startLine,
  endLine: spans.at(-1)!.endLine,
});

/**
 * Puts every changed line in exactly one row: functions and tests first, then one row for imports,
 * then declarations by name, then whatever is left. Blank leftovers join a neighbouring row.
 */
export function mapChangedRangesToSymbols(
  filePath: string,
  text: string,
  changedRanges: readonly LineRange[],
  symbols: readonly ExtractedSymbol[] = patternSymbols(filePath, text)
): MappedSymbolUnit[] {
  if (changedRanges.length === 0) return [];
  const lines = text.split(/\r?\n/);
  const rows: MappedSymbolUnit[] = [];
  let unclaimed = mergeRanges(changedRanges);
  const claim = (spans: readonly LineRange[]) => {
    const own = intersectSortedRanges(unclaimed, spans);
    unclaimed = subtractSortedRanges(unclaimed, own);
    return own;
  };
  const addRow = (label: string, kind: MappedSymbolUnit['kind'], spans: LineRange[], own: LineRange[]) =>
    rows.push({
      symbol: label,
      shortLabel: label,
      range: hullOf(spans),
      spans,
      changedRanges: own,
      kind,
      exported: false,
    });
  const byStart = [...symbols].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const spanOf = (symbol: ExtractedSymbol) => ({
    startLine: documentedStart(lines, symbol.startLine, unclaimed),
    endLine: symbol.endLine,
  });

  const functionSpans: LineRange[] = [];
  for (const symbol of byStart.filter((candidate) => !isDeclaration(candidate))) {
    const span = spanOf(symbol);
    functionSpans.push(span);
    const own = claim([span]);
    if (own.length === 0) continue;
    addRow(symbol.name, symbol.kind, [span], own);
    Object.assign(rows.at(-1)!, { shortLabel: symbol.shortLabel, exported: symbol.exported });
  }

  const imports = claim(rangesOfLines(importLineNumbers(lines)));
  if (imports.length > 0) addRow('Imports', 'imports', imports, imports);

  const covered = mergeRanges(functionSpans);
  for (const symbol of byStart.filter(isDeclaration)) {
    const spans = subtractSortedRanges([spanOf(symbol)], covered);
    const own = claim(spans);
    if (own.length === 0) continue;
    addRow(symbol.name, symbol.kind, spans, own);
    rows.at(-1)!.shortLabel = symbol.shortLabel;
  }

  const blank = new Set<number>();
  const other = new Set<number>();
  for (const range of unclaimed) {
    for (let line = range.startLine; line <= range.endLine; line++) {
      ((lines[line - 1] ?? '').trim() === '' ? blank : other).add(line);
    }
  }
  if (other.size > 0) {
    const ranges = [...rangesOfLines(other)];
    addRow('Other lines', 'other', ranges, ranges);
  }
  rows.sort((a, b) => a.range.startLine - b.range.startLine || a.range.endLine - b.range.endLine);

  const blankRanges = [...rangesOfLines(blank)];
  if (rows.length === 0 && blankRanges.length > 0) addRow('Blank lines', 'other', blankRanges, blankRanges);
  else {
    for (const range of blankRanges) {
      const before = rows.filter((row) => row.range.startLine < range.startLine).at(-1);
      const target = before ?? rows[0]!;
      target.spans = mergeRanges([...target.spans, range]);
      target.changedRanges = mergeRanges([...target.changedRanges, range]);
      target.range = hullOf(target.spans);
    }
  }
  return rows;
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
