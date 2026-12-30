import { createHash } from 'node:crypto';
import { classifyFileRuleTriage } from './triageRules';
import type { PrFileClassification, PrFileDiff } from './types';

export interface GitHubPullFileDto {
  filename: string;
  previous_filename?: string;
  status: string;
  sha?: string;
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
const PATCH_HASH_LENGTH = 12;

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

function parseLineSetsFromHunks(hunks: readonly DiffHunk[]): {
  changedLines: Set<number>;
  commentableLines: Set<number>;
} {
  const changedLines = new Set<number>();
  const commentableLines = new Set<number>();
  for (const hunk of hunks) {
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

export function parsePatchLineSets(patch?: string): {
  changedLines: Set<number>;
  commentableLines: Set<number>;
} {
  return parseLineSetsFromHunks(parseHunks(patch));
}

function hasChangedLines(file: GitHubPullFileDto): boolean {
  return (file.changes ?? 0) > 0 || (file.additions ?? 0) > 0 || (file.deletions ?? 0) > 0;
}

function classify(file: GitHubPullFileDto, changedLineCount: number): PrFileClassification {
  if (file.status === 'removed') return 'removed';
  if (file.patch !== undefined) return changedLineCount === 0 ? 'deletions-only' : 'diff';
  const changed = hasChangedLines(file);
  if (file.status === 'renamed' && !changed) return 'renamed';
  if (changed) return 'patch-omitted';
  return 'binary';
}

function computePatchHash(file: GitHubPullFileDto, previousPath?: string): string {
  const material =
    file.patch !== undefined
      ? `patch:${file.patch}`
      : `meta:${file.status}:${previousPath ?? ''}:${file.additions ?? 0}:${file.deletions ?? 0}:${file.changes ?? 0}`;
  return createHash('sha1').update(material).digest('hex').slice(0, PATCH_HASH_LENGTH);
}

export function classifyPrFile(file: GitHubPullFileDto, skipWrappers: readonly string[] = []): PrFileDiff {
  const hunks = parseHunks(file.patch);
  const { changedLines, commentableLines } = parseLineSetsFromHunks(hunks);
  const filePath = toPosixPath(file.filename);
  const classification = classify(file, changedLines.size);
  const ruleTriage = classifyFileRuleTriage(filePath, classification, hunks, changedLines, skipWrappers);
  const previousPath = file.previous_filename ? toPosixPath(file.previous_filename) : undefined;
  return {
    filePath,
    status: file.status,
    classification,
    changedLines,
    commentableLines,
    ...(previousPath ? { previousPath } : {}),
    ...(file.sha ? { blobSha: file.sha } : {}),
    patchHash: computePatchHash(file, previousPath),
    ...(ruleTriage.length > 0 ? { ruleTriage } : {}),
  };
}
