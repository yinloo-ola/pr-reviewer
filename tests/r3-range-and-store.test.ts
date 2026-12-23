import { describe, expect, test } from 'bun:test';
import {
  computeContiguousFileSummary,
  computeFileSummary,
  intersectSortedRanges,
  mergeRanges,
  normalizeSelectionToOneBased,
  rangesOfLines,
  toggleReviewedRange,
} from '../src/core/rangeMath';
import { findCommentsOutsideDiff } from '../src/core/githubClient';
import { localReviewKey, prReviewKey, ReviewStore } from '../src/core/reviewStore';
import { createMemoryMemento } from './helpers/vscodeMock';

const createMemoryStorage = () => createMemoryMemento().storage;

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

  test('a selection ending on an empty line includes it: column 0 is the whole line', () => {
    const lineThreeIsEmpty = (line: number) => line === 3;
    const toEmptyLine = { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } };
    expect(normalizeSelectionToOneBased(toEmptyLine, lineThreeIsEmpty)).toEqual({ startLine: 1, endLine: 4 });
    const toLineAfterIt = { start: { line: 0, character: 0 }, end: { line: 4, character: 0 } };
    expect(normalizeSelectionToOneBased(toLineAfterIt, lineThreeIsEmpty)).toEqual({ startLine: 1, endLine: 4 });
  });

  test('merges uncovered or partially covered selections, and subtracts/splits when 100% covered', () => {
    let ranges = toggleReviewedRange([], { startLine: 2, endLine: 4 });
    expect(ranges).toEqual([{ startLine: 2, endLine: 4 }]);

    const partlyUncoveredSelection = { startLine: 4, endLine: 7 };
    ranges = toggleReviewedRange(ranges, partlyUncoveredSelection);
    expect(ranges).toEqual([{ startLine: 2, endLine: 7 }]);

    const twoRangesWithGap = [{ startLine: 2, endLine: 3 }, { startLine: 6, endLine: 8 }];
    const selectionSpanningGap = { startLine: 1, endLine: 9 };
    ranges = toggleReviewedRange(twoRangesWithGap, selectionSpanningGap);
    expect(ranges).toEqual([{ startLine: 1, endLine: 9 }]);

    const fullyCoveredMiddle = { startLine: 4, endLine: 6 };
    ranges = toggleReviewedRange(ranges, fullyCoveredMiddle);
    expect(ranges).toEqual([
      { startLine: 1, endLine: 3 },
      { startLine: 7, endLine: 9 },
    ]);

    const exactlyFirstRange = { startLine: 1, endLine: 3 };
    ranges = toggleReviewedRange(ranges, exactlyFirstRange);
    expect(ranges).toEqual([{ startLine: 7, endLine: 9 }]);

    expect(mergeRanges([{ startLine: 5, endLine: 6 }, { startLine: 2, endLine: 3 }, { startLine: 4, endLine: 4 }])).toEqual([
      { startLine: 2, endLine: 6 },
    ]);
  });

  test('intersectSortedRanges returns only overlapping sub-ranges in linear order', () => {
    expect(intersectSortedRanges([], [{ startLine: 1, endLine: 5 }])).toEqual([]);
    expect(intersectSortedRanges([{ startLine: 1, endLine: 5 }], [])).toEqual([]);
    expect(
      intersectSortedRanges(
        [
          { startLine: 1, endLine: 10 },
          { startLine: 15, endLine: 20 },
        ],
        [
          { startLine: 3, endLine: 5 },
          { startLine: 8, endLine: 12 },
          { startLine: 18, endLine: 18 },
          { startLine: 25, endLine: 30 },
        ]
      )
    ).toEqual([
      { startLine: 3, endLine: 5 },
      { startLine: 8, endLine: 10 },
      { startLine: 18, endLine: 18 },
    ]);
  });

  test('keys state by PR vs local:<branch>, resets reviewed markers on headSha change, and preserves pendingComments on reset', async () => {
    const store = new ReviewStore(createMemoryStorage());
    const prKey = prReviewKey({ owner: 'acme', repo: 'widget', pullNumber: 12 });
    const localKey = localReviewKey('feat/x');

    await store.syncPrHead(prKey, 'sha-1');
    await store.toggleFileRange(prKey, 'src/a.ts', { startLine: 1, endLine: 5 });
    const wholeFile = { filePath: 'assets/logo.png' };
    await store.setFilesReviewed(prKey, true, [wholeFile]);
    await store.addPendingComment(prKey, { id: 'c1', filePath: 'src/a.ts', line: 2, body: 'nit' });

    await store.toggleFileRange(localKey, 'src/a.ts', { startLine: 10, endLine: 12 });
    const localBranchState = store.getState(localKey);
    expect(localBranchState.reviewedByFile['src/a.ts']).toEqual([{ startLine: 10, endLine: 12 }]);

    const newHeadSync = await store.syncPrHead(prKey, 'sha-2');
    expect(newHeadSync.headChanged).toBe(true);
    const afterSha = store.getState(prKey);
    expect(afterSha.headSha).toBe('sha-2');
    expect(afterSha.reviewedByFile).toEqual({});
    expect(afterSha.wholeFileReviewed).toEqual({});
    expect(afterSha.pendingComments.length).toBe(1);

    await store.toggleFileRange(prKey, 'src/a.ts', { startLine: 1, endLine: 3 });
    await store.resetReviewedState(prKey);
    const afterReset = store.getState(prKey);
    expect(afterReset.reviewedByFile).toEqual({});
    expect(afterReset.pendingComments.length).toBe(1);
  });

  test('serializes concurrent mutations and supports setFilesReviewed (mark ranges, then clear)', async () => {
    const store = new ReviewStore(createMemoryStorage());
    const key = prReviewKey({ owner: 'acme', repo: 'widget', pullNumber: 99 });

    await Promise.all([
      store.setFilesReviewed(key, true, [
        {
          filePath: 'src/a.ts',
          ranges: [
            { startLine: 1, endLine: 2 },
            { startLine: 10, endLine: 11 },
          ],
        },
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

    await store.setFilesReviewed(key, false, [{ filePath: 'src/a.ts' }]);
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

    const clamped = computeContiguousFileSummary('src/big.ts', [{ startLine: 0, endLine: 12 }], 10);
    expect(clamped.status).toBe('reviewed');
    expect(clamped.reviewedLines).toBe(10);
    expect(clamped.unreviewedRanges).toEqual([]);

    const empty = computeContiguousFileSummary('src/empty.ts', [{ startLine: 1, endLine: 2 }], 0);
    expect(empty.status).toBe('unreviewed');
    expect(empty.totalLines).toBe(0);
    expect(empty.reviewedLines).toBe(0);
    expect(empty.unreviewedRanges).toEqual([]);
  });

  test('S2: a PR file\'s line set is turned into ranges once, however often it is read', () => {
    let iterations = 0;
    class CountingSet extends Set<number> {
      override [Symbol.iterator]() {
        iterations++;
        return super[Symbol.iterator]();
      }
      override values() {
        iterations++;
        return super.values();
      }
    }
    const changed = new CountingSet([1, 2, 3, 4, 6]);
    expect(rangesOfLines(changed)).toBe(rangesOfLines(changed));
    expect(rangesOfLines(changed)).toEqual([
      { startLine: 1, endLine: 4 },
      { startLine: 6, endLine: 6 },
    ]);

    const a = computeFileSummary('src/a.ts', [{ startLine: 2, endLine: 3 }], changed);
    const b = computeFileSummary('src/a.ts', [{ startLine: 6, endLine: 6 }], changed);
    expect(a.unreviewedRanges).toEqual([
      { startLine: 1, endLine: 1 },
      { startLine: 4, endLine: 4 },
      { startLine: 6, endLine: 6 },
    ]);
    expect(a.reviewedLines).toBe(2);
    expect(b.status).toBe('partial');
    expect(iterations).toBe(1);
  });

  test('S2: state reads for rendering do not copy the stored state', async () => {
    const store = new ReviewStore(createMemoryStorage());
    await store.toggleFileRange('k', 'a.ts', { startLine: 1, endLine: 2 });
    expect(store.getStateView('k')).toBe(store.getStateView('k'));
    expect(store.getStateView('k').reviewedByFile['a.ts']).toEqual([{ startLine: 1, endLine: 2 }]);
    expect(store.getStateView('missing').pendingComments).toEqual([]);
  });

  test('syncPrHead carries marks over a known old→new diff, and fully resets otherwise', async () => {
    const store = new ReviewStore(createMemoryStorage());
    await store.syncPrHead('k', 'sha1');
    await store.toggleFileRange('k', 'keep.ts', { startLine: 1, endLine: 3 });
    await store.toggleFileRange('k', 'edit.ts', { startLine: 1, endLine: 1 });

    const changed = [{ filePath: 'edit.ts', status: 'modified', patch: '@@ -1,1 +1,1 @@\n-a\n+b' }];
    const carriedOver = await store.syncPrHead('k', 'sha2', { fromSha: 'sha1', files: changed });
    expect(carriedOver).toEqual({ headChanged: true, carriedOver: true, previousSha: 'sha1' });
    expect(store.getStateView('k').reviewedByFile).toEqual({ 'keep.ts': [{ startLine: 1, endLine: 3 }] });

    const diffFromStaleHead = { fromSha: 'sha1', files: [] };
    const fullReset = await store.syncPrHead('k', 'sha3', diffFromStaleHead);
    expect(fullReset.carriedOver).toBe(false);
    expect(store.getStateView('k').reviewedByFile).toEqual({});
  });

  test('syncPrHead moves pending comments with their code', async () => {
    const store = new ReviewStore(createMemoryStorage());
    await store.syncPrHead('k', 'sha1');
    await store.addPendingComment('k', { id: 'c1', filePath: 'a.ts', line: 3, body: 'nit' });

    const insertAtTop = [{ filePath: 'a.ts', status: 'modified', patch: '@@ -1,1 +1,2 @@\n+new\n one' }];
    await store.syncPrHead('k', 'sha2', { fromSha: 'sha1', files: insertAtTop });
    expect(store.getPendingComments('k').map((c) => c.line)).toEqual([4]);
  });

  test('changes apply at once; saves start in order without being awaited', async () => {
    const saved: unknown[] = [];
    const neverFinishingStorage = {
      get: <T>(_key: string, fallback: T) => fallback,
      update: (_key: string, value: unknown) => {
        saved.push(structuredClone(value));
        return new Promise<void>(() => {});
      },
    };
    const store = new ReviewStore(neverFinishingStorage);
    await store.toggleFileRange('k', 'a.ts', { startLine: 1, endLine: 1 });
    await store.addPendingComment('k', { id: 'c1', filePath: 'a.ts', line: 2, body: 'nit' });

    expect(store.getReviewedRanges('k', 'a.ts')).toEqual([{ startLine: 1, endLine: 1 }]);
    expect(store.getPendingComments('k')).toHaveLength(1);
    expect(saved.map((all: any) => all.k.pendingComments.length)).toEqual([0, 1]);
  });

  test('a failed save is reported, the change is kept, and the next save includes it', async () => {
    const saved: any[] = [];
    let failNext = true;
    const failures: unknown[] = [];
    const flakyStorage = {
      get: <T>(_key: string, fallback: T) => fallback,
      update: async (_key: string, value: unknown) => {
        if (failNext) {
          failNext = false;
          throw new Error('disk full');
        }
        saved.push(structuredClone(value));
      },
    };
    const store = new ReviewStore(flakyStorage, undefined, (error) => failures.push(error));
    await store.toggleFileRange('k', 'a.ts', { startLine: 1, endLine: 1 });
    await new Promise((settled) => setTimeout(settled, 0));
    expect(failures.map(String)).toEqual(['Error: disk full']);
    expect(store.getReviewedRanges('k', 'a.ts')).toEqual([{ startLine: 1, endLine: 1 }]);

    await store.toggleFileRange('k', 'a.ts', { startLine: 3, endLine: 3 });
    await new Promise((settled) => setTimeout(settled, 0));
    expect(saved.at(-1).k.reviewedByFile['a.ts']).toEqual([
      { startLine: 1, endLine: 1 },
      { startLine: 3, endLine: 3 },
    ]);
  });

  test('syncPrHead flags a pending comment whose line the new head changed, and submit checks treat it as invalid', async () => {
    const store = new ReviewStore(createMemoryStorage());
    await store.syncPrHead('k', 'sha1');
    await store.addPendingComment('k', { id: 'edited', filePath: 'a.ts', line: 3, body: 'on the old line 3' });
    await store.addPendingComment('k', { id: 'kept', filePath: 'a.ts', line: 1, body: 'unchanged line' });

    const insertTwoLinesAndEditLine3 = [
      { filePath: 'a.ts', status: 'modified', patch: '@@ -1,3 +1,5 @@\n+x\n+y\n one\n two\n-three\n+THREE' },
    ];
    await store.syncPrHead('k', 'sha2', { fromSha: 'sha1', files: insertTwoLinesAndEditLine3 });
    const [edited, kept] = store.getPendingComments('k');
    expect(edited).toMatchObject({ line: 3, lineChanged: true });
    expect(kept).toEqual({ id: 'kept', filePath: 'a.ts', line: 3, body: 'unchanged line' });

    const everyLineCommentable = new Set([1, 2, 3, 4, 5]);
    const pr = { files: new Map([['a.ts', { commentableLines: everyLineCommentable }]]) } as any;
    expect(findCommentsOutsideDiff(pr, store.getPendingComments('k')).map((c) => c.id)).toEqual(['edited']);
  });

  test('the state just written is never the one dropped, even when every older state has pending comments', async () => {
    const store = new ReviewStore(createMemoryStorage(), 1);
    await store.addPendingComment('with-comment', { id: 'c1', filePath: 'a.ts', line: 1, body: 'keep' });
    await store.toggleFileRange('just-marked', 'a.ts', { startLine: 1, endLine: 1 });
    expect(store.getReviewedRanges('just-marked', 'a.ts')).toEqual([{ startLine: 1, endLine: 1 }]);
    expect(store.getPendingComments('with-comment')).toHaveLength(1);
  });

  test('bounds stored entries while never evicting keys with pending comments', async () => {
    const store = new ReviewStore(createMemoryStorage(), 2);
    await store.addPendingComment('with-comment', { id: 'c1', filePath: 'a.ts', line: 1, body: 'keep' });
    await store.toggleFileRange('old-clean', 'a.ts', { startLine: 1, endLine: 1 });
    await store.toggleFileRange('new-clean', 'a.ts', { startLine: 1, endLine: 1 });

    expect(store.getPendingComments('with-comment')).toHaveLength(1);
    expect(store.getReviewedRanges('old-clean', 'a.ts')).toEqual([]);
    expect(store.getReviewedRanges('new-clean', 'a.ts')).toEqual([{ startLine: 1, endLine: 1 }]);
  });

  test('R2: syncPrHead preserves unchanged files on force-push, handles shifted blobs safely, backfills fingerprints, and recomputes wasFullyReviewed on fast-forward', async () => {
    const file = (
      filePath: string,
      lines: number[],
      blobSha?: string,
      patchHash?: string,
      status = 'modified'
    ) => ({
      filePath,
      status,
      classification: lines.length === 0 ? ('renamed' as const) : ('diff' as const),
      changedLines: new Set(lines),
      commentableLines: new Set(lines),
      ...(blobSha !== undefined ? { blobSha } : {}),
      ...(patchHash !== undefined ? { patchHash } : {}),
    });

    const store = new ReviewStore(createMemoryStorage());
    const v1Files = new Map([
      ['exact-partial.ts', file('exact-partial.ts', [1, 2, 3], 'blob-ep', 'p-ep')],
      ['full-shifted.ts', file('full-shifted.ts', [1, 2], 'blob-fs', 'p-fs-1')],
      ['full-to-zero.ts', file('full-to-zero.ts', [1, 2], 'blob-fz', 'p-fz-1')],
      ['partial-shifted.ts', file('partial-shifted.ts', [1, 2, 3], 'blob-ps', 'p-ps-1')],
      ['changed.ts', file('changed.ts', [1, 2], 'blob-ch-1', 'p-ch-1')],
      ['missing-sha.ts', file('missing-sha.ts', [1, 2], undefined, 'p-ms')],
      ['removed.ts', file('removed.ts', [1, 2], 'blob-rm', 'p-rm')],
    ]);

    await store.syncPrHead('pr', 'sha1', undefined, v1Files);
    await store.toggleFileRange('pr', 'exact-partial.ts', { startLine: 1, endLine: 2 }, v1Files.get('exact-partial.ts'));
    await store.setFilesReviewed('pr', true, [
      { filePath: 'full-shifted.ts', ranges: [{ startLine: 1, endLine: 2 }], file: v1Files.get('full-shifted.ts') },
      { filePath: 'full-to-zero.ts', ranges: [{ startLine: 1, endLine: 2 }], file: v1Files.get('full-to-zero.ts') },
      { filePath: 'changed.ts', ranges: [{ startLine: 1, endLine: 2 }], file: v1Files.get('changed.ts') },
      { filePath: 'missing-sha.ts', ranges: [{ startLine: 1, endLine: 2 }], file: v1Files.get('missing-sha.ts') },
      { filePath: 'removed.ts', ranges: [{ startLine: 1, endLine: 2 }], file: v1Files.get('removed.ts') },
    ]);
    await store.toggleFileRange('pr', 'partial-shifted.ts', { startLine: 1, endLine: 2 }, v1Files.get('partial-shifted.ts'));
    await store.addPendingComment('pr', { id: 'c1', filePath: 'changed.ts', line: 1, body: 'keep comment' });

    const v2Files = new Map([
      ['exact-partial.ts', file('exact-partial.ts', [1, 2, 3], 'blob-ep', 'p-ep')],
      ['full-shifted.ts', file('full-shifted.ts', [5, 6, 7], 'blob-fs', 'p-fs-2')],
      ['full-to-zero.ts', file('full-to-zero.ts', [], 'blob-fz', 'p-fz-2')],
      ['partial-shifted.ts', file('partial-shifted.ts', [5, 6, 7], 'blob-ps', 'p-ps-2')],
      ['changed.ts', file('changed.ts', [1, 2], 'blob-ch-2', 'p-ch-2')],
      ['missing-sha.ts', file('missing-sha.ts', [1, 2], undefined, 'p-ms')],
    ]);

    const res = await store.syncPrHead('pr', 'sha2', undefined, v2Files);
    expect(res.headChanged).toBe(true);
    expect(res.carriedOver).toBe(false);
    expect(res.preservedCount).toBe(3);
    expect([...(res.preservedExactPaths ?? [])]).toEqual(['exact-partial.ts']);

    const afterForce = store.getStateView('pr');
    expect(afterForce.reviewedByFile['exact-partial.ts']).toEqual([{ startLine: 1, endLine: 2 }]);
    expect(afterForce.reviewedByFile['full-shifted.ts']).toEqual([{ startLine: 5, endLine: 7 }]);
    expect(afterForce.wholeFileReviewed['full-shifted.ts']).toBeUndefined();
    expect(afterForce.wholeFileReviewed['full-to-zero.ts']).toBe(true);
    expect(afterForce.reviewedByFile['full-to-zero.ts']).toBeUndefined();
    expect(afterForce.reviewedByFile['partial-shifted.ts']).toBeUndefined();
    expect(afterForce.fileFingerprints?.['partial-shifted.ts']).toBeUndefined();
    expect(afterForce.reviewedByFile['changed.ts']).toBeUndefined();
    expect(afterForce.reviewedByFile['missing-sha.ts']).toBeUndefined();
    expect(afterForce.reviewedByFile['removed.ts']).toBeUndefined();
    expect(afterForce.fileFingerprints?.['removed.ts']).toBeUndefined();
    expect(afterForce.pendingComments).toHaveLength(1);

    // Fast-forward adding a line to full-shifted.ts downgrades wasFullyReviewed to false, and renames move fingerprint keys.
    const v3Files = new Map([
      ['full-shifted.ts', file('full-shifted.ts', [5, 6, 7, 8], 'blob-fs-new', 'p-fs-3')],
      ['renamed-ep.ts', file('renamed-ep.ts', [1, 2, 3], 'blob-ep', 'p-ep', 'renamed')],
    ]);
    await store.syncPrHead(
      'pr',
      'sha3',
      {
        fromSha: 'sha2',
        files: [
          { filePath: 'renamed-ep.ts', previousPath: 'exact-partial.ts', status: 'renamed' },
        ],
      },
      v3Files
    );
    const afterFf = store.getStateView('pr');
    expect(afterFf.fileFingerprints?.['full-shifted.ts']?.wasFullyReviewed).toBe(false);
    expect(afterFf.fileFingerprints?.['exact-partial.ts']).toBeUndefined();
    expect(afterFf.fileFingerprints?.['renamed-ep.ts']?.blobSha).toBe('blob-ep');

    // Removing the unreviewed line on fast-forward upgrades wasFullyReviewed from false -> true.
    const v4Files = new Map([
      ['full-shifted.ts', file('full-shifted.ts', [5, 6, 7], 'blob-fs-trimmed', 'p-fs-4')],
    ]);
    await store.syncPrHead(
      'pr',
      'sha4',
      {
        fromSha: 'sha3',
        files: [{ filePath: 'full-shifted.ts', status: 'modified', patch: '@@ -7,2 +7,1 @@\n line 7\n-line 8' }],
      },
      v4Files
    );
    expect(store.getStateView('pr').fileFingerprints?.['full-shifted.ts']?.wasFullyReviewed).toBe(true);

    // Shallow-copy immutability: mutating again does not alter a previously read view's fileFingerprints.
    const beforeView = store.getStateView('pr');
    await store.setFilesReviewed('pr', false, [{ filePath: 'full-shifted.ts' }]);
    expect(beforeView.fileFingerprints?.['full-shifted.ts']).toBeDefined();
    expect(store.getStateView('pr').fileFingerprints?.['full-shifted.ts']).toBeUndefined();

    // Backfill on same headSha for upgraded states lacking fingerprints.
    const legacyStorage = createMemoryStorage();
    const legacyStore = new ReviewStore(legacyStorage);
    await legacyStore.syncPrHead('legacy', 'shaX');
    await legacyStore.toggleFileRange('legacy', 'full-shifted.ts', { startLine: 5, endLine: 8 });
    expect(legacyStore.getStateView('legacy').fileFingerprints?.['full-shifted.ts']).toBeUndefined();
    await legacyStore.syncPrHead('legacy', 'shaX', undefined, v3Files);
    expect(legacyStore.getStateView('legacy').fileFingerprints?.['full-shifted.ts']).toEqual({
      blobSha: 'blob-fs-new',
      patchHash: 'p-fs-3',
      wasFullyReviewed: true,
    });
  });
});

