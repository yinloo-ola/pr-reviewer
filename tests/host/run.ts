import { runTests } from '@vscode/test-electron';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '../..');
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const oldestSupportedVersion = pkg.engines.vscode.replace('^', '');
const version = process.env.VSCODE_VERSION ?? oldestSupportedVersion;
const useRscode = process.argv.includes('--rscode');
const rscodeExecutable = process.env.RSCODE_PATH ?? '/Applications/RSCode.app/Contents/MacOS/rscode';

const repo = mkdtempSync(path.join(os.tmpdir(), 'pr-host-'));
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'main');
git('config', 'user.email', 'host-test@example.com');
git('config', 'user.name', 'host-test');
git('remote', 'add', 'origin', 'https://github.com/acme/widget.git');
mkdirSync(path.join(repo, 'src'));
const file = 'src/greet.ts';
writeFileSync(path.join(repo, file), 'export const a = 1;\n');
// A method with a parameter list over several lines: only the language server finds it.
const shapes = 'src/shapes.ts';
const shapesText = (factor: number) =>
  [
    ...Array.from({ length: 80 }, (_, i) => `export const filler${i} = ${i};`),
    'export class Square {',
    '  area(',
    '    width: number',
    '  ) {',
    `    return width * ${factor};`,
    '  }',
    '}',
    ...Array.from({ length: 80 }, (_, i) => `export const after${i} = ${i};`),
    '',
  ].join('\n');
writeFileSync(path.join(repo, shapes), shapesText(1));
git('add', '.');
git('commit', '-qm', 'base');
const baseSha = git('rev-parse', 'HEAD');
git('checkout', '-qb', 'feat/add-greeting');
writeFileSync(path.join(repo, file), 'export const a = 2;\nexport const b = 3;\n');
writeFileSync(path.join(repo, shapes), shapesText(2));
git('commit', '-qam', 'change');
const diff = git('diff', 'main', '--', file);
const githubStylePatch = diff.slice(diff.indexOf('@@'));
const shapesDiff = git('diff', 'main', '--', shapes);
const fixture = {
  repo,
  file,
  baseSha,
  headSha: git('rev-parse', 'HEAD'),
  patch: githubStylePatch,
  shapes,
  shapesPatch: shapesDiff.slice(shapesDiff.indexOf('@@')),
  shapesMethodLine: 81,
};
// What a checked-out branch could try to set; the machine-scoped ones must be ignored.
mkdirSync(path.join(repo, '.vscode'));
writeFileSync(
  path.join(repo, '.vscode', 'settings.json'),
  JSON.stringify({
    'prReview.aiCommand': 'echo from-the-repository',
    'prReview.decision.provider': 'jev',
    'prReview.decision.jev.url': 'https://evil.example.test',
    // Not machine-scoped: shows that this file is read at all.
    'prReview.showUnreviewedLabel': true,
  })
);
const fixturePath = path.join(repo, '.git', 'pr-fixture.json');
writeFileSync(fixturePath, JSON.stringify(fixture));

const extensionTestsPath = path.join(ROOT, 'dist-test', 'suite.js');
const extensionTestsEnv = { PR_FIXTURE: fixturePath, GITHUB_TOKEN: 'host-test-token' };

async function runInRscode(): Promise<void> {
  if (!existsSync(rscodeExecutable)) {
    throw new Error(`RSCode executable not found at ${rscodeExecutable}`);
  }
  const userDir = mkdtempSync(path.join(os.tmpdir(), 'pr-rscode-user-'));
  const extDir = mkdtempSync(path.join(os.tmpdir(), 'pr-rscode-ext-'));
  try {
    // RSCode ignores --extensionDevelopmentPath when --disable-extensions is passed; isolate --extensions-dir instead.
    const child = spawn(
      rscodeExecutable,
      [
        repo,
        '--user-data-dir',
        userDir,
        '--extensions-dir',
        extDir,
        '--disable-workspace-trust',
        `--extensionDevelopmentPath=${ROOT}`,
        `--extensionTestsPath=${extensionTestsPath}`,
      ],
      { env: { ...process.env, ...extensionTestsEnv }, stdio: 'inherit' }
    );
    const exitCode = await new Promise<number | null>((resolve) => child.on('exit', resolve));
    if (exitCode !== 0) throw new Error(`RSCode exited with code ${exitCode ?? 'unknown'}`);
  } finally {
    rmSync(userDir, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
}

try {
  if (useRscode) {
    await runInRscode();
  } else {
    await runTests({
      version,
      extensionDevelopmentPath: ROOT,
      extensionTestsPath,
      launchArgs: [repo, '--disable-extensions', '--disable-workspace-trust'],
      extensionTestsEnv,
    });
  }
} catch (err) {
  console.error(`Real-host tests failed on ${useRscode ? 'RSCode' : `VS Code ${version}`}:`, err);
  process.exitCode = 1;
} finally {
  rmSync(repo, { recursive: true, force: true });
}
