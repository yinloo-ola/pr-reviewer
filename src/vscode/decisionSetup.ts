import * as vscode from 'vscode';
import {
  DECISION_PROVIDERS,
  hostOfBaseUrl,
  providerById,
  type DecisionProvider,
  type Endpoint,
} from '../core/decisionProviders';
import { userSetting } from './vscodeCompat';

export interface DecisionConfig extends Endpoint {
  provider: DecisionProvider;
}

const PROVIDER_SETTING = 'decision.provider';
const urlSetting = (provider: DecisionProvider) => `decision.${provider.id}.url`;
const modelSetting = (provider: DecisionProvider) => `decision.${provider.id}.model`;
const secretKeyOf = (provider: DecisionProvider) => `prReview.decisionKey.${provider.id}`;
const BAD_URL_MESSAGE =
  'PR Review: use an https:// base URL (http:// only for localhost), without a query, fragment or user name.';

/**
 * Which decision model to ask. The values are user settings only, so a repository cannot redirect the
 * key or the code; each key is kept with the host it was typed for and is never offered to another.
 */
export class DecisionSetup {
  // For hosts without settings or secret storage: kept for this session.
  private readonly fallbackSettings = new Map<string, string>();
  private readonly fallbackSecrets = new Map<string, string>();

  constructor(private readonly secrets: vscode.SecretStorage | undefined) {}

  /** The saved setup, asking for whatever is missing. */
  async ensure(): Promise<DecisionConfig | undefined> {
    const provider = providerById(this.read(PROVIDER_SETTING));
    if (!provider) return this.change();
    const url = this.read(urlSetting(provider)) || provider.officialUrl;
    const host = hostOfBaseUrl(url);
    if (!host) {
      vscode.window.showErrorMessage(BAD_URL_MESSAGE);
      return undefined;
    }
    const model = this.read(modelSetting(provider)) || provider.defaultModel;
    const key = (await this.keyFor(provider, host)) ?? (await this.askKey(provider, host));
    return key ? { provider, url, model, key } : undefined;
  }

  /** Asks for everything again; nothing is saved until every prompt is answered. */
  async change(): Promise<DecisionConfig | undefined> {
    const picked = await vscode.window.showQuickPick(
      DECISION_PROVIDERS.map((provider) => ({ label: provider.label, provider })),
      { placeHolder: 'Decision model provider' }
    );
    if (!picked) return undefined;
    const { provider } = picked;
    const url = await this.ask(`${provider.label} base URL`, this.read(urlSetting(provider)) || provider.officialUrl);
    if (!url) return undefined;
    const host = hostOfBaseUrl(url);
    if (!host) {
      vscode.window.showErrorMessage(BAD_URL_MESSAGE);
      return undefined;
    }
    const model = await this.ask(`${provider.label} model`, this.read(modelSetting(provider)) || provider.defaultModel);
    if (!model) return undefined;
    const saved = await this.keyFor(provider, host);
    const entered = await this.ask(
      saved ? `${provider.label} API key (leave empty to keep the saved one)` : `${provider.label} API key`,
      undefined,
      true
    );
    const key = entered === undefined ? undefined : entered || saved;
    if (!key) return undefined;

    await this.write(PROVIDER_SETTING, provider.id);
    await this.write(urlSetting(provider), url);
    await this.write(modelSetting(provider), model);
    await this.storeKey(provider, host, key);
    return { provider, url, model, key };
  }

  /** Prompts for a key and saves it for this host. */
  async askKey(provider: DecisionProvider, host: string): Promise<string | undefined> {
    const key = await this.ask(`${provider.label} API key for ${host}`, undefined, true);
    if (!key) return undefined;
    await this.storeKey(provider, host, key);
    return key;
  }

  private async ask(prompt: string, value?: string, password = false): Promise<string | undefined> {
    const answer = await vscode.window.showInputBox({ prompt, value, password, ignoreFocusOut: true });
    return answer?.trim();
  }

  private read(key: string): string {
    // A value that could not be saved is newer than whatever the settings still hold.
    return this.fallbackSettings.get(key) || userSetting(key);
  }

  private async write(key: string, value: string): Promise<void> {
    try {
      await vscode.workspace.getConfiguration('prReview').update(key, value, true);
      this.fallbackSettings.delete(key);
    } catch {
      this.fallbackSettings.set(key, value);
    }
  }

  private async keyFor(provider: DecisionProvider, host: string): Promise<string | undefined> {
    const name = secretKeyOf(provider);
    let raw = this.fallbackSecrets.get(name);
    try {
      raw ??= await this.secrets?.get(name);
      const stored = raw ? (JSON.parse(raw) as { host?: unknown; key?: unknown }) : undefined;
      return stored?.host === host && typeof stored.key === 'string' ? stored.key : undefined;
    } catch {
      return undefined;
    }
  }

  private async storeKey(provider: DecisionProvider, host: string, key: string): Promise<void> {
    const name = secretKeyOf(provider);
    const value = JSON.stringify({ host, key });
    try {
      if (this.secrets) {
        await this.secrets.store(name, value);
        this.fallbackSecrets.delete(name);
        return;
      }
    } catch {
      // Secret storage that throws is treated as missing.
    }
    this.fallbackSecrets.set(name, value);
    vscode.window.showInformationMessage('PR Review: this editor cannot store the API key, so it is kept for this session only.');
  }
}
