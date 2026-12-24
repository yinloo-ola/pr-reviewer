import { afterAll, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { PrContext, PrFileDiff } from '../src/core/types';
import { vscodeModule } from './helpers/vscodeModuleMock';

mock.module('vscode', () => vscodeModule);
const { buildPrBaseUri, PrBaseContentProvider } = await import('../src/vscode/baseContentProvider');

function makeRepoWhereMainMovesOnAfterFeatBranches() {
  const root = mkdtempSync(path.join(tmpdir(), 'fork-pr-base-'));
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 't@example.com']);
  git(['config', 'user.name', 'T']);
  writeFileSync(path.join(root, 'a.ts'), 'v1\n');
  writeFileSync(path.join(root, 'old.ts'), 'o1\n');
  git(['add', '.']);
  git(['commit', '-m', 'base']);
  git(['checkout', '-b', 'feat']);
  writeFileSync(path.join(root, 'a.ts'), 'feat\n');
  git(['mv', 'old.ts', 'new.ts']);
  git(['commit', '-am', 'feat']);
  const headSha = git(['rev-parse', 'HEAD']);
  git(['checkout', 'main']);
  writeFileSync(path.join(root, 'a.ts'), 'main-later\n');
  git(['commit', '-am', 'unrelated base change']);
  const baseSha = git(['rev-parse', 'HEAD']);
  git(['checkout', 'feat']);
  return { root, headSha, baseSha };
}

function prFile(filePath: string, status: string, previousPath?: string): PrFileDiff {
  return {
    filePath,
    status,
    classification: 'diff',
    changedLines: new Set([1]),
    commentableLines: new Set([1]),
    previousPath,
  };
}

