import { describe, expect, test } from 'bun:test';
import { classifyPrFile, parseHunks } from '../src/core/diff';
import { classifyFileRuleTriage, mergeTierWithGuardrail } from '../src/core/triageRules';

describe('Stage-1 deterministic triage rules and guardrails', () => {
  test('marks lockfiles, snapshots, and pure renames as Safe to Skip', () => {
    const lock = classifyPrFile({
      filename: 'bun.lock',
      status: 'modified',
      patch: '@@ -1,2 +1,2 @@\n-old\n+new',
    });
    expect(lock.ruleTriage?.[0]?.tier).toBe('skip');

    const renamed = classifyPrFile({
      filename: 'src/renamed.ts',
      previous_filename: 'src/old.ts',
      status: 'renamed',
      changes: 0,
    });
    expect(renamed.ruleTriage?.[0]?.tier).toBe('skip');
  });

  test('marks auth/token/workflow/package files as Must Review guardrails', () => {
    const tokenFile = classifyPrFile({
      filename: 'src/vscode/tokenResolver.ts',
      status: 'modified',
      patch: '@@ -10,1 +10,2 @@\n const a = 1;\n+const b = 2;',
    });
    expect(tokenFile.ruleTriage?.[0]?.tier).toBe('must');

    const workflow = classifyPrFile({
      filename: '.github/workflows/ci.yml',
      status: 'modified',
      patch: '@@ -1,1 +1,2 @@\n name: CI\n+on: push',
    });
    expect(workflow.ruleTriage?.[0]?.tier).toBe('must');
  });

  test('classifies import-only, comment-only, whitespace-only, and additive TS interface hunks as skip', () => {
    const patch = [
      '@@ -1,2 +1,3 @@',
      ' import a from "./a";',
      '+import b from "./b";',
      '@@ -10,2 +11,3 @@',
      ' // existing comment',
      '+// added doc note',
      '@@ -20,1 +22,4 @@',
      '+export interface RetryOptions {',
      '+  maxRetries?: number;',
      '+}',
      '@@ -40,1 +45,2 @@',
      ' const x = 1;',
      '+const y = compute(x);',
    ].join('\n');

    const hunks = parseHunks(patch);
    const triage = classifyFileRuleTriage('src/core/client.ts', 'diff', hunks, new Set([2, 12, 22, 23, 24, 46]));
    expect(triage.map((r) => ({ start: r.startLine, tier: r.tier }))).toEqual([
      { start: 2, tier: 'skip' },
      { start: 12, tier: 'skip' },
      { start: 22, tier: 'skip' },
    ]);
  });

  test('flags removed test assertions and skipped tests as Must Review', () => {
    const deletedAssert = classifyPrFile({
      filename: 'tests/retry.test.ts',
      status: 'modified',
      patch: '@@ -5,3 +5,2 @@\n test("ok", () => {\n-  expect(a).toBe(1);\n+  const x = 1;\n });',
    });
    expect(deletedAssert.ruleTriage?.[0]?.tier).toBe('must');

    const skippedTest = classifyPrFile({
      filename: 'tests/retry.test.ts',
      status: 'modified',
      patch: '@@ -5,2 +5,2 @@\n-test("ok", () => {\n+test.skip("ok", () => {\n });',
    });
    expect(skippedTest.ruleTriage?.[0]?.tier).toBe('must');
  });

  test('mergeTierWithGuardrail prevents AI from downgrading Stage-1 must and enforces skip confidence floor', () => {
    expect(mergeTierWithGuardrail('must', 'skip', 0.99)).toBe('must');
    expect(mergeTierWithGuardrail('must', 'review', 0.99)).toBe('must');
    expect(mergeTierWithGuardrail(undefined, 'skip', 0.85)).toBe('review');
    expect(mergeTierWithGuardrail(undefined, 'skip', 0.92)).toBe('skip');
    expect(mergeTierWithGuardrail('skip', 'skip', 0.5)).toBe('skip');
    expect(mergeTierWithGuardrail(undefined, 'must', 0.7)).toBe('must');
  });
});
