import { describe, expect, test } from 'bun:test';
import { buildCallTrees, linkByName } from '../src/core/callTree';
import { classifyPrFile } from '../src/core/diff';
import type { PrContext, PrWalkthroughGuideUnitV1 } from '../src/core/types';
import { buildWalkthroughPlan, parseWalkthroughGuide } from '../src/core/walkthroughGuide';

// send() changes lines 4 and 5, log() changes line 8; the import changes too.
const TEXT = [
  "import { x } from './x';",
  '',
  'export function send() {',
  '  log(1);',
  '  return 2;',
  '}',
  'export function log(n: number) {',
  '  return n + 1;',
  '}',
  'export const untouched = 1;',
  '',
].join('\n');

function plan(units: Array<Partial<PrWalkthroughGuideUnitV1>>, filename = 'src/send.ts', headSha = 'head') {
  const file = classifyPrFile({
    filename,
    status: 'modified',
    patch: [
      '@@ -1,8 +1,8 @@',
      "-import { y } from './y';",
      "+import { x } from './x';",
      ' ',
      ' export function send() {',
      '-  log(0);',
      '-  return 1;',
      '+  log(1);',
      '+  return 2;',
      ' }',
      ' export function log(n: number) {',
      '-  return n;',
      '+  return n + 1;',
    ].join('\n'),
  });
  const pr = { pullNumber: 1, owner: 'o', repo: 'r', headSha: 'head', files: new Map([[filename, file]]) } as unknown as PrContext;
  const guide = parseWalkthroughGuide(
    JSON.stringify({
      schemaVersion: 1,
      headSha,
      units: units.map((unit) => ({ filePath: filename, symbol: 'entry', tier: 'review', reason: 'why', ...unit })),
    })
  )!;
  const textByFile = new Map([[filename, TEXT]]);
  const built = buildWalkthroughPlan(pr, { guide, textByFile, links: [] });
  const row = (label: string) => built.units.find((unit) => unit.shortLabel === label)!;
  return { built, row, textByFile };
}

const tiers = (unit: { triageRanges: Array<{ startLine: number; endLine: number; tier: string }> }) =>
  unit.triageRanges.map((range) => [range.startLine, range.endLine, range.tier]);

describe('AI guide notes on rows built from code', () => {
  test('attaches several entries to one function, each priority on its own lines', () => {
    const { row, built } = plan([
      { startLine: 4, endLine: 4, tier: 'must', reason: 'auth', detail: 'check the token' },
      { startLine: 5, endLine: 5, tier: 'skip', confidence: 0.99, reason: 'constant' },
    ]);
    expect(built.units.map((unit) => unit.shortLabel).sort()).toEqual(['Imports', 'log()', 'send()']);
    expect(row('send()').notes).toEqual(['auth', 'constant']);
    expect(row('send()').detail).toBe('check the token');
    expect(tiers(row('send()'))).toEqual([
      [4, 4, 'must'],
      [5, 5, 'skip'],
    ]);
    expect(row('send()').tier).toBe('must');
    expect(row('log()').notes).toBeUndefined();
  });

  test('leaves the other changed lines at their rule priority when a note says skip for some', () => {
    const { row } = plan([{ startLine: 4, endLine: 4, tier: 'skip', confidence: 0.99, reason: 'log text' }]);
    expect(tiers(row('send()'))).toEqual([
      [4, 4, 'skip'],
      [5, 5, 'review'],
    ]);
    expect(row('send()').tier).toBe('review');
  });

  test('shows an entry that spans two functions on both', () => {
    const { row } = plan([{ startLine: 5, endLine: 8, reason: 'pair' }]);
    expect([row('send()').notes, row('log()').notes]).toEqual([['pair'], ['pair']]);
  });

  test('puts a note on imports on the imports row, and one on unchanged code on its own row', () => {
    const { row, built } = plan([
      { startLine: 1, endLine: 1, tier: 'must', reason: 'new dependency' },
      { symbol: 'untouched', startLine: 10, endLine: 10, tier: 'must', reason: 'now stale' },
    ]);
    expect([row('Imports').tier, row('Imports').notes]).toEqual(['must', ['new dependency']]);
    const own = row('untouched');
    expect([own.tier, own.reason, own.changedRanges, own.noteLines]).toEqual([
      'must',
      'now stale',
      [],
      { startLine: 10, endLine: 10 },
    ]);
    expect(built.source).toBe('ai');
  });

  test('keeps Must review from a rule, and marks a guide for an older head', () => {
    const { row, built } = plan([{ startLine: 4, endLine: 4, tier: 'skip', confidence: 0.99 }], 'src/auth/send.ts', 'old');
    expect(row('send()').tier).toBe('must');
    expect(row('send()').source).toBe('rule');
    expect(row('send()').isStale).toBe(true);
    expect(built.guideStale).toBe(true);
  });

  test('a function the guide marks Safe to Skip stays in the tree under its caller', () => {
    const { built, row, textByFile } = plan([{ startLine: 8, endLine: 8, tier: 'skip', confidence: 0.99 }]);
    const [group] = buildCallTrees(built.units, linkByName(built.units, textByFile));
    expect(row('log()').tier).toBe('skip');
    expect(group!.rows[0]!.children.map((child) => child.unit.shortLabel)).toEqual(['log()']);
  });
});

describe('AI guide priority on code outside functions', () => {
  test('applies to a declaration row even when it points at an unchanged line of it', () => {
    const text = 'export const limits = {\n  low: 1,\n  high: 2,\n};\n';
    const file = classifyPrFile({
      filename: 'src/limits.ts',
      status: 'modified',
      patch: '@@ -1,4 +1,4 @@\n export const limits = {\n-  low: 0,\n+  low: 1,\n   high: 2,\n };',
    });
    const pr = { pullNumber: 1, owner: 'o', repo: 'r', headSha: 'h', files: new Map([['src/limits.ts', file]]) };
    const guide = parseWalkthroughGuide(
      JSON.stringify({
        schemaVersion: 1,
        headSha: 'h',
        units: [{ filePath: 'src/limits.ts', symbol: 'high', startLine: 3, endLine: 3, tier: 'must', reason: 'stale' }],
      })
    )!;
    const built = buildWalkthroughPlan(pr as unknown as PrContext, {
      guide,
      textByFile: new Map([['src/limits.ts', text]]),
    });
    expect(built.units.map((unit) => [unit.shortLabel, unit.tier, unit.notes])).toEqual([['limits', 'must', ['stale']]]);
  });

  test('an outdated note leaves alone a function it only brushes, when it covers another one', () => {
    // Lines 4 to 7: send()'s changes, and log()'s first line.
    const note = { startLine: 4, endLine: 7, tier: 'must' as const, reason: 'send note', isMain: true };
    const outdated = plan([note], 'src/send.ts', 'old-head');
    expect(outdated.row('send()').notes).toEqual(['send note']);
    expect(outdated.row('log()').notes).toBeUndefined();
    expect(outdated.row('log()').isMain).toBeUndefined();
    expect(plan([note]).row('log()').notes).toEqual(['send note']);
  });

  test('an outdated note that covers no changed line stays on the function it touches', () => {
    const outdated = plan([{ startLine: 7, endLine: 7, reason: 'log note' }], 'src/send.ts', 'old-head');
    expect(outdated.row('log()').notes).toEqual(['log note']);
    expect(outdated.built.units).toHaveLength(3);
  });
});
