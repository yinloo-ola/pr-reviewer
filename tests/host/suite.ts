import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

type Fixture = {
  repo: string;
  file: string;
  baseSha: string;
  headSha: string;
  patch: string;
  shapes: string;
  shapesPatch: string;
  shapesMethodLine: number;
};

async function waitFor(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(check(), `timed out waiting for: ${what}`);
}

function stubGitHubFetch(fixture: Fixture): any[] {
  const graphql: any[] = [];
  const pr = {
    number: 42,
    node_id: 'PR_host',
    title: 'Host test',
    head: { ref: 'feat/add-greeting', sha: fixture.headSha, repo: { owner: { login: 'acme' } } },
    base: { ref: 'main', sha: fixture.baseSha },
  };
  const prFiles = [
    { filename: fixture.file, status: 'modified', patch: fixture.patch },
    { filename: 'removed.ts', status: 'removed' },
    { filename: fixture.shapes, status: 'modified', patch: fixture.shapesPatch },
  ];
  const compare = { status: 'ahead', merge_base_commit: { sha: fixture.baseSha }, files: [] };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/graphql')) {
      const payload = JSON.parse(String(init?.body));
      if (typeof payload.query === 'string' && /markFileAsViewed|unmarkFileAsViewed/.test(payload.query)) {
        graphql.push(payload);
        return json({ data: {} });
      }
      return json({
        data: {
          viewer: { login: 'me' },
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: 'thread-active-host',
                    isResolved: false,
                    isOutdated: false,
                    path: fixture.file,
                    line: 2,
                    originalLine: 2,
                    diffSide: 'RIGHT',
                    subjectType: 'LINE',
                    comments: {
                      nodes: [
                        {
                          id: 'rc-host-1',
                          body: '<!-- bot-inline -->\nInline note from alice',
                          url: 'https://github.com/acme/widget/pull/42#discussion_r1',
                          createdAt: '2026-12-22T08:05:00Z',
                          author: { login: 'alice' },
                        },
                      ],
                    },
                  },
                  {
                    id: 'thread-outdated-host',
                    isResolved: false,
                    isOutdated: true,
                    path: fixture.file,
                    line: null,
                    originalLine: 1,
                    diffSide: 'RIGHT',
                    subjectType: 'LINE',
                    comments: {
                      nodes: [
                        {
                          id: 'rc-host-2',
                          body: 'Old line feedback',
                          url: 'https://github.com/acme/widget/pull/42#discussion_r2',
                          createdAt: '2026-12-22T07:00:00Z',
                          author: { login: 'bob' },
                        },
                      ],
                    },
                  },
                  {
                    id: 'thread-left-host',
                    isResolved: false,
                    isOutdated: false,
                    path: fixture.file,
                    line: 1,
                    originalLine: 1,
                    diffSide: 'LEFT',
                    subjectType: 'LINE',
                    comments: {
                      nodes: [
                        {
                          id: 'rc-host-3',
                          body: 'Why change line 1?',
                          url: 'https://github.com/acme/widget/pull/42#discussion_r3',
                          createdAt: '2026-12-22T07:30:00Z',
                          author: { login: 'carol' },
                        },
                      ],
                    },
                  },
                ],
              },
              comments: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: 'ic-host-1',
                    body: '<!-- bot-meta -->\nLooks good from CI!\nSecond line\nThird line',
                    url: 'https://github.com/acme/widget/pull/42#issuecomment-1',
                    createdAt: '2026-12-22T08:00:00Z',
                    author: { login: 'copilot-pull-request-reviewer' },
                  },
                ],
              },
              reviews: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: 'rev-host-1',
                    state: 'APPROVED',
                    body: 'Ship it!',
                    url: 'https://github.com/acme/widget/pull/42#pullrequestreview-1',
                    submittedAt: '2026-12-22T09:00:00Z',
                    author: { login: 'carol' },
                  },
                ],
              },
            },
          },
        },
      });
    }
    if (url.includes('/pulls?')) return json([pr]);
    if (url.endsWith('/pulls/42')) return json(pr);
    if (url.includes('/pulls/42/files')) return json(prFiles);
    if (url.includes('/compare/')) return json(compare);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return graphql;
}

