export type ProviderId = 'openai' | 'gemini' | 'jev';

export interface DecisionProvider {
  id: ProviderId;
  label: string;
  officialUrl: string;
  defaultModel: string;
}

export const DECISION_PROVIDERS: readonly DecisionProvider[] = [
  { id: 'openai', label: 'OpenAI', officialUrl: 'https://api.openai.com', defaultModel: 'gpt-6-luna' },
  {
    id: 'gemini',
    label: 'Gemini',
    officialUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-decision-2',
  },
  { id: 'jev', label: 'Jev', officialUrl: 'https://api.typesafe.ai', defaultModel: 'jev-latest' },
];

export const providerById = (id: string) => DECISION_PROVIDERS.find((provider) => provider.id === id);

const LOOPBACK_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/** The host a key belongs to, or nothing when the URL may not be used: the key and code go there. */
export function hostOfBaseUrl(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.search || url.hash || url.username || url.password) return undefined;
  const allowed = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOST.test(url.hostname));
  return allowed ? url.host : undefined;
}
