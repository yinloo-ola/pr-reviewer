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

test('incremental edits batch in debounce without getText(), invalidate cached text, and fall back on version gap or undefined changes', async () => {
  let getTextCalls = 0;
  let text = 'typed\na\nb\n';
  const pr = { headSha: 'h1', files: new Map([['a.ts', { classification: 'diff' }]]) } as any;
  const drift = new LocalDrift({
    getPr: () => pr,
    fileKeyOf: () => 'a.ts',
    readPrText: async () => 'a\nb\n',
    onChanged: () => {},
  });
  const doc: any = {
    uri: { scheme: 'file' },
    version: 1,
    get lineCount() {
      return text.split('\n').length;
    },
    getText: () => {
      getTextCalls++;
      return text;
    },
  };

  await drift.sync(doc);
  expect(getTextCalls).toBe(1);
  expect(drift.editorLineOf('a.ts', 1)).toBe(2);

  // Two sequential edits inside the debounce window: insert 1 line each at top.
  text = `// e1\n${text}`;
  doc.version = 2;
  drift.track(doc, 10, [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text: '// e1\n' }]);
  text = `// e2\n${text}`;
  doc.version = 3;
  drift.track(doc, 10, [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text: '// e2\n' }]);
  await new Promise((r) => setTimeout(r, 30));
  expect(getTextCalls).toBe(1);
  expect(drift.editorLineOf('a.ts', 1)).toBe(4);

  // Cached text was invalidated on incremental patch, so syncText with pre-edit text must NOT falsely short-circuit.
  await drift.syncText('a.ts', 'typed\na\nb\n');
  expect(drift.editorLineOf('a.ts', 1)).toBe(2);

  // Version gap triggers Myers fallback (calls getText).
  text = `// gap\n${text}`;
  doc.version = 5;
  drift.track(doc, 10, [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text: '// gap\n' }]);
  await new Promise((r) => setTimeout(r, 30));
  expect(getTextCalls).toBe(2);

  // track() with undefined contentChanges mid-debounce discards queued incremental edits and falls back.
  text = `// u1\n${text}`;
  doc.version = 6;
  drift.track(doc, 10, [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text: '// u1\n' }]);
  text = `// u2\n${text}`;
  doc.version = 7;
  drift.track(doc, 10);
  await new Promise((r) => setTimeout(r, 30));
  expect(getTextCalls).toBe(3);

  // Explicit sync() cancels pending typingPauseTimer.
  text = `// cancelled\n${text}`;
  doc.version = 8;
  drift.track(doc, 200, [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text: '// cancelled\n' }]);
  await drift.sync(doc);
  const callsAfterSync = getTextCalls;
  await new Promise((r) => setTimeout(r, 230));
  expect(getTextCalls).toBe(callsAfterSync);
  drift.dispose();
});
