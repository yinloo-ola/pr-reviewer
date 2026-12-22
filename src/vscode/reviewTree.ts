import * as path from 'node:path';
import * as vscode from 'vscode';
import type { MappedLineRange } from '../core/lineMap';
import type { FileReviewSummary, LineRange, PrFileClassification, ReviewStatus } from '../core/types';
import { rangesSignature } from './decorations';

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

function fileCollapsibleState(summary: FileReviewSummary): vscode.TreeItemCollapsibleState {
  if (hasUnreviewedRanges(summary)) return vscode.TreeItemCollapsibleState.Collapsed;
  return vscode.TreeItemCollapsibleState.None;
}

export class FileNode extends vscode.TreeItem {
  summary!: FileReviewSummary;

  constructor(summary: FileReviewSummary, unreviewedCount: number) {
    super(path.posix.basename(summary.filePath));
    this.id = `file:${summary.filePath}`;
    this.contextValue = 'reviewFile';
    this.command = {
      command: 'prReview.openUnreviewed',
      title: 'Open File Review Status',
      arguments: [summary.filePath],
    };
    this.show(summary, unreviewedCount);
  }

  // Updated in place: VS Code refreshes only the tree item object it was given.
  show(summary: FileReviewSummary, unreviewedCount: number): void {
    this.summary = summary;
    const tag = zeroLineTag(summary.classification);
    this.description = tag ?? diffProgressText(summary, unreviewedCount);
    this.tooltip = tag ? zeroLineTooltip(summary, tag) : diffTooltip(summary);
    this.iconPath = statusIcon(summary.status);
    this.collapsibleState = fileCollapsibleState(summary);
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

export class FolderNode extends vscode.TreeItem {
  constructor(
    label: string,
    public readonly status: ReviewStatus,
    public readonly folderPath: string,
    public readonly files: FileReviewSummary[],
    progress: FolderProgress
  ) {
    super(label, vscode.TreeItemCollapsibleState.Expanded);
    this.id = `folder:${status}:${folderPath}`;
    this.contextValue = 'reviewFolder';
    this.iconPath = new vscode.ThemeIcon('folder');
    this.description = `${progress.reviewed}/${progress.total}`;
    this.tooltip = `${folderPath}: ${progress.reviewed} of ${progress.total} files reviewed`;
  }
}

type TreeNode = GroupNode | FolderNode | FileNode | RangeNode;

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

function formatDisplaySignature(summary: FileReviewSummary, mapped: readonly MappedLineRange[]): string {
  const ranges = rangesSignature(mapped.map(({ displayRange }) => displayRange));
  return `${summary.status}:${summary.reviewedLines}/${summary.totalLines}:${ranges}`;
}

interface TreeDriftAdapter {
  displayRangesOf(filePath: string, prRanges: readonly LineRange[]): MappedLineRange[];
  ensureFileMapped(filePath: string): Promise<void>;
}

export class ReviewTreeProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<TreeNode | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private cachedGroups: GroupNode[] = [];
  private wholePrFolderProgress = new Map<string, FolderProgress>();
  private readonly expandingFiles = new Set<string>();
  private readonly lastDisplaySigByFile = new Map<string, string>();
  // The FileNode last handed to VS Code per file, and the newest summary: folders keep the summaries they were built with.
  private readonly shownFileNodes = new Map<string, FileNode>();
  private readonly latestSummaries = new Map<string, FileReviewSummary>();

  constructor(
    private readonly getSummaries: () => Promise<FileReviewSummary[]>,
    private readonly onLoaded: (summaries: readonly FileReviewSummary[]) => void,
    private readonly drift: TreeDriftAdapter
  ) {}

  get hasLoaded(): boolean {
    return this.cachedGroups.length > 0;
  }

  isExpanding(filePath: string): boolean {
    return this.expandingFiles.has(filePath);
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  clearCache(): void {
    this.cachedGroups = [];
    this.wholePrFolderProgress.clear();
    this.lastDisplaySigByFile.clear();
    this.shownFileNodes.clear();
    this.latestSummaries.clear();
  }

  refreshForFile(updatedSummary: FileReviewSummary, { onlyIfDisplayChanged = false } = {}): void {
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
    const sig = formatDisplaySignature(updatedSummary, mapped);
    if (onlyIfDisplayChanged && this.lastDisplaySigByFile.get(updatedSummary.filePath) === sig) return;
    this.lastDisplaySigByFile.set(updatedSummary.filePath, sig);
    this.keepLatest(unchangedGroup, updatedSummary);
    // Same status, so group and folder counts are unchanged: only this file's row and ranges are redrawn.
    shownNode.show(updatedSummary, mapped.length);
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
    if (!element) return this.loadStatusGroups();
    if (element instanceof GroupNode) return this.childrenOf(element.status, '', element.files);
    if (element instanceof FolderNode) return this.childrenOf(element.status, element.folderPath, element.files);
    if (element instanceof FileNode && hasUnreviewedRanges(element.summary)) {
      const { filePath, unreviewedRanges } = element.summary;
      await this.ensureMappedDuringExpand(filePath);
      return this.drift
        .displayRangesOf(filePath, unreviewedRanges)
        .map(({ displayRange, prRange }) => new RangeNode(filePath, displayRange, prRange));
    }
    return [];
  }

  private async ensureMappedDuringExpand(filePath: string): Promise<void> {
    this.expandingFiles.add(filePath);
    try {
      await this.drift.ensureFileMapped(filePath);
    } finally {
      this.expandingFiles.delete(filePath);
    }
  }

  private async loadStatusGroups(): Promise<GroupNode[]> {
    const summaries = await this.getSummaries();
    this.lastDisplaySigByFile.clear();
    this.shownFileNodes.clear();
    this.latestSummaries.clear();
    this.cachedGroups = groupByStatus(summaries);
    this.wholePrFolderProgress = countFolderProgress(summaries);
    this.onLoaded(summaries);
    return this.cachedGroups;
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
    this.lastDisplaySigByFile.set(summary.filePath, formatDisplaySignature(summary, mapped));
    const node = new FileNode(summary, mapped.length);
    this.shownFileNodes.set(summary.filePath, node);
    return node;
  }

  private folderNode(status: ReviewStatus, parentDir: string, folder: string, files: FileReviewSummary[]): FolderNode {
    const { folderPath, suffix } = collapseSingleChildChain(joinFolder(parentDir, folder), files);
    const progress = this.wholePrFolderProgress.get(folderPath) ?? { reviewed: 0, total: files.length };
    return new FolderNode(folder + suffix, status, folderPath, files, progress);
  }
}
