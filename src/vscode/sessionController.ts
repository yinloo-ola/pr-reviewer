import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { toPosixPath } from '../core/diff';
import { getLocalBranch, getRepoContext, normalizeRepoRelativePath, resolveRepoRoot, type RepoContext } from '../core/gitCli';
import { GitHubApiError, GitHubClient, validateCommentsAgainstPr } from '../core/githubClient';
import { computeContiguousFileSummary, computeFileSummary, normalizeSelectionToOneBased } from '../core/rangeMath';
import { localReviewKey, prReviewKey, ReviewStore } from '../core/reviewStore';
import type {
  FileReviewSummary,
  LineRange,
  PendingComment,
  PrContext,
  PrFileClassification,
  PrFileDiff,
  ReviewEvent,
  ReviewStatus,
} from '../core/types';
import { buildPrBaseUri, PR_BASE_SCHEME, PrBaseContentProvider } from './baseContentProvider';
import { CommentHost } from './commentHost';
import { DecorationManager, getAllOpenEditors } from './decorations';
import { detectPrSession, resolveActiveWorkspacePath, selectPrInteractively } from './prSession';
import { FileNode, ReviewTreeProvider } from './reviewTree';
import { createVscodeTokenResolver } from './tokenResolver';

function resolveDirectoryForTarget(targetPath: string): string {
  try {
    return statSync(targetPath).isDirectory() ? targetPath : path.dirname(targetPath);
  } catch {
    return path.dirname(targetPath);
  }
}

const PR_CACHE_KEY = 'prReview.prCache.v2';

interface CachedPrEntry {
  owner: string;
  repo: string;
  pullNumber: number;
  title: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  baseSha?: string;
  headOwner?: string;
  files: Array<{
    filePath: string;
    status: string;
    isBinary: boolean;
    classification: PrFileClassification;
    changedLines: number[];
    commentableLines: number[];
  }>;
}

function countFileLinesFast(fsPath: string): number {
  const buf = readFileSync(fsPath);
  if (buf.length === 0) return 1;
  let lines = 1;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) lines++;
  }
  return lines;
}

function serializePrContext(pr: PrContext): CachedPrEntry {
  return {
    owner: pr.owner,
    repo: pr.repo,
    pullNumber: pr.pullNumber,
    title: pr.title,
    headRef: pr.headRef,
    headSha: pr.headSha,
    baseRef: pr.baseRef,
    baseSha: pr.baseSha,
    headOwner: pr.headOwner,
    files: Array.from(pr.files.values()).map((f) => ({
      filePath: f.filePath,
      status: f.status,
      isBinary: f.isBinary,
      classification: f.classification,
      changedLines: Array.from(f.changedLines),
      commentableLines: Array.from(f.commentableLines),
    })),
  };
}

function deserializePrContext(cached: CachedPrEntry): PrContext {
  const files = new Map<string, PrFileDiff>();
  for (const f of cached.files) {
    files.set(f.filePath, {
      filePath: f.filePath,
      status: f.status,
      isBinary: f.isBinary,
      classification: f.classification,
      changedLines: new Set(f.changedLines),
      commentableLines: new Set(f.commentableLines),
    });
  }
  return {
    owner: cached.owner,
    repo: cached.repo,
    pullNumber: cached.pullNumber,
    title: cached.title,
    headRef: cached.headRef,
    headSha: cached.headSha,
    baseRef: cached.baseRef,
    baseSha: cached.baseSha,
    headOwner: cached.headOwner,
    files,
  };
}

/** Coordinates PR state, decorations, inline comments, and sidebar tree across VS Code host events. */
export class ReviewSessionController implements vscode.Disposable {
  private readonly workspaceState: vscode.Memento;
  private readonly store: ReviewStore;
  private readonly tokenResolver: ReturnType<typeof createVscodeTokenResolver>;
  private readonly githubClient: GitHubClient;
  private readonly decorations: DecorationManager;
  private readonly commentHost: CommentHost;
  private readonly baseProviderRegistered: boolean;
  readonly treeProvider: ReviewTreeProvider;

