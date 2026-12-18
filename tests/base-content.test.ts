import { afterAll, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { PrContext, PrFileDiff } from '../src/core/types';

mock.module('vscode', () => ({
  Uri: {
    from: (parts: { scheme: string; path: string; query?: string }) => ({ ...parts, query: parts.query ?? '' }),
  },
}));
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
});
