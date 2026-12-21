export interface LineRange {
  startLine: number;
  endLine: number;
}

export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

export interface PendingComment {
  id: string;
  filePath: string;
  line: number;
  body: string;
  /** Set once posted to GitHub: shown read-only for the session, never stored or submitted. */
  url?: string;
  /** The PR's new head changed this line, so the number may now point at other code: submit stops on it. */
  lineChanged?: boolean;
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
  classification: PrFileClassification;
  changedLines: Set<number>;
  /** RIGHT-side `+` and context lines: the only lines GitHub accepts comments on. */
  commentableLines: Set<number>;
  previousPath?: string;
}

export interface PrSummary {
  pullNumber: number;
  title: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  baseSha?: string;
  headOwner?: string;
  /** GraphQL id, needed to tick GitHub's per-file "Viewed" box. */
  nodeId?: string;
}

export interface PrContext extends PrSummary {
  owner: string;
  repo: string;
  files: Map<string, PrFileDiff>;
  /** GitHub listed only its first 3000 files; the PR has more. */
  filesTruncated?: boolean;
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
}

export interface PrReviewState {
  headSha?: string;
  reviewedByFile: Record<string, LineRange[]>;
  wholeFileReviewed: Record<string, boolean>;
  pendingComments: PendingComment[];
}
