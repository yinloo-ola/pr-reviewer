import { describe, expect, mock, test } from 'bun:test';
import { type Range, vscodeModule } from './helpers/vscodeModuleMock';

mock.module('vscode', () => vscodeModule);
const { oneRangePerBlock } = await import('../src/vscode/decorations');

function documentOf(lines: string[]) {
  return { lineCount: lines.length, lineAt: (index: number) => ({ text: lines[index] ?? '' }) } as any;
}

// [first line, last line, end column], 1-based lines.
function drawn(lines: string[], blocks: Array<[number, number]>): Array<[number, number, number]> {
  const ranges = oneRangePerBlock(
    documentOf(lines),
    blocks.map(([startLine, endLine]) => ({ startLine, endLine }))
  ) as unknown as Range[];
  return ranges.map((r) => [r.startLine + 1, r.endLine + 1, r.endCharacter]);
}

describe('oneRangePerBlock: one range per block; RSCode drops a last line that ends at column 0', () => {
  test('a block ending on text is one range ending at that line length', () => {
    expect(drawn(['a', '', 'ccc'], [[1, 3]])).toEqual([[1, 3, 3]]);
  });

  test('trailing empty lines get one range each, ending at column 1', () => {
    expect(drawn(['aa', 'b', '', ''], [[1, 4]])).toEqual([
      [1, 2, 1],
      [3, 3, 1],
      [4, 4, 1],
    ]);
  });

  test('a block of only empty lines keeps its first line in the block range', () => {
    expect(drawn(['', '', ''], [[1, 3]])).toEqual([
      [1, 1, 1],
      [2, 2, 1],
      [3, 3, 1],
    ]);
  });

  test('whitespace-only last lines are not empty', () => {
    expect(drawn(['a', '  '], [[1, 2]])).toEqual([[1, 2, 2]]);
  });

  test('every block is drawn, single lines included', () => {
    expect(
      drawn(['x', 'y', '', 'z'], [
        [1, 1],
        [3, 4],
      ])
    ).toEqual([
      [1, 1, 1],
      [3, 4, 1],
    ]);
  });
});
