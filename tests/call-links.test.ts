import { describe, expect, test } from 'bun:test';
import { mockGitHubWithPr42, setupE2eHooks, tick } from './helpers/e2eHarness';
import { commitPr } from './helpers/prRepo';
import { createForkVscodeMock, loadBundledExtension } from './helpers/vscodeMock';

const SRC = 'packages/app/src';
/** A line with `V` in it differs between base and head; other lines are unchanged. */
const source = (lines: string[], version: number) => lines.join('\n').replace(/V/g, String(version)) + '\n';
const fn = (name: string, ...body: string[]) => [`export function ${name}() {`, ...body, '}'];

type Target = [file: string, line: number];
interface ServerApi {
  vscodeMock: any;
  asked: string[];
  at: (target: Target) => any;
  wordAt: (uri: any, position: any) => Promise<string>;
}

function openWith(createTrackedTempRepo: ReturnType<typeof setupE2eHooks>['createTrackedTempRepo']) {
  async function open(
    files: Record<string, string[]>,
    server: (api: ServerApi) => void
  ) {
    const { repoRoot, subWorkspace } = createTrackedTempRepo();
    const entries = Object.entries(files);
    const at = (version: number) =>
      Object.fromEntries(entries.map(([name, lines]) => [`${SRC}/${name}`, source(lines, version)]));
    const { headSha, prFiles } = commitPr(repoRoot, at(0), at(1));
    mockGitHubWithPr42(headSha, { prFiles });
    const mock = createForkVscodeMock(subWorkspace, { withTreeVisibility: true, withWalkthroughUi: true });
    const { vscodeMock, state } = mock;
    const asked: string[] = [];
    server({
      vscodeMock,
      asked,
      at: ([file, line]) => ({
        uri: vscodeMock.Uri.file(`${repoRoot}/${SRC}/${file}`),
        range: new vscodeMock.Range(line, 16, line, 17),
      }),
      wordAt: async (uri, position) => {
        const text = (await vscodeMock.workspace.openTextDocument(uri)).getText();
        return text.split('\n')[position.line].slice(position.character).match(/^\w+/)![0];
      },
    });
    loadBundledExtension(vscodeMock).activate(mock.context);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = state.treeProviders.get('prReview.reviewTree');
    await tree.getChildren();
    await vscodeMock.commands.executeCommand('prReview.toggleViewMode');
    const header = () => String(state.createdTreeViews.get('prReview.reviewTree').description);
    // The host redraws on every change; here the redraw that updates the header is asked for.
    const found = async () => {
      for (let i = 0; i < 1500 && header().includes('finding callers'); i++) {
        await tick(10);
        await tree.getChildren();
      }
    };
    const outline = async (node?: any, depth = -1): Promise<string[]> => {
      const lines: string[] = [];
      for (const child of await tree.getChildren(node)) {
        if (child.unit) {
          const notes = child.row.notes.length > 0 ? ` [${child.row.notes.join(', ')}]` : '';
          lines.push(`${'  '.repeat(depth)}${child.label}${notes}`);
        }
        lines.push(...(await outline(child, depth + 1)));
      }
      return lines;
    };
    await tree.getChildren();
    const uriOf = (name: string) => vscodeMock.Uri.file(`${repoRoot}/${SRC}/${name}`);
    return { ...mock, tree, asked, header, found, outline, uriOf };
  }
  return open;
}

const definitions =
  (targets: Record<string, Target>) =>
  ({ vscodeMock, asked, at, wordAt }: ServerApi) => {
    vscodeMock.commands.registerCommand('vscode.executeDefinitionProvider', async (uri: any, position: any) => {
      const word = await wordAt(uri, position);
      asked.push(word);
      return targets[word] ? [at(targets[word]!)] : [];
    });
  };

const TWO_GETS = {
  'main.ts': [...fn('main', '  store.get(V);'), ...fn('get', '  return V;')],
  'other.ts': fn('get', '  return V;'),
};

