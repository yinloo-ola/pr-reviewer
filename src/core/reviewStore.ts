import { computeFileSummary, mergeRanges, rangesOfLines, toggleReviewedRange } from './rangeMath';
import { carryOverReviewed, type HeadChangeFile } from './reviewCarryOver';
import type {
  LineRange,
  PendingComment,
  PrFileDiff,
  PrFileFingerprint,
  PrReviewState,
  ViewedFilesSnapshot,
} from './types';

const STATE_KEY = 'prReview.state.v1';
const DEFAULT_MAX_ENTRIES = 50;

export interface StateStorageLike {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

export function prReviewKey(pr: { owner: string; repo: string; pullNumber: number }): string {
  return `${pr.owner}/${pr.repo}#${pr.pullNumber}`;
}

export function localReviewKey(branch: string): string {
  return `local:${branch}`;
}

const EMPTY_STATE: Readonly<PrReviewState> = Object.freeze({
  reviewedByFile: {},
  wholeFileReviewed: {},
  pendingComments: [],
});

function copyOrCreateState(stored?: PrReviewState): PrReviewState {
  if (!stored) {
    return {
      headSha: undefined,
      reviewedByFile: {},
      wholeFileReviewed: {},
      fileFingerprints: {},
      pendingComments: [],
    };
  }
  return {
    headSha: stored.headSha,
    reviewedByFile: { ...(stored.reviewedByFile ?? {}) },
    wholeFileReviewed: { ...(stored.wholeFileReviewed ?? {}) },
    fileFingerprints: { ...(stored.fileFingerprints ?? {}) },
    pendingComments: [...(stored.pendingComments ?? [])],
    ...(stored.dismissedAiDrafts?.length ? { dismissedAiDrafts: [...stored.dismissedAiDrafts] } : {}),
  };
}

function hasPendingComments(state: PrReviewState): boolean {
  return (state.pendingComments?.length ?? 0) > 0;
}

function clearReviewMarks(state: PrReviewState): void {
  state.reviewedByFile = {};
  state.wholeFileReviewed = {};
  state.fileFingerprints = {};
  delete state.dismissedAiDrafts;
}

function clearFileReviewMarks(state: PrReviewState, filePath: string): void {
  delete state.reviewedByFile[filePath];
  delete state.wholeFileReviewed[filePath];
  if (state.fileFingerprints) delete state.fileFingerprints[filePath];
}

function reviewedFilePaths(state: Readonly<PrReviewState>): string[] {
  return [...new Set([...Object.keys(state.reviewedByFile), ...Object.keys(state.wholeFileReviewed)])];
}

type ReviewMarkMaps = Pick<PrReviewState, 'reviewedByFile' | 'wholeFileReviewed'>;

export function hasAnyMarksForFile(state: Readonly<ReviewMarkMaps>, filePath: string): boolean {
  return Boolean(state.wholeFileReviewed[filePath] || (state.reviewedByFile[filePath]?.length ?? 0) > 0);
}

function isFileFullyReviewed(state: Readonly<ReviewMarkMaps>, filePath: string, file: PrFileDiff): boolean {
  if (file.changedLines.size === 0) return Boolean(state.wholeFileReviewed[filePath]);
  return computeFileSummary(filePath, state.reviewedByFile[filePath] ?? [], file.changedLines).status === 'reviewed';
}

function buildFingerprint(state: Readonly<ReviewMarkMaps>, filePath: string, file: PrFileDiff): PrFileFingerprint | undefined {
  if (!file.blobSha) return undefined;
  return {
    blobSha: file.blobSha,
    ...(file.patchHash !== undefined ? { patchHash: file.patchHash } : {}),
    wasFullyReviewed: isFileFullyReviewed(state, filePath, file),
  };
}

function setFileFingerprint(state: PrReviewState, filePath: string, file: PrFileDiff | undefined): void {
  state.fileFingerprints ??= {};
  if (!file?.blobSha || !hasAnyMarksForFile(state, filePath)) {
    delete state.fileFingerprints[filePath];
    return;
  }
  const fp = buildFingerprint(state, filePath, file);
  if (fp) state.fileFingerprints[filePath] = fp;
  else delete state.fileFingerprints[filePath];
}

function rebuildFingerprints(state: PrReviewState, nextFiles: ReadonlyMap<string, PrFileDiff>): void {
  const next: Record<string, PrFileFingerprint> = {};
  for (const filePath of reviewedFilePaths(state)) {
    if (!hasAnyMarksForFile(state, filePath)) continue;
    const file = nextFiles.get(filePath);
    if (!file) continue;
    const fp = buildFingerprint(state, filePath, file);
    if (fp) next[filePath] = fp;
  }
  state.fileFingerprints = next;
}

function markFileFullyReviewedFromDiff(state: ReviewMarkMaps, filePath: string, file: PrFileDiff): void {
  if (file.changedLines.size === 0) {
    state.wholeFileReviewed[filePath] = true;
    delete state.reviewedByFile[filePath];
    return;
  }
  state.reviewedByFile[filePath] = [...rangesOfLines(file.changedLines)];
  delete state.wholeFileReviewed[filePath];
}

function preserveMatchingFingerprints(
  state: PrReviewState,
  nextFiles: ReadonlyMap<string, PrFileDiff>
): { preservedCount: number; preservedExactPaths: Set<string> } {
  const nextMarks: ReviewMarkMaps = { reviewedByFile: {}, wholeFileReviewed: {} };
  const nextFingerprints: Record<string, PrFileFingerprint> = {};
  const preservedExactPaths = new Set<string>();
  let preservedCount = 0;

  for (const filePath of reviewedFilePaths(state)) {
    if (!hasAnyMarksForFile(state, filePath)) continue;
    const stored = state.fileFingerprints?.[filePath];
    const nextFile = nextFiles.get(filePath);
    if (!stored?.blobSha || !nextFile?.blobSha || stored.blobSha !== nextFile.blobSha) continue;

    const exactPatchMatch =
      stored.patchHash !== undefined && nextFile.patchHash !== undefined && stored.patchHash === nextFile.patchHash;
    if (exactPatchMatch) {
      const ranges = state.reviewedByFile[filePath];
      if (ranges && ranges.length > 0) nextMarks.reviewedByFile[filePath] = ranges;
      if (state.wholeFileReviewed[filePath]) nextMarks.wholeFileReviewed[filePath] = true;
      const fp = buildFingerprint(nextMarks, filePath, nextFile);
      if (fp) nextFingerprints[filePath] = fp;
      preservedExactPaths.add(filePath);
      preservedCount++;
      continue;
    }

    if (stored.wasFullyReviewed) {
      markFileFullyReviewedFromDiff(nextMarks, filePath, nextFile);
      const fp = buildFingerprint(nextMarks, filePath, nextFile);
      if (fp) nextFingerprints[filePath] = fp;
      preservedCount++;
    }
  }

  state.reviewedByFile = nextMarks.reviewedByFile;
  state.wholeFileReviewed = nextMarks.wholeFileReviewed;
  state.fileFingerprints = nextFingerprints;
  return { preservedCount, preservedExactPaths };
}

function markFileReviewed(state: PrReviewState, filePath: string, ranges: readonly LineRange[] | undefined): void {
  // Files with no changed lines have no ranges, so the whole file is marked.
  const marksWholeFile = ranges === undefined;
  if (marksWholeFile) {
    state.wholeFileReviewed[filePath] = true;
    return;
  }
  if (ranges.length === 0) return;
  state.reviewedByFile[filePath] = mergeRanges([...(state.reviewedByFile[filePath] ?? []), ...ranges]);
}

function setFileRanges(state: PrReviewState, filePath: string, ranges: LineRange[]): void {
  if (ranges.length === 0) {
    delete state.reviewedByFile[filePath];
    return;
  }
  state.reviewedByFile[filePath] = ranges;
}

function insertAsNewest(statesByKey: Record<string, PrReviewState>, key: string, state: PrReviewState): void {
  delete statesByKey[key];
  statesByKey[key] = state;
}

function dropOldestCommentFreeBeyond(
  statesByKey: Record<string, PrReviewState>,
  maxEntries: number,
  justWritten: string
): void {
  const keys = Object.keys(statesByKey);
  let excess = keys.length - maxEntries;
  for (const key of keys) {
    if (excess <= 0) break;
    if (key === justWritten || hasPendingComments(statesByKey[key]!)) continue;
    delete statesByKey[key];
    excess--;
  }
}

export class ReviewStore {
  // The states as last written: changes apply here at once, so callers redraw without waiting for the save.
  private statesByKey: Record<string, PrReviewState> | undefined;
  private latestSaveSeq = 0;
  private inFlightSaves = 0;
  private lastSaveFailed = false;

