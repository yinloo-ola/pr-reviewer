import { describe, expect, test } from 'bun:test';
import {
  applyLineChangesToMap,
  buildLineMap,
  docLineOf,
  mapRangesForDisplay,
  mapRangesToDoc,
  mapRangeToPr,
  nearestDocLine,
} from '../src/core/lineMap';

const text = (...lines: string[]) => lines.join('\n') + '\n';
const PR = text('a', 'b', 'c', 'd', 'e', 'f');

describe('lineMap: PR-head lines ↔ editor lines through local edits', () => {
  test('identical text needs no map, whatever the line endings', () => {
    expect(buildLineMap(PR, PR)).toBeUndefined();
    expect(buildLineMap(PR.replace(/\n/g, '\r\n'), PR)).toBeUndefined();
  });

  test('lines inserted above shift everything below', () => {
    const map = buildLineMap(PR, text('new1', 'new2', 'a', 'b', 'c', 'd', 'e', 'f'))!;
    expect(mapRangesToDoc(map, [{ startLine: 3, endLine: 4 }])).toEqual([{ startLine: 5, endLine: 6 }]);
    expect(mapRangeToPr(map, { startLine: 5, endLine: 6 })).toEqual({ startLine: 3, endLine: 4 });
    const onlyTypedLines = { startLine: 1, endLine: 2 };
    expect(mapRangeToPr(map, onlyTypedLines)).toBeUndefined();
  });

  test('deleted and edited lines have no counterpart; the rest still line up', () => {
    const bDeletedDEditedGAdded = text('a', 'c', 'D!', 'e', 'f', 'g');
    const map = buildLineMap(PR, bDeletedDEditedGAdded)!;
    expect(mapRangesToDoc(map, [{ startLine: 1, endLine: 6 }])).toEqual([
      { startLine: 1, endLine: 2 },
      { startLine: 4, endLine: 5 },
    ]);
    expect(docLineOf(map, 2)).toBeUndefined();
    expect(docLineOf(map, 4)).toBeUndefined();
    const lineOfD = 4;
    const lineAfterC = 3;
    expect(nearestDocLine(map, lineOfD)).toBe(lineAfterC);
    expect(docLineOf(map, 5)).toBe(4);
    const selectionOverEditedLine = { startLine: 2, endLine: 4 };
    expect(mapRangeToPr(map, selectionOverEditedLine)).toEqual({ startLine: 3, endLine: 5 });
  });

  test('mapRangesForDisplay shifts, splits around local inserts/edits, and falls back to nearestDocLine', () => {
    const insertedAbove = buildLineMap(PR, text('new1', 'new2', 'a', 'b', 'c', 'd', 'e', 'f'))!;
    expect(mapRangesForDisplay(insertedAbove, [{ startLine: 3, endLine: 5 }])).toEqual([
      { displayRange: { startLine: 5, endLine: 7 }, prRange: { startLine: 3, endLine: 5 } },
    ]);

    const splitByInsert = buildLineMap(PR, text('a', 'b', 'c', 'inserted', 'd', 'e', 'f'))!;
    expect(mapRangesForDisplay(splitByInsert, [{ startLine: 2, endLine: 5 }])).toEqual([
      { displayRange: { startLine: 2, endLine: 3 }, prRange: { startLine: 2, endLine: 3 } },
      { displayRange: { startLine: 5, endLine: 6 }, prRange: { startLine: 4, endLine: 5 } },
    ]);

    const allDeleted = buildLineMap(PR, text('a', 'e', 'f'))!;
    expect(mapRangesForDisplay(allDeleted, [{ startLine: 2, endLine: 4 }])).toEqual([
      { displayRange: { startLine: 2, endLine: 2 }, prRange: { startLine: 2, endLine: 4 } },
    ]);
  });

  test('large file with 100-line drift maps quickly and preSplitPrLines matches', () => {
    const base = Array.from({ length: 2500 }, (_, i) => `line_${i}`);
    const drifted = [...base];
    drifted.splice(100, 0, ...Array.from({ length: 90 }, (_, i) => `inserted_${i}`));
    drifted.splice(1800, 0, 'local_edit');
    const prText = base.join('\n');
    const docText = drifted.join('\n');
    const t0 = performance.now();
    const map = buildLineMap(prText, docText, undefined, base)!;
    const elapsedMs = performance.now() - t0;
    expect(docLineOf(map, 1750)).toBe(1841);
    expect(elapsedMs).toBeLessThan(100);
  });

  test('too many edits to map cheaply: no map, callers keep the line numbers as they are', () => {
    const many = Array.from({ length: 50 }, (_, i) => `x${i}`);
    expect(buildLineMap(PR, text(...many), 10)).toBeUndefined();
  });

  test('random edits: every mapped pair has identical text, in order, with as many pairs as the LCS', () => {
    let seed = 7;
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    const lcs = (a: string[], b: string[]) => {
      const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
      for (let i = 1; i <= a.length; i++)
        for (let j = 1; j <= b.length; j++)
          dp[i]![j] = a[i - 1] === b[j - 1] ? dp[i - 1]![j - 1]! + 1 : Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
      return dp[a.length]![b.length]!;
    };
    for (let round = 0; round < 300; round++) {
      const smallAlphabetWithRepeats = 'abc}';
      const pr = Array.from({ length: 1 + rand(25) }, () => smallAlphabetWithRepeats[rand(4)]!);
      const doc = [...pr];
      for (let editsLeft = rand(6); editsLeft > 0; editsLeft--) {
        const at = rand(doc.length + 1);
        if (rand(2)) doc.splice(at, 0, 'xyz'[rand(3)]!);
        else doc.splice(at, 1);
      }
      const map = buildLineMap(pr.join('\n'), doc.join('\n'));
      if (!map) {
        expect(doc).toEqual(pr);
        continue;
      }
      let pairs = 0;
      let lastDocLine = 0;
      for (let prLine = 1; prLine < map.toDoc.length; prLine++) {
        const docLine = map.toDoc[prLine]!;
        if (!docLine) continue;
        pairs++;
        expect(doc[docLine - 1]).toBe(pr[prLine - 1]!);
        expect(docLine).toBeGreaterThan(lastDocLine);
        expect(map.toPr[docLine]).toBe(prLine);
        lastDocLine = docLine;
      }
      expect(pairs).toBe(lcs(pr, doc));
    }
  });
});

