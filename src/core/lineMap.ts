import { linesToRanges } from './rangeMath';
import type { LineRange } from './types';

/** 1-based, index 0 unused; 0 means no counterpart (a line edited, deleted or added locally). */
export interface LineMap {
  readonly toDoc: Int32Array;
  readonly toPr: Int32Array;
}

type MatchedPair = [prIndex: number, docIndex: number];

interface ChangedWindow {
  start: number;
  prEnd: number;
  docEnd: number;
}

interface MyersSearch {
  readonly prLines: readonly string[];
  readonly docLines: readonly string[];
  readonly start: number;
  readonly prLength: number;
  readonly docLength: number;
  readonly maxEditCount: number;
  readonly diagonalOffset: number;
  readonly furthestPrIndexByDiagonal: Int32Array;
}

const MAX_EDITS_BEFORE_GIVING_UP = 2000;

export const splitLines = (text: string) => text.split(/\r?\n/);

// Undefined when the texts are identical or differ by more than maxEdits lines:
// callers then use line numbers as they are.
export function buildLineMap(
  prText: string,
  docText: string,
  maxEdits = MAX_EDITS_BEFORE_GIVING_UP,
  preSplitPrLines?: readonly string[]
): LineMap | undefined {
  if (prText === docText) return undefined;
  const prLines = preSplitPrLines ?? splitLines(prText);
  const docLines = splitLines(docText);
  const window = findChangedWindow(prLines, docLines);
  if (window.start === window.prEnd && window.start === window.docEnd) return undefined;

  const middleMatches = myersMatches(createSearch(prLines, docLines, window, maxEdits));
  if (!middleMatches) return undefined;
  return pairAllLines(prLines.length, docLines.length, window, middleMatches);
}

function countCommonPrefix(prLines: readonly string[], docLines: readonly string[]): number {
  let length = 0;
  while (length < prLines.length && length < docLines.length && prLines[length] === docLines[length]) length++;
  return length;
}

function findChangedWindow(prLines: readonly string[], docLines: readonly string[]): ChangedWindow {
  const start = countCommonPrefix(prLines, docLines);
  let prEnd = prLines.length;
  let docEnd = docLines.length;
  while (prEnd > start && docEnd > start && prLines[prEnd - 1] === docLines[docEnd - 1]) {
    prEnd--;
    docEnd--;
  }
  return { start, prEnd, docEnd };
}

function pairAllLines(
  prLineCount: number,
  docLineCount: number,
  window: ChangedWindow,
  middleMatches: readonly MatchedPair[]
): LineMap {
  const toDoc = new Int32Array(prLineCount + 1);
  const toPr = new Int32Array(docLineCount + 1);
  const pair = (prIndex: number, docIndex: number) => {
    toDoc[prIndex + 1] = docIndex + 1;
    toPr[docIndex + 1] = prIndex + 1;
  };
  for (let i = 0; i < window.start; i++) pair(i, i);
  for (const [prIndex, docIndex] of middleMatches) pair(prIndex, docIndex);
  for (let i = window.prEnd, j = window.docEnd; i < prLineCount; i++, j++) pair(i, j);
  return { toDoc, toPr };
}

function createSearch(
  prLines: readonly string[],
  docLines: readonly string[],
  window: ChangedWindow,
  maxEdits: number
): MyersSearch {
  const prLength = window.prEnd - window.start;
  const docLength = window.docEnd - window.start;
  const maxEditCount = Math.min(maxEdits, prLength + docLength);
  return {
    prLines,
    docLines,
    start: window.start,
    prLength,
    docLength,
    maxEditCount,
    diagonalOffset: maxEditCount + 1,
    furthestPrIndexByDiagonal: new Int32Array(2 * maxEditCount + 3),
  };
}

function myersMatches(search: MyersSearch): MatchedPair[] | undefined {
  // Store only the active [-d-1 .. +d+1] diagonal band per step instead of the full array.
  const snapshots: Int32Array[] = [];
  const offset = search.diagonalOffset;
  for (let editCount = 0; editCount <= search.maxEditCount; editCount++) {
    snapshots.push(search.furthestPrIndexByDiagonal.slice(offset - editCount - 1, offset + editCount + 2));
    if (extendDiagonals(search, editCount)) return backtrack(search, snapshots);
  }
  return undefined;
}

function extendDiagonals(search: MyersSearch, editCount: number): boolean {
  const furthest = search.furthestPrIndexByDiagonal;
  const offset = search.diagonalOffset;
  for (let diagonal = -editCount; diagonal <= editCount; diagonal += 2) {
    const startPrIndex = comesFromHigherDiagonal(furthest, offset, diagonal, editCount)
      ? furthest[offset + diagonal + 1]!
      : furthest[offset + diagonal - 1]! + 1;
    const prIndex = followMatchingLines(search, startPrIndex, diagonal);
    furthest[offset + diagonal] = prIndex;
    if (prIndex >= search.prLength && prIndex - diagonal >= search.docLength) return true;
  }
  return false;
}

