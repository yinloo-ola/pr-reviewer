import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { mockGitHubWithPr42, setupE2eHooks } from './helpers/e2eHarness';
import { createForkVscodeMock, loadBundledExtension } from './helpers/vscodeMock';

describe('AI command scope', () => {
  const { createTrackedTempRepo } = setupE2eHooks();

  async function runAiWalkthrough(scope: 'global' | 'workspace') {
    const { repoRoot, subWorkspace, headSha } = createTrackedTempRepo();
    mockGitHubWithPr42(headSha);
    const mock = createForkVscodeMock(subWorkspace);
    mock.state.settings[scope]['prReview.aiCommand'] = 'echo ran > "{repoRoot}/ran.txt"';
    loadBundledExtension(mock.vscodeMock).activate(mock.context);
    await mock.vscodeMock.commands.executeCommand('prReview.triggerAiWalkthrough');
    return existsSync(path.join(repoRoot, 'ran.txt'));
  }

  test('declares the command machine-scoped', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, '..', 'package.json'), 'utf8'));
    expect(manifest.contributes.configuration.properties['prReview.aiCommand'].scope).toBe('machine');
  });

  test("does not run a repository's command", async () => {
    expect(await runAiWalkthrough('workspace')).toBe(false);
  });

  test("runs the user's own command", async () => {
    expect(await runAiWalkthrough('global')).toBe(true);
  });

  async function runWithBase(baseRef: string, template: string) {
    const { repoRoot, subWorkspace, headSha } = createTrackedTempRepo();
    mockGitHubWithPr42(headSha, { baseRef });
    const mock = createForkVscodeMock(subWorkspace);
    mock.state.settings.global['prReview.aiCommand'] = template;
    loadBundledExtension(mock.vscodeMock).activate(mock.context);
    await mock.vscodeMock.commands.executeCommand('prReview.triggerAiWalkthrough');
    const read = (name: string) =>
      existsSync(path.join(repoRoot, name)) ? readFileSync(path.join(repoRoot, name), 'utf8').trim() : undefined;
    return { read, warnings: mock.state.warningMessages };
  }

  // Git allows each of these in a branch name. Unquoted or in double quotes, each would run `touch`.
  test.each(['main;touch$IFS"pwned"', 'main$(touch$IFS"pwned")', 'main`touch$IFS"pwned"`', "main';touch$IFS'pwned"])(
    'does not run a command named by the base branch %s',
    async (baseRef) => {
      for (const template of ['echo {baseRef} > ran.txt', 'echo "{baseRef}" > ran.txt', "echo '{baseRef}' > ran.txt"]) {
        const run = await runWithBase(baseRef, template);
        expect(run.read('pwned')).toBeUndefined();
        expect(run.read('ran.txt')).toBeUndefined();
        expect(run.warnings.join()).toContain('{baseRef}');
      }
    }
  );

  test('substitutes an ordinary base branch', async () => {
    const run = await runWithBase('release/v1.2_é', 'echo {baseRef} > ran.txt');
    expect(run.read('ran.txt')).toBe('release/v1.2_é');
  });

  test('ignores the base branch when the command does not use it', async () => {
    const run = await runWithBase('main;x', 'echo {prNumber} > ran.txt');
    expect(run.read('ran.txt')).toBe('42');
  });
});
