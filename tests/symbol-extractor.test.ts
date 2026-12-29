import { describe, expect, test } from 'bun:test';
import { extractSymbols, mapChangedRangesToSymbols } from '../src/core/symbolExtractor';

describe('Zero-LSP symbol extractor', () => {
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
      { symbol: 'Imports', kind: 'imports' },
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
});