  private activePr: PrContext | undefined;
  private activeRepoRoot: string | undefined;
  private activeRepoContext: RepoContext | undefined;
  private activeBranch = 'HEAD';
  private detectedForBranchKey: string | undefined;
  private detectionPromise: Promise<void> | undefined;
  private readonly repoRootByDir = new Map<string, string>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(context: vscode.ExtensionContext) {
    this.workspaceState = context.workspaceState;
    this.store = new ReviewStore(context.workspaceState);
    this.tokenResolver = createVscodeTokenResolver(vscode, context);
    this.githubClient = new GitHubClient({
      getToken: () => this.tokenResolver.getToken(),
      onUnauthorized: () => this.tokenResolver.handleUnauthorized(),
    });

    this.decorations = new DecorationManager(
      (doc) => this.resolveUriFileKey(doc),
      {
        getReviewedRanges: (filePath) => this.store.getReviewedRanges(this.activeKey(), filePath),
        getUnreviewedRanges: (filePath) => this.getUnreviewedRangesForFile(filePath),
      }
    );

    this.commentHost = new CommentHost({
      resolveFileKey: (docOrUri) => this.resolveUriFileKey(docOrUri),
      resolveRepoRoot: () => this.activeRepoRoot ?? resolveActiveWorkspacePath(),
      getActivePr: () => this.activePr,
      getPendingComments: () => this.store.getPendingComments(this.activeKey()),
      onDeleteComment: async (commentId) => {
        await this.store.removePendingComment(this.activeKey(), commentId);
      },
    });

    this.treeProvider = new ReviewTreeProvider(() => this.getSummaries());

    const wsApi = vscode.workspace as Partial<typeof vscode.workspace>;
    if (typeof wsApi.registerTextDocumentContentProvider === 'function' && typeof vscode.Uri?.from === 'function') {
      const baseProvider = new PrBaseContentProvider(this.githubClient, () => this.activeRepoRoot);
      this.disposables.push(wsApi.registerTextDocumentContentProvider(PR_BASE_SCHEME, baseProvider));
      this.baseProviderRegistered = true;
    } else {
      this.baseProviderRegistered = false;
    }

    const treeView = vscode.window.createTreeView('prReview.reviewTree', {
      treeDataProvider: this.treeProvider,
      showCollapseAll: true,
    });

    this.disposables.push(
      this.decorations,
      this.commentHost,
      treeView,
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.refreshEditorVisuals();
        const fsPath = editor?.document.uri.scheme === 'file' ? editor.document.uri.fsPath : undefined;
        if (!fsPath) return;
        const dir = resolveDirectoryForTarget(fsPath);
        const cachedRoot = this.repoRootByDir.get(dir);
        if (cachedRoot !== undefined && cachedRoot === this.activeRepoRoot) return;
        const prevRoot = this.activeRepoRoot;
        void this.warmRepoForPath(fsPath).then((resolvedRoot) => {
          this.refreshEditorVisuals();
          if (resolvedRoot && resolvedRoot !== prevRoot) {
            this.treeProvider.refresh();
          }
        });
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => {
        this.refreshEditorVisuals();
      })
    );