describe('applyLineChangesToMap', () => {
  const baseMap = () => buildLineMap('a\nb\nc\nd\ne', 'x\na\nb\nc\nd\ne')!;

  test('shifts untouched lines monotonically, keeps reciprocal pairs, and zeroes both sides for touched lines', () => {
    const prev = baseMap();
    // Pre-change doc lines: 1:x, 2:a(pr1), 3:b(pr2), 4:c(pr3), 5:d(pr4), 6:e(pr5).
    // Two unsorted non-overlapping edits: insert 2 lines at line 4 col 0..1, and delete line 1 (0..1).
    const next = applyLineChangesToMap(
      prev,
      [
        { range: { start: { line: 4, character: 0 }, end: { line: 4, character: 1 } }, text: 'z1\nz2\nz3' },
        { range: { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } }, text: '' },
      ],
      7
    )!;
    expect(next).toBeDefined();
    // 0-based lines: 0:x, 1:a(pr1), 2:b(pr2), 3:c(pr3), 4:d(pr4), 5:e(pr5).
    // Delete span (1,0)..(2,0) touches 0-based lines 1 and 2 (pr1:'a' and pr2:'b') -> both unpaired.
    expect(next.toDoc[1]).toBe(0);
    expect(next.toDoc[2]).toBe(0);
    // pr3 ('c') was old doc 4 -> shifted -1 = doc 3
    expect(next.toDoc[3]).toBe(3);
    expect(next.toPr[3]).toBe(3);
    // pr4 ('d') was old doc 5 (0-based line 4) -> touched -> unpaired
    expect(next.toDoc[4]).toBe(0);
    // pr5 ('e') was old doc 6 -> shifted -1 + 2 = doc 7
    expect(next.toDoc[5]).toBe(7);
    expect(next.toPr[7]).toBe(5);
    // Verify no dangling reciprocal entries
    for (let d = 1; d < next.toPr.length; d++) {
      const p = next.toPr[d]!;
      if (p) expect(next.toDoc[p]).toBe(d);
    }
    for (let p = 1; p < next.toDoc.length; p++) {
      const d = next.toDoc[p]!;
      if (d) expect(next.toPr[d]).toBe(p);
    }
  });

  test('returns undefined for empty, >10, overlapping, inverted, out-of-bounds, CR, or mismatched line counts', () => {
    const prev = baseMap();
    const ok = { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text: 'hi' };

    expect(applyLineChangesToMap(prev, [], 6)).toBeUndefined();
    expect(applyLineChangesToMap(prev, Array.from({ length: 11 }, () => ok), 6)).toBeUndefined();
    expect(
      applyLineChangesToMap(
        prev,
        [
          { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } }, text: 'a' },
          { range: { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } }, text: 'b' },
        ],
        6
      )
    ).toBeUndefined();
    expect(
      applyLineChangesToMap(prev, [{ range: { start: { line: 2, character: 0 }, end: { line: 1, character: 0 } }, text: '' }], 6)
    ).toBeUndefined();
    expect(
      applyLineChangesToMap(prev, [{ range: { start: { line: 1, character: 2 }, end: { line: 1, character: 1 } }, text: '' }], 6)
    ).toBeUndefined();
    expect(
      applyLineChangesToMap(prev, [{ range: { start: { line: 0, character: 0 }, end: { line: 6, character: 0 } }, text: '' }], 6)
    ).toBeUndefined();
    expect(
      applyLineChangesToMap(prev, [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text: 'a\r\nb' }], 7)
    ).toBeUndefined();
    expect(
      applyLineChangesToMap(prev, [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text: 'a\nb' }], 6)
    ).toBeUndefined();
  });
});
