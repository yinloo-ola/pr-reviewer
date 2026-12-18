import type { PrFileClassification, PrFileDiff } from './types';

export interface GitHubPullFileDto {
  filename: string;
  previous_filename?: string;
  status: string;
  patch?: string;
  additions?: number;
  deletions?: number;
  changes?: number;
}

export interface DiffHunk {
  oldStart: number;
  oldLen: number;
  newStart: number;
  newLen: number;
  body: string[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

function parseHunkHeader(line: string): DiffHunk | undefined {
  const header = line.match(HUNK_HEADER);
  if (!header) return undefined;
  return {
    oldStart: Number(header[1]),
    oldLen: Number(header[2] ?? 1),
    newStart: Number(header[3]),
    newLen: Number(header[4] ?? 1),
    body: [],
  };
}

export function parseHunks(patch?: string): DiffHunk[] {
  if (!patch) return [];
  const hunks: DiffHunk[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const hunk = parseHunkHeader(line);
    if (hunk) hunks.push(hunk);
    else hunks.at(-1)?.body.push(line);
  }
  return hunks;
}

export function parsePatchLineSets(patch?: string): {
  changedLines: Set<number>;
  commentableLines: Set<number>;
} {
  const changedLines = new Set<number>();
  const commentableLines = new Set<number>();
  for (const hunk of parseHunks(patch)) {
    let rightLine = hunk.newStart;
    for (const line of hunk.body) {
      const isAddition = line.startsWith('+');
      const isContext = line.startsWith(' ');
      // Deletions exist only on the LEFT side; the "\ No newline at end of file" marker is ignored.
      if (rightLine <= 0 || (!isAddition && !isContext)) continue;
      if (isAddition) changedLines.add(rightLine);
      commentableLines.add(rightLine);
      rightLine++;
    }
  }
  return { changedLines, commentableLines };
}

function totalChangesOf(file: GitHubPullFileDto): number {
  return (file.changes ?? 0) + (file.additions ?? 0) + (file.deletions ?? 0);
}

function classify(file: GitHubPullFileDto, changedLineCount: number): PrFileClassification {
  if (file.status === 'removed') return 'removed';
  if (file.patch !== undefined) return changedLineCount === 0 ? 'deletions-only' : 'diff';
  const totalChanges = totalChangesOf(file);
  if (file.status === 'renamed' && totalChanges === 0) return 'renamed';
  if (totalChanges > 0) return 'patch-omitted';
  return 'binary';
}

export function classifyPrFile(file: GitHubPullFileDto): PrFileDiff {
  const { changedLines, commentableLines } = parsePatchLineSets(file.patch);
  return {
    filePath: toPosixPath(file.filename),
    status: file.status,
    classification: classify(file, changedLines.size),
    changedLines,
    commentableLines,
    ...(file.previous_filename ? { previousPath: toPosixPath(file.previous_filename) } : {}),
  };
}
