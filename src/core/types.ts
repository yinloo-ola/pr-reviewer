/** Canonical 1-based inclusive line range in a file. */
export interface LineRange {
  startLine: number;
  endLine: number;
}

export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

/** Queued inline review comment using 1-based RIGHT-side line numbers and repo-relative POSIX paths. */
export interface PendingComment {
  id: string;
  filePath: string;
  line: number;
  body: string;
}

export type PrFileClassification =
  | 'diff'
  | 'removed'
  | 'binary'
  | 'renamed'
  | 'deletions-only'
  | 'patch-omitted';

export interface PrFileDiff {
  filePath: string;
  status: 'added' | 'modified' | 'removed' | 'renamed' | string;
  isBinary: boolean;
  classification: PrFileClassification;
  /** Valid 1-based RIGHT-side line numbers that actually changed (`+` lines) and require review. */
  changedLines: Set<number>;
  /** Valid 1-based RIGHT-side commentable line numbers from unified diff hunks (`+` and `' '` context lines). */
  commentableLines: Set<number>;
}

export interface PrSummary {
  pullNumber: number;
  title: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  baseSha?: string;
  headOwner?: string;
}

export interface PrContext extends PrSummary {
  owner: string;
  repo: string;
  files: Map<string, PrFileDiff>;
}

export type ReviewStatus = 'reviewed' | 'partial' | 'unreviewed';

export interface FileReviewSummary {
  filePath: string;
  status: ReviewStatus;
  reviewedRanges: LineRange[];
  unreviewedRanges: LineRange[];
  totalLines: number;
  reviewedLines: number;
  classification: PrFileClassification | 'offline';
  wholeFileReviewed?: boolean;
}

export interface PrReviewState {
  headSha?: string;
  reviewedByFile: Record<string, LineRange[]>;
  wholeFileReviewed: Record<string, boolean>;
  pendingComments: PendingComment[];
}
