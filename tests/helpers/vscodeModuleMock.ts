// One `vscode` module for unit tests that import src/vscode files directly: Bun caches those imports
// across test files, so every file must mock the same module or the first mock wins.
export class Range {
  constructor(
    public readonly startLine: number,
    public readonly startCharacter: number,
    public readonly endLine: number,
    public readonly endCharacter: number
  ) {}
}

export const vscodeModule = {
  Range,
  Uri: {
    from: (parts: { scheme: string; path: string; query?: string }) => ({ ...parts, query: parts.query ?? '' }),
  },
};
