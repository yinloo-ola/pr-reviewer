const vscode = require('vscode');
const path = require('node:path');
const { writeFileSync } = require('node:fs');
// Sketch: where does a call through an interface resolve, and can "implementations" bridge it?
exports.run = async () => {
  const { ROOT, OUT, CASES } = process.env;
  const out = {};
  const show = (list) => (list || []).map((d) => `${path.basename((d.uri || d.targetUri).fsPath)}:${(d.range || d.targetRange).start.line + 1}`);
  for (const c of JSON.parse(CASES)) {
    const uri = vscode.Uri.file(path.join(ROOT, c.file));
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc);
    const at = (needle, name) => doc.positionAt(doc.getText().indexOf(needle) + needle.indexOf(name));
    for (let i = 0; i < 90; i++) {
      const s = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', uri);
      if (s && s.length) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    await new Promise((r) => setTimeout(r, 3000));
    const call = at(c.callSite, c.callee);
    const def = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', uri, call);
    const impl = await vscode.commands.executeCommand('vscode.executeImplementationProvider', uri, call);
    const items = await vscode.commands.executeCommand('vscode.prepareCallHierarchy', uri, at(c.decl, c.fn));
    const calls = items && items[0] ? await vscode.commands.executeCommand('vscode.provideOutgoingCalls', items[0]) : undefined;
    out[c.file] = {
      definition: show(def),
      implementations: show(impl),
      callHierarchy: calls ? calls.map((x) => `${x.to.name} ${path.basename(x.to.uri.fsPath)}:${x.to.selectionRange.start.line + 1}`) : 'no answer',
    };
    writeFileSync(OUT, JSON.stringify(out, null, 1));
  }
};
