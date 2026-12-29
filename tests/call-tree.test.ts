import { describe, expect, test } from 'bun:test';
import { buildCallTrees, linkByName, type CallLink, type CallRow } from '../src/core/callTree';
import { isTestFilePath } from '../src/core/triageRules';
import type { TriageTier, WalkthroughUnit } from '../src/core/types';

function fn(name: string, line: number, tier: TriageTier = 'review', filePath = 'a.ts', kind = 'function'): WalkthroughUnit {
  const range = { startLine: line, endLine: line + 2 };
  return {
    id: name,
    filePath,
    symbol: name,
    shortLabel: name,
    range,
    changedRanges: [range],
    kind: kind as WalkthroughUnit['kind'],
    tier,
    reason: '',
    source: 'rule',
    triageRanges: [],
  };
}

const calls = (...pairs: string[]): CallLink[] =>
  pairs.map((pair) => {
    const [from, to] = pair.split('>') as [string, string];
    return { from, to };
  });

const TITLES = { must: 'Must Review', review: 'Review', skip: 'Safe to Skip' };

/** The sidebar as text, two spaces per level. */
function outline(units: WalkthroughUnit[], links: CallLink[]): string[] {
  const lines: string[] = [];
  const print = (row: CallRow, depth: number) => {
    const notes = row.notes.length > 0 ? ` [${row.notes.join(', ')}]` : '';
    lines.push(`${'  '.repeat(depth)}${row.unit.shortLabel}${notes}`);
    for (const child of row.children) print(child, depth + 1);
  };
  for (const group of buildCallTrees(units, links)) {
    lines.push(`${TITLES[group.tier]} (${group.count})`);
    for (const row of group.rows) print(row, 1);
  }
  return lines;
}

describe('call trees', () => {
  test('a chain of calls reads top down, entry points by file and line, callees by call order', () => {
    const units = [fn('other', 1, 'review', 'b.ts'), fn('c', 30), fn('b', 20), fn('a', 10), fn('d', 40)];
    expect(outline(units, calls('a>d', 'a>b', 'b>c'))).toEqual([
      'Review (5)',
      '  a',
      '    d',
      '    b',
      '      c',
      '  other',
    ]);
  });

  test('a shared function is under every caller, and its own callees only under its first caller', () => {
    const units = [fn('first', 1), fn('second', 10), fn('shared', 20), fn('leaf', 30)];
    expect(outline(units, calls('second>shared', 'first>shared', 'shared>leaf'))).toEqual([
      'Review (4)',
      '  first',
      '    shared [shared by 2]',
      '      leaf',
      '  second',
      '    shared [shared by 2]',
    ]);
  });

  test('only the tree holding a Must function moves to Must Review; headers count rows wherever they sit', () => {
    const units = [fn('first', 1), fn('second', 10), fn('lock', 20, 'must'), fn('log', 30, 'skip')];
    expect(outline(units, calls('first>lock', 'second>lock', 'second>log'))).toEqual([
      'Must Review (1)',
      '  first',
      '    lock [shared by 2]',
      'Review (2)',
      '  second',
      '    lock [shared by 2]',
      '    log',
      'Safe to Skip (1)',
    ]);
  });

  test('recursion is labelled, and a loop with no entry point starts at the first in file order', () => {
    const units = [fn('a', 1), fn('b', 10)];
    expect(outline(units, calls('b>a', 'a>b'))).toEqual([
      'Review (2)',
      '  a',
      '    b',
      '      a [recursive]',
    ]);
  });

  test('tests, imports and declarations are rows of their own after the trees, never callers', () => {
    const units = [
      fn('aTest', 1, 'review', 'a.test.ts', 'test'),
      fn('imports', 1, 'skip', 'a.ts', 'imports'),
      fn('Config', 5, 'review', 'a.ts', 'declaration'),
      fn('a', 10),
    ];
    expect(outline(units, calls('aTest>a'))).toEqual([
      'Review (3)',
      '  a',
      '  aTest',
      '  Config',
      'Safe to Skip (1)',
      '  imports',
    ]);
  });

  test('names link a call only when exactly one changed function has the name', () => {
    const text = [
      'function main() {', // 1
      '  zeta(); load(); get();', // 2
      '}', // 3
      'function zeta() {', // 4
      '}', // 5
      'function load() {', // 6
      '}', // 7
      'function get() {', // 8
      '}', // 9
    ].join('\n');
    // Ranges must match the text above, or a function would contain the next one's declaration.
    const at = (name: string, line: number, filePath = 'a.ts') => {
      const range = { startLine: line, endLine: line + (line === 1 ? 2 : 1) };
      return { ...fn(name, line, 'review', filePath), range };
    };
    const units = [at('main()', 1), at('zeta()', 4), at('load()', 6), at('get()', 8), at('get()', 1, 'b.ts')];
    units[4]!.id = 'other get';
    const links = linkByName(units, new Map([['a.ts', text], ['b.ts', 'function get() {\n}\n']]));
    expect(links).toEqual([
      { from: 'main()', to: 'zeta()', byName: true },
      { from: 'main()', to: 'load()', byName: true },
    ]);
    expect(outline(units, links).slice(0, 4)).toEqual([
      'Review (5)',
      '  main()',
      '    zeta() [by name]',
      '    load() [by name]',
    ]);
  });

  test('Go, Dart and PHP test files are tests wherever they are', () => {
    for (const file of ['pkg/send_test.go', 'lib/send_test.dart', 'src/SendTest.php']) {
      expect(isTestFilePath(file)).toBe(true);
    }
    for (const file of ['pkg/send.go', 'src/Contest.php', 'lib/latest.dart']) {
      expect(isTestFilePath(file)).toBe(false);
    }
  });
});

describe('name links read code only', () => {
  const unit = (name: string, spans: Array<[number, number]>) =>
    ({
      id: name,
      filePath: 'a.py',
      shortLabel: `${name}()`,
      kind: 'function',
      range: { startLine: spans[0]![0], endLine: spans.at(-1)![1] },
      spans: spans.map(([startLine, endLine]) => ({ startLine, endLine })),
    }) as unknown as WalkthroughUnit;

  test('skips comments, docstrings and unchanged code between a row and its blank line', () => {
    const text = [
      'def a():', // 1
      '    """', // 2
      '    call b() first', // 3
      '    """', // 4
      '    x = 1  # then b()', // 5
      '    y = 7 // c()', // 6
      'def keep():', // 7
      '    b()', // 8
      '', // 9
    ].join('\n');
    const units = [unit('a', [[1, 6], [9, 9]]), unit('b', [[20, 21]]), unit('c', [[30, 31]])];
    expect(linkByName(units, new Map([['a.py', text]])).map((link) => link.to)).toEqual(['c']);
  });
});
