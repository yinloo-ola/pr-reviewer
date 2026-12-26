import { describe, expect, test } from 'bun:test';
import { analyzeIntraPrCalls, extractSymbols, mapChangedRangesToSymbols } from '../src/core/symbolExtractor';

describe('Zero-LSP symbol extractor and intra-PR call graph', () => {
  test('extracts TypeScript functions, class methods, interfaces, and tests', () => {
    const tsCode = [
      'import { a } from "./a";',
      '',
      'export interface RetryConfig {',
      '  maxRetries: number;',
      '}',
      '',
      'export class Client {',
      '  async requestJson(url: string): Promise<void> {',
      '    await helper(url);',
      '  }',
      '}',
      '',
      'export function helper(url: string) {',
      '  return url.trim();',
      '}',
      '',
      'test("handles retry", () => {',
      '  helper("x");',
      '});',
    ].join('\n');

    const symbols = extractSymbols('src/client.ts', tsCode);
    expect(symbols.map((s) => ({ name: s.name, start: s.startLine, end: s.endLine }))).toEqual([
      { name: 'interface RetryConfig', start: 3, end: 5 },
      { name: 'Client.requestJson()', start: 8, end: 10 },
      { name: 'helper()', start: 13, end: 15 },
      { name: 'test: handles retry', start: 17, end: 19 },
    ]);

    const mapped = mapChangedRangesToSymbols('src/client.ts', tsCode, [
      { startLine: 1, endLine: 1 },
      { startLine: 9, endLine: 9 },
    ]);
    expect(mapped.map((m) => ({ symbol: m.symbol, kind: m.kind }))).toEqual([
      { symbol: 'Imports (L1)', kind: 'imports' },
      { symbol: 'Client.requestJson()', kind: 'method' },
    ]);
  });

  test('extracts Python defs and classes by indentation', () => {
    const pyCode = [
      'def parse_slug(url):',
      '    return url.strip()',
      '',
      'class Loader:',
      '    def refresh(self):',
      '        return parse_slug("x")',
    ].join('\n');
    const symbols = extractSymbols('app/loader.py', pyCode);
    expect(symbols.map((s) => ({ name: s.name, start: s.startLine, end: s.endLine }))).toEqual([
      { name: 'parse_slug()', start: 1, end: 2 },
      { name: 'Loader', start: 4, end: 6 },
      { name: 'refresh()', start: 5, end: 6 },
    ]);
  });

  test('detects Feature PR call roots and Refactor PR high-fan-in shared targets', () => {
    const featureFiles = new Map([
      [
        'src/a.ts',
        [
          'export function entryFlow() {',
          '  const ok = checkStatus();',
          '  return computeDelay(ok);',
          '}',
          'export function checkStatus() { return true; }',
          'export function computeDelay(x: boolean) { return x ? 1 : 0; }',
        ].join('\n'),
      ],
    ]);
    const featureUnits = [
      { id: 'u1', filePath: 'src/a.ts', shortLabel: 'entryFlow()', range: { startLine: 1, endLine: 4 } },
      { id: 'u2', filePath: 'src/a.ts', shortLabel: 'checkStatus()', range: { startLine: 5, endLine: 5 } },
      { id: 'u3', filePath: 'src/a.ts', shortLabel: 'computeDelay()', range: { startLine: 6, endLine: 6 } },
    ];
    const featureCalls = analyzeIntraPrCalls(featureUnits, featureFiles);
    expect(featureCalls.get('u1')?.isCallRoot).toBe(true);
    expect(featureCalls.get('u1')?.calls.sort()).toEqual(['u2', 'u3']);

    const refactorFiles = new Map([
      [
        'src/r.ts',
        [
          'export function parseSlug(u: string) { return u; }',
          'export function siteA() { return parseSlug("a"); }',
          'export function siteB() { return parseSlug("b"); }',
          'export function siteC() { return parseSlug("c"); }',
        ].join('\n'),
      ],
    ]);
    const refactorUnits = [
      { id: 'def', filePath: 'src/r.ts', shortLabel: 'parseSlug()', range: { startLine: 1, endLine: 1 } },
      { id: 's1', filePath: 'src/r.ts', shortLabel: 'siteA()', range: { startLine: 2, endLine: 2 } },
      { id: 's2', filePath: 'src/r.ts', shortLabel: 'siteB()', range: { startLine: 3, endLine: 3 } },
      { id: 's3', filePath: 'src/r.ts', shortLabel: 'siteC()', range: { startLine: 4, endLine: 4 } },
    ];
    const refactorCalls = analyzeIntraPrCalls(refactorUnits, refactorFiles);
    expect(refactorCalls.get('def')?.isSharedTarget).toBe(true);
    expect(refactorCalls.get('def')?.calledBy.sort()).toEqual(['s1', 's2', 's3']);
  });
});
