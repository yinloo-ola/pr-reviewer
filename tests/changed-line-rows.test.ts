import { describe, expect, test } from 'bun:test';
import { mapChangedRangesToSymbols, symbolRowsOf, type ServerSymbol } from '../src/core/symbolExtractor';
import { classifyFileRuleTriage } from '../src/core/triageRules';
import type { LineRange } from '../src/core/types';
import { buildWalkthroughPlan } from '../src/core/walkthroughGuide';

const all = (text: string): LineRange[] => [{ startLine: 1, endLine: text.split('\n').length }];
const linesOf = (ranges: readonly LineRange[]) =>
  ranges.flatMap((r) => Array.from({ length: r.endLine - r.startLine + 1 }, (_, i) => r.startLine + i));
const summary = (rows: ReturnType<typeof mapChangedRangesToSymbols>) =>
  rows.map((row) => [row.shortLabel, linesOf(row.changedRanges)]);

const GO = [
  'package a', // 1
  '', // 2
  'import (', // 3
  '\t"fmt"', // 4
  '\t"os"', // 5
  ')', // 6
  '', // 7
  'const limit = 3', // 8
  '', // 9
  '// Run runs.', // 10
  'func Run() {', // 11
  '\tfmt.Println(os.Args)', // 12
  '}', // 13
  'func Stop() {', // 14
  '}', // 15
  'init()', // 16
].join('\n');

describe('changed lines outside functions', () => {
  test('every changed line of an added file is in exactly one row', () => {
    const rows = mapChangedRangesToSymbols('a.go', GO, all(GO));
    const claimed = rows.flatMap((row) => linesOf(row.changedRanges)).sort((a, b) => a - b);
    expect(claimed).toEqual(linesOf(all(GO)));
    expect(summary(rows)).toEqual([
      ['Other lines', [1, 2, 16]],
      ['Imports', [3, 4, 5, 6, 7]],
      ['limit', [8, 9]],
      ['Run()', [10, 11, 12, 13]],
      ['Stop()', [14, 15]],
    ]);
  });

  test('scattered import lines make one row, and a lone blank line still gets one', () => {
    const ts = "import a from 'a';\nconst x = 1;\nimport {\n  b,\n} from 'b';\nexport { x };\n";
    const rows = mapChangedRangesToSymbols('a.ts', ts, [
      { startLine: 1, endLine: 1 },
      { startLine: 4, endLine: 4 },
    ]);
    expect(summary(rows)).toEqual([['Imports', [1, 4]]]);
    expect(rows[0]!.spans).toEqual([
      { startLine: 1, endLine: 1 },
      { startLine: 4, endLine: 4 },
    ]);
    const after = mapChangedRangesToSymbols('a.ts', 'const x = 1;\n\n', [{ startLine: 1, endLine: 2 }]);
    expect(summary(after)).toEqual([['x', [1, 2]]]);
    const before = mapChangedRangesToSymbols('a.ts', '\nconst x = 1;', [{ startLine: 1, endLine: 2 }]);
    expect(summary(before)).toEqual([['x', [1, 2]]]);
    const onlyBlank = mapChangedRangesToSymbols('a.txt', '\n\n', [{ startLine: 1, endLine: 1 }]);
    expect(summary(onlyBlank)).toEqual([['Blank lines', [1]]]);
  });

  test('a method line stays out of the class row the server reports', () => {
    const symbol = (name: string, kind: number, start: number, end: number, children: ServerSymbol[] = []) => ({
      name,
      kind,
      startLine: start,
      endLine: end,
      children,
    });
    const text = 'class A {\n  x = 1;\n  get() {\n    return 2;\n  }\n}';
    const symbols = symbolRowsOf(
      [symbol('A', 4, 1, 6, [symbol('x', 7, 2, 2), symbol('get', 5, 3, 5)])],
      text.split('\n')
    );
    const rows = mapChangedRangesToSymbols('a.ts', text, all(text), symbols);
    expect(summary(rows)).toEqual([
      ['A', [1, 2, 6]],
      ['get()', [3, 4, 5]],
    ]);
  });

  test('an imports row is Safe to Skip even inside a hunk that also changes code', () => {
    const text = "import a from 'a';\nexport function run() {\n  return a;\n}\n";
    const changedLines = new Set([1, 3]);
    const plan = buildWalkthroughPlan(
      {
        owner: 'o',
        repo: 'r',
        pullNumber: 1,
        headSha: 'h',
        files: new Map([
          ['a.ts', { filePath: 'a.ts', status: 'modified', classification: 'diff', changedLines, commentableLines: changedLines }],
        ]),
      } as any,
      { textByFile: new Map([['a.ts', text]]) }
    );
    expect(plan.units.map((unit) => [unit.shortLabel, unit.tier])).toEqual([
      ['run()', 'review'],
      ['Imports', 'skip'],
    ]);
  });
});

describe('imports in a file whose name makes it Must review', () => {
  const text = "import a from 'a';\nexport function run() {\n  return a;\n}\n";
  const tiers = (guided: object[] = []) => {
    const changedLines = new Set([1, 3]);
    const ruleTriage = classifyFileRuleTriage('token.ts', 'diff', [], changedLines);
    const file = { filePath: 'token.ts', status: 'modified', classification: 'diff', changedLines, commentableLines: changedLines, ruleTriage };
    const plan = buildWalkthroughPlan(
      { owner: 'o', repo: 'r', pullNumber: 1, headSha: 'h', files: new Map([['token.ts', file]]) } as any,
      { textByFile: new Map([['token.ts', text]]), guide: { version: 1, headSha: 'h', units: guided } as any }
    );
    return plan.units.map((unit) => [unit.shortLabel, unit.tier]);
  };

  test('are Safe to Skip, while the code stays Must review', () => {
    expect(tiers()).toEqual([
      ['run()', 'must'],
      ['Imports', 'skip'],
    ]);
  });

  test('stay Must review when the guide says so', () => {
    const note = { filePath: 'token.ts', symbol: 'imports', startLine: 1, endLine: 1, tier: 'must', reason: 'new dependency' };
    expect(tiers([note])).toContainEqual(['Imports', 'must']);
  });
});

describe('lines that only look like imports', () => {
  test('a bracket in a comment does not stretch an import over the code below', () => {
    const python = 'import os  # see (note\n\nLIMIT = 3\nprint(LIMIT)\n';
    const rows = mapChangedRangesToSymbols('a.py', python, all(python));
    expect(rows.map((row) => row.shortLabel)).toEqual(['Imports', 'LIMIT', 'Other lines']);
  });

  test('a variable named like an import keyword is a declaration', () => {
    const python = 'include = [1]\nlibrary = 2\n';
    const rows = mapChangedRangesToSymbols('a.py', python, all(python));
    expect(rows.map((row) => row.kind)).toEqual(['declaration', 'declaration']);
  });
});