    void this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath).then(() => {
      this.refreshEditorVisuals();
    });
    this.commentHost.syncAll();
  }

  private activeKey(): string {
    return this.activePr ? prReviewKey(this.activePr) : localReviewKey(this.activeBranch);
  }

  private resolveUriFileKey(docOrUri: vscode.TextDocument | vscode.Uri): string | undefined {
    const uri = 'uri' in docOrUri ? docOrUri.uri : docOrUri;
    if (uri.scheme && uri.scheme !== 'file') return undefined;
    const fsPath = uri.fsPath;
    if (!fsPath) return undefined;

    const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath ?? path.dirname(fsPath);
    const root = this.repoRootByDir.get(folder) ?? this.activeRepoRoot;
    if (root) {
      const rel = normalizeRepoRelativePath(root, fsPath);
      if (rel === '..' || rel.startsWith('../')) return undefined;
      return rel;
    }
    return toPosixPath(vscode.workspace.asRelativePath(uri));
  }

  private async warmRepoForPath(fsPath: string | undefined): Promise<string | undefined> {
    const target = fsPath ?? resolveActiveWorkspacePath();
    if (!target) return this.activeRepoRoot;
    const dir = resolveDirectoryForTarget(target);
    const cachedRoot = this.repoRootByDir.get(dir);
    if (cachedRoot) {
      if (cachedRoot !== this.activeRepoRoot) {
        this.switchRepoContext(cachedRoot, this.activeBranch, dir);
      }
      return cachedRoot;
    }

    try {
      const ctx = await getRepoContext(dir);
      this.switchRepoContext(ctx.repoRoot, ctx.branch, dir, ctx);
      return ctx.repoRoot;
    } catch {
      try {
        const root = await resolveRepoRoot(dir);
        const branch = await getLocalBranch(root).catch(() => 'HEAD');
        this.switchRepoContext(root, branch, dir, undefined);
        return root;
      } catch {
        return undefined;
      }
    }
  }

  private switchRepoContext(
    repoRoot: string,
    branch: string,
    queriedDir: string,
    repoCtx?: RepoContext
  ): void {
    if (this.activeRepoRoot && this.activeRepoRoot !== repoRoot) {
      this.activePr = undefined;
      this.detectedForBranchKey = undefined;
    }
    this.activeRepoRoot = repoRoot;
    this.activeBranch = branch;
    if (repoCtx) this.activeRepoContext = repoCtx;
    else if (this.activeRepoContext?.repoRoot !== repoRoot) this.activeRepoContext = undefined;

    this.repoRootByDir.set(queriedDir, repoRoot);
    for (const ws of vscode.workspace.workspaceFolders ?? []) {
      if (ws.uri.fsPath === queriedDir || queriedDir.startsWith(`${ws.uri.fsPath}${path.sep}`)) {
        this.repoRootByDir.set(ws.uri.fsPath, repoRoot);
      }
    }
  }

  private readCachedPr(branchKey: string): PrContext | undefined {
    const all = this.workspaceState.get<Record<string, CachedPrEntry>>(PR_CACHE_KEY, {});
    const entry = all[branchKey];
    return entry ? deserializePrContext(entry) : undefined;
  }

  private async writeCachedPr(branchKey: string, pr: PrContext): Promise<void> {
    const all = { ...this.workspaceState.get<Record<string, CachedPrEntry>>(PR_CACHE_KEY, {}) };
    all[branchKey] = serializePrContext(pr);
    await this.workspaceState.update(PR_CACHE_KEY, all);
  }

  private async ensurePrDetected(options: { allowInteractiveAuth: boolean }): Promise<void> {
    if (this.activePr) return;
    if (this.detectionPromise) {
      await this.detectionPromise;
      return;
    }

    this.detectionPromise = (async () => {
      try {
        await this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath);
        if (!this.activeRepoRoot) return;

        const branchKey = `${this.activeRepoRoot}:${this.activeBranch}`;
        if (this.detectedForBranchKey === branchKey) return;
        if (!options.allowInteractiveAuth && !(await this.tokenResolver.hasNonInteractiveToken())) return;

        // Stale-while-revalidate: render cached PR immediately if available, then refresh in background.
        const cachedPr = this.readCachedPr(branchKey);
        if (cachedPr) {
          this.activePr = cachedPr;
          this.detectedForBranchKey = branchKey;
          void this.refreshDetectedPrInBackground(branchKey);
          return;
        }

        const res = await detectPrSession(this.githubClient, undefined, this.activeRepoContext);
        this.detectedForBranchKey = branchKey;
        if (res) {
          await this.applyPrSession(res.pr, res.repo.repoRoot, res.repo.branch, res.repo);
          this.refreshEditorVisuals();
        }
      } finally {
        this.detectionPromise = undefined;
      }
    })();
    await this.detectionPromise;
  }

  private async refreshDetectedPrInBackground(branchKey: string): Promise<void> {
    try {
      const prevSha = this.activePr?.headSha;
      const prevFileCount = this.activePr?.files.size;
      const res = await detectPrSession(this.githubClient, undefined, this.activeRepoContext);
      if (this.activeRepoRoot && `${this.activeRepoRoot}:${this.activeBranch}` !== branchKey) return;
      if (res?.pr) {
        const changed = res.pr.headSha !== prevSha || res.pr.files.size !== prevFileCount;
        await this.applyPrSession(res.pr, res.repo.repoRoot, res.repo.branch, res.repo);
        if (changed) this.refreshAllUi();
      } else if (res && !res.pr && this.activePr) {
        this.activePr = undefined;
        const all = { ...this.workspaceState.get<Record<string, CachedPrEntry>>(PR_CACHE_KEY, {}) };
        delete all[branchKey];
        await this.workspaceState.update(PR_CACHE_KEY, all);
        this.refreshAllUi();
      }
    } catch {
      // Background refresh failure keeps cached PR view usable.
    }
  }

  private getUnreviewedRangesForFile(filePath: string): LineRange[] {
    const key = this.activeKey();
    const reviewed = this.store.getReviewedRanges(key, filePath);
    const prFile = this.activePr?.files.get(filePath);
    if (prFile) {
      const state = this.store.getState(key);
      return computeFileSummary(filePath, [...reviewed], Array.from(prFile.changedLines), {
        classification: prFile.classification,
        wholeFileReviewed: state.wholeFileReviewed[filePath],
      }).unreviewedRanges;
    }
    const openDoc = vscode.workspace.textDocuments.find((d) => this.resolveUriFileKey(d) === filePath);
    if (!openDoc) return [];
    return computeContiguousFileSummary(filePath, [...reviewed], openDoc.lineCount).unreviewedRanges;
  }

  private computeSummaryForSingleFile(filePath: string): FileReviewSummary | undefined {
    const key = this.activeKey();
    const state = this.store.getState(key);
    const reviewed = state.reviewedByFile[filePath] ?? [];
    const prFile = this.activePr?.files.get(filePath);
    if (prFile) {
      return computeFileSummary(filePath, reviewed, Array.from(prFile.changedLines), {
        classification: prFile.classification,
        wholeFileReviewed: state.wholeFileReviewed[filePath],
      });
    }
    const openDoc = vscode.workspace.textDocuments.find((d) => this.resolveUriFileKey(d) === filePath);
    if (openDoc) {
      return computeContiguousFileSummary(filePath, reviewed, openDoc.lineCount);
    }
    const root = this.activeRepoRoot ?? resolveActiveWorkspacePath();
    if (!root) return undefined;
    try {
      return computeContiguousFileSummary(filePath, reviewed, countFileLinesFast(path.join(root, filePath)));
    } catch {
      return undefined;
    }
  }

  private async getSummaries(): Promise<FileReviewSummary[]> {
    await this.ensurePrDetected({ allowInteractiveAuth: false });
    const state = this.store.getState(this.activeKey());

    if (this.activePr) {
      return Array.from(this.activePr.files.values()).map((file) =>
        computeFileSummary(file.filePath, state.reviewedByFile[file.filePath] ?? [], Array.from(file.changedLines), {
          classification: file.classification,
          wholeFileReviewed: state.wholeFileReviewed[file.filePath],
        })
      );
    }

    const root = this.activeRepoRoot ?? resolveActiveWorkspacePath();
    const openFileDocs = vscode.workspace.textDocuments.filter((d) => d.uri.scheme === 'file');
    const candidateFiles = new Set<string>(Object.keys(state.reviewedByFile));
    for (const doc of openFileDocs) {
      const rel = this.resolveUriFileKey(doc);
      if (rel) candidateFiles.add(rel);
    }

    const summaries: FileReviewSummary[] = [];
    for (const filePath of candidateFiles) {
      const openDoc = openFileDocs.find((d) => this.resolveUriFileKey(d) === filePath);
      let lineCount = openDoc?.lineCount;
      if (lineCount === undefined && root) {
        try {
          lineCount = countFileLinesFast(path.join(root, filePath));
        } catch {
          continue;
        }
      }
      if (lineCount === undefined) continue;
      summaries.push(computeContiguousFileSummary(filePath, state.reviewedByFile[filePath] ?? [], lineCount));
    }
    return summaries;
  }

  private refreshEditorVisuals(): void {
    this.decorations.refreshAllVisible(false);
    this.commentHost.syncVisibleEditorsIfNeeded();
  }

  private refreshSingleFileUi(filePath: string): void {
    this.decorations.refreshFile(filePath);
    const updated = this.computeSummaryForSingleFile(filePath);
    if (updated) this.treeProvider.refreshForFile(updated);
    else this.treeProvider.refresh();
  }

  private refreshAllUi(): void {
    this.decorations.refreshAllVisible(true);
    this.commentHost.syncAll(true);
    this.treeProvider.refresh();
  }

  private async openRepoFileDocument(filePath: string): Promise<vscode.TextDocument> {
    const alreadyOpen = vscode.workspace.textDocuments.find((d) => this.resolveUriFileKey(d) === filePath);
    if (alreadyOpen) return alreadyOpen;
    const root = this.activeRepoRoot ?? resolveActiveWorkspacePath();
    if (!root) throw new Error('No repository root available to open file.');
    return vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, filePath)));
  }

  private async jumpToComment(comment: PendingComment): Promise<void> {
    const doc = await this.openRepoFileDocument(comment.filePath);
    const editor = await vscode.window.showTextDocument(doc);
    const pos = new vscode.Position(Math.max(0, comment.line - 1), 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
  }

  private async applyPrSession(
    pr: PrContext | undefined,
    repoRoot: string,
    branch: string,
    repoCtx?: RepoContext
  ): Promise<void> {
    this.activeRepoRoot = repoRoot;
    this.activeBranch = branch;
    if (repoCtx) this.activeRepoContext = repoCtx;
    this.activePr = pr;
    if (!pr) return;

    await this.writeCachedPr(`${repoRoot}:${branch}`, pr);
    const { resetOccurred } = await this.store.syncPrHead(prReviewKey(pr), pr.headSha);
    if (resetOccurred) {
      vscode.window.showInformationMessage(
        `PR #${pr.pullNumber} has new commits — reviewed markers were reset; pending comments were preserved.`
      );
    }

    const offlineComments = this.store.getState(localReviewKey(branch)).pendingComments;
    if (offlineComments.length > 0) {
      vscode.window.showInformationMessage(
        `Note: ${offlineComments.length} offline draft comment(s) remain saved under local:${branch}.`
      );
    }
  }

  private async reloadActivePr(): Promise<void> {
    if (!this.activePr) return;
    const refreshed = await this.githubClient.loadPrContext(
      this.activePr.owner,
      this.activePr.repo,
      this.activePr.pullNumber
    );
    await this.applyPrSession(refreshed, this.activeRepoRoot ?? '', this.activeBranch);
    this.refreshAllUi();
  }

  private validateLineForComment(filePath: string, lineOneBased: number): boolean {
    if (!this.activePr) return true;
    const prFile = this.activePr.files.get(filePath);
    if (!prFile) {
      vscode.window.showWarningMessage(`${filePath} is not part of PR #${this.activePr.pullNumber}'s diff.`);
      return false;
    }
    if (!prFile.commentableLines.has(lineOneBased)) {
      vscode.window.showWarningMessage(
        `Line ${lineOneBased} is outside PR #${this.activePr.pullNumber}'s commentable diff hunks.`
      );
      return false;
    }
    return true;
  }

  private async queuePendingComment(filePath: string, line: number, body: string): Promise<void> {
    await this.store.addPendingComment(this.activeKey(), {
      id: randomUUID(),
      filePath,
      line,
      body,
    });
    this.commentHost.syncAll();
  }

  private async promptCommentAction(key: string, comment: PendingComment, deleteLabel: string): Promise<void> {
    const action = await vscode.window.showQuickPick(
      [
        { label: deleteLabel, action: 'delete' as const },
        { label: 'Jump to line', action: 'jump' as const },
      ],
      { placeHolder: `${comment.filePath}:L${comment.line}` }
    );
    if (!action) return;
    if (action.action === 'delete') {
      await this.store.removePendingComment(key, comment.id);
      this.commentHost.syncAll();
    } else {
      await this.jumpToComment(comment);
    }
  }

  private async resolveInvalidComments(key: string, pr: PrContext, invalid: PendingComment[]): Promise<void> {
    vscode.window.showWarningMessage(
      `${invalid.length} pending comment(s) fall outside PR #${pr.pullNumber}'s diff hunks. Inspect or delete them before submitting.`
    );
    const pick = await vscode.window.showQuickPick(
      invalid.map((c) => ({
        label: `Invalid: ${c.filePath}:L${c.line}`,
        description: c.body,
        comment: c,
      })),
      { placeHolder: 'Select an out-of-hunk comment to inspect or delete' }
    );
    if (pick) {
      await this.promptCommentAction(key, pick.comment, 'Delete invalid comment');
    }
  }

  async selectPr(): Promise<void> {
    try {
      const res = await selectPrInteractively(this.githubClient);
      if (!res) return;
      await this.applyPrSession(res.pr, res.repo.repoRoot, res.repo.branch);
      this.refreshAllUi();
      if (res.pr) {
        vscode.window.showInformationMessage(
          `Connected to PR #${res.pr.pullNumber} (${res.pr.owner}/${res.pr.repo})`
        );
      }
    } catch (err) {
      vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
    }
  }

  async markReviewed(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;

    await this.warmRepoForPath(editor.document.uri.fsPath);
    await this.ensurePrDetected({ allowInteractiveAuth: false });
    const filePath = this.resolveUriFileKey(editor.document);
    if (!filePath) return;

    await this.store.toggleFileRange(this.activeKey(), filePath, normalizeSelectionToOneBased(editor.selection));
    this.refreshSingleFileUi(filePath);
  }

  async resetPrState(): Promise<void> {
    await this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath);
    const confirm = await vscode.window.showWarningMessage(
      `Reset reviewed markers for ${this.activeKey()}? (Pending comments will be preserved.)`,
      'Reset',
      'Cancel'
    );
    if (confirm !== 'Reset') return;

    await this.store.resetReviewedState(this.activeKey());
    this.decorations.refreshAllVisible(true);
    this.treeProvider.refresh();
  }

  async addComment(reply?: vscode.CommentReply): Promise<void> {
    if (reply) {
      await this.warmRepoForPath(reply.thread.uri.fsPath);
      await this.ensurePrDetected({ allowInteractiveAuth: false });
      const filePath = this.resolveUriFileKey(reply.thread.uri);
      const lineOneBased = reply.thread.range ? reply.thread.range.start.line + 1 : 1;
      const text = reply.text.trim();
      if (!filePath || !text || !this.validateLineForComment(filePath, lineOneBased)) return;

      reply.thread.dispose();
      await this.queuePendingComment(filePath, lineOneBased, text);
      return;
    }

    const editor = vscode.window.activeTextEditor;
    if (!editor) return;

    await this.warmRepoForPath(editor.document.uri.fsPath);
    await this.ensurePrDetected({ allowInteractiveAuth: false });
    const filePath = this.resolveUriFileKey(editor.document);
    if (!filePath) return;

    const lineOneBased = editor.selection.active.line + 1;
    if (!this.validateLineForComment(filePath, lineOneBased)) return;

    const body = (await vscode.window.showInputBox({ prompt: `PR comment on ${filePath}:${lineOneBased}` }))?.trim();
    if (!body) return;
    await this.queuePendingComment(filePath, lineOneBased, body);
  }

  async deleteThreadComment(arg: unknown): Promise<void> {
    await this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath);
    await this.commentHost.deleteFromNativeComment(arg);
  }

  async managePendingComments(): Promise<void> {
    await this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath);
    const key = this.activeKey();
    const comments = this.store.getState(key).pendingComments;
    if (comments.length === 0) {
      vscode.window.showInformationMessage('No pending comments in the active review.');
      return;
    }

    const pick = await vscode.window.showQuickPick(
      [
        ...comments.map((c) => ({
          label: `${c.filePath}:L${c.line}`,
          description: c.body.length > 60 ? `${c.body.slice(0, 57)}...` : c.body,
          comment: c,
          clearAll: false,
        })),
        {
          label: '$(trash) Clear all pending comments',
          description: `Remove all ${comments.length} queued comment(s)`,
          comment: undefined as PendingComment | undefined,
          clearAll: true,
        },
      ],
      { placeHolder: `Manage pending comments (${key})` }
    );
    if (!pick) return;

    if (pick.clearAll) {
      await this.store.clearPendingComments(key);
      this.commentHost.syncAll();
      return;
    }
    if (pick.comment) {
      await this.promptCommentAction(key, pick.comment, 'Delete comment');
    }
  }

  async submitReview(): Promise<void> {
    try {
      if (this.activePr) {
        await this.reloadActivePr();
      } else {
        const res = await detectPrSession(this.githubClient);
        if (res) await this.applyPrSession(res.pr, res.repo.repoRoot, res.repo.branch);
        this.refreshAllUi();
      }

      if (!this.activePr) {
        vscode.window.showWarningMessage('No open PR loaded to submit a review to.');
        return;
      }

      const pr = this.activePr;
      const key = prReviewKey(pr);
      const pending = this.store.getState(key).pendingComments;
      const invalid = validateCommentsAgainstPr(pr, pending);
      if (invalid.length > 0) {
        await this.resolveInvalidComments(key, pr, invalid);
        return;
      }

      const eventPick = await vscode.window.showQuickPick<{ label: string; value: ReviewEvent }>(
        [
          { label: 'COMMENT — General review feedback', value: 'COMMENT' },
          { label: 'APPROVE — Approve pull request', value: 'APPROVE' },
          { label: 'REQUEST_CHANGES — Request changes before merge', value: 'REQUEST_CHANGES' },
        ],
        { placeHolder: `Select review verdict for PR #${pr.pullNumber}` }
      );
      if (!eventPick) return;

      const bodyInput = await vscode.window.showInputBox({
        prompt: `Optional review summary for PR #${pr.pullNumber} (${eventPick.value})`,
      });
      if (bodyInput === undefined) return;
      const summaryBody = bodyInput.trim();

      if (eventPick.value === 'COMMENT' && pending.length === 0 && !summaryBody) {
        vscode.window.showInformationMessage('Nothing to submit: add at least one comment or a review summary.');
        return;
      }

      await this.githubClient.submitReview(pr, eventPick.value, summaryBody, pending);
      await this.store.clearPendingComments(key);
      this.commentHost.syncAll();
      vscode.window.showInformationMessage(
        `Submitted ${eventPick.value} review (${pending.length} inline comment(s)) to PR #${pr.pullNumber}!`
      );
    } catch (err) {
      if (err instanceof GitHubApiError && err.status === 422 && this.activePr) {
        const choice = await vscode.window.showErrorMessage(
          `GitHub rejected review submission (422): ${err.body}`,
          'Reload PR'
        );
        if (choice === 'Reload PR') {
          try {
            await this.reloadActivePr();
          } catch (reloadErr) {
            vscode.window.showErrorMessage(reloadErr instanceof Error ? reloadErr.message : String(reloadErr));
          }
        }
        return;
      }
      vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
    }
  }

  async refreshTree(): Promise<void> {
    if (this.activePr) {
      try {
        await this.reloadActivePr();
        return;
      } catch (err) {
        vscode.window.showWarningMessage(
          `Could not refresh PR from GitHub (${err instanceof Error ? err.message : String(err)}).`
        );
      }
    } else {
      this.detectedForBranchKey = undefined;
      await this.ensurePrDetected({ allowInteractiveAuth: false });
    }
    this.refreshAllUi();
  }

  private useSideBySideDiff = true;

  private shouldOpenDiffView(): boolean {
    const wsApi = vscode.workspace as Partial<typeof vscode.workspace>;
    if (typeof wsApi.getConfiguration === 'function') {
      return wsApi.getConfiguration('prReview').get<boolean>('openInDiffView', this.useSideBySideDiff);
    }
    return this.useSideBySideDiff;
  }

  async toggleDiffView(): Promise<void> {
    const current = this.shouldOpenDiffView();
    const next = !current;
    this.useSideBySideDiff = next;
    const wsApi = vscode.workspace as Partial<typeof vscode.workspace>;
    if (typeof wsApi.getConfiguration === 'function') {
      await wsApi.getConfiguration('prReview').update('openInDiffView', next, true);
    }
    vscode.window.showInformationMessage(
      `PR Review: Side-by-side diff view ${next ? 'enabled' : 'disabled'}.`
    );
  }

  async openUnreviewed(
    filePath: string,
    passedUnreviewedRanges: LineRange[] | undefined,
    status: ReviewStatus,
    focusRange?: LineRange,
    classification?: PrFileClassification | 'offline'
  ): Promise<void> {
    await this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath);
    const diffEnabled = Boolean(this.activePr && this.baseProviderRegistered && this.shouldOpenDiffView());

    if (classification === 'removed') {
      if (diffEnabled && this.activePr) {
        try {
          const leftUri = buildPrBaseUri(this.activePr, filePath, { status: 'removed' });
          const rightUri = buildPrBaseUri(this.activePr, filePath, { empty: true });
          await vscode.commands.executeCommand(
            'vscode.diff',
            leftUri,
            rightUri,
            `${path.posix.basename(filePath)} (PR #${this.activePr.pullNumber} Deleted)`
          );
          return;
        } catch {
          // Fall back to notification if host does not support vscode.diff
        }
      }
      vscode.window.showInformationMessage(
        `${filePath} was deleted in this PR — use Toggle File Reviewed to mark it.`
      );
      return;
    }

    let doc: vscode.TextDocument;
    try {
      doc = await this.openRepoFileDocument(filePath);
    } catch (err) {
      vscode.window.showWarningMessage(
        `Unable to open ${filePath} (${err instanceof Error ? err.message : String(err)}).`
      );
      return;
    }

    const unreviewedRanges = passedUnreviewedRanges ?? this.getUnreviewedRangesForFile(filePath);
    if (status !== 'reviewed' && unreviewedRanges.length > 0) {
      this.decorations.enableAmberForFile(filePath);
    } else {
      this.decorations.clearAmberForFile(filePath);
    }

    const target = focusRange ?? unreviewedRanges[0];
    const jumpRange = target
      ? new vscode.Range(Math.max(0, target.startLine - 1), 0, Math.max(0, target.endLine - 1), 0)
      : undefined;

    let openedInDiff = false;
    let editor: vscode.TextEditor | undefined;
    if (diffEnabled && this.activePr) {
      try {
        const fileStatus = this.activePr.files.get(filePath)?.status;
        const leftUri = buildPrBaseUri(this.activePr, filePath, { status: fileStatus });
        await vscode.commands.executeCommand(
          'vscode.diff',
          leftUri,
          doc.uri,
          `${path.posix.basename(filePath)} (${this.activePr.baseRef} ↔ PR #${this.activePr.pullNumber})`,
          jumpRange ? { selection: jumpRange } : undefined
        );
        openedInDiff = true;
        editor = getAllOpenEditors().find(
          (e) => e.document.uri.scheme === 'file' && e.document.uri.fsPath === doc.uri.fsPath
        );
      } catch {
        openedInDiff = false;
      }
    }

    if (!openedInDiff) {
      editor = await vscode.window.showTextDocument(doc);
    }

    this.decorations.refreshFile(filePath);

    if (status === 'reviewed' || unreviewedRanges.length === 0) {
      vscode.window.showInformationMessage(
        `${filePath}: ${status === 'reviewed' ? 'fully reviewed.' : 'no changed lines to review.'}`
      );
      return;
    }

    if (editor && jumpRange && !openedInDiff) {
      editor.selection = new vscode.Selection(jumpRange.start, jumpRange.start);
      editor.revealRange(jumpRange, vscode.TextEditorRevealType.InCenter);
    }

    const summaryText = unreviewedRanges
      .map((r) => (r.startLine === r.endLine ? `L${r.startLine}` : `L${r.startLine}–${r.endLine}`))
      .join(', ');
    vscode.window.showInformationMessage(`Unreviewed in ${filePath}: ${summaryText}`);
  }

  async toggleFileReviewed(arg?: FileNode | string): Promise<void> {
    await this.warmRepoForPath(vscode.window.activeTextEditor?.document.uri.fsPath);
    const filePath =
      typeof arg === 'string'
        ? arg
        : arg && typeof arg === 'object' && 'summary' in arg
          ? arg.summary.filePath
          : vscode.window.activeTextEditor
            ? this.resolveUriFileKey(vscode.window.activeTextEditor.document)
            : undefined;
    if (!filePath) return;

    const key = this.activeKey();
    const prFile = this.activePr?.files.get(filePath);
    if (prFile && prFile.changedLines.size === 0) {
      await this.store.toggleWholeFile(key, filePath);
      this.refreshSingleFileUi(filePath);
      return;
    }

    const summary = this.computeSummaryForSingleFile(filePath);
    if (!summary || summary.totalLines === 0) {
      await this.store.toggleWholeFile(key, filePath);
      this.refreshSingleFileUi(filePath);
      return;
    }

    if (summary.status === 'reviewed') {
      await this.store.clearFileReviewed(key, filePath);
    } else {
      await this.store.markRangesReviewed(key, filePath, summary.unreviewedRanges);
    }
    this.refreshSingleFileUi(filePath);
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
