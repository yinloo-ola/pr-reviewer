import type { FileReviewSummary, LineRange, PrFileClassification, ReviewStatus } from './types';

interface SelectionLike {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

// A selection ending at column 0 of a later line does not include that line,
// unless the line is empty: column 0 is all of it, so selecting down onto it means it.
function endsAtStartOfLaterLine(selection: SelectionLike, isEmptyLine: (line: number) => boolean): boolean {
  return selection.end.line > selection.start.line && selection.end.character === 0 && !isEmptyLine(selection.end.line);
}

export function normalizeSelectionToOneBased(
  selection: SelectionLike,
  isEmptyLine: (zeroBasedLine: number) => boolean = () => false
): LineRange {
  const startLineZero = selection.start.line;
  const endLineZero = endsAtStartOfLaterLine(selection, isEmptyLine) ? selection.end.line - 1 : selection.end.line;
  return {
    startLine: startLineZero + 1,
    endLine: Math.max(startLineZero, endLineZero) + 1,
  };
}

const byStartThenEnd = (first: LineRange, second: LineRange) =>
  first.startLine - second.startLine || first.endLine - second.endLine;

export function mergeRanges(ranges: readonly LineRange[]): LineRange[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort(byStartThenEnd);
  const merged: LineRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range.startLine <= last.endLine + 1) {
      last.endLine = Math.max(last.endLine, range.endLine);
    } else {
      merged.push({ startLine: range.startLine, endLine: range.endLine });
    }
  }
  return merged;
}

function isRangeFullyCovered(mergedExisting: readonly LineRange[], selection: LineRange): boolean {
  return mergedExisting.some(
    (range) => selection.startLine >= range.startLine && selection.endLine <= range.endLine
  );
}

export function toggleReviewedRange(existing: LineRange[], selection: LineRange): LineRange[] {
  const merged = mergeRanges(existing);
  if (isRangeFullyCovered(merged, selection)) {
    return subtractSortedRanges(merged, [selection]);
  }
  return mergeRanges([...merged, selection]);
}

const ascending = (first: number, second: number) => first - second;

function isStrictlyAscending(lines: readonly number[]): boolean {
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]! <= lines[i - 1]!) return false;
  }
  return true;
}

export function linesToRanges(lines: number[]): LineRange[] {
  if (lines.length === 0) return [];
  const sorted = isStrictlyAscending(lines) ? lines : Array.from(new Set(lines)).sort(ascending);
  const ranges: LineRange[] = [];
  let start = sorted[0]!;
  let end = sorted[0]!;
  for (let i = 1; i < sorted.length; i++) {
    const line = sorted[i]!;
    if (line === end + 1) {
      end = line;
      continue;
    }
    ranges.push({ startLine: start, endLine: end });
    start = line;
    end = line;
  }
  ranges.push({ startLine: start, endLine: end });
  return ranges;
}

const rangeLength = (range: LineRange) => range.endLine - range.startLine + 1;

function totalLineCount(ranges: readonly LineRange[]): number {
  let total = 0;
  for (const range of ranges) total += rangeLength(range);
  return total;
}

function reviewStatusOf(reviewedLines: number, totalLines: number): ReviewStatus {
  if (totalLines > 0 && reviewedLines === totalLines) return 'reviewed';
  if (reviewedLines > 0) return 'partial';
  return 'unreviewed';
}

export function computeContiguousFileSummary(
  filePath: string,
  reviewedRanges: readonly LineRange[],
  totalLines: number
): FileReviewSummary {
  const targetRanges = totalLines > 0 ? [{ startLine: 1, endLine: totalLines }] : [];
  return summarizeTargetRanges(filePath, reviewedRanges, targetRanges, 'offline');
}

// Cached by Set identity: a loaded PR's line sets never change, so hot paths never re-walk lines.
const rangesCacheByLineSet = new WeakMap<ReadonlySet<number>, readonly LineRange[]>();

