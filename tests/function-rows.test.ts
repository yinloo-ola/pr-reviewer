import { describe, expect, test } from 'bun:test';
import {
  extractSymbols,
  symbolRowsOf,
  outermostSymbols,
  withTestBlocks,
  type ServerSymbol,
} from '../src/core/symbolExtractor';
import { nameOf } from '../src/core/callTree';

const symbol = (name: string, kind: number, start: number, end: number, children: ServerSymbol[] = []): ServerSymbol => ({
  name,
  kind,
  startLine: start,
  endLine: end,
  children,
});
const METHOD = 5;
const CLASS = 4;
const FUNCTION = 11;
const VARIABLE = 12;
const CONSTANT = 13;
const labels = (rows: Array<{ shortLabel: string; kind: string }>) =>
  rows.filter((row) => row.kind !== 'declaration' && row.kind !== 'type').map((row) => row.shortLabel);

describe('function rows', () => {
  test('one row per outermost function; locals and inline callbacks stay inside', () => {
    const lines = [
      'const limit = 3;',
      'export const run = async (items: string[]) => {',
      '  const local = items.map((x) => x);',
      '};',
      'function outer() {',
      '  const inner = () => 1;',
      '}',
    ];
    const rows = symbolRowsOf(
      [
        symbol('limit', CONSTANT, 1, 1),
        symbol('run', VARIABLE, 2, 4, [symbol('local', CONSTANT, 3, 3), symbol('map() callback', FUNCTION, 3, 3)]),
        symbol('outer', FUNCTION, 5, 7, [symbol('inner', CONSTANT, 6, 6)]),
      ],
      lines
    );
    expect(labels(rows)).toEqual(['run()', 'outer()']);
  });

  test('receivers, signatures and repeated method names stay readable and distinct', () => {
    const go = symbolRowsOf([symbol('(A).Get', METHOD, 1, 1), symbol('(*B).Get', METHOD, 2, 2)], []);
    expect(labels(go)).toEqual(['(A).Get()', '(*B).Get()']);
    const java = symbolRowsOf(
      [
        symbol('A', CLASS, 1, 3, [symbol('get(String) : void', METHOD, 2, 2)]),
        symbol('B', CLASS, 4, 6, [symbol('get()', METHOD, 5, 5)]),
      ],
      []
    );
    expect(labels(java)).toEqual(['A.get()', 'B.get()']);
  });

  test('describe is a container and test blocks keep their own rows', () => {
    const text = [
      "describe('math', () => {",
      "  test('adds', () => {",
      '    const two = () => 2;',
      '  });',
      '});',
      'function helper() {',
      '}',
    ].join('\n');
    const server = symbolRowsOf(
      [
        symbol("describe('math') callback", FUNCTION, 1, 5, [symbol("test('adds') callback", FUNCTION, 2, 4)]),
        symbol('helper', FUNCTION, 6, 7),
      ],
      text.split('\n')
    );
    expect(labels(withTestBlocks('a.test.ts', text, server))).toEqual(['helper()', 'adds']);
  });

  test('pattern rows drop functions written inside functions', () => {
    const text = 'export function outer() {\n  const inner = () => {\n    return 1;\n  };\n}\n';
    expect(labels(outermostSymbols(extractSymbols('a.ts', text)))).toEqual(['outer()']);
    const python = 'class A:\n    def get(self):\n        def helper():\n            pass\n        return 1\n';
    expect(labels(outermostSymbols(extractSymbols('a.py', python)))).toEqual(['get()']);
  });
});

describe('function rows: names and function values', () => {
  const rowsFor = (lines: string[]) => symbolRowsOf([symbol('f', CONSTANT, 1, lines.length)], lines).map((r) => r.kind);

  test('tells an arrow function from a value that only holds some', () => {
    for (const lines of [
      ['const f = (n = Date.now()) => {', '  return n;', '};'],
      ['const f = <T extends Record<string, unknown>>(x: T) => x;'],
      ['export const f = ({', '  a,', '  b,', '  c,', '  d,', '  e,', '}: Props) => {', '};'],
      ['const f: (x: number) => void = async (x) => {};'],
    ]) {
      expect(rowsFor(lines)).toEqual(['function']);
    }
    for (const lines of [['const f = {', '  onSave: async () => 1,', '};'], ['const f = (a + b) * 2; // (x) => x']]) {
      expect(rowsFor(lines)).toEqual(['declaration']);
    }
  });

  test('keeps the name of an overload', () => {
    const lines = ['a', 'b'];
    const rows = symbolRowsOf(
      [symbol('get(int) : void', METHOD, 1, 1), symbol('get(String) : void', METHOD, 2, 2)],
      lines
    );
    expect(rows.map(nameOf)).toEqual(['get', 'get']);
  });
});