describe('call links from the language server', () => {
  const { createTrackedTempRepo } = setupE2eHooks();
  const open = openWith(createTrackedTempRepo);

  test('lists rows flat while looking, then nests exactly the function "go to definition" names', async () => {
    let release!: () => void;
    const view = await open(TWO_GETS, ({ vscodeMock, at }) => {
      const gate = new Promise<void>((resolve) => (release = resolve));
      vscodeMock.commands.registerCommand('vscode.executeDefinitionProvider', async () => {
        await gate;
        return [at(['other.ts', 0])];
      });
    });
    expect(view.header()).toContain('finding callers…');
    expect(await view.outline()).toEqual(['main()', 'get()', 'get()']);
    release();
    await view.found();
    expect(view.header()).not.toContain('finding callers');
    expect(await view.outline()).toEqual(['main()', '  get()', 'get()']);
    const [group] = await view.tree.getChildren();
    const [main] = await view.tree.getChildren(group);
    expect((await view.tree.getChildren(main))[0].unit.filePath).toBe(`${SRC}/other.ts`);
    expect(main.collapsibleState).toBe(view.vscodeMock.TreeItemCollapsibleState.Expanded);
  });

  test('call hierarchy wins over names, and passes through one unchanged function but not two', async () => {
    const files = {
      'main.ts': [...fn('main', '  one(V);'), ...fn('direct', '  return V;')],
      'kept.ts': [...fn('one', '  two();', '  near();'), ...fn('two', '  far();')],
      'leaf.ts': [...fn('near', '  return V;'), ...fn('far', '  return V;')],
    };
    const items: Record<string, Target> = {
      main: ['main.ts', 0],
      direct: ['main.ts', 3],
      one: ['kept.ts', 0],
      two: ['kept.ts', 4],
      near: ['leaf.ts', 0],
      far: ['leaf.ts', 3],
    };
    const calls: Record<string, string[]> = { main: ['one', 'direct'], one: ['two', 'near'], two: ['far'] };
    const view = await open(files, ({ vscodeMock, at, wordAt }) => {
      const item = (name: string) => {
        const { uri, range } = at(items[name]!);
        return { name, uri, range, selectionRange: range };
      };
      vscodeMock.commands.registerCommand('vscode.prepareCallHierarchy', async (uri: any, position: any) => [
        item(await wordAt(uri, position)),
      ]);
      vscodeMock.commands.registerCommand('vscode.provideOutgoingCalls', async (from: any) =>
        (calls[from.name] ?? []).map((name, order) => ({
          to: item(name),
          fromRanges: [new vscodeMock.Range(order, 0, order, 0)],
        }))
      );
      vscodeMock.commands.registerCommand('vscode.executeDocumentSymbolProvider', async () => []);
    });
    await view.found();
    expect(await view.outline()).toEqual(['far()', 'main()', '  near() [via one()]', '  direct()']);
  });

  const INTERFACE = {
    'main.ts': [
      'export interface Store {',
      '  save(x: number): void; // V',
      '}',
      ...fn('main', '  store.save(V);'),
    ],
    'disk.ts': fn('save', '  return V;'),
  };
  const withSymbols = (implementations: Target[]) => (api: ServerApi) => {
    definitions({ save: ['main.ts', 1] })(api);
    const { vscodeMock, at } = api;
    vscodeMock.commands.registerCommand('vscode.executeImplementationProvider', async () => implementations.map(at));
    vscodeMock.commands.registerCommand('vscode.executeDocumentSymbolProvider', async (uri: any) =>
      uri.fsPath.endsWith('main.ts')
        ? [{ name: 'Store', kind: 10, range: new vscodeMock.Range(0, 0, 2, 1), children: [] }, {
            name: 'main', kind: 11, range: new vscodeMock.Range(3, 0, 5, 1), children: [],
          }]
        : [{ name: 'save', kind: 11, range: new vscodeMock.Range(0, 0, 2, 1), children: [] }]
    );
  };

  test('nests an implementation of an interface call, and falls back to the name when none is listed', async () => {
    const listed = await open(INTERFACE, withSymbols([['disk.ts', 0]]));
    await listed.found();
    expect((await listed.outline()).join('\n')).toContain('main()\n  save() [via interface]');

    const unlisted = await open(INTERFACE, withSymbols([]));
    await unlisted.found();
    expect((await unlisted.outline()).join('\n')).toContain('main()\n  save() [by name]');
  });

  test('gives up on a lookup after 5 seconds, then stops asking that language', async () => {
    const callers = Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [`c${i}.ts`, fn(`caller${i}`, `  helper${i}(V);`)])
    );
    const files = { ...callers, 'helpers.ts': fn('helper0', '  return V;') };
    const view = await open(files, ({ vscodeMock, asked }) => {
      vscodeMock.commands.registerCommand('vscode.executeDefinitionProvider', () => {
        asked.push('definition');
        return new Promise(() => {});
      });
    });
    await view.found();
    expect(view.asked.length).toBeLessThanOrEqual(4);
    expect((await view.outline()).join('\n')).toContain('caller0()\n  helper0() [by name]');
  }, 20_000);

  test('asks again after a refresh when the answers were empty', async () => {
    const view = await open(TWO_GETS, definitions({}));
    await view.found();
    expect(view.asked).toEqual(['get']);
    await view.vscodeMock.commands.executeCommand('prReview.refreshTree');
    await view.tree.getChildren();
    await view.found();
    expect(view.asked).toEqual(['get', 'get']);
  });

  test('starts no more lookups once the PR is reloaded under it', async () => {
    let release!: () => void;
    const view = await open({ 'main.ts': fn('main', '  first(V);', '  second();') }, ({ vscodeMock, asked, wordAt }) => {
      const gate = new Promise<void>((resolve) => (release = resolve));
      vscodeMock.commands.registerCommand('vscode.executeDefinitionProvider', async (uri: any, position: any) => {
        asked.push(await wordAt(uri, position));
        await gate;
        return [];
      });
    });
    for (let i = 0; i < 100 && view.asked.length === 0; i++) await tick(10);
    await view.vscodeMock.commands.executeCommand('prReview.refreshTree');
    release();
    await tick(30);
    expect(view.asked).toEqual(['first']);
  });
});

