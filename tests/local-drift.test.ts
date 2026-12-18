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
