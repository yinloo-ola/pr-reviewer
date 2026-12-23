import { describe, expect, test } from 'bun:test';
import { classifyPrFile } from '../src/core/diff';
import { PrCache } from '../src/core/prCache';
import type { PrContext } from '../src/core/types';
import { createMemoryMemento } from './helpers/vscodeMock';

function mementoWithAsyncWrites() {
  const { storeMap, storage } = createMemoryMemento(5);
  return { data: storeMap, ...storage };
}

function pr(pullNumber: number): PrContext {
  return {
    owner: 'acme',
    repo: 'widget',
    pullNumber,
    title: `PR ${pullNumber}`,
    headRef: `b${pullNumber}`,
    headSha: `sha${pullNumber}`,
    baseRef: 'main',
    files: new Map([
      [
        'a.ts',
        {
          filePath: 'a.ts',
          status: 'renamed',
          classification: 'diff',
          changedLines: new Set([2, 3]),
          commentableLines: new Set([1, 2, 3]),
          previousPath: 'old.ts',
        },
      ],
    ]),
  };
}

describe('PrCache', () => {
  test('concurrent writes for different branches are both kept', async () => {
    const storage = mementoWithAsyncWrites();
    const cache = new PrCache(storage);
    await Promise.all([cache.set('r:a', pr(1)), cache.set('r:b', pr(2)), cache.delete('r:missing')]);
    expect(cache.get('r:a')?.pullNumber).toBe(1);
    expect(cache.get('r:b')?.pullNumber).toBe(2);
  });

  test('round-trips a PR, including line sets and renamed paths', async () => {
    const cache = new PrCache(mementoWithAsyncWrites());
    await cache.set('r:a', pr(1));
    const file = cache.get('r:a')?.files.get('a.ts');
    expect(file?.changedLines).toEqual(new Set([2, 3]));
    expect(file?.commentableLines).toEqual(new Set([1, 2, 3]));
    expect(file?.previousPath).toBe('old.ts');
  });

  test('keeps only the most recently written branches', async () => {
    const cache = new PrCache(mementoWithAsyncWrites(), 2);
    await cache.set('r:a', pr(1));
    await cache.set('r:b', pr(2));
    const refreshA = () => cache.set('r:a', pr(1));
    const addCEvictingLeastRecentB = () => cache.set('r:c', pr(3));
    await refreshA();
    await addCEvictingLeastRecentB();
    expect(cache.get('r:a')).toBeDefined();
    expect(cache.get('r:b')).toBeUndefined();
    expect(cache.get('r:c')).toBeDefined();
  });

  test('removes cache data left by older versions', async () => {
    const storage = mementoWithAsyncWrites();
    storage.data.set('prReview.prCache.v1', { stale: true });
    await new PrCache(storage).removeLegacyVersions();
    expect(storage.data.has('prReview.prCache.v1')).toBe(false);
  });

  test('R1: classifyPrFile captures blobSha and deterministic patchHash, and PrCache round-trips them cleanly', async () => {
    const patched = classifyPrFile({
      filename: 'src/a.ts',
      status: 'modified',
      sha: 'abc123blob',
      patch: '@@ -1,1 +1,2 @@\n line\n+added',
    });
    const patchedSame = classifyPrFile({
      filename: 'src/a.ts',
      status: 'modified',
      sha: 'abc123blob',
      patch: '@@ -1,1 +1,2 @@\n line\n+added',
    });
    const patchedChanged = classifyPrFile({
      filename: 'src/a.ts',
      status: 'modified',
      sha: 'def456blob',
      patch: '@@ -1,1 +1,2 @@\n line\n+different',
    });
    const emptyPatch = classifyPrFile({
      filename: 'src/empty.ts',
      status: 'modified',
      sha: 'emptyblob',
      patch: '',
    });
    const patchless = classifyPrFile({
      filename: 'src/renamed.ts',
      previous_filename: 'src/old.ts',
      status: 'renamed',
      sha: 'sameblob',
      additions: 0,
      deletions: 0,
      changes: 0,
    });
    const patchlessChanged = classifyPrFile({
      filename: 'src/renamed.ts',
      previous_filename: 'src/other.ts',
      status: 'renamed',
      sha: 'sameblob',
      additions: 0,
      deletions: 0,
      changes: 0,
    });

    expect(patched.blobSha).toBe('abc123blob');
    expect(typeof patched.patchHash).toBe('string');
    expect(patched.patchHash!.length).toBeGreaterThan(0);
    expect(patched.patchHash).toBe(patchedSame.patchHash);
    expect(patched.patchHash).not.toBe(patchedChanged.patchHash);
    expect(emptyPatch.blobSha).toBe('emptyblob');
    expect(emptyPatch.patchHash).toBeTruthy();
    expect(emptyPatch.patchHash).not.toBe(patchless.patchHash);
    expect(patchless.blobSha).toBe('sameblob');
    expect(patchless.patchHash).toBeTruthy();
    expect(patchless.patchHash).not.toBe(patchlessChanged.patchHash);

    const storage = mementoWithAsyncWrites();
    const cache = new PrCache(storage);
    const context = pr(7);
    context.files.set('src/a.ts', patched);
    await cache.set('r:fp', context);
    const loaded = cache.get('r:fp');
    expect(loaded?.files.get('src/a.ts')?.blobSha).toBe('abc123blob');
    expect(loaded?.files.get('src/a.ts')?.patchHash).toBe(patched.patchHash);
    // Pre-seeded legacy cache entry lacking blobSha/patchHash loads without error.
    storage.data.set('prReview.prCache.v2', {
      'r:legacy': {
        owner: 'acme',
        repo: 'widget',
        pullNumber: 9,
        title: 'Legacy PR',
        headRef: 'old',
        headSha: 'oldsha',
        baseRef: 'main',
        files: [
          {
            filePath: 'legacy.ts',
            status: 'modified',
            classification: 'diff',
            changedLines: [1],
            commentableLines: [1],
          },
        ],
      },
    });
    const legacyFile = cache.get('r:legacy')?.files.get('legacy.ts');
    expect(legacyFile?.changedLines).toEqual(new Set([1]));
    expect(legacyFile?.blobSha).toBeUndefined();
    expect(legacyFile?.patchHash).toBeUndefined();
  });
});
