const vscode = require('vscode');
const path = require('node:path');
const { writeFileSync } = require('node:fs');
// Sketch: which language servers answer symbols / call hierarchy / definition, and how fast.
exports.run = async () => {
  const { ROOT, OUT, CASES } = process.env;
  const out = {};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const timed = async (fn) => { const t = Date.now(); try { return { v: await fn(), ms: Date.now() - t }; } catch (e) { return { err: String(e), ms: Date.now() - t }; } };
  const flat = (syms) => (syms || []).flatMap((s) => [`${s.name}@${(s.range || s.location.range).start.line + 1}-${(s.range || s.location.range).end.line + 1}`, ...flat(s.children)]);
  for (const c of JSON.parse(CASES)) {
    const uri = vscode.Uri.file(path.join(ROOT, c.file));
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc);
    const at = (needle) => doc.positionAt(doc.getText().indexOf(needle) + needle.indexOf(c.fn));
    const r = (out[c.file] = {});
    const start = Date.now();
    let symbols;
    for (let i = 0; i < 90; i++) {
      symbols = await timed(() => vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', uri));
      if (symbols.v && symbols.v.length) break;
      await sleep(1000);
    }
    r.symbolsReadyAfterMs = Date.now() - start;
    r.symbols = symbols.v ? flat(symbols.v) : symbols.err;
    await sleep(3000);
    const items = await timed(() => vscode.commands.executeCommand('vscode.prepareCallHierarchy', uri, at(c.decl)));
    r.prepare = items.v ? `${items.v.length} item(s) in ${items.ms}ms` : items.err || 'no provider';
    if (items.v && items.v[0]) {
      const calls = await timed(() => vscode.commands.executeCommand('vscode.provideOutgoingCalls', items.v[0]));
      r.outgoing = calls.v ? { ms: calls.ms, to: calls.v.map((x) => `${x.to.name} (${path.basename(x.to.uri.fsPath)}:${x.to.selectionRange.start.line + 1})`) } : calls.err || 'none';
    }
    const def = await timed(() => vscode.commands.executeCommand('vscode.executeDefinitionProvider', uri, doc.positionAt(doc.getText().indexOf(c.callSite) + c.callSite.indexOf(c.callee))));
    r.definition = def.v ? { ms: def.ms, at: def.v.map((d) => { const u = d.uri || d.targetUri; const rg = d.range || d.targetRange; return `${path.basename(u.fsPath)}:${rg.start.line + 1}`; }) } : def.err || 'none';
    writeFileSync(OUT, JSON.stringify(out, null, 1));
  }
};
