import * as path from 'node:path';
import * as vscode from 'vscode';
import { toPosixPath } from '../core/diff';
import { normalizeRepoRelativePath, readFileAtGitRef } from '../core/gitCli';
import { GitHubClient } from '../core/githubClient';
import { PrCache } from '../core/prCache';
import { localReviewKey, prReviewKey, ReviewStore } from '../core/reviewStore';
import type { PrContext } from '../core/types';
import { LocalDrift } from './localDrift';
import { resolveActiveWorkspacePath } from './prSession';
import { RepoTracker } from './repoTracker';
import { createVscodeTokenResolver } from './tokenResolver';

export interface ReviewUi {
  refreshAll(): void;
  refreshEditors(): void;
  refreshFile(filePath: string): void;
  refreshMarksAndTree(): void;
}

// Stripped-down forks may lack parts of `vscode.workspace`: callers check each member before use.
export const partialWorkspaceApi = () => vscode.workspace as Partial<typeof vscode.workspace>;

export class ReviewSession {
  readonly store: ReviewStore;
  readonly prCache: PrCache;
  readonly tokens: ReturnType<typeof createVscodeTokenResolver>;
  readonly github: GitHubClient;
  readonly drift: LocalDrift;
  readonly repo = new RepoTracker(() => this.forgetPr());
  pr: PrContext | undefined;
  prLookedUpForBranch: string | undefined;

  constructor(context: vscode.ExtensionContext, onLinesMoved: (filePath: string) => void) {
    this.store = new ReviewStore(context.workspaceState);
    this.prCache = new PrCache(context.workspaceState);
    void this.prCache.removeLegacyVersions();
    this.tokens = createVscodeTokenResolver(vscode, context);
    this.github = new GitHubClient({
      getToken: () => this.tokens.getToken(),
      onUnauthorized: () => this.tokens.handleUnauthorized(),
    });
    this.drift = new LocalDrift({
      getPr: () => this.pr,
      fileKeyOf: (document) => this.fileKeyOf(document),
      readPrText: (pr, filePath) => this.readFileAtPrHead(pr, filePath),
      onChanged: onLinesMoved,
    });
  }

  reviewKey(): string {
    return this.pr ? prReviewKey(this.pr) : localReviewKey(this.repo.branch);
  }

  fileKeyOf(documentOrUri: vscode.TextDocument | vscode.Uri): string | undefined {
    const uri = 'uri' in documentOrUri ? documentOrUri.uri : documentOrUri;
    if (uri.scheme && uri.scheme !== 'file') return undefined;
    if (!uri.fsPath) return undefined;
    const root = this.repo.knownRootFor(path.dirname(uri.fsPath)) ?? this.repo.root;
    if (!root) return toPosixPath(vscode.workspace.asRelativePath(uri));
    return pathInsideRepo(root, uri.fsPath);
  }

  rootOrWorkspace(): string | undefined {
    return this.repo.root ?? resolveActiveWorkspacePath();
  }

  openDocuments(): readonly vscode.TextDocument[] {
    return vscode.workspace.textDocuments;
  }

  openDocumentFor(filePath: string): vscode.TextDocument | undefined {
    return this.openDocuments().find((document) => this.fileKeyOf(document) === filePath);
  }

  async openFile(filePath: string): Promise<vscode.TextDocument> {
    const alreadyOpen = this.openDocumentFor(filePath);
    if (alreadyOpen) return alreadyOpen;
    const root = this.rootOrWorkspace();
    if (!root) throw new Error('No repository root available to open file.');
    return vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, filePath)));
  }

  async switchToActiveEditorRepo(): Promise<void> {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (uri?.scheme && uri.scheme !== 'file') {
      if (!this.repo.root) await this.repo.switchTo(undefined);
      return;
    }
    await this.repo.switchTo(uri?.fsPath);
  }

  private forgetPr(): void {
    this.pr = undefined;
    this.prLookedUpForBranch = undefined;
  }

  private async readFileAtPrHead(pr: PrContext, filePath: string): Promise<string> {
    const localCopy = this.repo.root ? await readFileAtGitRef(this.repo.root, [pr.headSha], filePath) : undefined;
    return localCopy ?? this.github.getFileContentAtRef(pr.owner, pr.repo, filePath, pr.headSha);
  }
}

function pathInsideRepo(root: string, fsPath: string): string | undefined {
  const relativePath = normalizeRepoRelativePath(root, fsPath);
  const isOutsideRepo = relativePath === '..' || relativePath.startsWith('../');
  return isOutsideRepo ? undefined : relativePath;
}
