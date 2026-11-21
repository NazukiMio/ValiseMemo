#!/usr/bin/env node
// One short chat call per configured provider route, to confirm wiring. Sends no dataset content.
// Prints provider, model, outcome, ms and token counts only; never a key, URL or reply text.
// Usage: node eval/public/longmemeval/ping.mjs [--timeout-ms 30000]   (needs the LME_* variables, see README.md)
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ProviderError, providersFromEnv } from './chain.mjs';

export async function ping(providers, now = () => performance.now()) {
  const out = [];
  for (const p of providers) {
    const t0 = now();
    try {
      const r = await p.chat({ system: '', user: 'Reply with the single word: ok', tier: 'cheap' });
      out.push({ provider: p.name, model: p.model, outcome: 'ok', ms: Math.round(now() - t0), tokens: r.usage });
    } catch (e) {
      const k = e instanceof ProviderError ? e : new ProviderError('network');
      out.push({ provider: p.name, model: p.model, outcome: `error:${k.kind}${k.status ? `:${k.status}` : ''}`, ms: Math.round(now() - t0) });
    }
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { values } = parseArgs({ options: { 'timeout-ms': { type: 'string', default: '30000' } } });
  const providers = providersFromEnv(process.env, undefined, { timeoutMs: Number(values['timeout-ms']) });
  if (!providers.length) {
    console.log('not run: no provider configured (set the LME_* variables, see README.md)');
  } else {
    console.log(JSON.stringify(await ping(providers), null, 2));
  }
}
