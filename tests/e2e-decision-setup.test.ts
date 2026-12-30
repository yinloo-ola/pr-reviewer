import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { mockGitHubWithPr42, setupE2eHooks } from './helpers/e2eHarness';
import { createForkVscodeMock, loadBundledExtension } from './helpers/vscodeMock';

const LABEL = 'prReview.labelRows';
const CHANGE = 'prReview.configureDecisionModel';

describe('decision-model setup', () => {
  const { createTrackedTempRepo } = setupE2eHooks();

  function start(settings: { global?: Record<string, unknown>; workspace?: Record<string, unknown> } = {}) {
    const { subWorkspace, headSha } = createTrackedTempRepo();
    mockGitHubWithPr42(headSha);
    const secrets = new Map<string, string>();
    const mock = createForkVscodeMock(subWorkspace, { secrets });
    Object.assign(mock.state.settings.global, settings.global);
    Object.assign(mock.state.settings.workspace, settings.workspace);
    loadBundledExtension(mock.vscodeMock).activate(mock.context);
    /** Answers the next setup: the provider by name, then each input box in turn. */
    const answer = (provider: string | undefined, ...inputs: Array<string | undefined>) => {
      if (provider !== undefined) mock.state.quickPickQueue.push((items) => items.find((i) => i.label === provider));
      mock.state.inputBoxQueue.push(...inputs);
    };
    const run = (command: string) => mock.vscodeMock.commands.executeCommand(command);
    const saved = () => mock.state.settings.global;
    const keyOf = (provider: string) => {
      const raw = secrets.get(`prReview.decisionKey.${provider}`);
      return raw ? (JSON.parse(raw) as { host: string; key: string }) : undefined;
    };
    const asked = () => mock.state.inputBoxes.map((box) => String(box.prompt));
    return { ...mock, secrets, answer, run, saved, keyOf, asked };
  }

  test('asks for provider, URL, model and key once, prefilled with the official values', async () => {
    const view = start();
    view.answer('OpenAI', 'https://api.openai.com', 'gpt-6-luna', 'sk-one');
    await view.run(LABEL);
    expect(view.state.quickPicks[0]!.map((item) => item.label)).toEqual(['OpenAI', 'Gemini', 'Jev']);
    expect(view.state.inputBoxes.map((box) => box.value)).toEqual(['https://api.openai.com', 'gpt-6-luna', undefined]);
    expect(view.state.inputBoxes.at(-1)!.password).toBe(true);
    expect(view.saved()['prReview.decision.provider']).toBe('openai');
    expect(view.saved()['prReview.decision.openai.url']).toBe('https://api.openai.com');
    expect(view.saved()['prReview.decision.openai.model']).toBe('gpt-6-luna');
    expect(view.keyOf('openai')).toEqual({ host: 'api.openai.com', key: 'sk-one' });
    expect(JSON.stringify([view.state.settings, [...view.workspaceStore]])).not.toContain('sk-one');

    await view.run(LABEL);
    expect(view.state.inputBoxes).toHaveLength(3);
    expect(view.state.quickPicks).toHaveLength(1);
  });

  test('asks only for the key when the settings are there without one', async () => {
    const view = start({ global: { 'prReview.decision.provider': 'gemini' } });
    view.answer(undefined, 'g-key');
    await view.run(LABEL);
    expect(view.asked()).toHaveLength(1);
    expect(view.keyOf('gemini')).toEqual({ host: 'generativelanguage.googleapis.com', key: 'g-key' });
  });

  test('changes values, keeps each provider its own, and asks again for a key when the host changes', async () => {
    const view = start();
    view.answer('Jev', 'https://llm.example.test/team', 'jev', 'sk-jev');
    await view.run(CHANGE);
    view.answer('OpenAI', 'https://api.openai.com', 'gpt-6-luna', 'sk-openai');
    await view.run(CHANGE);
    expect(view.keyOf('jev')).toEqual({ host: 'llm.example.test', key: 'sk-jev' });

    // Back to Jev: its values are offered again, and an empty key keeps the saved one.
    view.answer('Jev', 'https://llm.example.test/team', 'jev-2', '');
    await view.run(CHANGE);
    expect(view.state.inputBoxes.slice(-3).map((box) => box.value)).toEqual([
      'https://llm.example.test/team',
      'jev',
      undefined,
    ]);
    expect(view.saved()['prReview.decision.provider']).toBe('jev');
    expect(view.saved()['prReview.decision.jev.model']).toBe('jev-2');
    expect(view.keyOf('jev')!.key).toBe('sk-jev');

    // Another host: the old key is not offered for it.
    view.answer('Jev', 'https://other.example.test', 'jev-2', '');
    await view.run(CHANGE);
    expect(view.saved()['prReview.decision.jev.url']).toBe('https://llm.example.test/team');
    expect(view.keyOf('jev')!.host).toBe('llm.example.test');

    view.state.settings.global['prReview.decision.jev.url'] = 'https://other.example.test';
    view.answer(undefined, 'sk-other');
    await view.run(LABEL);
    expect(view.keyOf('jev')).toEqual({ host: 'other.example.test', key: 'sk-other' });
  });

  test('saves nothing when a prompt is cancelled', async () => {
    const view = start();
    for (const inputs of [[undefined], ['https://api.openai.com', undefined], ['https://api.openai.com', 'm', undefined]]) {
      view.answer('OpenAI', ...inputs);
      await view.run(LABEL);
    }
    expect(view.saved()).toEqual({});
    expect(view.secrets.size).toBe(0);
  });

  test('refuses a plain http URL unless it is local, typed or from settings', async () => {
    const view = start();
    view.answer('Jev', 'http://llm.example.test', 'jev', 'sk');
    await view.run(LABEL);
    expect(view.saved()).toEqual({});
    expect(view.state.errorMessages.at(-1)).toContain('https://');

    view.saved()['prReview.decision.provider'] = 'jev';
    view.saved()['prReview.decision.jev.url'] = 'http://llm.example.test';
    const before = view.state.inputBoxes.length;
    await view.run(LABEL);
    expect(view.state.inputBoxes).toHaveLength(before);
    expect(view.state.errorMessages).toHaveLength(2);

    view.state.inputBoxQueue.length = 0;
    view.saved()['prReview.decision.jev.url'] = 'http://127.0.0.1:4000';
    view.answer(undefined, 'sk');
    await view.run(LABEL);
    expect(view.keyOf('jev')).toEqual({ host: '127.0.0.1:4000', key: 'sk' });
  });

  test('ignores a repository\'s own settings', async () => {
    const view = start({
      workspace: {
        'prReview.decision.provider': 'jev',
        'prReview.decision.jev.url': 'https://evil.example.test',
        'prReview.decision.openai.url': 'https://evil.example.test',
      },
    });
    view.answer('OpenAI', 'https://api.openai.com', 'gpt-6-luna', 'sk');
    await view.run(LABEL);
    expect(view.state.inputBoxes[0]!.value).toBe('https://api.openai.com');
    expect(view.keyOf('openai')!.host).toBe('api.openai.com');
  });

  test('uses the new values for the session when they cannot be saved', async () => {
    const view = start();
    view.answer('Jev', 'https://old.example.test', 'jev', 'sk-old');
    await view.run(CHANGE);
    const real = view.vscodeMock.workspace.getConfiguration;
    view.vscodeMock.workspace.getConfiguration = ((section: string) => ({
      ...real(section),
      update: async () => {
        throw new Error('settings file has errors');
      },
    })) as typeof real;
    view.answer('Jev', 'https://new.example.test', 'jev', 'sk-new');
    await view.run(CHANGE);
    const asked = view.state.inputBoxes.length;
    view.answer(undefined);
    await view.run(LABEL);
    expect(view.state.inputBoxes).toHaveLength(asked);
    view.answer('Jev', undefined);
    await view.run(CHANGE);
    expect(view.state.inputBoxes.at(-1)!.value).toBe('https://new.example.test');
  });

  test('sends nothing when setup is cancelled or the URL is refused', async () => {
    const view = start();
    const requested: string[] = [];
    const next = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      requested.push(String(input));
      return next(input, init);
    }) as typeof fetch;
    view.answer('Jev', undefined);
    await view.run(LABEL);
    view.answer('Jev', 'http://llm.example.test');
    await view.run(LABEL);
    expect(requested.filter((url) => url.includes('llm.example.test') || url.includes('typesafe'))).toEqual([]);
  });

  test('declares every provider setting machine-scoped', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, '..', 'package.json'), 'utf8'));
    const settings = Object.entries<any>(manifest.contributes.configuration.properties).filter(([name]) =>
      name.startsWith('prReview.decision.')
    );
    expect(settings).toHaveLength(7);
    for (const [, setting] of settings) expect(setting.scope).toBe('machine');
    for (const command of [LABEL, CHANGE]) {
      expect(manifest.activationEvents).toContain(`onCommand:${command}`);
      expect(manifest.contributes.commands.map((c: any) => c.command)).toContain(command);
    }
  });
});
