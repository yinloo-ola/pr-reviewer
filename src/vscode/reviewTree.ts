import * as path from 'node:path';
import * as vscode from 'vscode';
import { buildCallTrees, reachableByCaller, type CallGroup, type CallRow } from '../core/callTree';
import { isInlineThread } from '../core/githubClient';
import type { MappedLineRange } from '../core/lineMap';
import type {
  AiDraftComment,
  FileReviewSummary,
  LineRange,
  PrCommentsSnapshot,
  PrFileClassification,
  PrGeneralComment,
  PrReviewThread,
  ReviewStatus,
  TriageTier,
  WalkthroughPlan,
  WalkthroughUnit,
} from '../core/types';
import { coversLine } from '../core/walkthroughGuide';
import { truncatePreview } from './commentHost';
import { rangesSignature } from './decorations';
import type { UnitProgressInfo } from './walkthroughEditorUi';

export type SidebarViewMode = 'walkthrough' | 'files';
const WALKTHROUGH_GROUP_LABELS: Record<TriageTier, string> = {
  must: 'Must Review',
  review: 'Review',
  skip: 'Safe to Skip',
};

function walkthroughGroupIcon(tier: TriageTier): vscode.ThemeIcon {
  if (tier === 'must') return new vscode.ThemeIcon('flame', new vscode.ThemeColor('prReview.mustReviewForeground'));
  if (tier === 'review') return new vscode.ThemeIcon('warning', new vscode.ThemeColor('prReview.unreviewedForeground'));
  return new vscode.ThemeIcon('pass', new vscode.ThemeColor('prReview.safeToSkipForeground'));
}

export class TriageGroupNode extends vscode.TreeItem {
  constructor(
    public readonly group: CallGroup,
    /** Every row of this priority, including those nested in other groups: what the bulk action marks. */
    public readonly units: WalkthroughUnit[]
  ) {
    super(
      `${WALKTHROUGH_GROUP_LABELS[group.tier]} (${group.count})`,
      group.rows.length === 0
        ? vscode.TreeItemCollapsibleState.None
        : group.tier === 'skip'
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.Expanded
    );
    this.id = `triageGroup:${group.tier}`;
    this.contextValue = group.tier === 'skip' ? 'triageGroupSkip' : 'triageGroup';
    this.iconPath = walkthroughGroupIcon(group.tier);
    if (group.rows.length === 0) this.description = 'inside other trees';
  }
}

function unitIcon(unit: WalkthroughUnit, progress: UnitProgressInfo): vscode.ThemeIcon {
  if (progress.isReviewed) return new vscode.ThemeIcon('check', new vscode.ThemeColor('testing.iconPassed'));
  if (unit.isMain) return new vscode.ThemeIcon('star-full', new vscode.ThemeColor('prReview.mustReviewForeground'));
  if (progress.reviewedLines > 0) {
    return new vscode.ThemeIcon('warning', new vscode.ThemeColor('editorWarning.foreground'));
  }
  return new vscode.ThemeIcon('circle-outline', new vscode.ThemeColor('descriptionForeground'));
}

function unitContextValue(progress: UnitProgressInfo): string {
  if (progress.isReviewed) return 'reviewUnitReviewed';
  if (progress.reviewedLines > 0) return 'reviewUnitPartial';
  return 'reviewUnitUnreviewed';
}

function unitTierLabel(tier: TriageTier): string {
  if (tier === 'must') return 'Must Review';
  if (tier === 'skip') return 'Safe to Skip';
  return 'Review';
}

function formatUnitTooltip(unit: WalkthroughUnit, progress: UnitProgressInfo): vscode.MarkdownString {
  const confNote =
    unit.source === 'ai' && unit.confidence !== undefined
      ? ` · AI ${Math.round(unit.confidence * 100)}%`
      : unit.source === 'rule'
        ? ' · Deterministic rule'
        : '';
  const staleNote = unit.isStale ? ' *(guide outdated for current head)*' : '';
  const lines = [
    `**${unit.symbol}** — ${unitTierLabel(unit.tier)}${confNote}${staleNote}`,
    '',
    `\`${unit.filePath}\` · ${progress.reviewedLines}/${progress.totalLines} lines reviewed`,
    '',
    unit.reason,
  ];
  for (const note of unit.notes ?? []) if (note !== unit.reason) lines.push('', note);
  if (unit.detail) lines.push('', unit.detail);
  if (unit.related && unit.related.length > 0) lines.push('', `_Related:_ ${unit.related.join(', ')}`);
  return new vscode.MarkdownString(lines.join('\n'));
}

/** The functions a row reaches: how many of them are reviewed. */
interface BelowProgress {
  done: number;
  total: number;
}

