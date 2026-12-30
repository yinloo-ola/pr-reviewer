import { describe, expect, test } from 'bun:test';
import { DECISION_PROVIDERS, providerById, type RowInput } from '../src/core/decisionProviders';
import { MAX_ROW_CHARS, rowInputOf } from '../src/core/decisionRows';
import type { WalkthroughUnit } from '../src/core/types';

const unit = (over: Partial<WalkthroughUnit> & Pick<WalkthroughUnit, 'kind' | 'spans' | 'changedRanges'>): WalkthroughUnit => ({
  id: 'row',
  filePath: 'a.ts',
  symbol: 'two()',
  shortLabel: 'two()',
  range: { startLine: over.spans![0]!.startLine, endLine: over.spans!.at(-1)!.endLine },
  tier: 'review',
  reason: 'Updated symbol',
  source: 'rule',
  triageRanges: [],
  ...over,
});

const head = [
  "import x from 'y';",
  '',
  'export function one() {',
  '  return 1;',
  '}',
  'export function two() {',
  '  const a = 10;',
  '  return a;',
  '}',
  'export const LIMIT = 3;',
].join('\n');

const patch = [
  '@@ -1,12 +1,10 @@',
  " import x from 'y';",
  ' ',
  ' export function one() {',
  '-  return 0;',
  '+  return 1;',
  ' }',
  ' export function two() {',
  '-  const a = 2;',
  '+  const a = 10;',
  '   return a;',
  ' }',
  '-export const LIMIT = 2;',
  '+export const LIMIT = 3;',
].join('\n');

// A changed line, then a removal on its own further down the same function.
const removalPatch = ['@@ -6,2 +6,2 @@', ' export function two() {', '-  const a = 2;', '+  const a = 10;', '@@ -9,3 +8,2 @@', '   return a;', '-  assertAllowed(a);', ' }'].join('\n');

const context = (patchText: string, text = head) => ({
  title: 'Raise limits',
  description: 'Shown.<!-- hidden --> Also shown.',
  patch: patchText,
  text,
  functionSpans: [
    { startLine: 3, endLine: 5 },
    { startLine: 6, endLine: 9 },
  ],
});

const two = unit({ kind: 'function', spans: [{ startLine: 6, endLine: 9 }], changedRanges: [{ startLine: 7, endLine: 7 }] });

describe('row requests', () => {
  test('a function sends its text and only its own lines of the diff', () => {
    const input = rowInputOf(two, context(patch))!;
    expect(input).toMatchObject({ prTitle: 'Raise limits', filePath: 'a.ts', symbol: 'two()' });
    expect(input.prDescription).toBe('Shown. Also shown.');
    expect(input.functionText).toBe('export function two() {\n  const a = 10;\n  return a;\n}');
    expect(input.diff).toBe(' export function two() {\n-  const a = 2;\n+  const a = 10;\n   return a;\n }');
  });

  test('a removal-only hunk inside the function is part of its diff', () => {
    expect(rowInputOf(two, context(removalPatch))!.diff).toBe(
      ' export function two() {\n-  const a = 2;\n+  const a = 10;\n@@\n   return a;\n-  assertAllowed(a);\n }'
    );
  });

  test('a row outside any function sends the lines that are in no function', () => {
    const other = unit({ kind: 'declaration', spans: [{ startLine: 10, endLine: 10 }], changedRanges: [{ startLine: 10, endLine: 10 }] });
    const input = rowInputOf(other, context(patch))!;
    expect(input.functionText).toBeUndefined();
    expect(input.diff).toBe(" import x from 'y';\n \n@@\n-export const LIMIT = 2;\n+export const LIMIT = 3;");
  });

  test('leaves out a function that is too long and cuts a long description', () => {
    const long = head.replace('  return a;', `  return '${'x'.repeat(MAX_ROW_CHARS)}';`);
    const input = rowInputOf(two, { ...context(patch, long), description: `${'d'.repeat(2500)}<!-- open` })!;
    expect(input.functionText).toBeUndefined();
    expect(input.diff).toContain('+  const a = 10;');
    expect(input.prDescription).toHaveLength(2000);
  });
});

