import type { PrFileClassification, PrFileDiff } from './types';

export function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

/** Parses a GitHub unified diff patch into valid 1-based RIGHT-side line numbers. */
export function parsePatchRightLines(patch?: string): Set<number> {
  const validLines = new Set<number>();
  if (!patch) return validLines;

  let currentRightLine = 0;
  for (const line of patch.split(/\r?\n/)) {
    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) {
      currentRightLine = Number.parseInt(hunkMatch[1] ?? '0', 10);
      continue;
    }
    if (currentRightLine <= 0) continue;

    if (line.startsWith('+')) {
      validLines.add(currentRightLine++);
    } else if (line.startsWith('-')) {
      // Deletion exists only on the LEFT side; keep right-side cursor unchanged.
    } else if (line.startsWith(' ')) {
      validLines.add(currentRightLine++);
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file" marker; ignore.
    }
  }
  return validLines;
}

/** Classifies a GitHub PR file entry into diff-tracked vs 0-line whole-file review categories. */
export function classifyPrFile(file: {
  filename: string;
  status: string;
  patch?: string;
  additions?: number;
  deletions?: number;
  changes?: number;
}): PrFileDiff {
  const filePath = toPosixPath(file.filename);
  const commentableLines = parsePatchRightLines(file.patch);
  const totalChanges = (file.changes ?? 0) + (file.additions ?? 0) + (file.deletions ?? 0);

  let classification: PrFileClassification = 'diff';
  let isBinary = false;

  if (file.status === 'removed') {
    classification = 'removed';
  } else if (file.patch === undefined) {
    if (file.status === 'renamed' && totalChanges === 0) {
      classification = 'renamed';
    } else if (totalChanges > 0) {
      classification = 'patch-omitted';
    } else {
      isBinary = true;
      classification = 'binary';
    }
  } else if (commentableLines.size === 0) {
    classification = 'deletions-only';
  }

  return {
    filePath,
    status: file.status,
    isBinary,
    classification,
    commentableLines,
  };
}
