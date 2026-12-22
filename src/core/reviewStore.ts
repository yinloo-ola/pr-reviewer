import { mergeRanges, toggleReviewedRange } from './rangeMath';
import { carryOverReviewed, type HeadChangeFile } from './reviewCarryOver';
import type { LineRange, PendingComment, PrReviewState } from './types';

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
      pendingComments: [],
    };
  }
  return {
    headSha: stored.headSha,
    reviewedByFile: { ...(stored.reviewedByFile ?? {}) },
    wholeFileReviewed: { ...(stored.wholeFileReviewed ?? {}) },
    pendingComments: [...(stored.pendingComments ?? [])],
  };
}

function hasPendingComments(state: PrReviewState): boolean {
  return (state.pendingComments?.length ?? 0) > 0;
}

function clearReviewMarks(state: PrReviewState): void {
  state.reviewedByFile = {};
  state.wholeFileReviewed = {};
}

function clearFileReviewMarks(state: PrReviewState, filePath: string): void {
  delete state.reviewedByFile[filePath];
  delete state.wholeFileReviewed[filePath];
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
    changes?: { fromSha: string; files: readonly HeadChangeFile[] }
  ): Promise<{ headChanged: boolean; carriedOver?: boolean; previousSha?: string }> {
    return this.mutateState(key, (state) => {
      const previousSha = state.headSha;
      if (!previousSha) {
        state.headSha = headSha;
        return { headChanged: false };
      }
      if (previousSha === headSha) return { headChanged: false };
      state.headSha = headSha;
      if (changes?.fromSha === previousSha) {
        Object.assign(state, carryOverReviewed(state, changes.files));
        return { headChanged: true, carriedOver: true, previousSha };
      }
      clearReviewMarks(state);
      return { headChanged: true, carriedOver: false, previousSha };
    });
  }

  toggleFileRange(key: string, filePath: string, selection: LineRange): Promise<LineRange[]> {
    return this.mutateState(key, (state) => {
      const updated = toggleReviewedRange(state.reviewedByFile[filePath] ?? [], selection);
      setFileRanges(state, filePath, updated);
      return updated;
    });
  }

  setFilesReviewed(
    key: string,
    reviewed: boolean,
    files: ReadonlyArray<{ filePath: string; ranges?: readonly LineRange[] }>
  ): Promise<void> {
    return this.mutateState(key, (state) => {
      for (const { filePath, ranges } of files) {
        if (reviewed) markFileReviewed(state, filePath, ranges);
        else clearFileReviewMarks(state, filePath);
      }
    });
  }

  resetReviewedState(key: string): Promise<void> {
    return this.mutateState(key, clearReviewMarks);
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
}
