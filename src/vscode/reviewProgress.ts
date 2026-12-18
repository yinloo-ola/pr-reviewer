import * as path from 'node:path';
import type * as vscode from 'vscode';
import { countFileLines, countFileLinesFast } from '../core/lineCount';
import { computeContiguousFileSummary, computeFileSummary } from '../core/rangeMath';
import type { FileReviewSummary, LineRange, PrFileDiff, PrReviewState } from '../core/types';
import type { ReviewSession } from './reviewSession';

type ReviewState = Readonly<PrReviewState>;

export class ReviewProgress {
  constructor(
    private readonly session: ReviewSession,
    private readonly beforeListingFiles: () => Promise<void>
  ) {}

  unreviewedRanges(filePath: string): LineRange[] {
    const lineCount = () => this.openDocumentLineCount(filePath);
    return this.summarize(filePath, this.currentState(), lineCount)?.unreviewedRanges ?? [];
  }

  summaryFor(filePath: string): FileReviewSummary | undefined {
    const lineCount = () => this.openDocumentLineCount(filePath) ?? this.lineCountOnDisk(filePath);
    return this.summarize(filePath, this.currentState(), lineCount);
  }

  isFullyReviewedPrFile(filePath: string): boolean {
    const inPr = Boolean(this.session.pr?.files.has(filePath));
    return inPr && this.summaryFor(filePath)?.status === 'reviewed';
  }

  async allSummaries(): Promise<FileReviewSummary[]> {
    await this.beforeListingFiles();
    const state = this.currentState();
    const pr = this.session.pr;
    if (!pr) return this.offlineSummaries(state);
    return Array.from(pr.files, ([filePath, prFile]) => summarizePrFile(filePath, prFile, state));
  }

  private currentState(): ReviewState {
    return this.session.store.getStateView(this.session.reviewKey());
  }

  private summarize(
    filePath: string,
    state: ReviewState,
    lineCountWhenOffline: () => number | undefined
  ): FileReviewSummary | undefined {
    const prFile = this.session.pr?.files.get(filePath);
    if (prFile) return summarizePrFile(filePath, prFile, state);
    const lineCount = lineCountWhenOffline();
    if (lineCount === undefined) return undefined;
    return computeContiguousFileSummary(filePath, state.reviewedByFile[filePath] ?? [], lineCount);
  }

  // Without a PR: open documents plus files already in the store.
  private async offlineSummaries(state: ReviewState): Promise<FileReviewSummary[]> {
    const openDocuments = this.openRepoDocumentsByFile();
    const candidateFiles = new Set([...Object.keys(state.reviewedByFile), ...openDocuments.keys()]);
    const summaries = await Promise.all(
      Array.from(candidateFiles, async (filePath) => {
        const lineCount = await this.offlineLineCount(filePath, openDocuments.get(filePath));
        return this.summarize(filePath, state, () => lineCount);
      })
    );
    return summaries.filter((summary): summary is FileReviewSummary => summary !== undefined);
  }

  private openRepoDocumentsByFile(): Map<string, vscode.TextDocument> {
    const documentsByFile = new Map<string, vscode.TextDocument>();
    for (const document of this.session.openDocuments()) {
      const filePath = document.uri.scheme === 'file' ? this.session.fileKeyOf(document) : undefined;
      if (filePath) documentsByFile.set(filePath, document);
    }
    return documentsByFile;
  }

  private async offlineLineCount(filePath: string, openDocument?: vscode.TextDocument): Promise<number | undefined> {
    if (openDocument) return lineCountIgnoringFinalNewline(openDocument);
    const root = this.session.rootOrWorkspace();
    if (!root) return undefined;
    return countFileLines(path.join(root, filePath)).catch(() => undefined);
  }

  private openDocumentLineCount(filePath: string): number | undefined {
    const openDocument = this.session.openDocumentFor(filePath);
    return openDocument ? lineCountIgnoringFinalNewline(openDocument) : undefined;
  }

  private lineCountOnDisk(filePath: string): number | undefined {
    const root = this.session.rootOrWorkspace();
    if (!root) return undefined;
    try {
      return countFileLinesFast(path.join(root, filePath));
    } catch {
      return undefined;
    }
  }
}

function summarizePrFile(filePath: string, prFile: PrFileDiff, state: ReviewState): FileReviewSummary {
  return computeFileSummary(filePath, state.reviewedByFile[filePath] ?? [], prFile.changedLines, {
    classification: prFile.classification,
    wholeFileReviewed: state.wholeFileReviewed[filePath],
  });
}

export function lineCountIgnoringFinalNewline(document: vscode.TextDocument): number {
  const lineCount = document.lineCount;
  const lastLineIsEmpty = lineCount > 1 && document.lineAt(lineCount - 1).text === '';
  return lastLineIsEmpty ? lineCount - 1 : lineCount;
}