describe('b1: diff view base side', () => {
  const repo = makeRepoWhereMainMovesOnAfterFeatBranches();
  afterAll(() => rmSync(repo.root, { recursive: true, force: true }));

  const pr: PrContext = {
    owner: 'acme',
    repo: 'widget',
    pullNumber: 1,
    title: 't',
    headRef: 'feat',
    headSha: repo.headSha,
    baseRef: 'main',
    baseSha: repo.baseSha,
    files: new Map([
      ['a.ts', prFile('a.ts', 'modified')],
      ['new.ts', prFile('new.ts', 'renamed', 'old.ts')],
    ]),
  };
  const offlineClient = {
    getFileContentAtRef: async () => {
      throw new Error('offline');
    },
    getMergeBase: async () => {
      throw new Error('offline');
    },
  } as any;
  const provider = new PrBaseContentProvider(offlineClient, () => repo.root);

  test('compares against the merge-base, so later base-branch commits do not show as reverse changes', async () => {
    const uri = buildPrBaseUri(pr, 'a.ts', { status: 'modified' });
    expect(await provider.provideTextDocumentContent(uri as any)).toBe('v1\n');
  });

  test('a renamed file shows its previous path on the left', async () => {
    const uri = buildPrBaseUri(pr, 'new.ts', { status: 'renamed' });
    expect(await provider.provideTextDocumentContent(uri as any)).toBe('o1\n');
  });

  test('without the commits locally, it asks GitHub for the merge-base', async () => {
    const asked: string[] = [];
    const remoteClient = {
      getMergeBase: async () => 'mb-sha',
      getFileContentAtRef: async (_o: string, _r: string, file: string, ref: string) => {
        asked.push(`${file}@${ref}`);
        return 'remote\n';
      },
    } as any;
    const noLocalRepo = new PrBaseContentProvider(remoteClient, () => undefined);
    await noLocalRepo.provideTextDocumentContent(buildPrBaseUri(pr, 'new.ts', { status: 'renamed' }) as any);
    expect(asked).toEqual(['old.ts@mb-sha']);
  });

  test('transient merge-base lookup failure is not cached across subsequent opens', async () => {
    let mergeBaseAttempts = 0;
    const flakyClient = {
      getMergeBase: async () => {
        if (mergeBaseAttempts++ === 0) throw new Error('network timeout');
        return 'recovered-mb';
      },
      getFileContentAtRef: async (_o: string, _r: string, _file: string, ref: string) => `content@${ref}`,
    } as any;
    const provider = new PrBaseContentProvider(flakyClient, () => undefined);
    const firstUri = buildPrBaseUri(pr, 'a.ts', { status: 'modified' }) as any;
    const secondUri = buildPrBaseUri(pr, 'new.ts', { status: 'renamed' }) as any;

    expect(await provider.provideTextDocumentContent(firstUri)).toBe(`content@${pr.baseSha}`);
    expect(await provider.provideTextDocumentContent(secondUri)).toBe('content@recovered-mb');
    expect(mergeBaseAttempts).toBe(2);
  });

  test('valid bound mergeBaseSha skips getMergeBase; invalid or mismatched URI params fall back', async () => {
    let getMergeBaseCalls = 0;
    const client = {
      getMergeBase: async () => {
        getMergeBaseCalls++;
        return 'abcdef1234567890';
      },
      getFileContentAtRef: async (_o: string, _r: string, _file: string, ref: string) => `content@${ref}`,
    } as any;
    const provider = new PrBaseContentProvider(client, () => undefined);
    const prWithMb: PrContext = {
      ...pr,
      mergeBase: { sha: '0123456789abcdef', base: pr.baseSha!, head: pr.headSha },
    };
    const uri = buildPrBaseUri(prWithMb, 'a.ts') as any;
    const params = new URLSearchParams(uri.query);
    expect(params.get('mergeBaseSha')).toBe('0123456789abcdef');
    expect(params.get('mergeBaseBase')).toBe(pr.baseSha!);
    expect(params.get('mergeBaseHead')).toBe(pr.headSha);

    expect(await provider.provideTextDocumentContent(uri)).toBe('content@0123456789abcdef');
    expect(getMergeBaseCalls).toBe(0);

    // Invalid hex SHA falls back to getMergeBase (use a different file so base-file cache does not mask it).
    const badShaUri = buildPrBaseUri(
      { ...pr, mergeBase: { sha: '-not-a-sha', base: pr.baseSha!, head: pr.headSha } },
      'b.ts'
    ) as any;
    badShaUri.query += '&mergeBaseSha=-not-a-sha&mergeBaseBase=' + encodeURIComponent(pr.baseSha!) + '&mergeBaseHead=' + encodeURIComponent(pr.headSha);
    expect(await provider.provideTextDocumentContent(badShaUri)).toBe('content@abcdef1234567890');
    expect(getMergeBaseCalls).toBe(1);

    // Missing mergeBaseHead falls back to getMergeBase (use a different file).
    const cUri = buildPrBaseUri(prWithMb, 'c.ts') as any;
    const missingHeadUri = {
      ...cUri,
      query: cUri.query.replace(`&mergeBaseHead=${pr.headSha}`, ''),
    };
    const freshProvider = new PrBaseContentProvider(client, () => undefined);
    expect(await freshProvider.provideTextDocumentContent(missingHeadUri)).toBe('content@abcdef1234567890');
    expect(getMergeBaseCalls).toBe(2);
  });

  test('two-phase read retries fresh lookupMergeBase on supplied SHA miss and writes back the fresh SHA', async () => {
    const calls: string[] = [];
    const recorded: Array<{ sha: string; base: string; head: string }> = [];
    const client = {
      getMergeBase: async () => {
        calls.push('getMergeBase');
        return 'fedcba9876543210';
      },
      getFileContentAtRef: async (_o: string, _r: string, _file: string, ref: string) => {
        calls.push(`file@${ref}`);
        if (ref === '0123456789abcdef') throw new Error('404 gc');
        return `content@${ref}`;
      },
    } as any;
    const provider = new PrBaseContentProvider(client, () => undefined, {
      onMergeBaseResolved: (_o, _r, _p, mb) => recorded.push(mb),
    });
    const prWithDeadMb: PrContext = {
      ...pr,
      mergeBase: { sha: '0123456789abcdef', base: pr.baseSha!, head: pr.headSha },
    };
    const uri = buildPrBaseUri(prWithDeadMb, 'a.ts') as any;
    expect(await provider.provideTextDocumentContent(uri)).toBe('content@fedcba9876543210');
    expect(calls).toEqual(['file@0123456789abcdef', 'getMergeBase', 'file@fedcba9876543210']);
    expect(recorded).toEqual([{ sha: 'fedcba9876543210', base: pr.baseSha!, head: pr.headSha }]);
  });
});
