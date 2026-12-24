import { expect, test } from 'bun:test';
import { LocalDrift } from '../src/vscode/localDrift';

test('a failed read of the PR text is retried, so one timeout does not switch off line mapping for the whole head', async () => {
  let reads = 0;
  const pr = { headSha: 'h1', files: new Map([['a.ts', { classification: 'diff' }]]) } as any;
  const drift = new LocalDrift({
    getPr: () => pr,
    fileKeyOf: () => 'a.ts',
    readPrText: async () => {
      if (reads++ === 0) throw new Error('timeout');
      return 'a\nb\n';
    },
    onChanged: () => {},
    retryReadAfterMs: 0,
  });
  const docWithOneLineTypedAbove = { getText: () => 'typed\na\nb\n' } as any;

  await drift.sync(docWithOneLineTypedAbove);
  const unmappedAfterFailedRead = 1;
  expect(drift.editorLineOf('a.ts', 1)).toBe(unmappedAfterFailedRead);
  await new Promise((r) => setTimeout(r, 5));
  await drift.sync(docWithOneLineTypedAbove);
  expect(reads).toBe(2);
  expect(drift.editorLineOf('a.ts', 1)).toBe(2);
});

test('retryFailedReads lets a manual refresh retry failed PR reads immediately', async () => {
  let reads = 0;
  const pr = { headSha: 'h1', files: new Map([['a.ts', { classification: 'diff' }]]) } as any;
  const drift = new LocalDrift({
    getPr: () => pr,
    fileKeyOf: () => 'a.ts',
    readPrText: async () => {
      if (reads++ === 0) throw new Error('timeout');
      return 'a\nb\n';
    },
    onChanged: () => {},
    retryReadAfterMs: 30_000,
  });
  const doc = { getText: () => 'typed\na\nb\n' } as any;

  await drift.sync(doc);
  expect(drift.editorLineOf('a.ts', 1)).toBe(1);
  drift.retryFailedReads();
  await drift.sync(doc);
  expect(reads).toBe(2);
  expect(drift.editorLineOf('a.ts', 1)).toBe(2);
});

test('sync skips getText when document version has not changed', async () => {
  let getTextCalls = 0;
  const pr = { headSha: 'h1', files: new Map([['a.ts', { classification: 'diff' }]]) } as any;
  const drift = new LocalDrift({
    getPr: () => pr,
    fileKeyOf: () => 'a.ts',
    readPrText: async () => 'a\nb\n',
    onChanged: () => {},
  });
  let text = 'typed\na\nb\n';
  const doc: any = {
    uri: { scheme: 'file' },
    version: 1,
    getText: () => {
      getTextCalls++;
      return text;
    },
  };

  await drift.sync(doc);
  await drift.sync(doc);
  expect(getTextCalls).toBe(1);
  expect(drift.editorLineOf('a.ts', 1)).toBe(2);

  doc.version = 2;
  text = 'typed\nmore\na\nb\n';
  await drift.sync(doc);
  expect(getTextCalls).toBe(2);
  expect(drift.editorLineOf('a.ts', 1)).toBe(3);
});

test('track skips scheduling a duplicate sync when an identical (file, head, generation, version) sync is already in flight', async () => {
  let resolveRead!: (text: string) => void;
  let getTextCalls = 0;
  const pr = { headSha: 'h1', files: new Map([['a.ts', { classification: 'diff' }]]) } as any;
  const drift = new LocalDrift({
    getPr: () => pr,
    fileKeyOf: () => 'a.ts',
    readPrText: () => new Promise<string>((r) => (resolveRead = r)),
    onChanged: () => {},
  });
  const doc: any = {
    uri: { scheme: 'file' },
    version: 1,
    getText: () => {
      getTextCalls++;
      return 'typed\na\nb\n';
    },
  };

  const first = drift.sync(doc);
  drift.track(doc, 0);
  await new Promise((r) => setTimeout(r, 20));
  expect(getTextCalls).toBe(1);
  resolveRead('a\nb\n');
  await first;
  expect(drift.editorLineOf('a.ts', 1)).toBe(2);
  drift.dispose();
});

test('stale remap does not overwrite or drop a newer docVersion map', async () => {
  const pr = { headSha: 'h1', files: new Map([['a.ts', { classification: 'diff' }]]) } as any;
  let prText: string | undefined = 'a\nb\n';
  const drift = new LocalDrift({
    getPr: () => pr,
    fileKeyOf: () => 'a.ts',
    readPrText: async () => prText,
    onChanged: () => {},
  });
  const docV2: any = { uri: { scheme: 'file' }, version: 2, getText: () => 'v2\nx\na\nb\n' };
  const docV1: any = { uri: { scheme: 'file' }, version: 1, getText: () => 'v1\na\nb\n' };

  await drift.sync(docV2);
  expect(drift.editorLineOf('a.ts', 1)).toBe(3);

  // Older docVersion must NOT overwrite v2's map.
  await drift.sync(docV1);
  expect(drift.editorLineOf('a.ts', 1)).toBe(3);
  drift.dispose();
});
