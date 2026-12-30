import { nameOf } from './callTree';
import type { RowInput } from './decisionProviders';
import { parseHunks } from './diff';
import { stripHtmlComments } from './githubClient';
import { bareName, codeText, patternSymbols } from './symbolExtractor';
import type { LineRange, WalkthroughUnit } from './types';
import { spansOf } from './walkthroughGuide';

export const MAX_ROW_CHARS = 40_000;
const MAX_DESCRIPTION_CHARS = 2_000;

/** Rows and symbols whose whole text is sent, and whose lines no other row's diff holds. */
export const isFunctionKind = (kind: string | undefined) => kind === 'function' || kind === 'method' || kind === 'test';

export interface RowContext {
  title: string;
  description: string;
  /** The file's patch, as GitHub lists it. */
  patch: string;
  /** The file at the PR head; absent when it could not be read. */
  text?: string;
  /** Every function and test block of the file, changed or not. */
  functionSpans: readonly LineRange[];
}

const inside = (spans: readonly LineRange[], line: number) =>
  spans.some((span) => line >= span.startLine && line <= span.endLine);

// Lines removed between `next - 1` and `next` with nothing in their place: the first line of a block is
// outside, or a neighbour's deleted tail would be taken for part of it.
const removedInside = (spans: readonly LineRange[], next: number) =>
  spans.some((span) => next > span.startLine && next <= span.endLine);

const indentOf = (line: string) => line.length - line.trimStart().length;

/** How far a function's declaration is indented; its body is indented further. */
const declarationIndent = (lines: readonly string[], span: LineRange) =>
  indentOf(lines.slice(span.startLine - 1, span.endLine).find((line) => line.trim()) ?? '');

/** A function that was removed whole, found in a run of removed lines. */
interface RemovedFunction {
  name: string;
  indent: number;
  /** Whether nothing else was removed with it, as when a function is renamed and rewritten. */
  alone: boolean;
}

/** For each removed line of a run, the function it was removed with, if any. */
function removedFunctions(filePath: string, run: readonly string[]): Array<RemovedFunction | undefined> {
  const source = run.join('\n');
  const code = codeText(filePath, source).split('\n');
  const found = new Array<RemovedFunction | undefined>(run.length);
  for (const symbol of patternSymbols(filePath, source)) {
    if (!isFunctionKind(symbol.kind)) continue;
    const body = code.slice(symbol.startLine - 1, symbol.endLine).join('\n');
    const count = (pattern: RegExp) => body.match(pattern)?.length ?? 0;
    // A signature on its own, as when only it was edited, opens more than it closes.
    const whole = count(/[{(]/g) === count(/[})]/g) && (!/\.py$/i.test(filePath) || symbol.endLine > symbol.startLine);
    if (!whole) continue;
    const gone = {
      name: bareName(symbol.shortLabel),
      indent: indentOf(run[symbol.startLine - 1]!),
      alone: run.every((line, i) => !line.trim() || (i >= symbol.startLine - 1 && i < symbol.endLine)),
    };
    for (let i = symbol.startLine - 1; i < symbol.endLine; i++) found[i] = gone;
  }
  return found;
}

interface PatchLine {
  text: string;
  changed: boolean;
  /** Whether the line belongs to `spans`. */
  within(spans: readonly LineRange[]): boolean;
  gone?: RemovedFunction | undefined;
}

function linesOfHunk(
  hunk: ReturnType<typeof parseHunks>[number],
  filePath: string,
  headLines: readonly string[]
): PatchLine[] {
  const body = hunk.body.filter((line) => /^[ +-]/.test(line));
  const lines: PatchLine[] = [];
  let next = hunk.newLen === 0 ? hunk.newStart + 1 : hunk.newStart;
  for (let i = 0; i < body.length; ) {
    const text = body[i]!;
    if (!text.startsWith('-')) {
      const line = next++;
      lines.push({ text, changed: text.startsWith('+'), within: (spans) => inside(spans, line) });
      i++;
      continue;
    }
    let after = i;
    while (body[after]?.startsWith('-')) after++;
    const run = body.slice(i, after).map((line) => line.slice(1));
    const gone = removedFunctions(filePath, run);
    // A removal with lines added in its place belongs wherever those went.
    const replaced = body[after]?.startsWith('+') ?? false;
    const at = next;
    run.forEach((removed, index) => {
      // Without a closing line, as in Python, a function's removed last lines sit just past its end.
      const trailing = (span: LineRange) =>
        at === span.endLine + 1 &&
        run
          .slice(0, index + 1)
          .every((line) => !line.trim() || indentOf(line) > declarationIndent(headLines, span));
      lines.push({
        text: `-${removed}`,
        changed: true,
        within: (spans) => (replaced ? inside(spans, at) : removedInside(spans, at) || spans.some(trailing)),
        gone: gone[index],
      });
    });
    i = after;
  }
  return lines;
}

/**
 * A function row gets the patch lines inside it. Any other row gets the hunks holding its changed
 * lines, without the lines that belong to a function. A function deleted whole belongs to neither.
 */
function rowDiff(unit: WalkthroughUnit, context: RowContext): string {
  const isFunction = isFunctionKind(unit.kind);
  const headLines = context.text?.split(/\r?\n/) ?? [];
  const spans = spansOf(unit);
  const indent = isFunction ? declarationIndent(headLines, spans[0]!) : 0;
  // A removed function that is a neighbour of this one: not nested in it, and not its own old self.
  const neighbour = (gone: RemovedFunction) => !gone.alone && gone.indent <= indent && gone.name !== nameOf(unit);
  const keeps = (line: PatchLine) =>
    isFunction
      ? line.within(spans) && !(line.gone && neighbour(line.gone))
      : !line.within(context.functionSpans) && !line.gone;
  const hunks = parseHunks(context.patch).filter(
    (hunk) =>
      isFunction ||
      unit.changedRanges.some((r) => r.startLine < hunk.newStart + hunk.newLen && r.endLine >= hunk.newStart)
  );
  const kept: string[] = [];
  let changed = false;
  let gap = false;
  for (const hunk of hunks) {
    gap = kept.length > 0;
    for (const line of linesOfHunk(hunk, unit.filePath, headLines)) {
      if (!keeps(line)) {
        gap = kept.length > 0;
        continue;
      }
      if (gap) kept.push('@@');
      gap = false;
      kept.push(line.text);
      changed ||= line.changed;
    }
  }
  return changed ? kept.join('\n') : '';
}

function functionText(unit: WalkthroughUnit, text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  if (!isFunctionKind(unit.kind)) return undefined;
  const lines = text.split(/\r?\n/);
  const whole = spansOf(unit)
    .map((span) => lines.slice(span.startLine - 1, span.endLine).join('\n'))
    .join('\n');
  return whole.length <= MAX_ROW_CHARS ? whole : undefined;
}

// An unclosed comment hides the rest on GitHub too.
const visibleText = (description: string) =>
  stripHtmlComments(description).replace(/<!--[\s\S]*$/, '').trim().slice(0, MAX_DESCRIPTION_CHARS);

/** Nothing when the patch holds no change for this row. */
export function rowInputOf(unit: WalkthroughUnit, context: RowContext): RowInput | undefined {
  const diff = rowDiff(unit, context);
  if (!diff) return undefined;
  const whole = functionText(unit, context.text);
  return {
    prTitle: context.title,
    prDescription: visibleText(context.description),
    filePath: unit.filePath,
    symbol: unit.symbol,
    diff,
    ...(whole ? { functionText: whole } : {}),
  };
}
