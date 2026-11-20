// Routes benchmark chat and ValiseMemo compile calls through the lane gateway.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
  const baseUrl = process.env.BENCHMARK_MODEL_URL;
  const token = process.env.BENCHMARK_GATEWAY_TOKEN;
  const selected = process.env.BENCHMARK_SELECTED_MODEL;
  const local = process.env.BENCHMARK_LOCAL_GPT_OSS === '1';
  if (!baseUrl || !token || !selected?.startsWith('benchmark/')) {
    throw new Error('Benchmark gateway URL, token and model are required');
  }
  const modelId = selected.slice('benchmark/'.length);
  pi.registerProvider('benchmark', {
    name: 'Benchmark gateway',
    baseUrl,
    apiKey: token,
    api: 'openai-completions',
    models: [{
      type: 'chat',
      id: modelId,
      name: modelId,
      reasoning: true,
      input: ['text'],
      // Estimates and provider billing are owned by the gateway ledger.
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 131072,
      maxTokens: 1024,
      ...(local && { compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
        maxTokensField: 'max_tokens',
      } }),
    }],
  });
}
