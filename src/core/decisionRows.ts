import type { RowInput } from './decisionProviders';
import { parseHunks } from './diff';
import { stripHtmlComments } from './githubClient';
import type { LineRange, WalkthroughUnit } from './types';
import { spansOf } from './walkthroughGuide';

export const MAX_ROW_CHARS = 40_000;
const MAX_DESCRIPTION_CHARS = 2_000;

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

interface PatchLine {
  text: string;
  changed: boolean;
  /** Whether the line belongs to `spans`. */
  within(spans: readonly LineRange[]): boolean;
}

function linesOfHunk(hunk: ReturnType<typeof parseHunks>[number]): PatchLine[] {
  const body = hunk.body.filter((line) => /^[ +-]/.test(line));
  const lines: PatchLine[] = [];
  let next = hunk.newLen === 0 ? hunk.newStart + 1 : hunk.newStart;
  for (let i = 0; i < body.length; i++) {
    const text = body[i]!;
    if (!text.startsWith('-')) {
      const line = next++;
      lines.push({ text, changed: text.startsWith('+'), within: (spans) => inside(spans, line) });
      continue;
    }
    let after = i;
    while (body[after]?.startsWith('-')) after++;
    // A removal with lines added in its place belongs wherever those went.
    const replaced = body[after]?.startsWith('+') ?? false;
    const at = next;
    lines.push({
      text,
      changed: true,
      within: (spans) => (replaced ? inside(spans, at) : removedInside(spans, at)),
    });
  }
  return lines;
}

/**
 * A function row gets the patch lines inside it. Any other row gets the hunks holding its changed
 * lines, without the lines that belong to a function.
 */
function rowDiff(unit: WalkthroughUnit, context: RowContext): string {
  const isFunction = unit.kind === 'function' || unit.kind === 'method' || unit.kind === 'test';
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
    for (const line of linesOfHunk(hunk)) {
      const keep = isFunction ? line.within(spansOf(unit)) : !line.within(context.functionSpans);
      if (!keep) {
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
  if (unit.kind !== 'function' && unit.kind !== 'method' && unit.kind !== 'test') return undefined;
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
