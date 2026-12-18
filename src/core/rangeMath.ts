import type { FileReviewSummary, LineRange, PrFileClassification, ReviewStatus } from './types';

export interface SelectionLike {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

/**
 * Converts a 0-based editor selection into a 1-based inclusive `LineRange`.
 * Excludes the trailing line when selection ends at column 0 of a subsequent line.
 */
export function normalizeSelectionToOneBased(selection: SelectionLike): LineRange {
  const startLineZero = selection.start.line;
  const endLineZero =
    selection.end.line > selection.start.line && selection.end.character === 0
      ? selection.end.line - 1
      : selection.end.line;

  return {
    startLine: startLineZero + 1,
    endLine: Math.max(startLineZero, endLineZero) + 1,
  };
}

/** Merges overlapping or adjacent 1-based inclusive line ranges. */
export function mergeRanges(ranges: LineRange[]): LineRange[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const first = sorted[0]!;
  const merged: LineRange[] = [{ startLine: first.startLine, endLine: first.endLine }];

  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1]!;
    const curr = sorted[i]!;
    if (curr.startLine <= prev.endLine + 1) {
      prev.endLine = Math.max(prev.endLine, curr.endLine);
    } else {
      merged.push({ startLine: curr.startLine, endLine: curr.endLine });
    }
  }
  return merged;
}

/** Returns true when every 1-based line in `selection` is covered by `existing`. */
export function isRangeFullyCovered(existing: LineRange[], selection: LineRange): boolean {
  const merged = mergeRanges(existing);
  return merged.some((r) => selection.startLine >= r.startLine && selection.endLine <= r.endLine);
}

/** Subtracts `target` from `existing`, splitting an enclosing range into up to two segments. */
export function subtractRange(existing: LineRange[], target: LineRange): LineRange[] {
  const merged = mergeRanges(existing);
  const result: LineRange[] = [];

  for (const r of merged) {
    if (r.endLine < target.startLine || r.startLine > target.endLine) {
      result.push(r);
      continue;
    }
    if (r.startLine < target.startLine) {
      result.push({ startLine: r.startLine, endLine: target.startLine - 1 });
    }
    if (r.endLine > target.endLine) {
      result.push({ startLine: target.endLine + 1, endLine: r.endLine });
    }
  }
  return result;
}

/**
 * Toggles `selection` against `existing`:
 * - Subtracts when 100% of `selection` is already covered
 * - Merges the entire `selection` whenever any line in it is uncovered
 */
export function toggleReviewedRange(existing: LineRange[], selection: LineRange): LineRange[] {
  if (isRangeFullyCovered(existing, selection)) {
    return subtractRange(existing, selection);
  }
  return mergeRanges([...existing, selection]);
}

/** Groups sorted 1-based line numbers into contiguous inclusive ranges. */
export function linesToRanges(lines: number[]): LineRange[] {
  if (lines.length === 0) return [];
  const sorted = Array.from(new Set(lines)).sort((a, b) => a - b);
  const ranges: LineRange[] = [];
  let start = sorted[0]!;
  let end = sorted[0]!;

  for (let i = 1; i < sorted.length; i++) {
    const line = sorted[i]!;
    if (line === end + 1) {
      end = line;
    } else {
      ranges.push({ startLine: start, endLine: end });
      start = line;
      end = line;
    }
  }
  ranges.push({ startLine: start, endLine: end });
  return ranges;
}

/** Computes review progress for a file using canonical 1-based target lines. */
export function computeFileSummary(
  filePath: string,
  reviewedRanges: LineRange[],
  targetLinesOneBased: number[],
  options: { classification?: PrFileClassification | 'offline'; wholeFileReviewed?: boolean } = {}
): FileReviewSummary {
  const classification = options.classification ?? 'diff';

  if (targetLinesOneBased.length === 0 && classification !== 'offline') {
    const done = Boolean(options.wholeFileReviewed);
    return {
      filePath,
      status: done ? 'reviewed' : 'unreviewed',
      reviewedRanges: [],
      unreviewedRanges: [],
      totalLines: 0,
      reviewedLines: 0,
      classification,
      wholeFileReviewed: done,
    };
  }

  const mergedReviewed = mergeRanges(reviewedRanges);
  const isReviewed = (line: number) => mergedReviewed.some((r) => line >= r.startLine && line <= r.endLine);

  const unreviewedLineNums: number[] = [];
  let reviewedCount = 0;

  for (const line of targetLinesOneBased) {
    if (isReviewed(line)) reviewedCount++;
    else unreviewedLineNums.push(line);
  }

  const totalLines = targetLinesOneBased.length;
  let status: ReviewStatus = 'unreviewed';
  if (totalLines > 0 && reviewedCount === totalLines) status = 'reviewed';
  else if (reviewedCount > 0) status = 'partial';

  return {
    filePath,
    status,
    reviewedRanges: mergedReviewed,
    unreviewedRanges: linesToRanges(unreviewedLineNums),
    totalLines,
    reviewedLines: reviewedCount,
    classification,
  };
}
