import * as path from 'node:path';
import * as vscode from 'vscode';
import type { FileReviewSummary, LineRange, PrFileClassification, ReviewStatus } from '../core/types';

const ZERO_LINE_LABELS: Record<Exclude<PrFileClassification, 'diff'>, string> = {
  removed: 'deleted',
  binary: 'binary',
  renamed: 'renamed',
  'deletions-only': 'deletions-only',
  'patch-omitted': 'diff omitted',
};

export class GroupNode extends vscode.TreeItem {
  constructor(
    public readonly status: ReviewStatus,
    public readonly files: FileReviewSummary[]
  ) {
    const labels: Record<ReviewStatus, string> = {
      partial: 'Partially Reviewed',
      unreviewed: 'Not Reviewed',
      reviewed: 'Reviewed',
    };
    super(
      `${labels[status]} (${files.length})`,
      status === 'reviewed'
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.Expanded
    );
    this.id = `group:${status}`;
    this.contextValue = 'reviewGroup';
  }
}

export class FileNode extends vscode.TreeItem {
  constructor(public readonly summary: FileReviewSummary) {
    super(
      path.posix.basename(summary.filePath),
      summary.status === 'partial'
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None
    );

    const dir = path.posix.dirname(summary.filePath);
    const dirLabel = dir === '.' ? '' : dir;

    if (summary.classification !== 'diff' && summary.classification !== 'offline') {
      const tag = ZERO_LINE_LABELS[summary.classification];
      this.description = dirLabel ? `${tag} · ${dirLabel}` : tag;
      this.tooltip = `${summary.filePath} (${tag}) — ${summary.status === 'reviewed' ? 'marked reviewed' : 'not reviewed'}`;
    } else {
      const pct = summary.totalLines > 0 ? Math.round((summary.reviewedLines / summary.totalLines) * 100) : 0;
      const statusText =
        summary.status === 'reviewed'
          ? '100%'
          : `${pct}% (${summary.unreviewedRanges.length} unreviewed)`;
      this.description = dirLabel ? `${statusText} · ${dirLabel}` : statusText;
      this.tooltip = `${summary.filePath} — ${summary.reviewedLines}/${summary.totalLines} lines reviewed`;
    }

    this.id = `file:${summary.filePath}`;
    this.contextValue = 'reviewFile';
    this.iconPath =
      summary.status === 'reviewed'
        ? new vscode.ThemeIcon('check', new vscode.ThemeColor('testing.iconPassed'))
        : summary.status === 'partial'
          ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('editorWarning.foreground'))
          : new vscode.ThemeIcon('circle-outline', new vscode.ThemeColor('descriptionForeground'));

    this.command = {
      command: 'prReview.openUnreviewed',
      title: 'Open File Review Status',
      arguments: [
        summary.filePath,
        undefined,
        summary.status,
        undefined,
        summary.classification,
      ],
    };
  }
}

export class RangeNode extends vscode.TreeItem {
  constructor(filePath: string, range: LineRange) {
    const label =
      range.startLine === range.endLine
        ? `Line ${range.startLine}`
        : `Lines ${range.startLine}–${range.endLine}`;
    super(label, vscode.TreeItemCollapsibleState.None);
    this.id = `range:${filePath}:${range.startLine}-${range.endLine}`;
    this.description = 'Unreviewed';
    this.contextValue = 'reviewRange';
    this.iconPath = new vscode.ThemeIcon('arrow-right');
    this.command = {
      command: 'prReview.openUnreviewed',
      title: 'Jump to Unreviewed Range',
      arguments: [filePath, undefined, 'partial', range, 'diff'],
    };
  }
}

type TreeNode = GroupNode | FileNode | RangeNode;

/** Sidebar TreeDataProvider grouping PR or local files by review completion status. */
export class ReviewTreeProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<TreeNode | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private cachedGroups: GroupNode[] = [];

  constructor(private readonly getSummaries: () => Promise<FileReviewSummary[]>) {}

  refresh(target?: TreeNode): void {
    this._onDidChangeTreeData.fire(target);
  }

  /** Updates a single file summary in place when its status group is unchanged, avoiding a full tree rebuild. */
  refreshForFile(updatedSummary: FileReviewSummary): void {
    const group = this.cachedGroups.find((g) => g.files.some((f) => f.filePath === updatedSummary.filePath));
    if (group && group.status === updatedSummary.status) {
      const idx = group.files.findIndex((f) => f.filePath === updatedSummary.filePath);
      if (idx >= 0) {
        group.files[idx] = updatedSummary;
        this._onDidChangeTreeData.fire(group);
        return;
      }
    }
    this._onDidChangeTreeData.fire();
  }

  getGroupForStatus(status: ReviewStatus): GroupNode | undefined {
    return this.cachedGroups.find((g) => g.status === status);
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    if (!element) {
      const summaries = await this.getSummaries();
      const partial = summaries.filter((s) => s.status === 'partial');
      const unreviewed = summaries.filter((s) => s.status === 'unreviewed');
      const reviewed = summaries.filter((s) => s.status === 'reviewed');

      const groups: GroupNode[] = [];
      if (partial.length > 0) groups.push(new GroupNode('partial', partial));
      if (unreviewed.length > 0) groups.push(new GroupNode('unreviewed', unreviewed));
      if (reviewed.length > 0) groups.push(new GroupNode('reviewed', reviewed));
      this.cachedGroups = groups;
      return groups;
    }

    if (element instanceof GroupNode) {
      return element.files.map((f) => new FileNode(f));
    }

    if (element instanceof FileNode && element.summary.status === 'partial') {
      return element.summary.unreviewedRanges.map((r) => new RangeNode(element.summary.filePath, r));
    }

    return [];
  }
}
