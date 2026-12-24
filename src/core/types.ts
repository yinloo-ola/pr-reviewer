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
  /** Git blob SHA from REST /pulls/{n}/files, used to recognize unchanged files across force-pushes. */
  blobSha?: string;
  /** Short hash of patch (when present) or non-patch identity fields, distinguishing shifted line numbers. */
  patchHash?: string;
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

export interface PrMergeBase {
  sha: string;
  base: string;
  head: string;
}

export interface PrContext extends PrSummary {
  owner: string;
  repo: string;
  files: Map<string, PrFileDiff>;
  /** GitHub listed only its first 3000 files; the PR has more. */
  filesTruncated?: boolean;
  /** Lazily resolved base...head merge-base bound to its (base, head) pair; never populated from compareHeads(). */
  mergeBase?: PrMergeBase;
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

export interface PrFileFingerprint {
  blobSha: string;
  patchHash?: string;
  wasFullyReviewed?: boolean;
}

export interface ViewedFilesSnapshot {
  headSha?: string;
  viewedPaths: Set<string>;
  dismissedPaths: Set<string>;
  complete: boolean;
}

export interface PrReviewState {
  headSha?: string;
  reviewedByFile: Record<string, LineRange[]>;
  wholeFileReviewed: Record<string, boolean>;
  fileFingerprints?: Record<string, PrFileFingerprint>;
  pendingComments: PendingComment[];
}

export interface PrCommentEntry {
  id: string;
  author: string;
  body: string;
  url: string;
  createdAt: string;
  isMine: boolean;
}

export interface PrReviewThread {
  id: string;
  filePath: string;
  /** Current 1-based line on the PR head when active on a line; undefined if outdated or file-level. */
  line?: number;
  originalLine?: number;
  diffSide?: 'LEFT' | 'RIGHT';
  subjectType?: 'LINE' | 'FILE';
  isResolved: boolean;
  isOutdated: boolean;
  comments: PrCommentEntry[];
}

export type GeneralCommentKind = 'comment' | 'review';

export interface PrGeneralComment extends PrCommentEntry {
  kind: GeneralCommentKind;
  /** For review summaries: APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED. */
  state?: string;
}

export interface PrCommentsSnapshot {
  viewerLogin?: string;
  /** Unresolved review threads (inline on current lines, plus outdated/file-level/LEFT-side threads). */
  threads: PrReviewThread[];
  /** General PR conversation comments and review summaries, oldest first. */
  generalComments: PrGeneralComment[];
}
