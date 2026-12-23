import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { createForkVscodeMock, loadBundledExtension } from './helpers/vscodeMock';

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
      'prReview.markFileReviewed',
      'prReview.markFileUnreviewed',
    ];

    const declaredCommands = (pkg.contributes?.commands ?? []).map((c: any) => c.command);
    for (const cmd of expectedCommands) expect(declaredCommands).toContain(cmd);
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

    const itemContext = pkg.contributes?.menus?.['view/item/context'] ?? [];
    const seen = new Set<string>();
    for (const entry of itemContext) {
      const key = `${entry.command}|${entry.group}|${entry.when}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
    const partialEntries = itemContext.filter((m: any) => m.when?.includes('reviewFilePartial'));
    expect(partialEntries.map((m: any) => ({ command: m.command, group: m.group }))).toEqual([
      { command: 'prReview.markFileReviewed', group: 'inline' },
      { command: 'prReview.markFileReviewed', group: '1_review' },
      { command: 'prReview.markFileUnreviewed', group: '1_review' },
    ]);
    expect(
      itemContext
        .filter((m: any) => m.command === 'prReview.toggleFileReviewed')
        .map((m: any) => ({ group: m.group, gated: m.when?.includes('!prReview.inlineInContextMenu') }))
    ).toEqual([
      { group: 'inline', gated: false },
      { group: '1_review', gated: true },
    ]);
    expect(
      partialEntries.find((m: any) => m.command === 'prReview.markFileReviewed' && m.group === '1_review')?.when
    ).toContain('!prReview.inlineInContextMenu');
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
    const { vscodeMock, context, state } = createForkVscodeMock();
    const ext = loadBundledExtension(vscodeMock);

    expect(() => ext.activate(context)).not.toThrow();
    expect(state.contexts.get('prReview.inlineInContextMenu')).toBe(false);
    expect(state.createdTreeViews.has('prReview.reviewTree')).toBe(true);
    for (const cmd of [
      'prReview.markReviewed',
      'prReview.addComment',
      'prReview.managePendingComments',
      'prReview.submitReview',
      'prReview.selectPr',
      'prReview.resetPrState',
      'prReview.refreshTree',
      'prReview.openUnreviewed',
      'prReview.toggleFileReviewed',
      'prReview.markFileReviewed',
      'prReview.markFileUnreviewed',
    ]) {
      expect(state.commands.has(cmd)).toBe(true);
    }
  });

  test('sets prReview.inlineInContextMenu context key only on RSCode', () => {
    const rscode = createForkVscodeMock(undefined, { appName: 'RSCode' });
    loadBundledExtension(rscode.vscodeMock).activate(rscode.context);
    expect(rscode.state.contexts.get('prReview.inlineInContextMenu')).toBe(true);

    const vscodeHost = createForkVscodeMock(undefined, { appName: 'Visual Studio Code' });
    loadBundledExtension(vscodeHost.vscodeMock).activate(vscodeHost.context);
    expect(vscodeHost.state.contexts.get('prReview.inlineInContextMenu')).toBe(false);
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
