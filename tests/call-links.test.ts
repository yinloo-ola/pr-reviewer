import { describe, expect, test } from 'bun:test';
import { mockGitHubWithPr42, setupE2eHooks, tick } from './helpers/e2eHarness';
import { commitPr } from './helpers/prRepo';
import { createForkVscodeMock, loadBundledExtension } from './helpers/vscodeMock';

const SRC = 'packages/app/src';
/** A line with `V` in it differs between base and head; other lines are unchanged. */
const source = (lines: string[], version: number) => lines.join('\n').replace(/V/g, String(version)) + '\n';
const fn = (name: string, ...body: string[]) => [`export function ${name}() {`, ...body, '}'];

type Target = [file: string, line: number];

describe('call links from the language server', () => {
  const { createTrackedTempRepo } = setupE2eHooks();

  async function open(
    files: Record<string, string[]>,
    server: (api: { vscodeMock: any; asked: string[]; at: (target: Target) => any; wordAt: (uri: any, position: any) => Promise<string> }) => void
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
    return { ...mock, tree, asked, header, found, outline };
  }

  const definitions =
    (targets: Record<string, Target>) =>
    ({ vscodeMock, asked, at, wordAt }: Parameters<Parameters<typeof open>[1]>[0]) => {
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
  const withSymbols = (implementations: Target[]) => (api: Parameters<Parameters<typeof open>[1]>[0]) => {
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