// Entry points open one level; what is below them opens on demand, and finished trees close.
function rowState(
  parent: TriageGroupNode | WalkthroughUnitNode,
  row: CallRow,
  finished: boolean
): vscode.TreeItemCollapsibleState {
  if (row.children.length === 0) return vscode.TreeItemCollapsibleState.None;
  return parent instanceof TriageGroupNode && !finished
    ? vscode.TreeItemCollapsibleState.Expanded
    : vscode.TreeItemCollapsibleState.Collapsed;
}

export class WalkthroughUnitNode extends vscode.TreeItem {
  readonly unit: WalkthroughUnit;

  constructor(
    public readonly parent: TriageGroupNode | WalkthroughUnitNode,
    public readonly row: CallRow,
    progress: UnitProgressInfo,
    below: BelowProgress,
    draftCount: number,
    threadCount: number
  ) {
    const { unit } = row;
    const finished = progress.isReviewed && below.done === below.total;
    super(unit.shortLabel, rowState(parent, row, finished));
    this.unit = unit;
    // One function can be in several places, so the id is the path to it. The host remembers open
    // rows by id, so a row that gains callees, or is finished and should close, needs a new one.
    const above = parent instanceof TriageGroupNode ? 'unit:' : `${parent.id}>`;
    const state = row.children.length === 0 ? '' : finished ? '~' : '+';
    this.id = `${above}${unit.id}${state}`;
    this.contextValue = unitContextValue(progress);
    this.iconPath = unitIcon(unit, progress);
    const fileBase = path.posix.basename(unit.filePath);
    const linePart = progress.totalLines > 0 ? ` · ${progress.reviewedLines}/${progress.totalLines}` : '';
    const draftPart = draftCount > 0 ? ` · ✦ ${draftCount}` : '';
    const commentPart = commentBadgeText(threadCount);
    const notePart = row.notes.map((note) => ` · ${note}`).join('');
    const riskPart = unit.risk === undefined ? '' : ` · risk ${unit.risk.toFixed(1)}/4`;
    const belowPart =
      below.total > 0 && (progress.isReviewed || below.done > 0) ? ` · ${below.done}/${below.total} below` : '';
    this.description = `${fileBase}${linePart}${riskPart}${belowPart}${notePart}${draftPart}${commentPart}`;
    this.tooltip = formatUnitTooltip(unit, progress);
    this.command = {
      command: 'prReview.openWalkthroughUnit',
      title: 'Open Review Unit',
      // `true`: the clicked row stays selected, even if the function is also listed elsewhere.
      arguments: [unit.id, true],
    };
  }
}

const ZERO_LINE_LABELS: Record<Exclude<PrFileClassification, 'diff'>, string> = {
  removed: 'deleted',
  binary: 'binary',
  renamed: 'renamed',
  'deletions-only': 'deletions-only',
  'patch-omitted': 'diff omitted',
};

const GROUP_LABELS: Record<ReviewStatus, string> = {
  partial: 'Partially Reviewed',
  unreviewed: 'Not Reviewed',
  reviewed: 'Reviewed',
};

const GROUP_ORDER: ReviewStatus[] = ['partial', 'unreviewed', 'reviewed'];

interface FolderProgress {
  reviewed: number;
  total: number;
}

function groupCollapsibleState(status: ReviewStatus): vscode.TreeItemCollapsibleState {
  if (status === 'reviewed') return vscode.TreeItemCollapsibleState.Collapsed;
  return vscode.TreeItemCollapsibleState.Expanded;
}

class GroupNode extends vscode.TreeItem {
  constructor(
    public readonly status: ReviewStatus,
    public readonly files: FileReviewSummary[]
  ) {
    super(`${GROUP_LABELS[status]} (${files.length})`, groupCollapsibleState(status));
    this.id = `group:${status}`;
    this.contextValue = 'reviewGroup';
  }
}

function hasUnreviewedRanges(summary: FileReviewSummary): boolean {
  return summary.status !== 'reviewed' && summary.unreviewedRanges.length > 0;
}

function commentBadgeText(threadCount: number): string {
  return threadCount > 0 ? ` · 💬 ${threadCount}` : '';
}

function singleLinePreview(body: string, maxChars = 48): string {
  const collapsed = body.replace(/\s+/g, ' ').trim();
  return truncatePreview(collapsed || '(no text)', maxChars);
}

function authorLabel(author: string, isMine: boolean): string {
  return isMine ? `${author} (you)` : author;
}

function reviewStateLabel(state: string | undefined): string | undefined {
  if (!state) return undefined;
  if (state === 'APPROVED') return 'approved';
  if (state === 'CHANGES_REQUESTED') return 'changes requested';
  if (state === 'COMMENTED') return 'commented';
  if (state === 'DISMISSED') return 'dismissed';
  return state.toLowerCase();
}

