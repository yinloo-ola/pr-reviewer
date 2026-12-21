import { type DiffHunk, parseHunks } from './diff';
import { mergeRanges } from './rangeMath';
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

/** Maximal contiguous surviving old-line interval that shifts uniformly to new lines. */
interface ShiftSegment {
  oldStart: number;
  oldEnd: number;
  delta: number;
}

interface HeadChanges {
  changeByOldPath: Map<string, HeadChangeFile>;
  segmentsFor: (oldPath: string, change: HeadChangeFile) => readonly ShiftSegment[] | undefined;
}

function pushSegment(segments: ShiftSegment[], oldStart: number, oldEnd: number, delta: number): void {
  if (oldStart > oldEnd) return;
  const last = segments.at(-1);
  if (last && last.oldEnd + 1 === oldStart && last.delta === delta) {
    last.oldEnd = oldEnd;
    return;
  }
  segments.push({ oldStart, oldEnd, delta });
}

function appendContextSegments(segments: ShiftSegment[], hunk: DiffHunk): void {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  for (const bodyLine of hunk.body) {
    if (bodyLine.startsWith('+')) {
      newLine++;
    } else if (bodyLine.startsWith('-')) {
      oldLine++;
    } else if (bodyLine.startsWith(' ')) {
      pushSegment(segments, oldLine, oldLine, newLine - oldLine);
      oldLine++;
      newLine++;
    }
  }
}

function buildShiftSegments(patch: string): ShiftSegment[] {
  const segments: ShiftSegment[] = [];
  let oldCursor = 1;
  let shift = 0;
  for (const hunk of parseHunks(patch)) {
    if (hunk.oldLen === 0) {
      pushSegment(segments, oldCursor, hunk.oldStart, shift);
      shift += hunk.newLen;
      oldCursor = hunk.oldStart + 1;
      continue;
    }
    pushSegment(segments, oldCursor, hunk.oldStart - 1, shift);
    appendContextSegments(segments, hunk);
    shift += hunk.newLen - hunk.oldLen;
    oldCursor = hunk.oldStart + hunk.oldLen;
  }
  pushSegment(segments, oldCursor, Number.POSITIVE_INFINITY, shift);
  return segments;
}

function mapOldLine(segments: readonly ShiftSegment[], oldLine: number): number | undefined {
  for (const seg of segments) {
    if (oldLine < seg.oldStart) return undefined;
    if (oldLine <= seg.oldEnd) return oldLine + seg.delta;
  }
  return undefined;
}

function mapReviewedRanges(segments: readonly ShiftSegment[], ranges: readonly LineRange[]): LineRange[] {
  const mapped: LineRange[] = [];
  let segIndex = 0;
  for (const range of mergeRanges(ranges)) {
    while (segIndex < segments.length && segments[segIndex]!.oldEnd < range.startLine) segIndex++;
    for (let i = segIndex; i < segments.length && segments[i]!.oldStart <= range.endLine; i++) {
      const seg = segments[i]!;
      const startLine = Math.max(range.startLine, seg.oldStart) + seg.delta;
      const endLine = Math.min(range.endLine, seg.oldEnd) + seg.delta;
      if (startLine <= endLine) mapped.push({ startLine, endLine });
    }
  }
  // Adjacent surviving segments separated by a deleted line become contiguous in new-line space.
  return mergeRanges(mapped);
}

const isPureRename = (change: HeadChangeFile) => change.status === 'renamed' && !change.patch && !change.changes;

const hasUsablePatch = (change: HeadChangeFile): change is HeadChangeFile & { patch: string } =>
  change.status !== 'removed' && Boolean(change.patch);

function indexHeadChanges(changes: readonly HeadChangeFile[]): HeadChanges {
  const segmentsByOldPath = new Map<string, readonly ShiftSegment[]>();
  const segmentsFor = (oldPath: string, change: HeadChangeFile) => {
    if (!hasUsablePatch(change)) return undefined;
    let segments = segmentsByOldPath.get(oldPath);
    if (!segments) {
      segments = buildShiftSegments(change.patch);
      segmentsByOldPath.set(oldPath, segments);
    }
    return segments;
  };
  const changeByOldPath = new Map(changes.map((change) => [change.previousPath ?? change.filePath, change]));
  return { changeByOldPath, segmentsFor };
}

// Comments are never dropped: one whose line changed stays put, flagged, so submit stops on it.
function carryComment(comment: PendingComment, headChanges: HeadChanges): PendingComment {
  const change = headChanges.changeByOldPath.get(comment.filePath);
  if (!change) return comment;
  if (isPureRename(change)) return { ...comment, filePath: change.filePath };
  const segments = headChanges.segmentsFor(comment.filePath, change);
  const line = segments ? mapOldLine(segments, comment.line) : undefined;
  if (line === undefined) return { ...comment, lineChanged: true };
  return { ...comment, filePath: change.filePath, line };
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
    const segments = headChanges.segmentsFor(filePath, change);
    // Without a usable diff (deleted, binary, too large) the file loses its marks.
    const nextRanges = segments ? mapReviewedRanges(segments, ranges) : [];
    if (nextRanges.length > 0) carried[change.filePath] = nextRanges;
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
