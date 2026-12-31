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

export type TriageTier = 'must' | 'review' | 'skip';
export type TriageSource = 'rule' | 'ai';
export type PrWalkthroughShape = 'flow' | 'refactor' | 'themes';

export interface TriageRange extends LineRange {
  tier: TriageTier;
  reason: string;
  source: TriageSource;
  confidence?: number;
}

export interface AiDraftComment {
  id: string;
  filePath: string;
  line: number;
  body: string;
  severity?: 'risk' | 'suggestion';
}

export interface WalkthroughUnit {
  /** The highest decision-model risk among the row's labels, 0 to 4. */
  risk?: number;
  id: string;
  filePath: string;
  symbol: string;
  shortLabel: string;
  range: LineRange;
  /** The lines the row covers, when they are not one block; see `spansOf`. */
  spans?: LineRange[];
  /** What the AI guide says about this row, most serious first. */
  notes?: string[];
  /** For a row that only holds a guide note on unchanged code: the lines a tick records. */
  noteLines?: LineRange;
  kind?: 'function' | 'method' | 'type' | 'test' | 'declaration' | 'imports' | 'other';
  changedRanges: LineRange[];
  tier: TriageTier;
  reason: string;
  detail?: string;
  source: TriageSource;
  confidence?: number;
  isMain?: boolean;
  related?: string[];
  triageRanges: TriageRange[];
  isStale?: boolean;
}

export interface PrWalkthroughGuideUnitV1 {
  /** 0 to 4; set only on decision-model labels, never read from a guide file. */
  risk?: number;
  id?: string;
  filePath: string;
  symbol: string;
  startLine: number;
  endLine: number;
  tier: TriageTier;
  confidence?: number;
  reason: string;
  detail?: string;
  isMain?: boolean;
  related?: string[];
  ranges?: Array<{
    startLine: number;
    endLine: number;
    tier: TriageTier;
    confidence?: number;
    reason: string;
  }>;
}

export interface PrWalkthroughGuideV1 {
  schemaVersion: 1;
  headSha: string;
  shape?: PrWalkthroughShape;
  summary?: string;
  units: PrWalkthroughGuideUnitV1[];
  draftComments?: AiDraftComment[];
}

/** A call from one changed function to another. Links are listed in the order the calls are written. */
export interface CallLink {
  from: string;
  to: string;
  /** Found by matching a unique name, not reported by a language server. */
  byName?: boolean;
  /** The unchanged function the call passes through, as `route()`. */
  via?: string;
  viaInterface?: boolean;
}

export interface WalkthroughPlan {
  prKey: string;
  headSha: string;
  source: 'rules' | 'ai';
  shape?: PrWalkthroughShape;
  summary?: string;
  guideStale?: boolean;
  units: WalkthroughUnit[];
  /** Calls between changed functions, for nesting them. */
  links?: CallLink[];
  /** Call lookups are still running: rows are flat, or nested by the previous plan's links. */
  findingCallers?: boolean;
  draftComments: AiDraftComment[];
}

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
  /** Stage-1 deterministic triage ranges computed from file metadata and patch hunks. */
  ruleTriage?: TriageRange[];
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
  dismissedAiDrafts?: string[];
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