function formatThreadTooltip(thread: PrReviewThread): vscode.MarkdownString {
  const headerTags: string[] = [];
  if (thread.isOutdated) headerTags.push('outdated');
  if (thread.subjectType === 'FILE') headerTags.push('file comment');
  if (thread.diffSide === 'LEFT') headerTags.push('base side');
  const header = headerTags.length > 0 ? `_(${headerTags.join(', ')})_\n\n` : '';
  const entries = thread.comments.map((entry) => {
    const date = entry.createdAt ? ` · ${entry.createdAt.slice(0, 10)}` : '';
    return `**${authorLabel(entry.author, entry.isMine)}**${date}\n\n${entry.body}`;
  });
  return new vscode.MarkdownString(header + entries.join('\n\n---\n\n'));
}

function summarizeFileCommentsTooltip(threads: readonly PrReviewThread[]): string {
  if (threads.length === 0) return '';
  const authors = [...new Set(threads.map((thread) => {
    const first = thread.comments[0];
    return first ? authorLabel(first.author, first.isMine) : undefined;
  }).filter((name): name is string => Boolean(name)))];
  const outdatedCount = threads.filter((thread) => thread.isOutdated).length;
  const noun = threads.length === 1 ? 'thread' : 'threads';
  const outdatedNote = outdatedCount > 0 ? `, ${outdatedCount} outdated` : '';
  return ` — ${threads.length} comment ${noun} (${authors.join(', ')}${outdatedNote})`;
}

function zeroLineTag(classification: FileReviewSummary['classification']): string | undefined {
  if (classification === 'diff' || classification === 'offline') return undefined;
  return ZERO_LINE_LABELS[classification];
}

function reviewedPercent(summary: FileReviewSummary): number {
  if (summary.totalLines <= 0) return 0;
  return Math.round((summary.reviewedLines / summary.totalLines) * 100);
}

function diffProgressText(summary: FileReviewSummary, unreviewedCount: number): string {
  if (summary.status === 'reviewed') return '100%';
  return `${reviewedPercent(summary)}% (${unreviewedCount} unreviewed)`;
}

function zeroLineTooltip(summary: FileReviewSummary, tag: string): string {
  const reviewState = summary.status === 'reviewed' ? 'marked reviewed' : 'not reviewed';
  return `${summary.filePath} (${tag}) — ${reviewState}`;
}

function diffTooltip(summary: FileReviewSummary): string {
  return `${summary.filePath} — ${summary.reviewedLines}/${summary.totalLines} lines reviewed`;
}

function statusIcon(status: ReviewStatus): vscode.ThemeIcon {
  if (status === 'reviewed') return new vscode.ThemeIcon('check', new vscode.ThemeColor('testing.iconPassed'));
  if (status === 'partial') return new vscode.ThemeIcon('warning', new vscode.ThemeColor('editorWarning.foreground'));
  return new vscode.ThemeIcon('circle-outline', new vscode.ThemeColor('descriptionForeground'));
}

function fileCollapsibleState(summary: FileReviewSummary, commentCount: number): vscode.TreeItemCollapsibleState {
  if (hasUnreviewedRanges(summary) || commentCount > 0) return vscode.TreeItemCollapsibleState.Collapsed;
  return vscode.TreeItemCollapsibleState.None;
}

function fileContextValue(status: ReviewStatus): string {
  if (status === 'partial') return 'reviewFilePartial';
  if (status === 'reviewed') return 'reviewFileReviewed';
  return 'reviewFileUnreviewed';
}

export class FileNode extends vscode.TreeItem {
  summary!: FileReviewSummary;

  constructor(summary: FileReviewSummary, unreviewedCount: number, threads: readonly PrReviewThread[] = []) {
    super(path.posix.basename(summary.filePath));
    this.id = `file:${summary.filePath}`;
    this.command = {
      command: 'prReview.openUnreviewed',
      title: 'Open File Review Status',
      arguments: [summary.filePath],
    };
    this.show(summary, unreviewedCount, threads);
  }

  // Updated in place: VS Code refreshes only the tree item object it was given.
  show(summary: FileReviewSummary, unreviewedCount: number, threads: readonly PrReviewThread[] = []): void {
    this.summary = summary;
    this.contextValue = fileContextValue(summary.status);
    const tag = zeroLineTag(summary.classification);
    const baseDescription = tag ?? diffProgressText(summary, unreviewedCount);
    this.description = `${baseDescription}${commentBadgeText(threads.length)}`;
    const baseTooltip = tag ? zeroLineTooltip(summary, tag) : diffTooltip(summary);
    this.tooltip = `${baseTooltip}${summarizeFileCommentsTooltip(threads)}`;
    this.iconPath = statusIcon(summary.status);
    this.collapsibleState = fileCollapsibleState(summary, threads.length);
  }
}

function rangeLabel(range: LineRange): string {
  if (range.startLine === range.endLine) return `Line ${range.startLine}`;
  return `Lines ${range.startLine}–${range.endLine}`;
}

