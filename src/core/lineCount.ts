import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

const NEWLINE_BYTE = 0x0a;

export function countFileLinesFast(fsPath: string): number {
  return countLinesIgnoringTrailingNewline(readFileSync(fsPath));
}

export async function countFileLines(fsPath: string): Promise<number> {
  return countLinesIgnoringTrailingNewline(await readFile(fsPath));
}

// The empty line after a final newline isn't counted: Select All can't select it, so counting it
// would leave fully selected files stuck at Partially Reviewed.
function countLinesIgnoringTrailingNewline(content: Uint8Array): number {
  if (content.length === 0) return 1;
  let lines = 1;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === NEWLINE_BYTE) lines++;
  }
  const endsWithNewline = content[content.length - 1] === NEWLINE_BYTE;
  return endsWithNewline ? lines - 1 : lines;
}