describe('call links: refresh', () => {
  const { createTrackedTempRepo } = setupE2eHooks();
  let repoRoot = '';
  const open = openWith(() => {
    const repo = createTrackedTempRepo();
    repoRoot = repo.repoRoot;
    return repo;
  });

  /** Opens `TWO_GETS` nested, then holds the next lookups; `push` moves the PR to a new commit. */
  async function refreshable({ receivers = false } = {}) {
    let gate: Promise<void> | undefined;
    let release = () => {};
    let github!: typeof fetch;
    const view = await open(TWO_GETS, ({ vscodeMock, at, wordAt }) => {
      // The extension keeps the `fetch` it started with.
      github = globalThis.fetch;
      globalThis.fetch = ((input: any, init: any) => github(input, init)) as typeof fetch;
      vscodeMock.commands.registerCommand('vscode.executeDefinitionProvider', async (uri: any, position: any) => {
        await gate;
        return (await wordAt(uri, position)) === 'get' ? [at(['other.ts', 0])] : [];
      });
      if (!receivers) return;
      // gopls names a method `(*S).Get`; the built-in patterns, used until it answers, say `Get`.
      vscodeMock.commands.registerCommand('vscode.executeDocumentSymbolProvider', async (uri: any) => {
        const lines = (await vscodeMock.workspace.openTextDocument(uri)).getText().split('\n');
        return lines.flatMap((line: string, start: number) => {
          const name = line.match(/function (\w+)/)?.[1];
          const range = new vscodeMock.Range(start, 0, start + 2, 1);
          return name ? [{ name: `(*S).${name}`, kind: 11, range, selectionRange: range, children: [] }] : [];
        });
      });
    });
    await view.found();
    const push = (main: string) => {
      const files = (version: number) =>
        Object.fromEntries(
          Object.entries({ ...TWO_GETS, 'main.ts': [...fn('main', main), ...fn('get', '  return V;')] }).map(
            ([name, lines]) => [`${SRC}/${name}`, source(lines, version)]
          )
        );
      const next = commitPr(repoRoot, files(2), files(3));
      // A real editor re-reads a file that changes on disk.
      view.state.openDocuments.clear();
      const started = globalThis.fetch;
      mockGitHubWithPr42(next.headSha, { prFiles: next.prFiles });
      github = globalThis.fetch;
      globalThis.fetch = started;
    };
    const refresh = async () => {
      gate = new Promise<void>((resolve) => (release = resolve));
      await view.vscodeMock.commands.executeCommand('prReview.refreshTree');
    };
    return { ...view, push, refresh, release: () => release() };
  }

  const NESTED = ['main()', '  get()', 'get()'];

  test('the same commit stays nested while the calls are looked up again', async () => {
    const view = await refreshable();
    await view.refresh();
    expect(await view.outline()).toEqual(NESTED);
    expect(view.header()).toContain('finding callers…');
    view.release();
    await view.found();
    expect(await view.outline()).toEqual(NESTED);
  });

  test('rows the server names with a receiver stay nested too', async () => {
    const view = await refreshable({ receivers: true });
    const served = ['(*S).main()', '  (*S).get()', '(*S).get()'];
    expect(await view.outline()).toEqual(served);
    await view.refresh();
    expect(await view.outline()).toEqual(NESTED);
    view.release();
    await view.found();
    expect(await view.outline()).toEqual(served);
  });

  test('a new commit stays nested, then drops a call it removed', async () => {
    const view = await refreshable();
    view.push('  return V;');
    await view.refresh();
    expect(await view.outline()).toEqual(NESTED);
    expect(view.header()).toContain('finding callers…');
    view.release();
    await view.found();
    expect(view.header()).not.toContain('finding callers');
    expect(await view.outline()).toEqual(['main()', 'get()', 'get()']);
  });
});

