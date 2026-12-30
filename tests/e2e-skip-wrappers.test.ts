import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { startDecisionView, walkthroughRows } from './helpers/decisionModel';
import { mockGitHubWithPr42, setupE2eHooks, tick } from './helpers/e2eHarness';
import { commitPr } from './helpers/prRepo';

const FILE = 'packages/app/src/shop.ts';
const shop = (value: string) => `export function rate() {\n  return ${value};\n}\n`;

describe('skip wrappers', () => {
  const { createTrackedTempRepo } = setupE2eHooks();

  async function start(settings: { global?: unknown; workspace?: unknown }) {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    const { headSha, prFiles } = commitPr(repoRoot, { [FILE]: shop('load()') }, { [FILE]: shop('traced(load())') });
    mockGitHubWithPr42(headSha, { prFiles });
    const view = await startDecisionView(subWorkspace, {
      settings: settings.global ? { 'prReview.skipWrappers': settings.global } : {},
    });
    if (settings.workspace) view.state.settings.workspace['prReview.skipWrappers'] = settings.workspace;
    await view.run('prReview.toggleViewMode');
    const tier = async () => (await walkthroughRows(view.tree)).find((row) => row.unit.shortLabel === 'rate()')?.unit.tier;
    return { ...view, tier };
  }

  test("skips a change that only adds one of the user's wrappers", async () => {
    expect(await (await start({ global: ['traced'] })).tier()).toBe('skip');
  });

  test("ignores a repository's list", async () => {
    expect(await (await start({ workspace: ['traced'] })).tier()).toBe('review');
  });

  test('applies an edited list to the loaded PR', async () => {
    const view = await start({});
    expect(await view.tier()).toBe('review');
    view.state.settings.global['prReview.skipWrappers'] = ['traced'];
    const event = { affectsConfiguration: (key: string) => key === 'prReview.skipWrappers' };
    for (const listener of view.state.configListeners) await listener(event);
    await tick(300);
    expect(await view.tier()).toBe('skip');
  });

  test('declares the list machine-scoped', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, '..', 'package.json'), 'utf8'));
    expect(manifest.contributes.configuration.properties['prReview.skipWrappers'].scope).toBe('machine');
  });
});
