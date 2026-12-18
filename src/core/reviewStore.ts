import { mergeRanges, toggleReviewedRange } from './rangeMath';
import type { LineRange, PendingComment, PrReviewState } from './types';

const STATE_KEY = 'prReview.state.v1';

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

function cloneOrEmpty(raw?: PrReviewState): PrReviewState {
  if (!raw) {
    return {
      headSha: undefined,
      reviewedByFile: {},
      wholeFileReviewed: {},
      pendingComments: [],
    };
  }
  return {
    headSha: raw.headSha,
    reviewedByFile: { ...(raw.reviewedByFile ?? {}) },
    wholeFileReviewed: { ...(raw.wholeFileReviewed ?? {}) },
    pendingComments: [...(raw.pendingComments ?? [])],
  };
}

/**
 * Persists reviewed line ranges, whole-file toggles, and pending comments keyed by PR or local branch.
 * Serializes mutations to prevent lost concurrent updates; all lines are 1-based and paths are repo-relative POSIX.
 */
export class ReviewStore {
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly storage: StateStorageLike) {}

  private readAll(): Record<string, PrReviewState> {
    return this.storage.get<Record<string, PrReviewState>>(STATE_KEY, {});
  }

  getState(key: string): PrReviewState {
    return cloneOrEmpty(this.readAll()[key]);
  }

  /** Fast read-only accessors avoiding full state cloning on hot decoration/tree paths. */
  getReviewedRanges(key: string, filePath: string): readonly LineRange[] {
    return this.readAll()[key]?.reviewedByFile?.[filePath] ?? [];
  }

  getPendingComments(key: string): readonly PendingComment[] {
    return this.readAll()[key]?.pendingComments ?? [];
  }

  private mutateState<T>(key: string, mutator: (state: PrReviewState) => T): Promise<T> {
    const task = this.writeQueue.then(async () => {
      const all = { ...this.readAll() };
      const state = cloneOrEmpty(all[key]);
      const result = mutator(state);
      all[key] = state;
      await this.storage.update(STATE_KEY, all);
      return result;
    });
    this.writeQueue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  /**
   * Synchronizes the stored `headSha` for a PR key.
   * When `headSha` changes from a previously recorded SHA, resets reviewed markers while keeping pending comments.
   */
  syncPrHead(key: string, headSha: string): Promise<{ resetOccurred: boolean; previousSha?: string }> {
    return this.mutateState(key, (state) => {
      if (state.headSha && state.headSha !== headSha) {
        const previousSha = state.headSha;
        state.headSha = headSha;
        state.reviewedByFile = {};
        state.wholeFileReviewed = {};
        return { resetOccurred: true, previousSha };
      }
      if (!state.headSha) {
        state.headSha = headSha;
      }
      return { resetOccurred: false };
    });
  }

  toggleFileRange(key: string, filePath: string, selection: LineRange): Promise<LineRange[]> {
    return this.mutateState(key, (state) => {
      const updated = toggleReviewedRange(state.reviewedByFile[filePath] ?? [], selection);
      if (updated.length === 0) delete state.reviewedByFile[filePath];
      else state.reviewedByFile[filePath] = updated;
      return updated;
    });
  }

  markRangesReviewed(key: string, filePath: string, ranges: LineRange[]): Promise<LineRange[]> {
    return this.mutateState(key, (state) => {
      const updated = mergeRanges([...(state.reviewedByFile[filePath] ?? []), ...ranges]);
      if (updated.length === 0) delete state.reviewedByFile[filePath];
      else state.reviewedByFile[filePath] = updated;
      return updated;
    });
  }

  clearFileReviewed(key: string, filePath: string): Promise<void> {
    return this.mutateState(key, (state) => {
      delete state.reviewedByFile[filePath];
      delete state.wholeFileReviewed[filePath];
    });
  }

  toggleWholeFile(key: string, filePath: string): Promise<boolean> {
    return this.mutateState(key, (state) => {
      const next = !state.wholeFileReviewed[filePath];
      if (next) state.wholeFileReviewed[filePath] = true;
      else delete state.wholeFileReviewed[filePath];
      return next;
    });
  }

  /** Clears reviewed line ranges and whole-file toggles while preserving pending comments. */
  resetReviewedState(key: string): Promise<void> {
    return this.mutateState(key, (state) => {
      state.reviewedByFile = {};
      state.wholeFileReviewed = {};
    });
  }

  addPendingComment(key: string, comment: PendingComment): Promise<void> {
    return this.mutateState(key, (state) => {
      state.pendingComments.push(comment);
    });
  }

  removePendingComment(key: string, commentId: string): Promise<void> {
    return this.mutateState(key, (state) => {
      state.pendingComments = state.pendingComments.filter((c) => c.id !== commentId);
    });
  }

  clearPendingComments(key: string): Promise<void> {
    return this.mutateState(key, (state) => {
      state.pendingComments = [];
    });
  }
}