  constructor(
    private readonly storage: StateStorageLike,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
    private readonly onSaveFailed: (error: unknown) => void = () => {}
  ) {}

  private readAll(): Record<string, PrReviewState> {
    this.statesByKey ??= this.storage.get<Record<string, PrReviewState>>(STATE_KEY, {});
    return this.statesByKey;
  }

  // Saves are started in change order and not awaited. Each holds every state, so a later save repairs a failed one.
  private writeAll(statesByKey: Record<string, PrReviewState>): void {
    this.statesByKey = statesByKey;
    const seq = ++this.latestSaveSeq;
    this.inFlightSaves++;
    const save = async () => this.storage.update(STATE_KEY, statesByKey);
    save().then(
      () => {
        this.inFlightSaves--;
        if (seq === this.latestSaveSeq) this.lastSaveFailed = false;
      },
      (error) => {
        this.inFlightSaves--;
        if (seq === this.latestSaveSeq) this.lastSaveFailed = true;
        this.onSaveFailed(error);
      }
    );
  }

  clearCache(): void {
    // Keep unsaved or in-flight state in memory so no review marks are lost.
    if (this.inFlightSaves > 0 || this.lastSaveFailed) return;
    this.statesByKey = undefined;
  }

  getState(key: string): PrReviewState {
    return copyOrCreateState(this.readAll()[key]);
  }

