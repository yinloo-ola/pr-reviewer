import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { retryDelayMs } from '../src/core/decisionProviders';
import { fakeDecisionModel, jevAnswer, startDecisionView } from './helpers/decisionModel';
import { mockGitHubWithPr42, setupE2eHooks, tick } from './helpers/e2eHarness';
import { commitPr } from './helpers/prRepo';

const SHOP = 'packages/app/src/shop.ts';
const OTHER = 'packages/app/src/other.ts';

const functions = (names: string[], body: string) =>
  names.map((name) => `export function ${name}() {\n  ${body}\n}\n`).join('\n');
const numbered = (count: number) => Array.from({ length: count }, (_, i) => `f${i}`);

type Reply = (symbol: string, attempt: number) => Response | Promise<Response>;

describe('decision-model failures', () => {
  const { createTrackedTempRepo } = setupE2eHooks();

  async function start(reply: Reply, files: Record<string, [string, string]>) {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    const side = (i: 0 | 1) => Object.fromEntries(Object.entries(files).map(([file, texts]) => [file, texts[i]]));
    const { headSha, prFiles } = commitPr(repoRoot, side(0), side(1));
    const github = { files: prFiles as Array<{ filename: string; status: string; patch?: string }> };
    mockGitHubWithPr42(headSha, { getPrFiles: () => github.files });
    const attempts = new Map<string, number>();
    const calls = fakeDecisionModel((call) => {
      const symbol = call.body.state.match(/Changed: (.*)/)[1] as string;
      const attempt = (attempts.get(symbol) ?? 0) + 1;
      attempts.set(symbol, attempt);
      return reply(symbol, attempt);
    });
    const view = await startDecisionView(subWorkspace);
    const labelsFile = path.join(repoRoot, '.git', 'pr-reviewer', 'pr-42-decisions.json');
    const saved = (): string[] =>
      existsSync(labelsFile) ? JSON.parse(readFileSync(labelsFile, 'utf8')).rows.map((row: any) => row.name).sort() : [];
    const messages = () => [...view.state.warningMessages, ...view.state.errorMessages];
    return { ...view, github, calls, attempts, saved, messages };
  }

  const shop = (names: string[]): Record<string, [string, string]> => ({
    [SHOP]: [functions(names, 'return 1;'), functions(names, 'return 2;')],
  });
  const ok = () => jevAnswer('review', 0.8, 1);
  const status = (code: number, body = '', headers: Record<string, string> = {}) =>
    new Response(body, { status: code, headers });

  test('retries a timeout, a 429 and a 5xx once', async () => {
    const view = await start(
      (symbol, attempt) => {
        if (attempt > 1) return ok();
        if (symbol === 'f0()') throw new DOMException('timed out', 'TimeoutError');
        return status(symbol === 'f1()' ? 429 : 503);
      },
      shop(numbered(3))
    );
    await view.label();
    expect(view.saved()).toEqual(['f0()', 'f1()', 'f2()']);
    expect(view.messages()).toEqual([]);
  });

  test("waits the server's retry delay, up to 30 seconds", async () => {
    const view = await start(
      (_symbol, attempt) => (attempt > 1 ? ok() : status(429, '', { 'retry-after': '1' })),
      shop(['f0'])
    );
    const started = Date.now();
    await view.label();
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    expect(view.saved()).toEqual(['f0()']);

    expect(retryDelayMs('3600', '')).toBe(30_000);
    expect(retryDelayMs(null, '{"error":{"details":[{"retryDelay":"7s"}]}}')).toBe(7000);
    expect(retryDelayMs(null, '')).toBe(0);
    expect(retryDelayMs(new Date(Date.now() + 3_600_000).toUTCString(), '')).toBe(30_000);
  });

  test('warns once with the number of rows left without a label', async () => {
    const huge = (value: number) => `return '${String(value).repeat(41_000)}';`;
    const view = await start(
      (symbol) => {
        if (symbol === 'f1()') return status(500);
        if (symbol === 'f2()') return new Response('{"answers":{"tier":{"type":"refusal"}}}');
        if (symbol === 'f3()') return new Response('not json');
        if (symbol === 'f4()') return status(400);
        return ok();
      },
      {
        ...shop(numbered(6)),
        [OTHER]: [functions(['gone'], 'return 1;'), functions(['gone'], 'return 2;')],
        'packages/app/src/huge.ts': [functions(['huge'], huge(1)), functions(['huge'], huge(2))],
      }
    );
    // Read again at the click, GitHub no longer gives a diff for one file.
    view.github.files = view.github.files.map((file) => (file.filename === OTHER ? { ...file, patch: undefined } : file));
    await view.label();

    expect(view.saved()).toEqual(['f0()', 'f5()']);
    expect(view.attempts.get('f1()')).toBe(2);
    expect(view.attempts.get('f4()')).toBe(1);
    expect(view.attempts.has('huge()')).toBe(false);
    expect(view.messages()).toEqual(['PR Review: 6 row(s) were not labelled.']);
  });

  test.each<[string, Reply, string]>([
    ['the same status', () => status(503), 'failed with status 503'],
    [
      'no answer at all',
      () => {
        throw new TypeError('fetch failed');
      },
      'got no answer',
    ],
    ['an unreadable answer', () => new Response('<html>sign in</html>'), 'could not be read'],
    ['an answer in another format', () => new Response('{"choices":[]}'), 'could not be read'],
  ])('stops when the first 4 requests all get %s', async (_name, reply, said) => {
    const view = await start(reply, shop(numbered(12)));
    await view.label();
    expect(view.attempts.size).toBeLessThan(12);
    expect(view.messages()).toHaveLength(1);
    expect(view.messages()[0]).toContain(said);
  });

  test('goes on when the model refuses the first rows', async () => {
    const view = await start(
      (symbol) =>
        Number(symbol.slice(1, -2)) < 6 ? new Response('{"answers":{"tier":{"type":"refusal"}}}') : ok(),
      shop(numbered(12))
    );
    await view.label();
    expect(view.attempts.size).toBe(12);
    expect(view.messages()).toEqual(['PR Review: 6 row(s) were not labelled.']);
  });

  test('stops at a rejected key, keeps what arrived and only offers a new key', async () => {
    const view = await start(
      async (symbol) => {
        if (symbol === 'f0()' || symbol === 'f1()') return ok();
        await tick(20);
        return status(401);
      },
      shop(numbered(12))
    );
    view.state.nextWarningButton = 'Enter new key';
    view.state.inputBoxQueue.push('sk-new');
    await view.label();
    await tick(50);

    expect(view.saved()).toEqual(['f0()', 'f1()']);
    expect(view.attempts.size).toBeLessThanOrEqual(6);
    expect(view.messages()).toEqual(['PR Review: Jev rejected the API key.']);
    expect(view.secrets.get('prReview.decisionKey.jev')).toContain('sk-new');
    const sent = view.calls.length;
    await tick(100);
    expect(view.calls).toHaveLength(sent);
  });

  test('does not follow a redirect', async () => {
    let followed = 0;
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === '/elsewhere') {
          followed++;
          return ok();
        }
        return status(307, '', { location: '/elsewhere' });
      },
    });
    const realFetch = globalThis.fetch;
    try {
      const view = await start(ok, shop(['f0']));
      const mocked = globalThis.fetch;
      const base = `http://127.0.0.1:${server.port}`;
      globalThis.fetch = ((input: any, init?: any) =>
        String(input).startsWith(base) ? realFetch(input, init) : mocked(input, init)) as typeof fetch;
      view.state.settings.global['prReview.decision.jev.url'] = base;
      view.state.inputBoxQueue.push('sk-local');
      await view.label();
      expect(followed).toBe(0);
      expect(view.saved()).toEqual([]);
      expect(view.messages()).toEqual(['PR Review: 1 row(s) were not labelled.']);
    } finally {
      server.stop(true);
    }
  });

  test('never shows or logs the key or what the provider answered, nor sends it the GitHub token', async () => {
    const logged: unknown[] = [];
    const real = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = (...args: unknown[]) => void logged.push(args.map(String));
    try {
      const view = await start(
        (symbol) => (symbol === 'f0()' ? status(500, 'PROVIDER-BODY sk-test') : new Response('PROVIDER-BODY sk-test')),
        shop(numbered(2))
      );
      await view.label();
      const shown = JSON.stringify([view.messages(), view.state.infoMessages, logged]);
      expect(shown).not.toContain('PROVIDER-BODY');
      expect(shown).not.toContain('sk-test');
      expect(JSON.stringify(view.calls)).not.toContain('test-pat-123');
    } finally {
      Object.assign(console, real);
    }
  });
});
