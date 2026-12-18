import { toggleReviewedRange } from './rangeMath';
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

function emptyState(headSha?: string): PrReviewState {
  return {
    headSha,
    reviewedByFile: {},
    wholeFileReviewed: {},
    pendingComments: [],
  };
}

/**
 * Persists reviewed line ranges, whole-file toggles, and pending comments keyed by PR or local branch.
 * All line numbers are canonical 1-based inclusive values and all paths are repo-relative POSIX paths.
 */
export class ReviewStore {
  constructor(private readonly storage: StateStorageLike) {}

  private readAll(): Record<string, PrReviewState> {
    return this.storage.get<Record<string, PrReviewState>>(STATE_KEY, {});
  }

  private async writeAll(all: Record<string, PrReviewState>): Promise<void> {
    await this.storage.update(STATE_KEY, all);
  }

  getState(key: string): PrReviewState {
    const raw = this.readAll()[key];
    if (!raw) return emptyState();
    return {
      headSha: raw.headSha,
      reviewedByFile: { ...(raw.reviewedByFile ?? {}) },
      wholeFileReviewed: { ...(raw.wholeFileReviewed ?? {}) },
      pendingComments: [...(raw.pendingComments ?? [])],
    };
  }

  /**
   * Synchronizes the stored `headSha` for a PR key.
   * When `headSha` changes from a previously recorded SHA, resets reviewed markers while keeping pending comments.
   */
  async syncPrHead(key: string, headSha: string): Promise<{ resetOccurred: boolean; previousSha?: string }> {
    const all = this.readAll();
    const current = all[key] ? this.getState(key) : emptyState();

    if (current.headSha && current.headSha !== headSha) {
      const previousSha = current.headSha;
      all[key] = {
        headSha,
        reviewedByFile: {},
        wholeFileReviewed: {},
        pendingComments: current.pendingComments,
      };
      await this.writeAll(all);
      return { resetOccurred: true, previousSha };
    }

    if (!current.headSha) {
      current.headSha = headSha;
      all[key] = current;
      await this.writeAll(all);
    }
    return { resetOccurred: false };
  }

  async toggleFileRange(key: string, filePath: string, selection: LineRange): Promise<LineRange[]> {
    const all = this.readAll();
    const state = all[key] ? this.getState(key) : emptyState();
    const updated = toggleReviewedRange(state.reviewedByFile[filePath] ?? [], selection);
    if (updated.length === 0) delete state.reviewedByFile[filePath];
    else state.reviewedByFile[filePath] = updated;
    all[key] = state;
    await this.writeAll(all);
    return updated;
  }

  async toggleWholeFile(key: string, filePath: string): Promise<boolean> {
    const all = this.readAll();
    const state = all[key] ? this.getState(key) : emptyState();
    const next = !state.wholeFileReviewed[filePath];
    if (next) state.wholeFileReviewed[filePath] = true;
    else delete state.wholeFileReviewed[filePath];
    all[key] = state;
    await this.writeAll(all);
    return next;
  }

  /** Clears reviewed line ranges and whole-file toggles while preserving pending comments. */
  async resetReviewedState(key: string): Promise<void> {
    const all = this.readAll();
    const state = all[key] ? this.getState(key) : emptyState();
    state.reviewedByFile = {};
    state.wholeFileReviewed = {};
    all[key] = state;
    await this.writeAll(all);
  }

  async addPendingComment(key: string, comment: PendingComment): Promise<void> {
    const all = this.readAll();
    const state = all[key] ? this.getState(key) : emptyState();
    state.pendingComments.push(comment);
    all[key] = state;
    await this.writeAll(all);
  }

  async removePendingComment(key: string, commentId: string): Promise<void> {
    const all = this.readAll();
    const state = all[key] ? this.getState(key) : emptyState();
    state.pendingComments = state.pendingComments.filter((c) => c.id !== commentId);
    all[key] = state;
    await this.writeAll(all);
  }

  async clearPendingComments(key: string): Promise<void> {
    const all = this.readAll();
    const state = all[key] ? this.getState(key) : emptyState();
    state.pendingComments = [];
    all[key] = state;
    await this.writeAll(all);
  }
}
