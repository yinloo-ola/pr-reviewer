import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type * as vscode from 'vscode';

const execFileAsync = promisify(execFile);
const SECRET_KEY = 'prReview.githubToken';

export interface SecretStorageLike {
  get(key: string): Thenable<string | undefined> | Promise<string | undefined>;
  store(key: string, value: string): Thenable<void> | Promise<void>;
  delete(key: string): Thenable<void> | Promise<void>;
}

export interface TokenResolverDeps {
  getEnvToken: () => string | undefined;
  getGhToken: () => Promise<string | undefined>;
  secrets?: SecretStorageLike;
  promptForToken: (prompt: string) => Promise<string | undefined>;
  notify: (message: string) => void;
}

type TokenSource = 'override' | 'env' | 'secrets' | 'gh' | 'memory';

/**
 * Resolves GitHub PATs across `GITHUB_TOKEN`, `context.secrets`, `gh auth token`, and interactive prompt.
 * Never persists tokens into plaintext `workspaceState`, preserves stored secrets when env/CLI fail,
 * and deduplicates concurrent `401` re-authentication prompts.
 */
export class TokenResolver {
  private memoryPat: string | undefined;
  private sessionOverride: string | undefined;
  private cachedGhToken: string | null | undefined;
  private ignoreEnv = false;
  private ignoreGh = false;
  private lastSource: TokenSource | undefined;
  private pendingReauth: Promise<string | undefined> | undefined;

  constructor(private readonly deps: TokenResolverDeps) {}

  private async resolveGhToken(): Promise<string | undefined> {
    if (this.ignoreGh) return undefined;
    if (this.cachedGhToken !== undefined) return this.cachedGhToken ?? undefined;
    const token = (await this.deps.getGhToken())?.trim() || null;
    this.cachedGhToken = token;
    return token ?? undefined;
  }

  async hasNonInteractiveToken(): Promise<boolean> {
    if (this.sessionOverride) return true;
    if (!this.ignoreEnv && this.deps.getEnvToken()?.trim()) return true;
    if (this.deps.secrets) {
      try {
        if ((await this.deps.secrets.get(SECRET_KEY))?.trim()) return true;
      } catch {
        // Ignore unavailable secrets.
      }
    }
    if (await this.resolveGhToken()) return true;
    return Boolean(this.memoryPat);
  }

  async getToken(): Promise<string | undefined> {
    if (this.sessionOverride) {
      this.lastSource = 'override';
      return this.sessionOverride;
    }

    if (!this.ignoreEnv) {
      const envToken = this.deps.getEnvToken()?.trim();
      if (envToken) {
        this.lastSource = 'env';
        return envToken;
      }
    }

    if (this.deps.secrets) {
      try {
        const stored = (await this.deps.secrets.get(SECRET_KEY))?.trim();
        if (stored) {
          this.lastSource = 'secrets';
          return stored;
        }
      } catch {
        // Stripped-down fork threw on secrets.get; fall through safely.
      }
    }

    const ghToken = await this.resolveGhToken();
    if (ghToken) {
      this.lastSource = 'gh';
      return ghToken;
    }

    if (this.memoryPat) {
      this.lastSource = 'memory';
      return this.memoryPat;
    }

    const entered = (await this.deps.promptForToken('Enter GitHub Personal Access Token (repo scope)'))?.trim();
    if (!entered) return undefined;

    await this.persistToken(entered);
    return entered;
  }

  /** Clears stale secret/memory credentials after a `401` and deduplicates concurrent re-auth prompts. */
  handleUnauthorized(): Promise<string | undefined> {
    if (this.pendingReauth) return this.pendingReauth;

    this.pendingReauth = this.performReauth().finally(() => {
      this.pendingReauth = undefined;
    });
    return this.pendingReauth;
  }

  private async performReauth(): Promise<string | undefined> {
    const failedSource = this.lastSource;
    if (failedSource === 'env') this.ignoreEnv = true;
    if (failedSource === 'gh') {
      this.ignoreGh = true;
      this.cachedGhToken = undefined;
    }

    this.sessionOverride = undefined;
    this.memoryPat = undefined;

    if (
      this.deps.secrets &&
      (failedSource === 'secrets' || failedSource === 'override' || failedSource === 'memory')
    ) {
      try {
        await this.deps.secrets.delete(SECRET_KEY);
      } catch {
        // Ignore if fork's secrets implementation fails on delete.
      }
    }

    this.deps.notify('GitHub rejected the token (401 Unauthorized). Please enter a valid Personal Access Token.');
    const entered = (await this.deps.promptForToken('Re-enter GitHub Personal Access Token (401 Unauthorized)'))?.trim();
    if (!entered) return undefined;

    this.sessionOverride = entered;
    await this.persistToken(entered);
    this.lastSource = 'override';
    return entered;
  }

  private async persistToken(token: string): Promise<void> {
    if (this.deps.secrets) {
      try {
        await this.deps.secrets.store(SECRET_KEY, token);
        this.lastSource = 'secrets';
        return;
      } catch {
        // Fall through to memory-only storage.
      }
    }
    this.memoryPat = token;
    this.lastSource = 'memory';
    this.deps.notify(
      'SecretStorage is unavailable in this editor; keeping your GitHub token in memory for this session only.'
    );
  }
}

async function readGhCliToken(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], { timeout: 2500 });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export function createVscodeTokenResolver(
  vscodeApi: typeof vscode,
  context: vscode.ExtensionContext
): TokenResolver {
  return new TokenResolver({
    getEnvToken: () => process.env.GITHUB_TOKEN,
    getGhToken: readGhCliToken,
    secrets: (context as Partial<vscode.ExtensionContext>).secrets,
    promptForToken: async (prompt) => vscodeApi.window.showInputBox({ prompt, password: true }),
    notify: (msg) => {
      void vscodeApi.window.showInformationMessage(msg);
    },
  });
}