function rangeNodeId(filePath: string, displayRange: LineRange, prRange: LineRange): string {
  const base = `range:${filePath}:${displayRange.startLine}-${displayRange.endLine}`;
  const isUnshifted = displayRange.startLine === prRange.startLine && displayRange.endLine === prRange.endLine;
  return isUnshifted ? base : `${base}@${prRange.startLine}-${prRange.endLine}`;
}

class RangeNode extends vscode.TreeItem {
  constructor(filePath: string, displayRange: LineRange, prRange: LineRange) {
    super(rangeLabel(displayRange), vscode.TreeItemCollapsibleState.None);
    this.id = rangeNodeId(filePath, displayRange, prRange);
    this.description = 'Unreviewed';
    this.contextValue = 'reviewRange';
    this.iconPath = new vscode.ThemeIcon('arrow-right');
    this.command = {
      command: 'prReview.openUnreviewed',
      title: 'Jump to Unreviewed Range',
      arguments: [filePath, prRange],
    };
  }
}

function threadLocationLabel(thread: PrReviewThread): string {
  if (thread.subjectType === 'FILE') return 'File';
  if (thread.isOutdated) {
    return thread.originalLine ? `Line ${thread.originalLine} (outdated)` : 'Outdated';
  }
  if (thread.diffSide === 'LEFT') {
    const line = thread.line ?? thread.originalLine;
    return line ? `Base line ${line}` : 'Base';
  }
  const line = thread.line ?? thread.originalLine;
  return line ? `Line ${line}` : 'Comment';
}

export interface PrCommentOpenTarget {
  kind: 'thread' | 'general';
  filePath?: string;
  line?: number;
  isOutdated?: boolean;
  /** 'base': `line` is a line of the base file, not of the PR file. */
  side?: 'base';
  commentId?: string;
  url?: string;
}

class ReviewThreadNode extends vscode.TreeItem {
  constructor(thread: PrReviewThread) {
    const first = thread.comments[0]!;
    const inline = isInlineThread(thread);
    const author = authorLabel(first.author, first.isMine);
    super(`${threadLocationLabel(thread)} · ${author}`, vscode.TreeItemCollapsibleState.None);
    this.id = `thread:${thread.id}`;
    this.contextValue = 'reviewCommentThread';
    const replySuffix = thread.comments.length > 1 ? ` (+${thread.comments.length - 1})` : '';
    this.description = `${singleLinePreview(first.body)}${replySuffix}`;
    this.tooltip = formatThreadTooltip(thread);
    this.iconPath = inline
      ? new vscode.ThemeIcon('comment')
      : new vscode.ThemeIcon('comment-unresolved', new vscode.ThemeColor('descriptionForeground'));
    const onBaseSide = thread.diffSide === 'LEFT';
    // A current base-side thread is jumped to by its own line only.
    const line = onBaseSide && !thread.isOutdated ? thread.line : thread.line ?? thread.originalLine;
    const target: PrCommentOpenTarget = {
      kind: 'thread',
      filePath: thread.filePath,
      ...(line ? { line } : {}),
      ...(onBaseSide ? { side: 'base' as const } : {}),
      ...(thread.isOutdated ? { isOutdated: true } : {}),
      ...(first.url ? { url: first.url } : {}),
    };
    this.command = {
      command: 'prReview.openPrComment',
      title: 'Open Review Comment',
      arguments: [target],
    };
  }
}

function generalCommentIcon(comment: PrGeneralComment): vscode.ThemeIcon {
  if (comment.kind === 'review') {
    if (comment.state === 'APPROVED') {
      return new vscode.ThemeIcon('check', new vscode.ThemeColor('testing.iconPassed'));
    }
    if (comment.state === 'CHANGES_REQUESTED') {
      return new vscode.ThemeIcon('request-changes', new vscode.ThemeColor('editorWarning.foreground'));
    }
  }
  return new vscode.ThemeIcon('comment');
}

class GeneralCommentNode extends vscode.TreeItem {
  constructor(comment: PrGeneralComment) {
    const author = authorLabel(comment.author, comment.isMine);
    const stateTag = comment.kind === 'review' ? reviewStateLabel(comment.state) : undefined;
    super(stateTag ? `${author} · ${stateTag}` : author, vscode.TreeItemCollapsibleState.None);
    this.id = `general:${comment.id}`;
    this.contextValue = 'reviewGeneralComment';
    this.description = comment.body.trim() ? singleLinePreview(comment.body) : '';
    const date = comment.createdAt ? ` · ${comment.createdAt.slice(0, 10)}` : '';
    const heading = stateTag ? `**${author}** (${stateTag})${date}` : `**${author}**${date}`;
    const cleanedBody = comment.body.trim();
    this.tooltip = new vscode.MarkdownString(cleanedBody ? `${heading}\n\n${cleanedBody}` : heading);
    this.iconPath = generalCommentIcon(comment);
    const target: PrCommentOpenTarget = {
      kind: 'general',
      commentId: comment.id,
      ...(comment.url ? { url: comment.url } : {}),
    };
    this.command = {
      command: 'prReview.openPrComment',
      title: 'Open Comment',
      arguments: [target],
    };
  }
}

