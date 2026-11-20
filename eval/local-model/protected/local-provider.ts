import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { streamSimple } from '../../harnesses/pi/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js';
import { localFetch } from './observe-fetch.mjs';

export default function localProvider(pi: ExtensionAPI): void {
  const { VALISE_LOCAL_URL: baseUrl, VALISE_LOCAL_MODEL: id } = process.env;
  if (!baseUrl || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(baseUrl) || !id) {
    throw new Error('Protected Pi requires a numeric IPv4 loopback endpoint and a local model');
  }
  pi.registerProvider('protected-local', {
    name: 'Protected loopback evaluation',
    baseUrl,
    api: 'openai-completions',
    apiKey: 'synthetic-loopback-literal',
    streamSimple: (model, context, options) => streamSimple(
      { ...model, api: 'openai-completions' }, context, { ...options, fetch: localFetch, maxRetries: 0 },
    ),
    models: [{
      type: 'chat',
      id,
      name: id,
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 1536,
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
        maxTokensField: 'max_tokens',
      },
    }],
  });
}