export function rangesOfLines(lines: ReadonlySet<number>): readonly LineRange[] {
  let ranges = rangesCacheByLineSet.get(lines);
  if (!ranges) {
    ranges = linesToRanges(Array.from(lines));
    rangesCacheByLineSet.set(lines, ranges);
  }
  return ranges;
}

function subtractSortedFromOneRange(target: LineRange, removed: readonly LineRange[], firstCandidate: number) {
  const pieces: LineRange[] = [];
  let start = target.startLine;
  for (let i = firstCandidate; i < removed.length && removed[i]!.startLine <= target.endLine; i++) {
    const hole = removed[i]!;
    if (hole.startLine > start) pieces.push({ startLine: start, endLine: hole.startLine - 1 });
    start = Math.max(start, hole.endLine + 1);
  }
  if (start <= target.endLine) pieces.push({ startLine: start, endLine: target.endLine });
  return pieces;
}

// Both inputs must be sorted and non-overlapping; linear in the number of ranges.
export function subtractSortedRanges(targets: readonly LineRange[], removed: readonly LineRange[]): LineRange[] {
  const remaining: LineRange[] = [];
  let firstCandidate = 0;
  for (const target of targets) {
    while (firstCandidate < removed.length && removed[firstCandidate]!.endLine < target.startLine) firstCandidate++;
    for (const piece of subtractSortedFromOneRange(target, removed, firstCandidate)) remaining.push(piece);
  }
  return remaining;
}

// Both inputs must be sorted and non-overlapping; linear in the number of ranges.
export function intersectSortedRanges(first: readonly LineRange[], second: readonly LineRange[]): LineRange[] {
  if (first.length === 0 || second.length === 0) return [];
  const result: LineRange[] = [];
  let i = 0;
  let j = 0;
  while (i < first.length && j < second.length) {
    const a = first[i]!;
    const b = second[j]!;
    const startLine = Math.max(a.startLine, b.startLine);
    const endLine = Math.min(a.endLine, b.endLine);
    if (startLine <= endLine) result.push({ startLine, endLine });
    if (a.endLine < b.endLine) i++;
    else j++;
  }
  return result;
}

type TargetLines = readonly number[] | ReadonlySet<number>;

function targetRangesOf(targetLines: TargetLines): readonly LineRange[] {
  if (targetLines instanceof Set) return rangesOfLines(targetLines);
  return linesToRanges([...targetLines]);
}

function summaryWithoutTargetLines(
  filePath: string,
  classification: PrFileClassification,
  wholeFileReviewed: boolean
): FileReviewSummary {
  return {
    filePath,
    status: wholeFileReviewed ? 'reviewed' : 'unreviewed',
    reviewedRanges: [],
    unreviewedRanges: [],
    totalLines: 0,
    reviewedLines: 0,
    classification,
  };
}

function summarizeTargetRanges(
  filePath: string,
  reviewedRanges: readonly LineRange[],
  targetRanges: readonly LineRange[],
  classification: PrFileClassification | 'offline'
): FileReviewSummary {
  const mergedReviewed = mergeRanges(reviewedRanges);
  const unreviewedRanges = subtractSortedRanges(targetRanges, mergedReviewed);
  const totalLines = totalLineCount(targetRanges);
  const reviewedLines = totalLines - totalLineCount(unreviewedRanges);
  return {
    filePath,
    status: reviewStatusOf(reviewedLines, totalLines),
    reviewedRanges: mergedReviewed,
    unreviewedRanges,
    totalLines,
    reviewedLines,
    classification,
  };
}

export function computeFileSummary(
  filePath: string,
  reviewedRanges: readonly LineRange[],
  targetLinesOneBased: TargetLines,
  options: { classification?: PrFileClassification | 'offline'; wholeFileReviewed?: boolean } = {}
): FileReviewSummary {
  const classification = options.classification ?? 'diff';
  const targetRanges = targetRangesOf(targetLinesOneBased);
  if (targetRanges.length === 0 && classification !== 'offline') {
    return summaryWithoutTargetLines(filePath, classification, Boolean(options.wholeFileReviewed));
  }
  return summarizeTargetRanges(filePath, reviewedRanges, targetRanges, classification);
}
