import { describe, expect, test } from 'bun:test';
import { PrCache } from '../src/core/prCache';
import type { PrContext } from '../src/core/types';

function mementoWithAsyncWrites() {
  const data = new Map<string, unknown>();
  return {
    data,
    get: <T>(key: string, fallback?: T): T => (data.has(key) ? (data.get(key) as T) : (fallback as T)),
    update: async (key: string, value: unknown) => {
      await new Promise((r) => setTimeout(r, 5));
      if (value === undefined) data.delete(key);
      else data.set(key, structuredClone(value));
    },
  };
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
});