function comesFromHigherDiagonal(furthest: Int32Array, offset: number, diagonal: number, editCount: number): boolean {
  if (diagonal === -editCount) return true;
  if (diagonal === editCount) return false;
  return furthest[offset + diagonal - 1]! < furthest[offset + diagonal + 1]!;
}

function followMatchingLines(search: MyersSearch, startPrIndex: number, diagonal: number): number {
  let prIndex = startPrIndex;
  let docIndex = prIndex - diagonal;
  while (prIndex < search.prLength && docIndex < search.docLength && linesMatch(search, prIndex, docIndex)) {
    prIndex++;
    docIndex++;
  }
  return prIndex;
}

function linesMatch(search: MyersSearch, prIndex: number, docIndex: number): boolean {
  return search.prLines[search.start + prIndex] === search.docLines[search.start + docIndex];
}

function backtrack(search: MyersSearch, snapshots: readonly Int32Array[]): MatchedPair[] {
  const matches: MatchedPair[] = [];
  let prIndex = search.prLength;
  let docIndex = search.docLength;
  for (let editCount = snapshots.length - 1; editCount >= 0; editCount--) {
    const furthest = snapshots[editCount]!;
    const offset = editCount + 1;
    const diagonal = prIndex - docIndex;
    const cameFromHigher = comesFromHigherDiagonal(furthest, offset, diagonal, editCount);
    const previousDiagonal = cameFromHigher ? diagonal + 1 : diagonal - 1;
    const previousPrIndex = furthest[offset + previousDiagonal]!;
    const previousDocIndex = previousPrIndex - previousDiagonal;
    while (prIndex > previousPrIndex && docIndex > previousDocIndex) {
      prIndex--;
      docIndex--;
      matches.push([search.start + prIndex, search.start + docIndex]);
    }
    prIndex = previousPrIndex;
    docIndex = previousDocIndex;
  }
  return matches.reverse();
}

export function docLineOf(map: LineMap, prLine: number): number | undefined {
  return map.toDoc[prLine] || undefined;
}

// A line edited away locally lands right after the nearest surviving line above it.
export function nearestDocLine(map: LineMap, prLine: number): number {
  const exactDocLine = map.toDoc[prLine];
  if (exactDocLine) return exactDocLine;
  const lastDocLine = map.toPr.length - 1;
  for (let prLineAbove = Math.min(prLine, map.toDoc.length) - 1; prLineAbove >= 1; prLineAbove--) {
    const docLineAbove = map.toDoc[prLineAbove];
    if (docLineAbove) return Math.min(docLineAbove + 1, lastDocLine);
  }
  return 1;
}

export interface MappedLineRange {
  displayRange: LineRange;
  prRange: LineRange;
}

export function mapRangesToDoc(map: LineMap, ranges: readonly LineRange[]): LineRange[] {
  const docLines: number[] = [];
  for (const range of ranges) {
    for (let prLine = range.startLine; prLine <= range.endLine; prLine++) {
      const docLine = map.toDoc[prLine];
      if (docLine) docLines.push(docLine);
    }
  }
  return linesToRanges(docLines);
}

function mapSingleRangeForDisplay(map: LineMap, prRange: LineRange): MappedLineRange[] {
  const segments: MappedLineRange[] = [];
  let docStart = 0;
  let docEnd = 0;
  let prStart = 0;
  let prEnd = 0;

  const flush = () => {
    if (!docStart) return;
    segments.push({
      displayRange: { startLine: docStart, endLine: docEnd },
      prRange: { startLine: prStart, endLine: prEnd },
    });
    docStart = 0;
  };

  for (let prLine = prRange.startLine; prLine <= prRange.endLine; prLine++) {
    const docLine = map.toDoc[prLine];
    if (!docLine) {
      flush();
      continue;
    }
    if (docStart && docLine === docEnd + 1 && prLine === prEnd + 1) {
      docEnd = docLine;
      prEnd = prLine;
    } else {
      flush();
      docStart = docEnd = docLine;
      prStart = prEnd = prLine;
    }
  }
  flush();
  return segments;
}

/** Pairs each PR unreviewed range with its editor line range(s), falling back to the nearest surviving line. */
export function mapRangesForDisplay(map: LineMap, prRanges: readonly LineRange[]): MappedLineRange[] {
  const mapped: MappedLineRange[] = [];
  for (const prRange of prRanges) {
    const segments = mapSingleRangeForDisplay(map, prRange);
    if (segments.length > 0) {
      mapped.push(...segments);
    } else {
      const fallbackLine = nearestDocLine(map, prRange.startLine);
      mapped.push({
        displayRange: { startLine: fallbackLine, endLine: fallbackLine },
        prRange,
      });
    }
  }
  return mapped;
}

