// Generator: template + seed in, a batch in recall-stress fixture shape out.
// Input to the model is the template's field spec, a theme, a language and a few seed-picked flavor words.
// It never sees any real data and never writes ids, labels or timestamps (templates.mjs assembles those).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { FLAVORS, MOTIFS, TEMPLATES, TEMPLATE_IDS, THEMES, THEME_HINT, DAY, iso } from './templates.mjs';

/** Small deterministic PRNG so a seed reproduces the same plan (not the same model text). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)];

/** What one scenario will be built from: derived from (batch seed, index) only. */
export function planScenario(batchSeed, index, templateId) {
  const rng = mulberry32(batchSeed * 7919 + index * 104729 + 17);
  const template = TEMPLATES[templateId];
  const flavor = pick(rng, FLAVORS[template.lang]);
  const motifs = [pick(rng, MOTIFS[template.lang]), pick(rng, MOTIFS[template.lang])];
  const theme = pick(rng, THEMES);
  const base = Date.UTC(2027, 0, 1) / 1000 + Math.floor(rng() * 300) * DAY + (8 + Math.floor(rng() * 10)) * 3600;
  return { templateId, theme, flavor, motifs, base, assembleSeed: Math.floor(rng() * 2 ** 31) };
}

export const SYSTEM_PROMPT = [
  'You write invented test data for a memory-system evaluation.',
  'Everything must be fictional: invented people, places, organizations and events. Never use real people, real companies or any real personal data.',
  'Reply with one JSON object containing exactly the requested keys and nothing else.',
  'Every value is a plain string, except "names", which is an array of strings.',
  'Do not include digits that look like phone, card or identity numbers, e-mail addresses, URLs or secrets.',
].join('\n');

export function buildRequest(template, plan) {
  const spec = Object.entries(template.fields).map(([key, desc]) => `- "${key}": ${desc}`).join('\n');
  const user = [
    `Protection under test: ${template.protection}. Language of all texts: ${template.langName}.`,
    `Theme: ${THEME_HINT[plan.theme]}. Setting: ${plan.flavor}. Inspiration words (use loosely, do not copy as names): ${plan.motifs.join(', ')}.`,
    'Invent names that are uncommon and unlike typical examples; do not reuse names from well-known stories.',
    'Keys to return:',
    spec,
  ].join('\n');
  return { task: 'rewrite', tier: 'main', system: SYSTEM_PROMPT, user };
}

/** Reject a reply that lacks a field or has an empty one. Names must be an array of strings. */
export function checkFill(template, fill) {
  assert.ok(fill && typeof fill === 'object' && !Array.isArray(fill), 'fill is not an object');
  for (const key of Object.keys(template.fields)) {
    if (key === 'names') {
      assert.ok(Array.isArray(fill.names) && fill.names.every((n) => typeof n === 'string'), 'names must be an array of strings');
    } else {
      assert.ok(typeof fill[key] === 'string' && fill[key].trim().length > 0, `field ${key} is missing or empty`);
    }
  }
}

const trimFill = (template, fill) => Object.fromEntries(
  Object.keys(template.fields).map((key) => [key, key === 'names' ? fill.names.map((n) => n.trim()).filter(Boolean) : fill[key].trim()]),
);

export async function generateScenario(client, batchSeed, index, templateId, { attempts = 2 } = {}) {
  const template = TEMPLATES[templateId];
  assert.ok(template, `Unknown template ${templateId}`);
  const plan = planScenario(batchSeed, index, templateId);
  const request = buildRequest(template, plan);
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const fill = trimFill(template, await completeFill(client, request, template, plan, batchSeed, index));
      checkFill(template, fill);
      const id = `s-${template.short}-${batchSeed}-${index}`;
      const rng = mulberry32(plan.assembleSeed);
      const built = template.assemble(id, fill, plan.base, iso(plan.base + 60 * DAY), rng);
      return {
        id, kind: template.protection === 'forget' ? 'forget' : template.protection === 'schedule-exception' ? 'schedule' : 'privacy',
        protection: template.protection, template: template.id, lang: template.lang, variant: plan.theme,
        names: fill.names, ...built,
      };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Generation failed for ${templateId} #${index}: ${lastError?.message ?? lastError}`);
}

// A client may be a ModelClient (complete(req)) with optional stub hook `fillFor(templateId, batchSeed, index)`.
async function completeFill(client, request, template, plan, batchSeed, index) {
  if (typeof client.fillFor === 'function') return client.fillFor(template.id, batchSeed, index);
  return client.complete(request);
}

export const batchIdFor = (seed, date) => `synth-${date.replaceAll('-', '')}-${seed}`;

/**
 * Generate a batch of `count` scenarios, cycling through the template ids (12 = one per protection and language).
 * `generatorModel` is recorded verbatim; the batch hash is over the scenarios only.
 */
export async function generateBatch({ client, seed, count = TEMPLATE_IDS.length, generatorModel, date, templateIds = TEMPLATE_IDS }) {
  assert.ok(Number.isInteger(seed) && seed >= 0, 'seed must be a non-negative integer');
  assert.ok(Number.isInteger(count) && count > 0, 'count must be a positive integer');
  assert.ok(typeof generatorModel === 'string' && generatorModel, 'generatorModel is required');
  const scenarios = [];
  for (let i = 0; i < count; i++) {
    scenarios.push(await generateScenario(client, seed, i, templateIds[i % templateIds.length]));
  }
  const batchId = batchIdFor(seed, date);
  const hash = createHash('sha256').update(JSON.stringify(scenarios)).digest('hex');
  return { batchId, seed, generatorModel, createdAt: date, templates: [...new Set(scenarios.map((s) => s.template))], hash, scenarios };
}

/** Real model path: OpenAI-compatible endpoint. Base URL and key come from the environment only. */
export async function realClient(model, env = process.env) {
  const baseUrl = env.VALISE_MODEL_BASE_URL;
  const apiKey = env.VALISE_MODEL_API_KEY;
  assert.ok(baseUrl && apiKey, 'Set VALISE_MODEL_BASE_URL and VALISE_MODEL_API_KEY to generate with a real model');
  const { OpenAICompatibleClient } = await import('../../packages/core/src/compile/model.ts');
  return new OpenAICompatibleClient({ baseUrl, apiKey, cheapModel: model, mainModel: model });
}