describe('call links: review findings', () => {
  const { createTrackedTempRepo } = setupE2eHooks();
  const open = openWith(createTrackedTempRepo);

  test('an operator-like name does not cost the other links', async () => {
    const view = await open(
      { 'main.ts': [...fn('main', '  other(V);'), ...fn('other', '  return V;'), ...fn('run', '  return V;')] },
      (api) => {
        definitions({ other: ['main.ts', 3] })(api);
        const { vscodeMock } = api;
        const at = (name: string, line: number) => ({
          name,
          kind: 11,
          range: new vscodeMock.Range(line, 0, line + 2, 1),
          children: [],
        });
        vscodeMock.commands.registerCommand('vscode.executeDocumentSymbolProvider', async () => [
          at('main', 0),
          at('other', 3),
          at('run++', 6),
        ]);
      }
    );
    await view.found();
    expect((await view.outline()).join('\n')).toContain('main()\n  other()');
    expect((await view.outline()).join('\n')).not.toContain('by name');
  });

  test('follows a call from an arrow constant to a method of the same name', async () => {
    const view = await open(
      {
        'main.ts': ['export const save = (x: number) => store.save(x + V);'],
        'store.ts': fn('save', '  return V;'),
      },
      definitions({ save: ['store.ts', 0] })
    );
    await view.found();
    expect(await view.outline()).toEqual(['save()', '  save()']);
  });

  test('asks once about an unchanged helper shared by several callers', async () => {
    const view = await open(
      {
        'main.ts': [...fn('one', '  shared(V);'), ...fn('two', '  shared(V);')],
        'kept.ts': fn('shared', '  leaf();'),
        'leaf.ts': fn('leaf', '  return V;'),
      },
      definitions({ shared: ['kept.ts', 0], leaf: ['leaf.ts', 0] })
    );
    await view.found();
    expect(view.asked.filter((word) => word === 'leaf')).toHaveLength(1);
    expect((await view.outline()).join('\n')).toContain('one()\n  leaf() [shared by 2, via shared()]');
  });

  test('keeps the tint on the opened function when links arrive and another row is selected', async () => {
    let release!: () => void;
    const view = await open(TWO_GETS, ({ vscodeMock }) => {
      const gate = new Promise<void>((resolve) => (release = resolve));
      vscodeMock.commands.registerCommand('vscode.executeDefinitionProvider', async () => {
        await gate;
        return [];
      });
    });
    const [group] = await view.tree.getChildren();
    const [main, get] = await view.tree.getChildren(group);
    const doc = await view.vscodeMock.workspace.openTextDocument(view.uriOf('main.ts'));
    const editor = await view.vscodeMock.window.showTextDocument(doc);
    await view.vscodeMock.commands.executeCommand('prReview.openWalkthroughUnit', main.unit.id, true);
    view.state.createdTreeViews.get('prReview.reviewTree').selection = [get];
    const tint = view.state.createdDecorationTypes.find(
      (type: any) => type.options?.backgroundColor?.id === 'prReview.focusedUnitBackground'
    );
    const tinted = () => view.state.decorationsByEditor.get(editor)?.get(tint)?.map((r: any) => (r.range ?? r).start.line);
    expect(tinted()).toEqual([0]);
    release();
    await view.found();
    expect(tinted()).toEqual([0]);
  });

  test('looks up calls once, after a slow server has named its functions', async () => {
    let ready = false;
    const view = await open(
      {
        'main.ts': [...fn('main', '  near(V);', '  late();')],
        'near.ts': fn('near', '  return V;'),
        'late.ts': fn('late', '  return V;'),
      },
      (api) => {
        definitions({ near: ['near.ts', 0], late: ['late.ts', 0] })(api);
        const { vscodeMock } = api;
        vscodeMock.commands.registerCommand('vscode.executeDocumentSymbolProvider', async (uri: any) => {
          if (!ready || !uri.fsPath.endsWith('late.ts')) return [];
          return [{ name: '(T).late', kind: 11, range: new vscodeMock.Range(0, 0, 2, 1), children: [] }];
        });
      }
    );
    expect(view.header()).toContain('finding callers…');
    // Started before the empty answers are asked for again.
    await tick(500);
    ready = true;
    await view.found();
    expect((await view.outline()).join('\n')).toContain('main()\n  near()\n  (T).late()');
    expect(view.asked).toEqual(['near', 'late']);
  }, 15_000);

  test('asks for implementations of a method that has no body, whatever its class is called', async () => {
    const view = await open(
      {
        'main.ts': ['export abstract class Sink {', '  abstract write(x: number): void;', '}', ...fn('flush', '  sink.write(V);')],
        'file.ts': fn('write', '  return V;'),
      },
      (api) => {
        definitions({ write: ['main.ts', 1] })(api);
        const { vscodeMock, at } = api;
        const symbolAt = (name: string, kind: number, start: number, end: number, children: unknown[] = []) => ({
          name,
          kind,
          range: new vscodeMock.Range(start, 0, end, 1),
          children,
        });
        vscodeMock.commands.registerCommand('vscode.executeImplementationProvider', async () => [at(['file.ts', 0])]);
        // Dart reports an abstract class as an ordinary class (kind 4), not an interface.
        vscodeMock.commands.registerCommand('vscode.executeDocumentSymbolProvider', async (uri: any) =>
          uri.fsPath.endsWith('main.ts')
            ? [symbolAt('Sink', 4, 0, 2, [symbolAt('write', 5, 1, 1)]), symbolAt('flush', 11, 3, 5)]
            : [symbolAt('write', 11, 0, 2)]
        );
      }
    );
    await view.found();
    expect((await view.outline()).join('\n')).toContain('flush()\n  write() [via interface]');
  });

  // VS Code keeps only the last 10 prepared call hierarchies; older items answer nothing.
  test('passes through an unchanged function after VS Code has forgotten its hierarchy item', async () => {
    const others = Array.from({ length: 12 }, (_, i) => `other${i}`);
    const files = {
      'kept.ts': fn('helper', '  leaf();'),
      'leaf.ts': fn('leaf', '  return V;'),
      'main.ts': fn('main', '  helper(V);'),
      'others.ts': others.flatMap((name) => fn(name, '  return V;')),
    };
    const places: Record<string, Target> = {
      helper: ['kept.ts', 0],
      leaf: ['leaf.ts', 0],
      main: ['main.ts', 0],
      ...Object.fromEntries(others.map((name, i) => [name, ['others.ts', i * 3] as Target])),
    };
    const calls: Record<string, string[]> = { main: ['helper'], helper: ['leaf'] };
    let prepared = 0;
    const view = await open(files, ({ vscodeMock, at, wordAt }) => {
      const item = (name: string, session: number) => {
        const { uri, range } = at(places[name]!);
        return { name, uri, range, selectionRange: range, session };
      };
      vscodeMock.commands.registerCommand('vscode.prepareCallHierarchy', async (uri: any, position: any) => [
        item(await wordAt(uri, position), ++prepared),
      ]);
      vscodeMock.commands.registerCommand('vscode.provideOutgoingCalls', async (from: any) => {
        // `main` is slow, so the other functions are prepared before its callee is followed.
        if (from.name === 'main') for (let i = 0; i < 200 && prepared - from.session < 11; i++) await tick(5);
        if (prepared - from.session >= 10 && from.name !== 'main') return [];
        return (calls[from.name] ?? []).map((name) => ({ to: item(name, from.session), fromRanges: [] }));
      });
      vscodeMock.commands.registerCommand('vscode.executeDocumentSymbolProvider', async () => []);
    });
    await view.found();
    expect((await view.outline()).join('\n')).toContain('main()\n  leaf() [via helper()]');
  });
});
