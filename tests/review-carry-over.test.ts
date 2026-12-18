import { describe, expect, test } from 'bun:test';
import { carryOverReviewed } from '../src/core/reviewCarryOver';

const patch = (...lines: string[]) => lines.join('\n');
const rewriteLine5AndInsertTwoAfterLine7 = patch(
  '@@ -4,5 +4,7 @@',
  ' four',
  '-five',
  '+FIVE',
  ' six',
  ' seven',
  '+new-a',
  '+new-b',
  ' eight'
);

describe('carryOverReviewed: keep review marks across a new PR head, dropping only changed code', () => {
  test('a file untouched by the new commits keeps its marks and whole-file toggle', () => {
    const out = carryOverReviewed(
      { reviewedByFile: { 'a.ts': [{ startLine: 1, endLine: 9 }] }, wholeFileReviewed: { 'img.png': true } },
      [{ filePath: 'other.ts', status: 'modified', patch: patch('@@ -1,1 +1,1 @@', '-x', '+y') }]
    );
    expect(out.reviewedByFile).toEqual({ 'a.ts': [{ startLine: 1, endLine: 9 }] });
    expect(out.wholeFileReviewed).toEqual({ 'img.png': true });
  });

  test('in a changed file, unchanged lines keep their marks at their new positions; rewritten lines lose them', () => {
    const oldLines1To10Reviewed = { 'a.ts': [{ startLine: 1, endLine: 10 }] };
    const out = carryOverReviewed({ reviewedByFile: oldLines1To10Reviewed, wholeFileReviewed: {} }, [
      { filePath: 'a.ts', status: 'modified', patch: rewriteLine5AndInsertTwoAfterLine7 },
    ]);
    const oldLines1To4Unmoved = { startLine: 1, endLine: 4 };
    const oldLines6To7Unmoved = { startLine: 6, endLine: 7 };
    const oldLines8To10BelowInsertion = { startLine: 10, endLine: 12 };
    expect(out.reviewedByFile['a.ts']).toEqual([oldLines1To4Unmoved, oldLines6To7Unmoved, oldLines8To10BelowInsertion]);
  });

  test('a pure rename moves marks to the new path; a deleted file loses them', () => {
    const out = carryOverReviewed(
      {
        reviewedByFile: { 'old.ts': [{ startLine: 2, endLine: 3 }], 'gone.ts': [{ startLine: 1, endLine: 1 }] },
        wholeFileReviewed: { 'old.ts': true },
      },
      [
        { filePath: 'new.ts', previousPath: 'old.ts', status: 'renamed' },
        { filePath: 'gone.ts', status: 'removed' },
      ]
    );
    expect(out.reviewedByFile).toEqual({ 'new.ts': [{ startLine: 2, endLine: 3 }] });
    expect(out.wholeFileReviewed).toEqual({ 'new.ts': true });
  });

  test('a changed file whose diff GitHub omitted (too large or binary) loses its marks', () => {
    const out = carryOverReviewed(
      { reviewedByFile: { 'big.ts': [{ startLine: 1, endLine: 5 }] }, wholeFileReviewed: { 'big.ts': true } },
      [{ filePath: 'big.ts', status: 'modified' }]
    );
    expect(out.reviewedByFile).toEqual({});
    expect(out.wholeFileReviewed).toEqual({});
  });

  test('a whole-file toggle on a file that changed is dropped', () => {
    const out = carryOverReviewed({ reviewedByFile: {}, wholeFileReviewed: { 'a.ts': true } }, [
      { filePath: 'a.ts', status: 'modified', patch: patch('@@ -1,1 +1,1 @@', '-x', '+y') },
    ]);
    expect(out.wholeFileReviewed).toEqual({});
  });

  test('pending comments follow their code; a comment on rewritten or unmappable code stays put, never dropped', () => {
    const comment = (id: string, filePath: string, line: number) => ({ id, filePath, line, body: id });
    const out = carryOverReviewed(
      {
        reviewedByFile: {},
        wholeFileReviewed: {},
        pendingComments: [
          comment('untouched', 'keep.ts', 7),
          comment('shifted', 'a.ts', 9),
          comment('rewritten', 'a.ts', 5),
          comment('renamed', 'old.ts', 2),
          comment('no-diff', 'big.ts', 4),
          comment('deleted', 'gone.ts', 1),
        ],
      },
      [
        { filePath: 'a.ts', status: 'modified', patch: rewriteLine5AndInsertTwoAfterLine7 },
        { filePath: 'new.ts', previousPath: 'old.ts', status: 'renamed' },
        { filePath: 'big.ts', status: 'modified' },
        { filePath: 'gone.ts', status: 'removed' },
      ]
    );
    expect(out.pendingComments!.map((kept) => [kept.id, kept.filePath, kept.line])).toEqual([
      ['untouched', 'keep.ts', 7],
      ['shifted', 'a.ts', 11],
      ['rewritten', 'a.ts', 5],
      ['renamed', 'new.ts', 2],
      ['no-diff', 'big.ts', 4],
      ['deleted', 'gone.ts', 1],
    ]);
  });

  test('pure deletions coalesce adjacent surviving ranges and pure insertions shift only lines below', () => {
    const pureDeleteAndInsert = patch(
      '@@ -4,3 +4,2 @@',
      ' four',
      '-five',
      ' six',
      '@@ -8,0 +8,2 @@',
      '+ins-1',
      '+ins-2'
    );
    const out = carryOverReviewed(
      { reviewedByFile: { 'a.ts': [{ startLine: 1, endLine: 1_000_000 }] }, wholeFileReviewed: {} },
      [{ filePath: 'a.ts', status: 'modified', patch: pureDeleteAndInsert }]
    );
    expect(out.reviewedByFile['a.ts']).toEqual([
      { startLine: 1, endLine: 7 },
      { startLine: 10, endLine: 1_000_001 },
    ]);
  });
});