class GeneralCommentsGroupNode extends vscode.TreeItem {
  constructor(public readonly comments: readonly PrGeneralComment[]) {
    super(`General Comments (${comments.length})`, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = 'group:generalComments';
    this.contextValue = 'reviewGeneralCommentsGroup';
    this.iconPath = new vscode.ThemeIcon('comment-discussion');
  }
}

export class FolderNode extends vscode.TreeItem {
  constructor(
    label: string,
    public readonly status: ReviewStatus,
    public readonly folderPath: string,
    public readonly files: FileReviewSummary[],
    progress: FolderProgress,
    commentCount = 0
  ) {
    super(label, vscode.TreeItemCollapsibleState.Expanded);
    this.id = `folder:${status}:${folderPath}`;
    this.contextValue = 'reviewFolder';
    this.iconPath = new vscode.ThemeIcon('folder');
    this.description = `${progress.reviewed}/${progress.total}${commentBadgeText(commentCount)}`;
    const commentNote = commentCount > 0 ? ` · ${commentCount} comment thread(s)` : '';
    this.tooltip = `${folderPath}: ${progress.reviewed} of ${progress.total} files reviewed${commentNote}`;
  }
}

type TreeNode =
  | GroupNode
  | TriageGroupNode
  | WalkthroughUnitNode
  | GeneralCommentsGroupNode
  | FolderNode
  | FileNode
  | RangeNode
  | ReviewThreadNode
  | GeneralCommentNode;

function pathBelow(dir: string, filePath: string): string {
  return dir ? filePath.slice(dir.length + 1) : filePath;
}

function firstFolderOf(relativePath: string): string | undefined {
  const slash = relativePath.indexOf('/');
  return slash < 0 ? undefined : relativePath.slice(0, slash);
}

function joinFolder(parentDir: string, folder: string): string {
  return parentDir ? `${parentDir}/${folder}` : folder;
}

function onlySubfolderHoldingAll(dir: string, files: FileReviewSummary[]): string | undefined {
  let shared: string | undefined;
  for (const file of files) {
    const folder = firstFolderOf(pathBelow(dir, file.filePath));
    if (folder === undefined) return undefined;
    if (shared !== undefined && folder !== shared) return undefined;
    shared = folder;
  }
  return shared;
}

interface CollapsedFolder {
  folderPath: string;
  suffix: string;
}

function collapseSingleChildChain(startPath: string, files: FileReviewSummary[]): CollapsedFolder {
  let folderPath = startPath;
  let suffix = '';
  let next = onlySubfolderHoldingAll(folderPath, files);
  while (next) {
    folderPath += `/${next}`;
    suffix += `/${next}`;
    next = onlySubfolderHoldingAll(folderPath, files);
  }
  return { folderPath, suffix };
}

function splitByFirstFolder(dir: string, files: FileReviewSummary[]) {
  const directFiles: FileReviewSummary[] = [];
  const filesByFolder = new Map<string, FileReviewSummary[]>();
  for (const file of files) {
    const folder = firstFolderOf(pathBelow(dir, file.filePath));
    if (folder === undefined) {
      directFiles.push(file);
      continue;
    }
    let bucket = filesByFolder.get(folder);
    if (!bucket) {
      bucket = [];
      filesByFolder.set(folder, bucket);
    }
    bucket.push(file);
  }
  return { directFiles, filesByFolder };
}

function groupByStatus(summaries: FileReviewSummary[]): GroupNode[] {
  const groups: GroupNode[] = [];
  for (const status of GROUP_ORDER) {
    const files = summaries.filter((summary) => summary.status === status);
    if (files.length > 0) groups.push(new GroupNode(status, files));
  }
  return groups;
}

function ancestorFolders(filePath: string): string[] {
  const folders: string[] = [];
  for (let dir = path.posix.dirname(filePath); dir !== '.'; dir = path.posix.dirname(dir)) {
    folders.push(dir);
  }
  return folders;
}

function countFolderProgress(summaries: FileReviewSummary[]): Map<string, FolderProgress> {
  const progressByFolder = new Map<string, FolderProgress>();
  for (const summary of summaries) {
    for (const folder of ancestorFolders(summary.filePath)) {
      const progress = progressByFolder.get(folder) ?? { reviewed: 0, total: 0 };
      progress.total++;
      if (summary.status === 'reviewed') progress.reviewed++;
      progressByFolder.set(folder, progress);
    }
  }
  return progressByFolder;
}

function groupThreadsByFile(snapshot: PrCommentsSnapshot | undefined): Map<string, PrReviewThread[]> {
  const byFile = new Map<string, PrReviewThread[]>();
  if (!snapshot) return byFile;
  for (const thread of snapshot.threads) {
    let list = byFile.get(thread.filePath);
    if (!list) {
      list = [];
      byFile.set(thread.filePath, list);
    }
    list.push(thread);
  }
  return byFile;
}

function countFolderThreads(threadsByFile: Map<string, PrReviewThread[]>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [filePath, threads] of threadsByFile) {
    for (const folder of ancestorFolders(filePath)) {
      counts.set(folder, (counts.get(folder) ?? 0) + threads.length);
    }
  }
  return counts;
}

