import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

type Files = Record<string, string>;

/** Rewrites the temp repo's base and PR branches and returns what GitHub would report for that PR. */
export function commitPr(repoRoot: string, base: Files, head: Files) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  const write = (files: Files) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
      writeFileSync(path.join(repoRoot, file), text);
    }
  };
  git('checkout', '-q', 'main');
  write(base);
  git('add', '.');
  git('commit', '-qm', 'base', '--allow-empty');
  git('checkout', '-q', '-B', 'feat/add-greeting');
  write(head);
  git('add', '.');
  git('commit', '-qm', 'head');
  const patchOf = (file: string) => {
    const diff = git('diff', 'main', '--', file);
    return diff.slice(diff.indexOf('@@'));
  };
  return {
    headSha: git('rev-parse', 'HEAD'),
    // Files written identically on both branches are not part of the PR.
    prFiles: Object.keys(head)
      .filter((file) => head[file] !== base[file])
      .map((filename) => ({
        filename,
        status: filename in base ? 'modified' : 'added',
        patch: patchOf(filename),
      })),
  };
}
