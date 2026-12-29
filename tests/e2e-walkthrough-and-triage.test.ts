import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { mockGitHubWithPr42, PR_FILE, setupE2eHooks, tick } from './helpers/e2eHarness';
import { createForkVscodeMock, loadBundledExtension } from './helpers/vscodeMock';

describe('E2E: Walkthrough view, 3-tier triage, AI guide watcher, drafts, and priority stepper', () => {
  const { createTrackedTempRepo } = setupE2eHooks();

  function activateFullHost(workspacePath: string, extraOptions: Record<string, unknown> = {}) {
    const mock = createForkVscodeMock(workspacePath, {
      withComments: true,
      withDiffView: true,
      withTreeVisibility: true,
      withWalkthroughUi: true,
      ...extraOptions,
    });
    loadBundledExtension(mock.vscodeMock).activate(mock.context);
    return mock;
  }

  test('Walkthrough toggle shows 4 triage groups, bulk-marks Safe to Skip, and steps Must -> Review -> Skip', async () => {
    const { repoRoot, subWorkspace, headSha } = createTrackedTempRepo();
    const tokenPath = path.join(repoRoot, 'packages/app/src/tokenResolver.ts');
    const lockPath = path.join(repoRoot, 'bun.lock');
    writeFileSync(
      tokenPath,
      ['export function resolveToken() {', '  return process.env.GITHUB_TOKEN;', '}'].join('\n') + '\n'
    );
    writeFileSync(lockPath, 'lock-v2\n');

    const prFiles = [
      {
        filename: 'packages/app/src/tokenResolver.ts',
        status: 'modified',
        patch: '@@ -1,2 +1,3 @@\n export function resolveToken() {\n+  return process.env.GITHUB_TOKEN;\n }',
      },
      {
        filename: PR_FILE,
        status: 'modified',
        patch: '@@ -1,3 +1,5 @@\n export function greet(name: string) {\n+  const cleaned = name.trim();\n+  return `Hello, ${cleaned}!`;\n }',
      },
      {
        filename: 'bun.lock',
        status: 'modified',
        patch: '@@ -1 +1 @@\n-lock-v1\n+lock-v2',
      },
    ];

    const graphql: any[] = [];
    mockGitHubWithPr42(headSha, { prFiles, graphql });

    const { vscodeMock, state, workspaceStore } = activateFullHost(subWorkspace);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = state.treeProviders.get('prReview.reviewTree');

    // Auto mode starts in Files view when no AI guide file exists.
    expect((await tree.getChildren()).map((n: any) => String(n.label))).toEqual(['Not Reviewed (3)']);

    // Toggle to Walkthrough (Functions & Triage) view.
    await vscodeMock.commands.executeCommand('prReview.toggleViewMode');
    const groups = await tree.getChildren();
    expect(groups.map((g: any) => String(g.label))).toEqual([
      'Must Review (1)',
      'Review (1)',
      'Safe to Skip (1)',
    ]);
    expect(groups[2].contextValue).toBe('triageGroupSkip');

    // Priority stepper: mark Must Review unit -> advances to Review unit -> then notifies only Safe to Skip remains.
    const [mustUnit] = await tree.getChildren(groups[0]);
    expect(mustUnit.label).toBe('resolveToken()');
    await vscodeMock.commands.executeCommand('prReview.markUnitReviewedAndNext', mustUnit);
    expect(state.diffCalls.at(-1)?.title).toContain('index.ts');

    const reviewGroup = (await tree.getChildren())[1];
    expect(String(reviewGroup.label)).toBe('Review (1)');
    const [reviewUnit] = await tree.getChildren(reviewGroup);
    state.nextInfoButton = 'Mark Safe to Skip Reviewed';
    await vscodeMock.commands.executeCommand('prReview.markUnitReviewedAndNext', reviewUnit);

    // Accepting the safe-to-skip prompt marks bun.lock reviewed too; ticked rows stay in their groups.
    const finalGroups = await tree.getChildren();
    expect(finalGroups.map((g: any) => String(g.label))).toEqual(['Must Review (1)', 'Review (1)', 'Safe to Skip (1)']);
    const finalRows = (await Promise.all(finalGroups.map((group: any) => tree.getChildren(group)))).flat();
    expect(finalRows.map((row: any) => row.iconPath.id)).toEqual(['check', 'check', 'check']);
    expect(workspaceStore.get('prReview.state.v1')['acme/widget#42'].reviewedByFile['bun.lock']).toBeDefined();
  });

  test('AI guide JSON auto-activates Walkthrough, draws 3-tier gutters, stages AI draft into Pending, and guards Submit Review', async () => {
    const { repoRoot, subWorkspace, headSha } = createTrackedTempRepo();
    const prFiles = [
      {
        filename: PR_FILE,
        status: 'modified',
        patch: [
          '@@ -1,3 +1,5 @@',
          ' export function greet(name: string) {',
          '+  const cleaned = name.trim();',
          '+  return `Hello, ${cleaned}!`;',
          ' }',
        ].join('\n'),
      },
    ];
    const posted: any[] = [];
    mockGitHubWithPr42(headSha, { prFiles, posted });

    // Write AI guide inside .git/pr-reviewer/pr-42-guide.json
    const guideDir = path.join(repoRoot, '.git', 'pr-reviewer');
    mkdirSync(guideDir, { recursive: true });
    const guidePath = path.join(guideDir, 'pr-42-guide.json');
    writeFileSync(
      guidePath,
      JSON.stringify({
        schemaVersion: 1,
        headSha,
        shape: 'flow',
        summary: 'Trims user input before greeting',
        units: [
          {
            id: 'u-greet',
            filePath: PR_FILE,
            symbol: 'greet()',
            startLine: 1,
            endLine: 4,
            tier: 'must',
            confidence: 0.94,
            isMain: true,
            reason: 'Entry point handling untrusted user input',
            detail: 'Verify empty string handling after trim()',
            ranges: [
              { startLine: 2, endLine: 2, tier: 'skip', confidence: 0.96, reason: 'Simple trim' },
              { startLine: 3, endLine: 3, tier: 'must', confidence: 0.94, reason: 'Output formatting' },
            ],
          },
        ],
        draftComments: [
          {
            id: 'draft-1',
            filePath: PR_FILE,
            line: 3,
            severity: 'risk',
            body: 'Handle empty string when `cleaned` is blank.',
          },
        ],
      })
    );

    const { vscodeMock, state, workspaceStore } = activateFullHost(subWorkspace);
    await vscodeMock.commands.executeCommand('prReview.selectPr');
    const tree = state.treeProviders.get('prReview.reviewTree');

    // Auto mode detects the AI guide and renders Walkthrough immediately.
    const groups = await tree.getChildren();
    expect(groups.map((g: any) => String(g.label))).toEqual(['Must Review (1)']);
    const [unitNode] = await tree.getChildren(groups[0]);
    expect(unitNode.label).toBe('greet()');
    expect(unitNode.description).toContain('✦ 1');

    // Show the file editor (like VS Code diff right pane) then open the walkthrough unit -> draws Must Review (red) on L3 and Safe to Skip (grey) on L2.
    const fileFull = path.join(repoRoot, PR_FILE);
    const doc = await vscodeMock.workspace.openTextDocument(fileFull);
    const editor = await vscodeMock.window.showTextDocument(doc);
    await vscodeMock.commands.executeCommand('prReview.openWalkthroughUnit', unitNode.unit.id);
    await tick(10);

    const mustType = state.createdDecorationTypes.find((t: any) => t.options?.overviewRulerColor?.id === 'prReview.mustReviewForeground');
    const skipType = state.createdDecorationTypes.find((t: any) => t.options?.overviewRulerColor?.id === 'prReview.safeToSkipForeground');
    expect(state.decorationsByEditor.get(editor)?.get(mustType)?.length).toBe(1);
    expect(state.decorationsByEditor.get(editor)?.get(skipType)?.length).toBe(1);

    // CodeLens & Hover
    const lenses = state.codeLensProviders[0].provideCodeLenses(doc);
    expect(lenses).toHaveLength(3);
    expect(lenses[0].command.command).toBe('prReview.markUnitReviewedAndNext');
    const hover = state.hoverProviders[0].provideHover(doc, new vscodeMock.Position(2, 0));
    expect(hover?.contents?.value).toContain('Must Review');
    expect(state.statusBarItems[0].visible).toBe(true);
    expect(state.statusBarItems[0].text).toContain('greet()');

    // AI draft thread is rendered natively; accepting moves it to PendingComment (not posted to GitHub).
    const aiThread = state.createdThreads.find((t: any) => !t.disposed && t.comments[0]?.contextValue === 'aiDraftComment');
    expect(aiThread).toBeDefined();
    await vscodeMock.commands.executeCommand('prReview.acceptAiDraft', aiThread.comments[0]);
    const savedState = workspaceStore.get('prReview.state.v1')['acme/widget#42'];
    expect(savedState.pendingComments).toHaveLength(1);
    expect(savedState.pendingComments[0].body).toContain('cleaned');
    expect(savedState.dismissedAiDrafts).toEqual(['draft-1']);

    // Submit Review warns because Must Review unit is still unreviewed; Cancel aborts submission.
    state.nextWarningButton = 'Cancel';
    await vscodeMock.commands.executeCommand('prReview.submitReview');
    expect(state.warningMessages.some((m) => m.includes('Must Review'))).toBe(true);
    expect(posted).toHaveLength(0);

    // Triggering AI walkthrough without aiCommand copies the Antigravity prompt to clipboard.
    await vscodeMock.commands.executeCommand('prReview.triggerAiWalkthrough');
    expect(state.clipboardWrites).toHaveLength(1);
    expect(state.clipboardWrites[0]).toContain('pr-42-guide.json');

    // Idle footprint: hiding TreeView & closing editors disposes watcher and hides StatusBarItem.
    state.visibleTextEditors = [];
    state.activeTextEditor = undefined;
    state.createdTreeViews.get('prReview.reviewTree').setVisible(false);
    expect(state.statusBarItems[0].visible).toBe(false);
    expect(state.fileWatchers.every((w) => w.disposed)).toBe(true);
  });
});
