// Test-only: registers a local OpenAI-compatible stub as provider "valise-fake" (no network, no key).
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
  pi.registerProvider('valise-fake', {
    name: 'ValiseMemo fake',
    baseUrl: process.env.VALISE_FAKE_URL ?? 'http://127.0.0.1:1/v1',
    apiKey: 'not-a-key',
    api: 'openai-completions',
    models: [
      {
        type: 'chat',
        id: 'echo',
        name: 'Echo',
        // A reasoning model, so the compile bridge's reasoning level reaches the request (M-perf-1).
        reasoning: true,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32000,
        maxTokens: 1024,
      },
    ],
  });
}