  // No copy: safe because writes replace stored states, never mutate them.
  getStateView(key: string): Readonly<PrReviewState> {
    return this.readAll()[key] ?? EMPTY_STATE;
  }

  getReviewedRanges(key: string, filePath: string): readonly LineRange[] {
    return this.readAll()[key]?.reviewedByFile?.[filePath] ?? [];
  }

  getPendingComments(key: string): readonly PendingComment[] {
    return this.readAll()[key]?.pendingComments ?? [];
  }

  private async mutateState<T>(key: string, mutator: (state: PrReviewState) => T): Promise<T> {
    const statesByKey = { ...this.readAll() };
    const state = copyOrCreateState(statesByKey[key]);
    const result = mutator(state);
    insertAsNewest(statesByKey, key, state);
    dropOldestCommentFreeBeyond(statesByKey, this.maxEntries, key);
    this.writeAll(statesByKey);
    return result;
  }

  async deleteIfNoPendingComments(key: string): Promise<void> {
    const statesByKey = { ...this.readAll() };
    const state = statesByKey[key];
    if (!state || hasPendingComments(state)) return;
    delete statesByKey[key];
    this.writeAll(statesByKey);
  }

  syncPrHead(
    key: string,
    headSha: string,
    changes?: { fromSha: string; files: readonly HeadChangeFile[] },
    nextFiles?: ReadonlyMap<string, PrFileDiff>
  ): Promise<{
    headChanged: boolean;
    carriedOver?: boolean;
    preservedCount?: number;
    preservedExactPaths?: Set<string>;
    previousSha?: string;
  }> {
    return this.mutateState(key, (state) => {
      const previousSha = state.headSha;
      if (!previousSha) {
        state.headSha = headSha;
        return { headChanged: false };
      }
      if (previousSha === headSha) {
        if (nextFiles) {
          state.fileFingerprints ??= {};
          for (const filePath of reviewedFilePaths(state)) {
            if (!state.fileFingerprints[filePath]) {
              setFileFingerprint(state, filePath, nextFiles.get(filePath));
            }
          }
        }
        return { headChanged: false };
      }
      state.headSha = headSha;
      if (changes?.fromSha === previousSha) {
        Object.assign(state, carryOverReviewed(state, changes.files));
        if (nextFiles) rebuildFingerprints(state, nextFiles);
        else state.fileFingerprints = {};
        return { headChanged: true, carriedOver: true, previousSha };
      }
      if (nextFiles) {
        const { preservedCount, preservedExactPaths } = preserveMatchingFingerprints(state, nextFiles);
        return { headChanged: true, carriedOver: false, preservedCount, preservedExactPaths, previousSha };
      }
      clearReviewMarks(state);
      return { headChanged: true, carriedOver: false, preservedCount: 0, previousSha };
    });
  }