function formatDisplaySignature(summary: FileReviewSummary, mapped: readonly MappedLineRange[], threadCount: number): string {
  const ranges = rangesSignature(mapped.map(({ displayRange }) => displayRange));
  return `${summary.status}:${summary.reviewedLines}/${summary.totalLines}:${ranges}:c${threadCount}`;
}

interface TreeDriftAdapter {
  displayRangesOf(filePath: string, prRanges: readonly LineRange[]): MappedLineRange[];
  ensureFileMapped(filePath: string): Promise<void>;
}

interface TreeWalkthroughAdapter {
  getEffectiveViewMode(): SidebarViewMode;
  ensurePlan(): Promise<WalkthroughPlan | undefined>;
  unitProgress(unit: WalkthroughUnit): UnitProgressInfo;
  onWalkthroughLoaded(plan: WalkthroughPlan, reviewedUnits: number, criticalLeft: number): void;
}

function countDraftsInUnit(unit: WalkthroughUnit, drafts: readonly AiDraftComment[]): number {
  let count = 0;
  for (const draft of drafts) {
    if (draft.filePath === unit.filePath && coversLine(unit, draft.line)) {
      count++;
    }
  }
  return count;
}

function countThreadsInUnit(unit: WalkthroughUnit, threads: readonly PrReviewThread[]): number {
  let count = 0;
  for (const thread of threads) {
    const line = thread.line ?? thread.originalLine;
    if (line !== undefined && coversLine(unit, line)) count++;
  }
  return count;
}

