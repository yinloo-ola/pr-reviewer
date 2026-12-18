import { runTests } from '@vscode/test-electron';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '../..');
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const oldestSupportedVersion = pkg.engines.vscode.replace('^', '');
const version = process.env.VSCODE_VERSION ?? oldestSupportedVersion;

const repo = mkdtempSync(path.join(os.tmpdir(), 'pr-host-'));
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'main');
git('config', 'user.email', 'host-test@example.com');
git('config', 'user.name', 'host-test');
git('remote', 'add', 'origin', 'https://github.com/acme/widget.git');
mkdirSync(path.join(repo, 'src'));
const file = 'src/greet.ts';
writeFileSync(path.join(repo, file), 'export const a = 1;\n');
git('add', '.');
git('commit', '-qm', 'base');
const baseSha = git('rev-parse', 'HEAD');
git('checkout', '-qb', 'feat/add-greeting');
writeFileSync(path.join(repo, file), 'export const a = 2;\nexport const b = 3;\n');
git('commit', '-qam', 'change');
const diff = git('diff', 'main', '--', file);
const githubStylePatch = diff.slice(diff.indexOf('@@'));
const fixture = { repo, file, baseSha, headSha: git('rev-parse', 'HEAD'), patch: githubStylePatch };
const fixturePath = path.join(repo, '.git', 'pr-fixture.json');
writeFileSync(fixturePath, JSON.stringify(fixture));

try {
  await runTests({
    version,
    extensionDevelopmentPath: ROOT,
    extensionTestsPath: path.join(ROOT, 'dist-test', 'suite.js'),
    launchArgs: [repo, '--disable-extensions', '--disable-workspace-trust'],
    extensionTestsEnv: { PR_FIXTURE: fixturePath, GITHUB_TOKEN: 'host-test-token' },
  });
} catch (err) {
  console.error(`Real-host tests failed on VS Code ${version}:`, err);
  process.exitCode = 1;
} finally {
  rmSync(repo, { recursive: true, force: true });
}
