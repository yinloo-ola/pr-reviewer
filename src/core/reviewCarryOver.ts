import { linesToRanges } from './rangeMath';
import type { LineRange, PendingComment, PrReviewState } from './types';

export interface HeadChangeFile {
  filePath: string;
  previousPath?: string;
  status: string;
  /** Absent for binary or too-large files and pure renames. */
  patch?: string;
  changes?: number;
}

type ReviewMarks = Pick<PrReviewState, 'reviewedByFile' | 'wholeFileReviewed'> & { pendingComments?: PendingComment[] };

type LineMapper = (oldLine: number) => number | undefined;

interface Hunk {
  oldStart: number;
  oldLen: number;
  newStart: number;
  body: string[];
  newLen: number;
}

interface HeadChanges {
  changeByOldPath: Map<string, HeadChangeFile>;
  lineMapperFor: (oldPath: string, change: HeadChangeFile) => LineMapper | undefined;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const OMITTED_HUNK_LENGTH = 1;

const hunkLength = (lengthText: string | undefined) =>
  lengthText === undefined ? OMITTED_HUNK_LENGTH : Number(lengthText);

function parseHunkHeader(line: string): Hunk | undefined {
  const header = line.match(HUNK_HEADER);
  if (!header) return undefined;
  return {
    oldStart: Number(header[1]),
    oldLen: hunkLength(header[2]),
    newStart: Number(header[3]),
    newLen: hunkLength(header[4]),
    body: [],
  };
}

function parseHunks(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const hunk = parseHunkHeader(line);
    if (hunk) hunks.push(hunk);
    else hunks.at(-1)?.body.push(line);
  }
  return hunks;
}

const hunkContainsOldLine = (hunk: Hunk, oldLine: number) =>
  hunk.oldLen > 0 && oldLine >= hunk.oldStart && oldLine < hunk.oldStart + hunk.oldLen;

function hunkEndsBeforeOldLine(hunk: Hunk, oldLine: number): boolean {
  if (hunk.oldLen > 0) return oldLine >= hunk.oldStart + hunk.oldLen;
  return oldLine > hunk.oldStart;
}

function newLineInsideHunk(hunk: Hunk, oldLine: number): number | undefined {
  let oldCursor = hunk.oldStart;
  let newCursor = hunk.newStart;
  for (const bodyLine of hunk.body) {
    if (bodyLine.startsWith('+')) {
      newCursor++;
    } else if (bodyLine.startsWith('-')) {
      if (oldCursor === oldLine) return undefined;
      oldCursor++;
    } else if (bodyLine.startsWith(' ')) {
      if (oldCursor === oldLine) return newCursor;
      oldCursor++;
      newCursor++;
    }
  }
  return undefined;
}

// Undefined when the old line was removed or rewritten.
function mapOldLineToNew(hunks: readonly Hunk[], oldLine: number): number | undefined {
  let shift = 0;
  for (const hunk of hunks) {
    if (hunkContainsOldLine(hunk, oldLine)) return newLineInsideHunk(hunk, oldLine);
    if (!hunkEndsBeforeOldLine(hunk, oldLine)) break;
    shift += hunk.newLen - hunk.oldLen;
  }
  return oldLine + shift;
}

const isPureRename = (change: HeadChangeFile) => change.status === 'renamed' && !change.patch && !change.changes;

const hasUsablePatch = (change: HeadChangeFile): change is HeadChangeFile & { patch: string } =>
  change.status !== 'removed' && Boolean(change.patch);

function indexHeadChanges(changes: readonly HeadChangeFile[]): HeadChanges {
  const mapperByOldPath = new Map<string, LineMapper>();
  const lineMapperFor = (oldPath: string, change: HeadChangeFile) => {
    if (!hasUsablePatch(change)) return undefined;
    let mapper = mapperByOldPath.get(oldPath);
    if (!mapper) {
      const hunks = parseHunks(change.patch);
      mapper = (oldLine) => mapOldLineToNew(hunks, oldLine);
      mapperByOldPath.set(oldPath, mapper);
    }
    return mapper;
  };
  const changeByOldPath = new Map(changes.map((change) => [change.previousPath ?? change.filePath, change]));
  return { changeByOldPath, lineMapperFor };
}

// Comments are never dropped: one whose line changed stays put so submit validation flags it.
function carryComment(comment: PendingComment, headChanges: HeadChanges): PendingComment {
  const change = headChanges.changeByOldPath.get(comment.filePath);
  if (!change) return comment;
  if (isPureRename(change)) return { ...comment, filePath: change.filePath };
  const line = headChanges.lineMapperFor(comment.filePath, change)?.(comment.line);
  if (line === undefined) return comment;
  return { ...comment, filePath: change.filePath, line };
}

// ponytail: walks every reviewed line once per head change (not a hot path); map whole segments if huge files hurt.
function mapReviewedLines(ranges: readonly LineRange[], mapLine: LineMapper): number[] {
  const keptLines: number[] = [];
  for (const range of ranges) {
    for (let line = range.startLine; line <= range.endLine; line++) {
      const mapped = mapLine(line);
      if (mapped !== undefined) keptLines.push(mapped);
    }
  }
  return keptLines;
}

function carryReviewedRanges(
  reviewedByFile: Record<string, LineRange[]>,
  headChanges: HeadChanges
): Record<string, LineRange[]> {
  const carried: Record<string, LineRange[]> = {};
  for (const [filePath, ranges] of Object.entries(reviewedByFile)) {
    const change = headChanges.changeByOldPath.get(filePath);
    if (!change) {
      carried[filePath] = ranges;
      continue;
    }
    if (isPureRename(change)) {
      carried[change.filePath] = ranges;
      continue;
    }
    const mapLine = headChanges.lineMapperFor(filePath, change);
    // Without a usable diff (deleted, binary, too large) the file loses its marks.
    const keptLines = mapLine ? mapReviewedLines(ranges, mapLine) : [];
    if (keptLines.length > 0) carried[change.filePath] = linesToRanges(keptLines);
  }
  return carried;
}

function carryWholeFileFlags(
  wholeFileReviewed: Record<string, boolean>,
  headChanges: HeadChanges
): Record<string, boolean> {
  const carried: Record<string, boolean> = {};
  for (const [filePath, done] of Object.entries(wholeFileReviewed)) {
    const change = headChanges.changeByOldPath.get(filePath);
    if (!change) carried[filePath] = done;
    else if (isPureRename(change)) carried[change.filePath] = done;
  }
  return carried;
}

export function carryOverComments(
  comments: readonly PendingComment[],
  changes: readonly HeadChangeFile[]
): PendingComment[] {
  const headChanges = indexHeadChanges(changes);
  return comments.map((comment) => carryComment(comment, headChanges));
}

export function carryOverReviewed(marks: ReviewMarks, changes: readonly HeadChangeFile[]): ReviewMarks {
  const headChanges = indexHeadChanges(changes);
  const reviewedByFile = carryReviewedRanges(marks.reviewedByFile, headChanges);
  const wholeFileReviewed = carryWholeFileFlags(marks.wholeFileReviewed, headChanges);
  if (!marks.pendingComments) return { reviewedByFile, wholeFileReviewed };
  const pendingComments = marks.pendingComments.map((comment) => carryComment(comment, headChanges));
  return { reviewedByFile, wholeFileReviewed, pendingComments };
}