export function mapRangeToPr(map: LineMap, range: LineRange): LineRange | undefined {
  let startLine = 0;
  let endLine = 0;
  for (let docLine = range.startLine; docLine <= range.endLine; docLine++) {
    const prLine = map.toPr[docLine];
    if (!prLine) continue;
    startLine ||= prLine;
    endLine = prLine;
  }
  return startLine ? { startLine, endLine } : undefined;
}

export interface LineContentChange {
  readonly range: {
    readonly start: { readonly line: number; readonly character: number };
    readonly end: { readonly line: number; readonly character: number };
  };
  readonly text: string;
}

const MAX_CHANGES_PER_EVENT = 10;

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function comparePositions(
  a: { readonly line: number; readonly character: number },
  b: { readonly line: number; readonly character: number }
): number {
  return a.line - b.line || a.character - b.character;
}

function isValidPreChange(change: LineContentChange, curDocLineCount: number): boolean {
  if (change.text.includes('\r')) return false;
  const { start, end } = change.range;
  if (start.line < 0 || end.line < start.line || end.line >= curDocLineCount) return false;
  if (start.character < 0 || end.character < 0) return false;
  if (start.line === end.line && start.character > end.character) return false;
  return true;
}

/**
 * Incrementally updates a 1-based LineMap from a single non-overlapping edit event.
 * Untouched lines keep monotonic reciprocal pairs; touched lines are conservatively unpaired (0).
 * Returns undefined when unsafe or ambiguous so callers fall back to full Myers diff.
 */
export function applyLineChangesToMap(
  previous: LineMap,
  changes: readonly LineContentChange[],
  nextDocLineCount: number
): LineMap | undefined {
  const curDocLineCount = previous.toPr.length - 1;
  if (curDocLineCount < 1 || nextDocLineCount < 1) return undefined;
  if (changes.length === 0 || changes.length > MAX_CHANGES_PER_EVENT) return undefined;

  for (const change of changes) {
    if (!isValidPreChange(change, curDocLineCount)) return undefined;
  }

  // Validate non-overlap in pre-change coordinates after sorting descending by range.start.
  const descending = [...changes].sort((a, b) => comparePositions(b.range.start, a.range.start));
  for (let i = 0; i < descending.length - 1; i++) {
    const later = descending[i]!;
    const earlier = descending[i + 1]!;
    if (comparePositions(earlier.range.end, later.range.start) > 0) return undefined;
  }

  // Compute net line delta and merge line spans ascending for a single linear copy pass.
  let totalDelta = 0;
  const spans: Array<{ startLine: number; endLine: number; delta: number }> = [];
  for (let i = descending.length - 1; i >= 0; i--) {
    const change = descending[i]!;
    const removedBreaks = change.range.end.line - change.range.start.line;
    const insertedBreaks = countNewlines(change.text);
    const delta = insertedBreaks - removedBreaks;
    totalDelta += delta;
    const prev = spans.at(-1);
    if (prev && change.range.start.line <= prev.endLine) {
      prev.endLine = Math.max(prev.endLine, change.range.end.line);
      prev.delta += delta;
    } else {
      spans.push({ startLine: change.range.start.line, endLine: change.range.end.line, delta });
    }
  }

  if (curDocLineCount + totalDelta !== nextDocLineCount) return undefined;

  const toDoc = new Int32Array(previous.toDoc.length);
  const toPr = new Int32Array(nextDocLineCount + 1);
  let oldLine = 1;
  let newLine = 1;

  for (const span of spans) {
    const spanOldStart = span.startLine + 1;
    const spanOldEnd = span.endLine + 1;
    const newLen = spanOldEnd - spanOldStart + 1 + span.delta;
    if (newLen < 0) return undefined;

    while (oldLine < spanOldStart) {
      const prLine = previous.toPr[oldLine]!;
      if (prLine) {
        toPr[newLine] = prLine;
        toDoc[prLine] = newLine;
      }
      oldLine++;
      newLine++;
    }
    // Touched lines stay 0 in both toPr and toDoc (no dangling reciprocal entries).
    oldLine = spanOldEnd + 1;
    newLine += newLen;
  }

  while (oldLine <= curDocLineCount) {
    const prLine = previous.toPr[oldLine]!;
    if (prLine) {
      toPr[newLine] = prLine;
      toDoc[prLine] = newLine;
    }
    oldLine++;
    newLine++;
  }

  if (newLine !== nextDocLineCount + 1) return undefined;
  return { toDoc, toPr };
}
