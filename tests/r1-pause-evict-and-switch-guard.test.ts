import { describe, expect, mock, test } from 'bun:test';
import { tick } from './helpers/e2eHarness';
import { vscodeModule } from './helpers/vscodeModuleMock';

mock.module('vscode', () => vscodeModule);
const { PrBaseContentProvider } = await import('../src/vscode/baseContentProvider');

function baseUri(filePath: string, queryExtras = '') {
  return {
    scheme: 'pr-review-base',
    path: `/${filePath}`,
    query: `owner=o&repo=r&pull=1&baseRef=main&baseSha=base1234&headSha=head1234&basePath=${filePath}&status=modified&empty=0${queryExtras}`,
  } as any;
}

describe('R1: PrBaseContentProvider UTF-8 byte LRU cap', () => {
  test('skips caching single files over 1 MB UTF-8 bytes and evicts multiple smaller entries via while loop at 5 MB', async () => {
    const reads = new Map<string, number>();
    const payloads = new Map<string, string>();
    const provider = new PrBaseContentProvider(
      {
        getFileContentAtRef: async (_o, _r, filePath) => {
          reads.set(filePath, (reads.get(filePath) ?? 0) + 1);
          return payloads.get(filePath) ?? '';
        },
        getMergeBase: async () => 'mb1234567',
      },
      () => undefined
    );

    // Single file > 1 MB UTF-8 (use multibyte chars: 400k × 3 bytes = 1.2 MB > 1 MB even though .length < 1M!)
    const bigUtf8 = '中'.repeat(400_000);
    payloads.set('big.txt', bigUtf8);
    expect(await provider.provideTextDocumentContent(baseUri('big.txt'))).toBe(bigUtf8);
    expect(await provider.provideTextDocumentContent(baseUri('big.txt'))).toBe(bigUtf8);
    expect(reads.get('big.txt')).toBe(2);

    // Fill cache with 10 × 450 KB files = 4.5 MB (all fit under 5 MB and 50 entries).
    for (let i = 0; i < 10; i++) {
      const name = `f${i}.txt`;
      payloads.set(name, 'a'.repeat(450_000));
      await provider.provideTextDocumentContent(baseUri(name));
    }
    // Re-read f0..f1 -> cached hits (reads stay 1).
    await provider.provideTextDocumentContent(baseUri('f0.txt'));
    await provider.provideTextDocumentContent(baseUri('f1.txt'));
    expect(reads.get('f0.txt')).toBe(1);
    expect(reads.get('f1.txt')).toBe(1);

    // Insert one 950 KB file -> total 5.45 MB > 5 MB -> must evict multiple oldest entries (f2, f3)
    // Note f0 and f1 were touched above so f2 and f3 are now oldest.
    payloads.set('large.txt', 'x'.repeat(950_000));
    await provider.provideTextDocumentContent(baseUri('large.txt'));
    expect(reads.get('large.txt')).toBe(1);

    // f2 should have been evicted (re-read triggers read #2); f0 should still be warm.
    await provider.provideTextDocumentContent(baseUri('f2.txt'));
    await provider.provideTextDocumentContent(baseUri('f0.txt'));
    expect(reads.get('f2.txt')).toBe(2);
    expect(reads.get('f0.txt')).toBe(1);

    // clear() resets byte tracking so subsequent fills behave identically.
    provider.clear();
    payloads.set('after.txt', 'b'.repeat(900_000));
    await provider.provideTextDocumentContent(baseUri('after.txt'));
    await provider.provideTextDocumentContent(baseUri('after.txt'));
    expect(reads.get('after.txt')).toBe(1);
    await tick(1);
  });
});
