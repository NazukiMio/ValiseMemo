#!/usr/bin/env node
// Smoke test for the Colab Inkling endpoint, run on the Mac. Synthetic prompts only: no repo data, no dataset content.
// Usage: node eval/public/longmemeval/colab/check.mjs [--env ~/.config/valisememo/colab.env] [--timeout-ms 240000]
//          [--burst 16] [--max-tokens 400] [--extra-body '<json>']
// Measures: (1) one call at the server's default thinking; (2) one call per "thinking off" candidate
// (or just the --extra-body you give) and reports which field the server honours; (3) a concurrent burst
// with aggregate tokens/s. Prints no key, no URL, no reply text beyond a short length figure.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { httpFetch } from '../transport.mjs';

export function parseEnvFile(text) {
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

const PROMPT = [
  'You are given a short note about a trip. Note: "Mina packed two suitcases, a red one and a blue one. The red one holds',
  'winter coats, the blue one holds books. She left the books at the hotel on Tuesday." Question: which suitcase still',
  'holds things she took home, and why? Answer in two sentences.',
].join(' ');

export const THINKING_OFF_CANDIDATES = [
  { label: 'chat_template_kwargs.reasoning_effort=0.0', body: { chat_template_kwargs: { reasoning_effort: 0.0 } } },
  { label: 'chat_template_kwargs.reasoning_effort="none"', body: { chat_template_kwargs: { reasoning_effort: 'none' } } },
  { label: 'top-level reasoning_effort="none"', body: { reasoning_effort: 'none' } },
];

export async function call({ base, key, model, extra = {}, maxTokens = 400, timeoutMs = 240000, fetchImpl = httpFetch }) {
  const body = JSON.stringify({ model, messages: [{ role: 'user', content: PROMPT }], max_tokens: maxTokens, temperature: 0, ...extra });
  const t0 = performance.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('timeout')), timeoutMs);
  try {
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST', body, signal: ac.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    });
    const secs = (performance.now() - t0) / 1000;
    if (!res.ok) return { ok: false, status: res.status, secs };
    const j = await res.json();
    const m = j.choices?.[0]?.message ?? {};
    const reasoning = m.reasoning_content ?? m.reasoning ?? '';
    return {
      ok: true, secs,
      completion: j.usage?.completion_tokens ?? 0, prompt: j.usage?.prompt_tokens ?? 0,
      contentChars: (m.content ?? '').length, reasoningChars: reasoning.length,
      finish: j.choices?.[0]?.finish_reason,
    };
  } catch (e) {
    return { ok: false, status: String(e?.message ?? e).slice(0, 60), secs: (performance.now() - t0) / 1000 };
  } finally {
    clearTimeout(timer);
  }
}

const f1 = (x) => (Math.round(x * 10) / 10).toFixed(1);
const show = (label, r) => r.ok
  ? `${label}: ${f1(r.secs)} s, completion ${r.completion} tok (${f1(r.completion / r.secs)} tok/s), reasoning ${r.reasoningChars} chars, content ${r.contentChars} chars, finish=${r.finish}`
  : `${label}: FAILED (${r.status}) after ${f1(r.secs)} s`;

export async function burst(opts, n) {
  const t0 = performance.now();
  const rs = await Promise.all(Array.from({ length: n }, () => call(opts)));
  const wall = (performance.now() - t0) / 1000;
  const ok = rs.filter((r) => r.ok);
  const tokens = ok.reduce((s, r) => s + r.completion, 0);
  const lat = ok.map((r) => r.secs).sort((a, b) => a - b);
  return { n, ok: ok.length, wall, tokens, tps: tokens / wall, p50: lat[Math.floor(lat.length / 2)], max: lat.at(-1), failed: rs.filter((r) => !r.ok).map((r) => r.status) };
}

export async function main(argv = process.argv.slice(2), log = console.log) {
  const { values } = parseArgs({ args: argv, options: {
    env: { type: 'string', default: path.join(os.homedir(), '.config/valisememo/colab.env') },
    'timeout-ms': { type: 'string', default: '240000' }, burst: { type: 'string', default: '16' },
    'max-tokens': { type: 'string', default: '400' }, 'extra-body': { type: 'string' },
  } });
  const env = parseEnvFile(fs.readFileSync(values.env, 'utf8'));
  const base = env.LME_QWEN_BASE_URL, key = env.LME_QWEN_API_KEY, model = env.LME_QWEN_MODEL;
  if (!base || !key || !model) throw new Error('env file needs LME_QWEN_BASE_URL, LME_QWEN_API_KEY, LME_QWEN_MODEL');
  const common = { base, key, model, maxTokens: Number(values['max-tokens']), timeoutMs: Number(values['timeout-ms']) };
  log(`endpoint host: ${new URL(base).host}, model: ${model}`);

  const def = await call(common);
  log(show('1) default thinking', def));
  if (!def.ok) { log('stopping: the basic call failed (check URL, key, tunnel)'); return 1; }

  const candidates = values['extra-body']
    ? [{ label: '--extra-body', body: JSON.parse(values['extra-body']) }] : THINKING_OFF_CANDIDATES;
  let honoured = null;
  for (const c of candidates) {
    const r = await call({ ...common, extra: c.body });
    log(show(`2) thinking off via ${c.label}`, r));
    if (r.ok && !honoured && r.completion < def.completion * 0.6) honoured = { ...c, r };
  }
  log(honoured ? `thinking-off field that works (cut completion tokens by >40%): ${honoured.label}`
    : 'no candidate clearly reduced completion tokens: the server may ignore the field, or the model always reasons a little');

  const offExtra = honoured?.body ?? {};
  const n = Number(values.burst);
  for (const [label, extra] of [['default thinking', {}], ...(honoured ? [['thinking off', offExtra]] : [])]) {
    const b = await burst({ ...common, extra }, n);
    log(`3) burst of ${n}, ${label}: ${b.ok}/${b.n} ok, wall ${f1(b.wall)} s, ${b.tokens} completion tok, aggregate ${f1(b.tps)} tok/s, latency p50 ${f1(b.p50 ?? 0)} s max ${f1(b.max ?? 0)} s${b.failed.length ? `, failures: ${b.failed.join(',')}` : ''}`);
    if ((b.max ?? 0) > 95) log('   note: a call took >95 s; Cloudflare quick tunnels cut non-streaming requests at ~100 s (524)');
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main().catch((e) => { console.error(`error: ${e.message}`); return 2; });
}
