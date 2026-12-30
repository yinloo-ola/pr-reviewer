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
});