describe('row diffs without context between functions', () => {
  const headText = 'export function b(x: number, y: number) {\n  return x + y;\n}\nexport const LIMIT = 4;';
  // a() and a constant are deleted in the same block that changes b()'s first line.
  const joined = [
    '@@ -1,8 +1,4 @@',
    '-function a() {',
    '-  return secretOfA();',
    '-}',
    '-export const OLD = 1;',
    '-export function b(x: number) {',
    '+export function b(x: number, y: number) {',
    '   return x + y;',
    ' }',
    ' export const LIMIT = 4;',
  ].join('\n');
  const b = unit({ symbol: 'b()', shortLabel: 'b()', kind: 'function', spans: [{ startLine: 1, endLine: 3 }], changedRanges: [{ startLine: 1, endLine: 1 }] });
  const at = (patchText: string, text: string, functionSpans: Array<{ startLine: number; endLine: number }>) => ({
    title: 'T',
    description: '',
    patch: patchText,
    text,
    functionSpans,
  });

  test("keeps a deleted neighbour out of a function's diff, and out of other rows", () => {
    const diff = rowInputOf(b, at(joined, headText, [{ startLine: 1, endLine: 3 }]))!.diff;
    expect(diff).not.toContain('secretOfA');
    expect(diff).toContain('-export function b(x: number) {');
    expect(diff).toContain('+export function b(x: number, y: number) {');

    const limit = unit({ kind: 'declaration', symbol: 'LIMIT', spans: [{ startLine: 4, endLine: 4 }], changedRanges: [{ startLine: 4, endLine: 4 }] });
    const patchText = ['@@ -1,4 +1,4 @@', '-function a() {', '-  return secretOfA();', '-}', ' export function b() {', ' }', '-const n = 3;', '+export const LIMIT = 4;'].join('\n');
    const other = rowInputOf(limit, at(patchText, 'export function b() {\n}\nexport const LIMIT = 4;', [{ startLine: 1, endLine: 2 }]))!;
    expect(other.diff).not.toContain('secretOfA');
  });

  test('keeps the old body of a function that was renamed and rewritten', () => {
    const renamed = ['@@ -1,3 +1,3 @@', '-function before() {', '-  return old();', '-}', '+function after() {', '+  return fresh();', '+}'].join('\n');
    const after = unit({ symbol: 'after()', shortLabel: 'after()', kind: 'function', spans: [{ startLine: 1, endLine: 3 }], changedRanges: [{ startLine: 1, endLine: 3 }] });
    expect(rowInputOf(after, at(renamed, 'function after() {\n  return fresh();\n}', [{ startLine: 1, endLine: 3 }]))!.diff).toContain('-  return old();');
  });

  test('includes the removed last lines of a function that has no closing brace', () => {
    const text = 'def save(self):\n    write()\n\ndef load(self):\n    pass';
    const patchText = ['@@ -1,6 +1,5 @@', ' def save(self):', '-    old()', '+    write()', '-    self.audit()', ' ', ' def load(self):', '     pass'].join('\n');
    const trailing = ['@@ -1,2 +1,2 @@', ' def save(self):', '-    old()', '+    write()', '@@ -3,3 +2,2 @@', '-    self.audit()', ' ', ' def load(self):'].join('\n');
    const save = unit({ filePath: 'a.py', symbol: 'save()', shortLabel: 'save()', kind: 'function', spans: [{ startLine: 1, endLine: 2 }], changedRanges: [{ startLine: 2, endLine: 2 }] });
    const spans = [{ startLine: 1, endLine: 2 }, { startLine: 4, endLine: 5 }];
    for (const each of [patchText, trailing]) expect(rowInputOf(save, at(each, text, spans))!.diff).toContain('-    self.audit()');
  });
});

