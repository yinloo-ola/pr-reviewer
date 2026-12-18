import { describe, expect, test } from 'bun:test';
import {
  computeContiguousFileSummary,
  computeFileSummary,
  mergeRanges,
  normalizeSelectionToOneBased,
  toggleReviewedRange,
} from '../src/core/rangeMath';
import { localReviewKey, prReviewKey, ReviewStore } from '../src/core/reviewStore';

function createMemoryStorage() {
  const map = new Map<string, any>();
  return {
    get: <T>(key: string, defaultValue: T): T => (map.has(key) ? map.get(key) : defaultValue),
    update: async (key: string, value: any) => {
      map.set(key, structuredClone(value));
    },
  };
}

describe('R3: 1-based range math, selection normalization, and PR-scoped state', () => {
  test('normalizes single-line and multi-line selections excluding trailing column-0 line', () => {
    expect(normalizeSelectionToOneBased({ start: { line: 0, character: 0 }, end: { line: 0, character: 0 } })).toEqual({
      startLine: 1,
      endLine: 1,
    });
    expect(normalizeSelectionToOneBased({ start: { line: 0, character: 0 }, end: { line: 3, character: 0 } })).toEqual({
      startLine: 1,
      endLine: 3,
    });
    expect(normalizeSelectionToOneBased({ start: { line: 2, character: 4 }, end: { line: 5, character: 2 } })).toEqual({
      startLine: 3,
      endLine: 6,
    });
  });

  test('merges uncovered or partially covered selections, and subtracts/splits when 100% covered', () => {
    let ranges = toggleReviewedRange([], { startLine: 2, endLine: 4 });
    expect(ranges).toEqual([{ startLine: 2, endLine: 4 }]);

    // Adjacent/overlapping partial selection (4..7 has uncovered lines 5..7) -> merges entire selection
    ranges = toggleReviewedRange(ranges, { startLine: 4, endLine: 7 });
    expect(ranges).toEqual([{ startLine: 2, endLine: 7 }]);

    // Selection spanning gap (1..9) -> merges
    ranges = toggleReviewedRange([{ startLine: 2, endLine: 3 }, { startLine: 6, endLine: 8 }], {
      startLine: 1,
      endLine: 9,
    });
    expect(ranges).toEqual([{ startLine: 1, endLine: 9 }]);

    // Fully covered sub-range (4..6 inside 1..9) -> splits into 1..3 and 7..9
    ranges = toggleReviewedRange(ranges, { startLine: 4, endLine: 6 });
    expect(ranges).toEqual([
      { startLine: 1, endLine: 3 },
      { startLine: 7, endLine: 9 },
    ]);

    // Exact match -> removes completely
    ranges = toggleReviewedRange(ranges, { startLine: 1, endLine: 3 });
    expect(ranges).toEqual([{ startLine: 7, endLine: 9 }]);

    expect(mergeRanges([{ startLine: 5, endLine: 6 }, { startLine: 2, endLine: 3 }, { startLine: 4, endLine: 4 }])).toEqual([
      { startLine: 2, endLine: 6 },
    ]);
  });

  test('keys state by PR vs local:<branch>, resets reviewed markers on headSha change, and preserves pendingComments on reset', async () => {
    const store = new ReviewStore(createMemoryStorage());
    const prKey = prReviewKey({ owner: 'acme', repo: 'widget', pullNumber: 12 });
    const localKey = localReviewKey('feat/x');

    await store.syncPrHead(prKey, 'sha-1');
    await store.toggleFileRange(prKey, 'src/a.ts', { startLine: 1, endLine: 5 });
    await store.toggleWholeFile(prKey, 'assets/logo.png');
    await store.addPendingComment(prKey, { id: 'c1', filePath: 'src/a.ts', line: 2, body: 'nit' });

    // Local branch stays isolated
    await store.toggleFileRange(localKey, 'src/a.ts', { startLine: 10, endLine: 12 });
    expect(store.getState(localKey).reviewedByFile['src/a.ts']).toEqual([{ startLine: 10, endLine: 12 }]);

    // headSha change resets reviewed ranges and wholeFileReviewed, preserves pendingComments
    const syncRes = await store.syncPrHead(prKey, 'sha-2');
    expect(syncRes.resetOccurred).toBe(true);
    const afterSha = store.getState(prKey);
    expect(afterSha.headSha).toBe('sha-2');
    expect(afterSha.reviewedByFile).toEqual({});
    expect(afterSha.wholeFileReviewed).toEqual({});
    expect(afterSha.pendingComments.length).toBe(1);

    // Explicit resetPrState clears reviewed markers while preserving pendingComments
    await store.toggleFileRange(prKey, 'src/a.ts', { startLine: 1, endLine: 3 });
    await store.resetReviewedState(prKey);
    const afterReset = store.getState(prKey);
    expect(afterReset.reviewedByFile).toEqual({});
    expect(afterReset.pendingComments.length).toBe(1);

    // computeFileSummary returns 1-based unreviewed ranges
    const summary = computeFileSummary('src/a.ts', [{ startLine: 2, endLine: 3 }], [1, 2, 3, 4, 6]);
    expect(summary.status).toBe('partial');
    expect(summary.unreviewedRanges).toEqual([
      { startLine: 1, endLine: 1 },
      { startLine: 4, endLine: 4 },
      { startLine: 6, endLine: 6 },
    ]);
  });

  test('serializes concurrent mutations and supports markRangesReviewed / clearFileReviewed', async () => {
    const store = new ReviewStore(createMemoryStorage());
    const key = prReviewKey({ owner: 'acme', repo: 'widget', pullNumber: 99 });

    await Promise.all([
      store.markRangesReviewed(key, 'src/a.ts', [
        { startLine: 1, endLine: 2 },
        { startLine: 10, endLine: 11 },
      ]),
      store.addPendingComment(key, { id: 'c1', filePath: 'src/a.ts', line: 1, body: 'first' }),
      store.addPendingComment(key, { id: 'c2', filePath: 'src/a.ts', line: 10, body: 'second' }),
    ]);

    const state = store.getState(key);
    expect(state.reviewedByFile['src/a.ts']).toEqual([
      { startLine: 1, endLine: 2 },
      { startLine: 10, endLine: 11 },
    ]);
    expect(state.pendingComments.map((c) => c.id)).toEqual(['c1', 'c2']);

    await store.clearFileReviewed(key, 'src/a.ts');
    expect(store.getState(key).reviewedByFile['src/a.ts']).toBeUndefined();
  });

  test('computeContiguousFileSummary computes offline range progress in O(ranges) matching computeFileSummary', () => {
    const partial = computeContiguousFileSummary('src/big.ts', [{ startLine: 3, endLine: 5 }], 10);
    expect(partial.status).toBe('partial');
    expect(partial.reviewedLines).toBe(3);
    expect(partial.totalLines).toBe(10);
    expect(partial.unreviewedRanges).toEqual([
      { startLine: 1, endLine: 2 },
      { startLine: 6, endLine: 10 },
    ]);

    const full = computeContiguousFileSummary('src/big.ts', [{ startLine: 1, endLine: 10 }], 10);
    expect(full.status).toBe('reviewed');
    expect(full.unreviewedRanges).toEqual([]);
  });
});