  toggleFileRange(key: string, filePath: string, selection: LineRange, file?: PrFileDiff): Promise<LineRange[]> {
    return this.mutateState(key, (state) => {
      const updated = toggleReviewedRange(state.reviewedByFile[filePath] ?? [], selection);
      setFileRanges(state, filePath, updated);
      if (file) setFileFingerprint(state, filePath, file);
      else if (updated.length === 0 && state.fileFingerprints) delete state.fileFingerprints[filePath];
      return updated;
    });
  }

  setFilesReviewed(
    key: string,
    reviewed: boolean,
    files: ReadonlyArray<{ filePath: string; ranges?: readonly LineRange[]; file?: PrFileDiff }>
  ): Promise<void> {
    return this.mutateState(key, (state) => {
      for (const { filePath, ranges, file } of files) {
        if (reviewed) {
          markFileReviewed(state, filePath, ranges);
          if (file) setFileFingerprint(state, filePath, file);
        } else {
          clearFileReviewMarks(state, filePath);
        }
      }
    });
  }

  resetReviewedState(key: string): Promise<void> {
    return this.mutateState(key, clearReviewMarks);
  }

  async syncGitHubViewedFiles(
    key: string,
    snapshot: ViewedFilesSnapshot,
    files: ReadonlyMap<string, PrFileDiff>,
    options: {
      clearMissingFullyReviewed: boolean;
      preservedExactPaths?: ReadonlySet<string>;
      skipPaths?: ReadonlySet<string>;
    }
  ): Promise<{ added: string[]; cleared: string[] }> {
    const current = this.readAll()[key] ?? EMPTY_STATE;
    const added: string[] = [];
    const cleared: string[] = [];

    for (const filePath of snapshot.viewedPaths) {
      if (options.skipPaths?.has(filePath)) continue;
      const file = files.get(filePath);
      if (!file) continue;
      if (!isFileFullyReviewed(current, filePath, file)) added.push(filePath);
    }

    if (options.clearMissingFullyReviewed && snapshot.complete) {
      for (const [filePath, file] of files) {
        if (options.skipPaths?.has(filePath)) continue;
        if (snapshot.viewedPaths.has(filePath)) continue;
        if (snapshot.dismissedPaths.has(filePath) && options.preservedExactPaths?.has(filePath)) continue;
        if (isFileFullyReviewed(current, filePath, file)) cleared.push(filePath);
      }
    }

    if (added.length === 0 && cleared.length === 0) return { added, cleared };

    await this.mutateState(key, (state) => {
      for (const filePath of added) {
        const file = files.get(filePath);
        if (!file) continue;
        markFileFullyReviewedFromDiff(state, filePath, file);
        setFileFingerprint(state, filePath, file);
      }
      for (const filePath of cleared) {
        clearFileReviewMarks(state, filePath);
      }
    });
    return { added, cleared };
  }

  addPendingComment(key: string, comment: PendingComment): Promise<void> {
    return this.mutateState(key, (state) => {
      state.pendingComments.push(comment);
    });
  }

  removePendingComment(key: string, commentId: string): Promise<void> {
    return this.mutateState(key, (state) => {
      state.pendingComments = state.pendingComments.filter((comment) => comment.id !== commentId);
    });
  }

  clearPendingComments(key: string, ids?: ReadonlySet<string>): Promise<void> {
    return this.mutateState(key, (state) => {
      state.pendingComments = ids ? state.pendingComments.filter((comment) => !ids.has(comment.id)) : [];
    });
  }

  getDismissedAiDrafts(key: string): ReadonlySet<string> {
    const list = this.readAll()[key]?.dismissedAiDrafts;
    return list && list.length > 0 ? new Set(list) : EMPTY_STRING_SET;
  }

  dismissAiDraft(key: string, draftId: string): Promise<void> {
    return this.mutateState(key, (state) => {
      const existing = state.dismissedAiDrafts ?? [];
      if (existing.includes(draftId)) return;
      state.dismissedAiDrafts = [...existing, draftId];
    });
  }
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