async function activateWithAllCommandsRegistered(): Promise<void> {
  const ext = vscode.extensions.getExtension('pr-reviewer.fork-pr-reviewer')!;
  assert.ok(!ext.isActive, 'the extension activated before the fetch stub was installed');
  await ext.activate();
  const registered = await vscode.commands.getCommands(true);
  for (const { command } of ext.packageJSON.contributes.commands) {
    assert.ok(registered.includes(command), `${command} is not registered`);
  }
}

async function reviewingEveryLineTicksViewed(fixture: Fixture, graphql: any[]): Promise<vscode.TextEditor> {
  const editor = await vscode.window.showTextDocument(vscode.Uri.file(path.join(fixture.repo, fixture.file)));
  editor.selection = new vscode.Selection(0, 0, editor.document.lineCount - 1, 0);
  await vscode.commands.executeCommand('prReview.markReviewed');
  await waitFor(() => graphql.length === 1, '"Viewed" ticked after reviewing the whole file');
  assert.match(graphql[0].query, /\bmarkFileAsViewed/);
  assert.equal(graphql[0].variables.p0, fixture.file);
  return editor;
}

async function sidebarTickButtonUnticksViewed(fixture: Fixture, graphql: any[]): Promise<void> {
  await vscode.commands.executeCommand('prReview.toggleFileReviewed', fixture.file);
  await waitFor(() => graphql.length === 2, '"Viewed" unticked after toggling the file');
  assert.match(graphql[1].query, /unmarkFileAsViewed/);
}

async function linesTypedAboveStillMarkThePrLines(editor: vscode.TextEditor, graphql: any[]): Promise<void> {
  await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), '// one\n// two\n'));
  const prLines1To2NowOnEditorLines3To4 = new vscode.Selection(2, 0, 4, 0);
  editor.selection = prLines1To2NowOnEditorLines3To4;
  await vscode.commands.executeCommand('prReview.markReviewed');
  await waitFor(() => graphql.length === 3, '"Viewed" ticked after reviewing the moved lines');
  assert.match(graphql[2].query, /\bmarkFileAsViewed/);
}

async function clickingTheSidebarFileOpensTheDiff(fixture: Fixture): Promise<void> {
  await vscode.commands.executeCommand('prReview.openUnreviewed', fixture.file);
  await waitFor(
    () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff,
    'a diff tab for the PR file'
  );
}

async function clickingAGeneralCommentOpensInsideTheIde(): Promise<void> {
  await vscode.commands.executeCommand('prReview.openPrComment', {
    kind: 'general',
    commentId: 'rev-host-1',
    url: 'https://github.com/acme/widget/pull/42#pullrequestreview-1',
  });
  await waitFor(
    () => vscode.window.activeTextEditor?.document.uri.scheme === 'pr-review-comments',
    'general comments document opened inside the IDE'
  );
  const editor = vscode.window.activeTextEditor!;
  const text = editor.document.getText();
  assert.match(text, /Looks good from CI!/);
  assert.match(text, /Third line/);
  assert.match(text, /Ship it!/);
  assert.doesNotMatch(text, /bot-meta/);

  const jumpedLine = editor.document.lineAt(editor.selection.start.line).text;
  assert.match(
    jumpedLine,
    /^### carol · APPROVED/,
    `expected jump to carol APPROVED heading after multiline comment, got: "${jumpedLine}"`
  );
}