export class ReviewTreeProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<TreeNode | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private cachedGroups: GroupNode[] = [];
  private cachedTriageGroups: TriageGroupNode[] = [];
  // Selecting a row (`reveal`) needs the very objects the host was given, so walkthrough nodes are
  // kept until the next full redraw.
  private rootLoad: Promise<TreeNode[]> | undefined;
  private reachable = new Map<string, WalkthroughUnit[]>();
  private readonly unitNodes = new Map<TriageGroupNode | WalkthroughUnitNode, WalkthroughUnitNode[]>();
  private activeWalkthroughDrafts: readonly AiDraftComment[] = [];
  private wholePrFolderProgress = new Map<string, FolderProgress>();
  private threadsByFile = new Map<string, PrReviewThread[]>();
  private folderThreadCounts = new Map<string, number>();
  private readonly expandingFiles = new Set<string>();
  private readonly lastDisplaySigByFile = new Map<string, string>();
  // The FileNode last handed to VS Code per file, and the newest summary: folders keep the summaries they were built with.
  private readonly shownFileNodes = new Map<string, FileNode>();
  private readonly latestSummaries = new Map<string, FileReviewSummary>();

  constructor(
    private readonly getSummaries: () => Promise<FileReviewSummary[]>,
    private readonly onLoaded: (summaries: readonly FileReviewSummary[]) => void,
    private readonly drift: TreeDriftAdapter,
    private readonly getPrComments: () => PrCommentsSnapshot | undefined = () => undefined,
    private readonly walkthrough?: TreeWalkthroughAdapter
  ) {}

  get hasLoaded(): boolean {
    return this.cachedGroups.length > 0 || this.cachedTriageGroups.length > 0;
  }

  isExpanding(filePath: string): boolean {
    return this.expandingFiles.has(filePath);
  }

  refresh(): void {
    this.forgetWalkthroughNodes();
    this._onDidChangeTreeData.fire();
  }

  private forgetWalkthroughNodes(): void {
    this.rootLoad = undefined;
    this.unitNodes.clear();
  }

  getParent(element: TreeNode): TreeNode | undefined {
    return element instanceof WalkthroughUnitNode ? element.parent : undefined;
  }

  /** The row where a unit's callees are listed, for `TreeView.reveal`. */
  async unitNode(unitId: string): Promise<WalkthroughUnitNode | undefined> {
    const pending = (await this.getChildren()).filter((node) => node instanceof TriageGroupNode) as Array<
      TriageGroupNode | WalkthroughUnitNode
    >;
    for (let next = pending.shift(); next; next = pending.shift()) {
      const children = this.walkthroughChildren(next);
      const found = children.find((child) => child.unit.id === unitId && child.row.home);
      if (found) return found;
      pending.push(...children);
    }
    return undefined;
  }

  clearCache(): void {
    this.forgetWalkthroughNodes();
    this.cachedGroups = [];
    this.cachedTriageGroups = [];
    this.activeWalkthroughDrafts = [];
    this.wholePrFolderProgress.clear();
    this.threadsByFile.clear();
    this.folderThreadCounts.clear();
    this.lastDisplaySigByFile.clear();
    this.shownFileNodes.clear();
    this.latestSummaries.clear();
  }

  refreshForFile(updatedSummary: FileReviewSummary, { onlyIfDisplayChanged = false } = {}): void {
    if (this.cachedTriageGroups.length > 0) {
      if (!onlyIfDisplayChanged) this.refresh();
      return;
    }
    const isUpdatedFile = (file: FileReviewSummary) => file.filePath === updatedSummary.filePath;
    const unchangedGroup = this.cachedGroups.find(
      (group) => group.status === updatedSummary.status && group.files.some(isUpdatedFile)
    );
    if (!unchangedGroup) {
      if (!onlyIfDisplayChanged) this._onDidChangeTreeData.fire();
      return;
    }
    const shownNode = this.shownFileNodes.get(updatedSummary.filePath);
    if (!shownNode) {
      // FileNode not rendered yet (collapsed folder or group): it will be built from the newest summary.
      this.keepLatest(unchangedGroup, updatedSummary);
      return;
    }
    const mapped = this.drift.displayRangesOf(updatedSummary.filePath, updatedSummary.unreviewedRanges);
    const fileThreads = this.threadsByFile.get(updatedSummary.filePath) ?? [];
    const sig = formatDisplaySignature(updatedSummary, mapped, fileThreads.length);
    if (onlyIfDisplayChanged && this.lastDisplaySigByFile.get(updatedSummary.filePath) === sig) return;
    this.lastDisplaySigByFile.set(updatedSummary.filePath, sig);
    this.keepLatest(unchangedGroup, updatedSummary);
    // Same status, so group and folder counts are unchanged: only this file's row and ranges are redrawn.
    shownNode.show(updatedSummary, mapped.length, fileThreads);
    this._onDidChangeTreeData.fire(shownNode);
  }

  private keepLatest(group: GroupNode, summary: FileReviewSummary): void {
    group.files[group.files.findIndex((file) => file.filePath === summary.filePath)] = summary;
    this.latestSummaries.set(summary.filePath, summary);
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    if (!element) return this.loadRoot();
    if (element instanceof TriageGroupNode || element instanceof WalkthroughUnitNode) {
      return this.walkthroughChildren(element);
    }
    if (element instanceof GroupNode) return this.childrenOf(element.status, '', element.files);
    if (element instanceof GeneralCommentsGroupNode) {
      return element.comments.map((comment) => new GeneralCommentNode(comment));
    }
    if (element instanceof FolderNode) return this.childrenOf(element.status, element.folderPath, element.files);
    if (element instanceof FileNode) return this.fileChildren(element);
    return [];
  }

  private loadRoot(): Promise<TreeNode[]> {
    if (this.rootLoad) return this.rootLoad;
    const load = this.loadRootNodes().then((nodes) => {
      // The Files view updates rows in place and must be rebuilt on every request.
      if (this.rootLoad === load && this.cachedTriageGroups.length === 0) this.rootLoad = undefined;
      return nodes;
    });
    this.rootLoad = load;
    load.catch(() => {
      if (this.rootLoad === load) this.rootLoad = undefined;
    });
    return load;
  }

  private walkthroughChildren(parent: TriageGroupNode | WalkthroughUnitNode): WalkthroughUnitNode[] {
    if (!this.walkthrough) return [];
    const shown = this.unitNodes.get(parent);
    if (shown) return shown;
    const rows = parent instanceof TriageGroupNode ? parent.group.rows : parent.row.children;
    const nodes = rows.map((row) => {
      const { unit } = row;
      const progress = this.walkthrough!.unitProgress(unit);
      const draftCount = countDraftsInUnit(unit, this.activeWalkthroughDrafts);
      const threadCount = countThreadsInUnit(unit, this.threadsByFile.get(unit.filePath) ?? []);
      const under = this.reachable.get(unit.id) ?? [];
      const done = under.filter((other) => this.walkthrough!.unitProgress(other).isReviewed).length;
      return new WalkthroughUnitNode(parent, row, progress, { done, total: under.length }, draftCount, threadCount);
    });
    this.unitNodes.set(parent, nodes);
    return nodes;
  }

  private async fileChildren(node: FileNode): Promise<TreeNode[]> {
    const { filePath, unreviewedRanges } = node.summary;
    const rangeNodes: TreeNode[] = [];
    if (hasUnreviewedRanges(node.summary)) {
      await this.ensureMappedDuringExpand(filePath);
      for (const { displayRange, prRange } of this.drift.displayRangesOf(filePath, unreviewedRanges)) {
        rangeNodes.push(new RangeNode(filePath, displayRange, prRange));
      }
    }
    const threadNodes = (this.threadsByFile.get(filePath) ?? []).map((thread) => new ReviewThreadNode(thread));
    return [...rangeNodes, ...threadNodes];
  }

  private async ensureMappedDuringExpand(filePath: string): Promise<void> {
    this.expandingFiles.add(filePath);
    try {
      await this.drift.ensureFileMapped(filePath);
    } finally {
      this.expandingFiles.delete(filePath);
    }
  }

  private async loadRootNodes(): Promise<TreeNode[]> {
    const summaries = await this.getSummaries();
    const prComments = this.getPrComments();
    this.threadsByFile = groupThreadsByFile(prComments);
    this.folderThreadCounts = countFolderThreads(this.threadsByFile);

    if (this.walkthrough) {
      const plan = await this.walkthrough.ensurePlan();
      if (plan && plan.units.length > 0 && this.walkthrough.getEffectiveViewMode() === 'walkthrough') {
        return this.buildWalkthroughRoot(plan, prComments);
      }
    }
    return this.buildFilesRoot(summaries, prComments);
  }

  private buildWalkthroughRoot(plan: WalkthroughPlan, prComments: PrCommentsSnapshot | undefined): TreeNode[] {
    this.cachedGroups = [];
    this.shownFileNodes.clear();
    this.latestSummaries.clear();
    this.lastDisplaySigByFile.clear();
    this.activeWalkthroughDrafts = plan.draftComments;

    const unitById = new Map(plan.units.map((unit) => [unit.id, unit]));
    this.reachable = new Map(
      [...reachableByCaller(plan.links ?? [])].map(([id, ids]) => [id, [...ids].flatMap((to) => unitById.get(to) ?? [])])
    );
    this.cachedTriageGroups = buildCallTrees(plan.units, plan.links ?? []).map(
      (group) => new TriageGroupNode(group, plan.units.filter((unit) => unit.tier === group.tier))
    );
    const left = plan.units.filter((unit) => !this.walkthrough!.unitProgress(unit).isReviewed);
    const reviewedCount = plan.units.length - left.length;
    const criticalLeft = left.filter((unit) => unit.tier !== 'skip').length;
    this.walkthrough!.onWalkthroughLoaded(plan, reviewedCount, criticalLeft);

    const generalComments = prComments?.generalComments ?? [];
    if (generalComments.length === 0) return this.cachedTriageGroups;
    return [...this.cachedTriageGroups, new GeneralCommentsGroupNode(generalComments)];
  }

  private buildFilesRoot(summaries: FileReviewSummary[], prComments: PrCommentsSnapshot | undefined): TreeNode[] {
    this.cachedTriageGroups = [];
    this.activeWalkthroughDrafts = [];
    this.lastDisplaySigByFile.clear();
    this.shownFileNodes.clear();
    this.latestSummaries.clear();
    this.cachedGroups = groupByStatus(summaries);
    this.wholePrFolderProgress = countFolderProgress(summaries);
    this.onLoaded(summaries);
    const generalComments = prComments?.generalComments ?? [];
    if (generalComments.length === 0) return this.cachedGroups;
    return [...this.cachedGroups, new GeneralCommentsGroupNode(generalComments)];
  }

  private childrenOf(status: ReviewStatus, dir: string, files: FileReviewSummary[]): TreeNode[] {
    const { directFiles, filesByFolder } = splitByFirstFolder(dir, files);
    const sortedFolders = [...filesByFolder.keys()].sort();
    const folderNodes = sortedFolders.map((folder) => this.folderNode(status, dir, folder, filesByFolder.get(folder)!));
    return [...folderNodes, ...directFiles.map((file) => this.fileNode(file))];
  }

  private fileNode(builtWith: FileReviewSummary): FileNode {
    const summary = this.latestSummaries.get(builtWith.filePath) ?? builtWith;
    const mapped = this.drift.displayRangesOf(summary.filePath, summary.unreviewedRanges);
    const fileThreads = this.threadsByFile.get(summary.filePath) ?? [];
    this.lastDisplaySigByFile.set(summary.filePath, formatDisplaySignature(summary, mapped, fileThreads.length));
    const node = new FileNode(summary, mapped.length, fileThreads);
    this.shownFileNodes.set(summary.filePath, node);
    return node;
  }

  private folderNode(status: ReviewStatus, parentDir: string, folder: string, files: FileReviewSummary[]): FolderNode {
    const { folderPath, suffix } = collapseSingleChildChain(joinFolder(parentDir, folder), files);
    const progress = this.wholePrFolderProgress.get(folderPath) ?? { reviewed: 0, total: files.length };
    const commentCount = this.folderThreadCounts.get(folderPath) ?? 0;
    return new FolderNode(folder + suffix, status, folderPath, files, progress, commentCount);
  }
}
