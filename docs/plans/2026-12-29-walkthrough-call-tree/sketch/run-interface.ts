import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
const HERE = import.meta.dir;
const { runTests } = await import(path.resolve(HERE, '../../../../node_modules/@vscode/test-electron'));
const [work, editorDir, ...wanted] = process.argv.slice(2) as string[];
const repo = path.join(work!, 'fx'), ext = path.join(work!, 'ext'), ud = path.join(work!, 'ud'), out = path.join(work!, 'out.json');
const files: Record<string, string> = {
  'i.go': 'package main\n\ntype Sender interface{ Send() }\n\ntype impl struct{}\n\nfunc (impl) Send() {}\n\nfunc handle(s Sender) {\n\ts.Send()\n}\n',
  'i.php': '<?php\ninterface Sender {\n  public function send();\n}\nclass Impl implements Sender {\n  public function send() {}\n}\nfunction handle(Sender $s) {\n  $s->send();\n}\n',
  'go.mod': 'module fx\n\ngo 1.22\n',
  'main.go': 'package main\n\ntype A struct{}\ntype B struct{}\n\nfunc (A) Get() int { return leaf() }\nfunc (B) Get() int { return 2 }\n\nfunc middle(a A) int {\n\treturn a.Get()\n}\n\nfunc leaf() int { return 1 }\n\nfunc main() {\n\tprintln(middle(A{}))\n}\n',
  'app.php': '<?php\nclass Repo {\n  public function get() {\n    return $this->leaf();\n  }\n  private function leaf() {\n    return 1;\n  }\n}\nfunction run(Repo $r) {\n  return $r->get();\n}\n',
  'pubspec.yaml': 'name: fx\nenvironment:\n  sdk: ">=3.0.0 <4.0.0"\n',
  'lib/a.dart': 'class Repo {\n  int get() {\n    return leaf();\n  }\n  int leaf() {\n    return 1;\n  }\n}\nint run(Repo r) {\n  return r.get();\n}\n',
};
for (const [f, t] of Object.entries(files)) { mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); writeFileSync(path.join(repo, f), t); }
mkdirSync(ext, { recursive: true }); mkdirSync(path.join(ud, 'User'), { recursive: true });
writeFileSync(path.join(ud, 'User', 'settings.json'), JSON.stringify({ 'go.toolsManagement.autoUpdate': false, 'go.survey.prompt': false, 'telemetry.telemetryLevel': 'off' }));
const source = path.join(os.homedir(), editorDir!, 'extensions');
for (const name of readdirSync(source)) if (wanted.some((w) => name.startsWith(w))) symlinkSync(path.join(source, name), path.join(ext, name));
console.log('extensions:', readdirSync(ext).join(', '));
const all = [
  { id: 'igo', file: 'i.go', fn: 'handle', decl: 'func handle', callSite: 's.Send()', callee: 'Send' },
  { id: 'iphp', file: 'i.php', fn: 'handle', decl: 'function handle', callSite: '$s->send()', callee: 'send' },
  { id: 'go', file: 'main.go', fn: 'middle', decl: 'func middle', callSite: 'a.Get()', callee: 'Get' },
  { id: 'php', file: 'app.php', fn: 'run', decl: 'function run', callSite: '$r->get()', callee: 'get' },
  { id: 'dart', file: 'lib/a.dart', fn: 'run', decl: 'int run', callSite: 'r.get()', callee: 'get' },
];
const cases = all.filter((c) => (process.env.LANGS ?? 'go,php,dart').split(',').includes(c.id));
writeFileSync(path.join(work!, 'package.json'), JSON.stringify({ name: 'sketch-host', publisher: 'sketch', version: '0.0.1', engines: { vscode: '^1.82.0' } }));
await runTests({ version: '1.151.0', extensionDevelopmentPath: work!, extensionTestsPath: path.join(HERE, 'driver-interface.js'),
  launchArgs: [repo, '--disable-workspace-trust', `--extensions-dir=${ext}`, `--user-data-dir=${ud}`],
  extensionTestsEnv: { ROOT: repo, OUT: out, CASES: JSON.stringify(cases) } });
console.log(existsSync(out) ? readFileSync(out, 'utf8') : 'no output');
