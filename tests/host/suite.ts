import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

type Fixture = { repo: string; file: string; baseSha: string; headSha: string; patch: string };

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
  const prFiles = [{ filename: fixture.file, status: 'modified', patch: fixture.patch }];
  const compare = { status: 'ahead', merge_base_commit: { sha: fixture.baseSha }, files: [] };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/graphql')) {
      graphql.push(JSON.parse(String(init?.body)));
      return json({ data: {} });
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
  await vscode.commands.executeCommand('prReview.openUnreviewed', fixture.file, 'unreviewed', undefined, 'diff');
  await waitFor(
    () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff,
    'a diff tab for the PR file'
  );
}

export async function run(): Promise<void> {
  const fixture: Fixture = JSON.parse(readFileSync(process.env.PR_FIXTURE!, 'utf8'));
  assert.equal(typeof globalThis.fetch, 'function', `the extension host (Node ${process.version}) has no global fetch`);
  const graphql = stubGitHubFetch(fixture);
  await activateWithAllCommandsRegistered();
  const editor = await reviewingEveryLineTicksViewed(fixture, graphql);
  await sidebarTickButtonUnticksViewed(fixture, graphql);
  await linesTypedAboveStillMarkThePrLines(editor, graphql);
  await clickingTheSidebarFileOpensTheDiff(fixture);
}
