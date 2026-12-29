import { describe, expect, test } from 'bun:test';
import { classifyPrFile } from '../src/core/diff';
import type { PrContext } from '../src/core/types';
import {
  buildAntigravityWalkthroughPrompt,
  buildWalkthroughPlan,
  parseWalkthroughGuide,
} from '../src/core/walkthroughGuide';

function makePr(files: ReturnType<typeof classifyPrFile>[], headSha = 'sha-head-1'): PrContext {
  return {
    owner: 'acme',
    repo: 'widget',
    pullNumber: 42,
    title: 'Add retry handling',
    headRef: 'feat/retry',
    headSha,
    baseRef: 'main',
    files: new Map(files.map((f) => [f.filePath, f])),
  };
}

describe('Walkthrough guide parsing, calibration, and fallback merging', () => {
  test('parseWalkthroughGuide validates schemaVersion 1 and drops malformed JSON safely', () => {
    expect(parseWalkthroughGuide('not json')).toBeUndefined();
    expect(parseWalkthroughGuide(JSON.stringify({ schemaVersion: 2, headSha: 'a', units: [] }))).toBeUndefined();
    const valid = parseWalkthroughGuide(
      JSON.stringify({
        schemaVersion: 1,
        headSha: 'abc123',
        shape: 'refactor',
        units: [
          { filePath: '/src/a.ts', symbol: 'foo()', startLine: 10, endLine: 5, tier: 'must', reason: 'Core' },
          { filePath: '', symbol: 'bad', startLine: 1, endLine: 2, tier: 'must', reason: 'Ignored' },
        ],
        draftComments: [{ filePath: 'src/a.ts', line: 7, body: 'Check edge case', severity: 'risk' }],
      })
    );
    expect(valid?.units).toHaveLength(1);
    expect(valid?.units[0]?.filePath).toBe('src/a.ts');
    expect(valid?.units[0]?.startLine).toBe(5);
    expect(valid?.units[0]?.endLine).toBe(10);
    expect(valid?.draftComments?.[0]?.id).toBe('ai-draft-1');
  });

  test('enforces Stage-1 must guardrails, calibrates low-confidence AI skip, covers uncovered files, and filters drafts', () => {
    const tokenFile = classifyPrFile({
      filename: 'src/vscode/tokenResolver.ts',
      status: 'modified',
      patch: '@@ -1,2 +1,4 @@\n export function resolve() {\n+  const a = 1;\n+  return a;\n }',
    });
    const helperFile = classifyPrFile({
      filename: 'src/core/helper.ts',
      status: 'modified',
      patch: '@@ -1,2 +1,4 @@\n export function help() {\n+  return 42;\n+  // ok\n }',
    });
    const extraFile = classifyPrFile({
      filename: 'bun.lock',
      status: 'modified',
      patch: '@@ -1 +1 @@\n-old\n+new',
    });
    const pr = makePr([tokenFile, helperFile, extraFile], 'sha-head-1');

    const guide = parseWalkthroughGuide(
      JSON.stringify({
        schemaVersion: 1,
        headSha: 'sha-head-1',
        shape: 'flow',
        units: [
          {
            id: 'u-token',
            filePath: 'src/vscode/tokenResolver.ts',
            symbol: 'resolve()',
            startLine: 1,
            endLine: 4,
            // AI tries to skip an auth/token file — Stage-1 must guardrail MUST win!
            tier: 'skip',
            confidence: 0.99,
            reason: 'Looks harmless',
          },
          {
            id: 'u-helper',
            filePath: 'src/core/helper.ts',
            symbol: 'help()',
            startLine: 1,
            endLine: 4,
            // Low confidence skip (< 0.90) must calibrate upward to review!
            tier: 'skip',
            confidence: 0.72,
            reason: 'Probably trivial',
          },
        ],
        draftComments: [
          { id: 'd-keep', filePath: 'src/core/helper.ts', line: 2, body: 'Valid comment' },
          { id: 'd-dismissed', filePath: 'src/core/helper.ts', line: 2, body: 'Dismissed' },
          { id: 'd-out-of-diff', filePath: 'src/core/helper.ts', line: 99, body: 'Out of hunk' },
        ],
      })
    )!;

    const plan = buildWalkthroughPlan(pr, {
      guide,
      dismissedDraftIds: new Set(['d-dismissed']),
    });

    expect(plan.source).toBe('ai');
    expect(plan.guideStale).toBeUndefined();
    const rowOf = (filePath: string) => plan.units.find((u) => u.filePath === filePath);
    expect(rowOf('src/vscode/tokenResolver.ts')?.tier).toBe('must');
    expect(rowOf('src/core/helper.ts')?.tier).toBe('review');
    // Uncovered bun.lock is still represented via fallback rules as Safe to Skip.
    const lockUnit = plan.units.find((u) => u.filePath === 'bun.lock');
    expect(lockUnit?.tier).toBe('skip');
    expect(plan.draftComments.map((d) => d.id)).toEqual(['d-keep']);
  });

  test('flags guideStale when guide headSha differs from PR headSha and builds Antigravity prompt', () => {
    const file = classifyPrFile({
      filename: 'src/a.ts',
      status: 'modified',
      patch: '@@ -1 +1,2 @@\n const a = 1;\n+const b = 2;',
    });
    const pr = makePr([file], 'new-head-sha');
    const guide = parseWalkthroughGuide(
      JSON.stringify({
        schemaVersion: 1,
        headSha: 'old-head-sha',
        units: [{ filePath: 'src/a.ts', symbol: 'a()', startLine: 1, endLine: 2, tier: 'review', reason: 'Updated' }],
      })
    )!;
    const plan = buildWalkthroughPlan(pr, { guide });
    expect(plan.guideStale).toBe(true);
    expect(plan.units[0]?.isStale).toBe(true);

    const prompt = buildAntigravityWalkthroughPrompt(pr, '.git/pr-reviewer/pr-42-guide.json');
    expect(prompt).toContain('PR #42');
    expect(prompt).toContain('.git/pr-reviewer/pr-42-guide.json');
    expect(prompt).toContain('"schemaVersion": 1');
  });
});