describe('providers', () => {
  const row: RowInput = { prTitle: 'T', prDescription: 'D', filePath: 'a.ts', symbol: 'two()', diff: '+x', functionText: 'fn', callsNothing: true };
  const request = (id: string, url: string) => providerById(id)!.request({ url, model: 'm', key: 'k' }, row);

  test('each builds the request its API documents, after any path prefix', () => {
    const openai = request('openai', 'https://api.openai.com');
    expect(openai.url).toBe('https://api.openai.com/v1/decisions');
    expect(openai.headers.Authorization).toBe('Bearer k');
    expect(openai.body.questions.map((q: any) => [q.type, q.name])).toEqual([['choice', 'tier'], ['score', 'risk']]);
    expect(openai.body.questions[0].choices.map((c: any) => c.value)).toEqual(['must', 'review', 'skip']);
    expect(openai.body.questions[1].levels).toHaveLength(5);

    const gemini = request('gemini', 'https://generativelanguage.googleapis.com/');
    expect(gemini.url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(gemini.headers['x-goog-api-key']).toBe('k');
    expect(Object.keys(gemini.body.questions.tier.criteria)).toEqual(['must', 'review', 'skip']);
    expect(gemini.body.questions.risk.criteria).toHaveLength(5);

    const jev = request('jev', 'https://llm.example.test/team/');
    expect(jev.url).toBe('https://llm.example.test/team/v1/systemone');
    expect(jev.headers.Authorization).toBe('Bearer k');
    for (const content of [openai.body.input, gemini.body.input, jev.body.state]) {
      for (const part of ['T', 'D', 'a.ts', 'two()', '+x', 'fn', 'calls no other changed function']) expect(content).toContain(part);
    }
    expect([openai.body.model, gemini.body.model, jev.body.model]).toEqual(['m', 'm', 'm']);
  });

  test('says nothing about calls unless the row is known to call nothing', () => {
    const built = providerById('jev')!.request({ url: 'https://x.test', model: 'm', key: 'k' }, { ...row, callsNothing: false });
    expect(built.body.state).not.toContain('calls no other');
  });

  test('each reads the label, its probability and the risk, and nothing from a refusal', () => {
    const listed = {
      answers: [
        { type: 'choice', name: 'tier', choice: 'skip', probabilities: [{ value: 'skip', probability: 0.95 }] },
        { type: 'score', name: 'risk', score: 1.1 },
      ],
    };
    const mapped = { answers: { tier: { type: 'choice', choice: 'must', probabilities: { must: 0.7, skip: 0.3 } }, risk: { score: 3.4 } } };
    expect(providerById('openai')!.read(listed)).toEqual({ tier: 'skip', probability: 0.95, risk: 1.1 });
    for (const id of ['gemini', 'jev']) expect(providerById(id)!.read(mapped)).toEqual({ tier: 'must', probability: 0.7, risk: 3.4 });
    for (const provider of DECISION_PROVIDERS) {
      expect(provider.read({ answers: [{ type: 'refusal', name: 'tier' }] })).toBeUndefined();
      expect(provider.read({})).toBeUndefined();
    }
  });

  test('each knows which errors mean the key was rejected', () => {
    const rejected = (id: string, status: number, body = '') => providerById(id)!.keyRejected(status, body);
    for (const id of ['openai', 'gemini', 'jev']) {
      expect(rejected(id, 401)).toBe(true);
      expect(rejected(id, 500)).toBe(false);
    }
    expect(rejected('gemini', 400, '{"error":{"details":[{"reason":"API_KEY_INVALID"}]}}')).toBe(true);
    expect(rejected('gemini', 400, '{"error":{"message":"bad question"}}')).toBe(false);
    expect(rejected('jev', 403)).toBe(false);
  });
});
