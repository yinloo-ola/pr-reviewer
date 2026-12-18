import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type * as vscode from 'vscode';

const execFileAsync = promisify(execFile);
const SECRET_KEY = 'prReview.githubToken';
const GH_CLI_TIMEOUT_MS = 2500;

interface SecretStorageLike {
  get(key: string): Thenable<string | undefined> | Promise<string | undefined>;
  store(key: string, value: string): Thenable<void> | Promise<void>;
  delete(key: string): Thenable<void> | Promise<void>;
}

interface TokenResolverDeps {
  getEnvToken: () => string | undefined;
  getGhToken: () => Promise<string | undefined>;
  secrets?: SecretStorageLike;
  promptForToken: (prompt: string) => Promise<string | undefined>;
  notify: (message: string) => void;
}

type TokenSource = 'override' | 'env' | 'secrets' | 'gh' | 'memory';

interface FoundToken {
  source: TokenSource;
  token: string;
}

function trimmedOrUndefined(token: string | undefined): string | undefined {
  return token?.trim() || undefined;
}

function mayBeInSecretStorage(source: TokenSource | undefined): boolean {
  return source === 'secrets' || source === 'override' || source === 'memory';
}

// Never writes a token to plaintext workspaceState; concurrent 401s share one re-auth prompt.
export class TokenResolver {
  private memoryOnlyToken: string | undefined;
  private sessionOverride: string | undefined;
  private sharedGhTokenLookup: Promise<string | undefined> | undefined;
  private ignoreEnv = false;
  private ignoreGh = false;
  private lastSource: TokenSource | undefined;
  private pendingReauth: Promise<string | undefined> | undefined;

  constructor(private readonly deps: TokenResolverDeps) {}

  async hasNonInteractiveToken(): Promise<boolean> {
    return (await this.findNonInteractiveToken()) !== undefined;
  }

  async getToken(): Promise<string | undefined> {
    const found = await this.findNonInteractiveToken();
    if (found) {
      this.lastSource = found.source;
      return found.token;
    }
    const entered = await this.promptTrimmed('Enter GitHub Personal Access Token (repo scope)');
    if (!entered) return undefined;
    await this.persistToken(entered);
    return entered;
  }

  handleUnauthorized(): Promise<string | undefined> {
    if (this.pendingReauth) return this.pendingReauth;
    this.pendingReauth = this.performReauth().finally(() => {
      this.pendingReauth = undefined;
    });
    return this.pendingReauth;
  }

  private async findNonInteractiveToken(): Promise<FoundToken | undefined> {
    if (this.sessionOverride) return { source: 'override', token: this.sessionOverride };
    const envToken = this.envToken();
    if (envToken) return { source: 'env', token: envToken };
    const storedToken = trimmedOrUndefined(await this.safeSecret(() => this.deps.secrets?.get(SECRET_KEY)));
    if (storedToken) return { source: 'secrets', token: storedToken };
    const ghToken = await this.resolveGhToken();
    if (ghToken) return { source: 'gh', token: ghToken };
    if (this.memoryOnlyToken) return { source: 'memory', token: this.memoryOnlyToken };
    return undefined;
  }

  private envToken(): string | undefined {
    return this.ignoreEnv ? undefined : trimmedOrUndefined(this.deps.getEnvToken());
  }

  private resolveGhToken(): Promise<string | undefined> {
    if (this.ignoreGh) return Promise.resolve(undefined);
    // Stored before the await so concurrent callers share one `gh` run.
    this.sharedGhTokenLookup ??= this.deps.getGhToken().then(trimmedOrUndefined, () => undefined);
    return this.sharedGhTokenLookup;
  }

  private async promptTrimmed(prompt: string): Promise<string | undefined> {
    return (await this.deps.promptForToken(prompt))?.trim();
  }

  private async performReauth(): Promise<string | undefined> {
    await this.forgetRejectedToken(this.lastSource);
    this.deps.notify('GitHub rejected the token (401 Unauthorized). Please enter a valid Personal Access Token.');
    const entered = await this.promptTrimmed('Re-enter GitHub Personal Access Token (401 Unauthorized)');
    if (!entered) return undefined;

    this.sessionOverride = entered;
    await this.persistToken(entered);
    this.lastSource = 'override';
    return entered;
  }

  private async forgetRejectedToken(rejectedSource: TokenSource | undefined): Promise<void> {
    if (rejectedSource === 'env') this.ignoreEnv = true;
    if (rejectedSource === 'gh') {
      this.ignoreGh = true;
      this.sharedGhTokenLookup = undefined;
    }
    this.sessionOverride = undefined;
    this.memoryOnlyToken = undefined;
    if (mayBeInSecretStorage(rejectedSource)) await this.safeSecret(() => this.deps.secrets?.delete(SECRET_KEY));
  }

  private async persistToken(token: string): Promise<void> {
    const stored =
      this.deps.secrets &&
      (await this.safeSecret(async () => {
        await this.deps.secrets!.store(SECRET_KEY, token);
        return true;
      }));
    if (stored) {
      this.lastSource = 'secrets';
      return;
    }
    this.memoryOnlyToken = token;
    this.lastSource = 'memory';
    this.deps.notify(
      'SecretStorage is unavailable in this editor; keeping your GitHub token in memory for this session only.'
    );
  }

  // A stripped-down fork's secret storage may throw; callers then fall back to keeping the token in memory.
  private async safeSecret<T>(op: () => Thenable<T> | Promise<T> | undefined): Promise<T | undefined> {
    if (!this.deps.secrets) return undefined;
    try {
      return await op();
    } catch {
      return undefined;
    }
  }
}

async function readGhCliToken(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], { timeout: GH_CLI_TIMEOUT_MS });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

function secretStorageIfSupported(context: vscode.ExtensionContext): SecretStorageLike | undefined {
  return (context as Partial<vscode.ExtensionContext>).secrets;
}

export function createVscodeTokenResolver(
  vscodeApi: typeof vscode,
  context: vscode.ExtensionContext
): TokenResolver {
  return new TokenResolver({
    getEnvToken: () => process.env.GITHUB_TOKEN,
    getGhToken: readGhCliToken,
    secrets: secretStorageIfSupported(context),
    promptForToken: async (prompt) => vscodeApi.window.showInputBox({ prompt, password: true }),
    notify: (message) => {
      void vscodeApi.window.showInformationMessage(message);
    },
  });
}