async function clickingThreadCommentsWorksInHost(fixture: Fixture): Promise<void> {
  await vscode.commands.executeCommand('prReview.openPrComment', {
    kind: 'thread',
    filePath: fixture.file,
    line: 2,
    url: 'https://github.com/acme/widget/pull/42#discussion_r1',
  });
  await waitFor(
    () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff,
    'active inline thread opened the PR diff tab'
  );

  await vscode.commands.executeCommand('prReview.openPrComment', {
    kind: 'thread',
    filePath: fixture.file,
    line: 1,
    isOutdated: true,
    url: 'https://github.com/acme/widget/pull/42#discussion_r2',
  });
  await waitFor(
    () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff,
    'outdated thread opened the PR diff tab'
  );

  // Unsafe URL on a removed file must not throw or open a browser prompt.
  await vscode.commands.executeCommand('prReview.openPrComment', {
    kind: 'thread',
    filePath: 'removed.ts',
    line: 1,
    url: 'javascript:alert(1)',
  });
}

async function clickingABaseSideCommentRevealsTheBaseLine(fixture: Fixture): Promise<void> {
  // From a closed diff, so the base editor has to show up as part of the click.
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.commands.executeCommand('prReview.openPrComment', {
    kind: 'thread',
    filePath: fixture.file,
    line: 2,
    side: 'base',
  });
  const baseEditor = vscode.window.visibleTextEditors.find((e) => e.document.uri.scheme === 'pr-review-base');
  assert.ok(baseEditor, 'the base side of the diff is not a visible editor right after the click');
  assert.equal(baseEditor.selection.active.line, 1);
}

async function clickingAWalkthroughRowOpensTheServerFoundMethodAtTheTop(fixture: Fixture): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  // The row is clicked in a visible sidebar; a hidden one with no editors suspends the extension.
  await vscode.commands.executeCommand('prReview.reviewTree.focus');
  await vscode.commands.executeCommand('prReview.toggleViewMode');
  const shownAtTop = () =>
    vscode.window.visibleTextEditors.some(
      (editor) =>
        editor.document.uri.scheme === 'file' &&
        editor.document.uri.fsPath.endsWith('shapes.ts') &&
        editor.visibleRanges[0]?.start.line === fixture.shapesMethodLine
    );
  for (let i = 0; i < 60 && !shownAtTop(); i++) {
    await vscode.commands.executeCommand('prReview.openWalkthroughUnit', `sym:${fixture.shapes}:area()`);
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok(shownAtTop(), 'the method the language server found is not at the top of the PR-side editor');
}

// The mock returns workspace values whatever their scope, so only a real editor can show this.
function theRepositorySettingsChooseNoCommandOrServer(): void {
  const config = vscode.workspace.getConfiguration('prReview');
  assert.equal(config.get('showUnreviewedLabel'), true, 'the workspace settings file was not read');
  for (const key of ['aiCommand', 'decision.provider', 'decision.jev.url']) {
    assert.equal(config.get(key), '', `${key} took the repository's value`);
    assert.equal(config.inspect(key)?.globalValue, undefined);
  }
}

export async function run(): Promise<void> {
  const fixture: Fixture = JSON.parse(readFileSync(process.env.PR_FIXTURE!, 'utf8'));
  assert.equal(typeof globalThis.fetch, 'function', `the extension host (Node ${process.version}) has no global fetch`);
  const graphql = stubGitHubFetch(fixture);
  await activateWithAllCommandsRegistered();
  theRepositorySettingsChooseNoCommandOrServer();
  const editor = await reviewingEveryLineTicksViewed(fixture, graphql);
  await sidebarTickButtonUnticksViewed(fixture, graphql);
  await linesTypedAboveStillMarkThePrLines(editor, graphql);
  await clickingTheSidebarFileOpensTheDiff(fixture);
  await clickingAGeneralCommentOpensInsideTheIde();
  await clickingThreadCommentsWorksInHost(fixture);
  await clickingABaseSideCommentRevealsTheBaseLine(fixture);
  await clickingAWalkthroughRowOpensTheServerFoundMethodAtTheTop(fixture);
}
