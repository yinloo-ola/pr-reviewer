import type { StateStorageLike } from './reviewStore';
import { createSerialQueue } from './serialQueue';
import type { PrContext, PrFileClassification, PrFileDiff } from './types';

const CACHE_KEY = 'prReview.prCache.v2';
const LEGACY_CACHE_KEYS = ['prReview.prCache.v1'];
// Only the most recently written branches are kept, so workspace storage stays bounded.
const DEFAULT_MAX_ENTRIES = 20;

interface CachedPrEntry {
  owner: string;
  repo: string;
  pullNumber: number;
  title: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  baseSha?: string;
  headOwner?: string;
  nodeId?: string;
  filesTruncated?: boolean;
  files: Array<{
    filePath: string;
    status: string;
    classification: PrFileClassification;
    changedLines: number[];
    commentableLines: number[];
    previousPath?: string;
  }>;
}

type CachedEntriesOldestFirst = Record<string, CachedPrEntry>;

function toCachedEntry(pr: PrContext): CachedPrEntry {
  const { files, ...summary } = pr;
  return {
    ...summary,
    files: Array.from(files.values(), (file) => ({
      ...file,
      changedLines: Array.from(file.changedLines),
      commentableLines: Array.from(file.commentableLines),
    })),
  };
}

function fromCachedEntry(entry: CachedPrEntry): PrContext {
  const files = new Map<string, PrFileDiff>();
  for (const file of entry.files) {
    const changedLines = new Set(file.changedLines);
    const commentableLines = new Set(file.commentableLines);
    files.set(file.filePath, { ...file, changedLines, commentableLines });
  }
  return { ...entry, files };
}

// Re-inserting last makes key order recency order, which dropOldestBeyond relies on.
function insertAsNewest(entries: CachedEntriesOldestFirst, branchKey: string, entry: CachedPrEntry): void {
  delete entries[branchKey];
  entries[branchKey] = entry;
}

function dropOldestBeyond(entries: CachedEntriesOldestFirst, maxEntries: number): void {
  const keysOldestFirst = Object.keys(entries);
  const excessCount = Math.max(0, keysOldestFirst.length - maxEntries);
  for (const staleKey of keysOldestFirst.slice(0, excessCount)) delete entries[staleKey];
}
export class PrCache {
  private readonly enqueue = createSerialQueue();

  constructor(
    private readonly storage: StateStorageLike,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES
  ) {}

  private readAll(): CachedEntriesOldestFirst {
    return this.storage.get<CachedEntriesOldestFirst>(CACHE_KEY, {});
  }

  get(branchKey: string): PrContext | undefined {
    const entry = this.readAll()[branchKey];
    return entry ? fromCachedEntry(entry) : undefined;
  }

  set(branchKey: string, pr: PrContext): Promise<void> {
    return this.enqueue(async () => {
      const entries = { ...this.readAll() };
      insertAsNewest(entries, branchKey, toCachedEntry(pr));
      dropOldestBeyond(entries, this.maxEntries);
      await this.storage.update(CACHE_KEY, entries);
    });
  }

  delete(branchKey: string): Promise<void> {
    return this.enqueue(async () => {
      const entries = { ...this.readAll() };
      if (!(branchKey in entries)) return;
      delete entries[branchKey];
      await this.storage.update(CACHE_KEY, entries);
    });
  }

  removeLegacyVersions(): Promise<void> {
    return this.enqueue(async () => {
      for (const legacyKey of LEGACY_CACHE_KEYS.filter((key) => this.hasStoredValue(key))) {
        await this.storage.update(legacyKey, undefined);
      }
    });
  }

  private hasStoredValue(key: string): boolean {
    return this.storage.get<unknown>(key, undefined) !== undefined;
  }
}
