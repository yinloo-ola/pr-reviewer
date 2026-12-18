import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');

describe('R1: fork-compatible manifest, explicit activations, and CJS bundle', () => {
  test('package.json declares explicit activations, commands, keybindings, and TreeView without MS-only APIs', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.name).toBe('fork-pr-reviewer');
    expect(pkg.main).toBe('./dist/extension.js');
    expect(pkg.enabledApiProposals).toBeUndefined();

    const expectedCommands = [
      'prReview.markReviewed',
      'prReview.addComment',
      'prReview.managePendingComments',
      'prReview.submitReview',
      'prReview.selectPr',
      'prReview.resetPrState',
      'prReview.refreshTree',
      'prReview.openUnreviewed',
      'prReview.toggleFileReviewed',
    ];

    const declaredCommands = (pkg.contributes?.commands ?? []).map((c: any) => c.command);
    for (const cmd of expectedCommands) {
      expect(declaredCommands).toContain(cmd);
      expect(pkg.activationEvents).toContain(`onCommand:${cmd}`);
    }
    expect(pkg.activationEvents).toContain('onView:prReview.reviewTree');
    for (const cmd of declaredCommands) {
      expect(pkg.activationEvents).toContain(`onCommand:${cmd}`);
    }

    const keys = (pkg.contributes?.keybindings ?? []).map((k: any) => k.command);
    expect(keys).toContain('prReview.markReviewed');
    expect(keys).toContain('prReview.addComment');

    const views = pkg.contributes?.views?.['prReview'] ?? [];
    expect(views.some((v: any) => v.id === 'prReview.reviewTree')).toBe(true);
    expect(
      (pkg.contributes?.menus?.['comments/commentThread/context'] ?? []).some(
        (m: any) => m.command === 'prReview.addComment'
      )
    ).toBe(true);
  });

  test('TypeScript type-checks and Bun builds dist/extension.js for Node CJS', () => {
    execFileSync('bunx', ['tsc', '--noEmit'], { cwd: ROOT, stdio: 'pipe' });
    execFileSync(
      'bun',
      ['build', 'src/extension.ts', '--outfile', 'dist/extension.js', '--external', 'vscode', '--format', 'cjs', '--target', 'node'],
      { cwd: ROOT, stdio: 'pipe' }
    );
    expect(existsSync(path.join(ROOT, 'dist', 'extension.js'))).toBe(true);
  });

  test('dist/extension.js activates cleanly in a minimal CJS vscode stub without comments, auth, or secrets', () => {
    const bundlePath = path.join(ROOT, 'dist', 'extension.js');
    const registeredCommands = new Set<string>();
    const registeredTrees = new Set<string>();

    const vscodeStub = {
      EventEmitter: class {
        readonly event = () => ({ dispose: () => {} });
        fire() {}
      },
      TreeItem: class {},
      ThemeIcon: class {},
      ThemeColor: class {},
      MarkdownString: class {},
      Position: class {
        constructor(public line: number, public character: number) {}
      },
      Range: class {},
      Selection: class {},
      TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
      OverviewRulerLane: { Right: 4 },
      TextEditorRevealType: { InCenter: 1 },
      Uri: { file: (p: string) => ({ fsPath: p }) },
      commands: {
        registerCommand(id: string) {
          registeredCommands.add(id);
          return { dispose: () => {} };
        },
      },
      window: {
        activeTextEditor: undefined,
        visibleTextEditors: [],
        createTextEditorDecorationType: () => ({ dispose: () => {} }),
        createTreeView(id: string) {
          registeredTrees.add(id);
          return { dispose: () => {} };
        },
        onDidChangeActiveTextEditor: () => ({ dispose: () => {} }),
        onDidChangeVisibleTextEditors: () => ({ dispose: () => {} }),
      },
      workspace: {
        workspaceFolders: [],
        textDocuments: [],
        asRelativePath: (p: any) => String(p),
      },
    };

    const baseRequire = createRequire(bundlePath);
    const code = readFileSync(bundlePath, 'utf8');
    const mod = { exports: {} as any };
    const customRequire = (id: string) => (id === 'vscode' ? vscodeStub : baseRequire(id));
    const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', code);
    fn(mod.exports, customRequire, mod, bundlePath, path.dirname(bundlePath));
    const ext = mod.exports;

    const context = {
      subscriptions: [] as any[],
      workspaceState: {
        get: (_k: string, def: any) => def,
        update: async () => {},
      },
    };

    expect(() => ext.activate(context)).not.toThrow();
    expect(registeredTrees.has('prReview.reviewTree')).toBe(true);
    expect(registeredCommands.has('prReview.markReviewed')).toBe(true);
    expect(registeredCommands.has('prReview.addComment')).toBe(true);
    expect(registeredCommands.has('prReview.managePendingComments')).toBe(true);
    expect(registeredCommands.has('prReview.submitReview')).toBe(true);
    expect(registeredCommands.has('prReview.selectPr')).toBe(true);
    expect(registeredCommands.has('prReview.resetPrState')).toBe(true);
    expect(registeredCommands.has('prReview.refreshTree')).toBe(true);
    expect(registeredCommands.has('prReview.openUnreviewed')).toBe(true);
    expect(registeredCommands.has('prReview.toggleFileReviewed')).toBe(true);
  });

  test('manifest is publishable: files, trust, scoped keys, types match engine, theme colours declared', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    for (const f of ['LICENSE', 'README.md', 'CHANGELOG.md', '.vscodeignore', pkg.icon]) {
      expect(existsSync(path.join(ROOT, f))).toBe(true);
    }
    expect(pkg.icon).toEndWith('.png');
    expect(pkg.license).toBe('MIT');
    expect(pkg.repository?.url).toContain('github.com/');
    expect(pkg.scripts.package).toContain('--no-dependencies');
    expect(pkg.scripts.package).not.toContain('--allow-missing-repository');

    const oldestSupportedVersion = pkg.engines.vscode.replace('^', '');
    expect(pkg.devDependencies['@types/vscode']).toBe(oldestSupportedVersion);

    expect(pkg.capabilities?.untrustedWorkspaces?.supported).toBe(false);
    expect(pkg.capabilities?.virtualWorkspaces).toBe(false);

    const contextKeySetByEveryFork = 'editorTextFocus';
    for (const k of pkg.contributes.keybindings) expect(k.when).toBe(contextKeySetByEveryFork);

    const declared = new Map<string, any>((pkg.contributes.colors ?? []).map((c: any) => [c.id, c.defaults]));
    const used = execFileSync('grep', ['-rhoE', "ThemeColor\\('prReview\\.[A-Za-z.]+'", 'src'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map((m) => m.slice("ThemeColor('".length, -1));
    expect(used.length).toBeGreaterThan(0);
    for (const id of new Set(used)) {
      expect(Object.keys(declared.get(id) ?? {})).toEqual(expect.arrayContaining(['dark', 'light', 'highContrast']));
    }
    const grepFoundNothing = 1;
    const hardCodedColours = spawnSync('grep', ['-rlE', "'#[0-9a-fA-F]{6}|rgba\\(", 'src'], { cwd: ROOT });
    expect(hardCodedColours.status).toBe(grepFoundNothing);
  });
});
