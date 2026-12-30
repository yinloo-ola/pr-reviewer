/** A fake decision-model server in front of whatever `fetch` is already mocked. */
export interface ProviderCall {
  url: string;
  headers: Record<string, string>;
  body: any;
  signal?: AbortSignal | null;
}

export const DECISION_HOST = 'https://llm.example.test';

export function fakeDecisionModel(answer: (call: ProviderCall) => Response | Promise<Response>) {
  const calls: ProviderCall[] = [];
  const next = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    if (!url.startsWith(DECISION_HOST)) return next(input, init);
    const call = { url, headers: init.headers, body: JSON.parse(init.body), signal: init.signal };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return calls;
}

/** A Jev-format answer. */
export function jevAnswer(tier: string, probability: number, risk: number) {
  return new Response(
    JSON.stringify({
      answers: {
        tier: { type: 'choice', choice: tier, probabilities: { [tier]: probability }, confidence: probability },
        risk: { type: 'score', score: risk },
      },
    })
  );
}

/** Every walkthrough row in the tree, nested ones included. */
export async function walkthroughRows(tree: any): Promise<any[]> {
  const rows: any[] = [];
  const walk = async (node?: any) => {
    for (const child of await tree.getChildren(node)) {
      if (child.unit) rows.push(child);
      await walk(child);
    }
  };
  await walk();
  return rows;
}
