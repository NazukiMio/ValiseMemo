// AG-1 (docs/13): agenda rows never reach the model yet. Every `FROM items` / `JOIN items` site in core src was
// reviewed and either filters to the memory tier or includes agenda rows on purpose (forget, inspect, dashboard,
// export, sweep, privacy gates). This table is that review: a new site, or a removed memory-tier filter, fails here
// until it is classified. Comments are stripped; matching ignores case and whitespace. No data-flow tracking: the
// MCP forget preview's agenda redaction is asserted end to end in test/compile/agenda.test.ts (R3) and pinned below.
// Per-site reasons are in the lab report AG-1.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));

/** file → [item read sites, memory-tier and privacy-feed filters in the file]. */
const REVIEWED: Record<string, [sites: number, filters: number]> = {
  // Agenda pass (AG-1c): the record withholding gate uses privacyFeeds; the supply, repeat check and target reads
  // are agenda-only on purpose.
  // AG-3: the withheld check is two feed-filtered subqueries (hard reasons, private), and two memory-tier reads (the
  // sent-to-location quote proof and the cited memory row's category).
  // AG-3 round 4: + one privacy gate on purpose across tiers (a sealed item of any tier, forgotten included, withholds
  // its record).
  'compile/agenda.ts': [7, 4],
  // currentItems supply, person supply and F3 coverage exclude agenda rows; the record privacy gates (withheld
  // records, tool rows, rewrite shared check, source flags) use privacyFeeds; rewrite jobs are memory-only (a forget
  // deletes agenda rows instead of queueing them).
  'compile/experience.ts': [8, 8],
  'compile/profile.ts': [2, 3], // ELIGIBLE carries the filter; both sites use it.
  'control/cli.ts': [1, 1], // private-count hint about recall excludes.
  'control/console-api.ts': [2, 0], // owner console queries filter by explicit tier ('memory' | 'agenda'), never fed to model.
  'control/dashboard.ts': [6, 2], // owner view includes (labelled); person cards and by_visibility exclude.
  'control/experience-forget.ts': [3, 0], // forget lineage includes.
  'control/experience.ts': [4, 1], // remember dedup, correction chain, forget include; the archive gate uses feedsPrivacy.
  'control/forget.ts': [1, 0], // forget preview includes.
  'control/inspect.ts': [2, 0], // owner inspect includes (labelled).
  'control/notebook.ts': [2, 0], // notebook (forgotten) includes.
  'migrate/intake.ts': [1, 1], // intake match against memory excludes.
  'migrate/migrate.ts': [1, 0], // import report counts include.
  // AG-2: the agenda scan reads agenda rows only, on purpose, behind the turn's privacy gate.
  'retrieve/agenda.ts': [1, 0],
  'retrieve/care.ts': [1, 1],
  // currentRecallRows: every recall channel, rerank, mesh, embeddings, cues, use pass. AG-3 round 4: + sealedSourceFree,
  // a privacy gate across tiers on purpose (a row citing a record a sealed item cites is never read).
  'retrieve/eligible.ts': [2, 1],
  'retrieve/recall.ts': [1, 1], // history predecessor.
  'service/api.ts': [1, 1], // handoff carry gate uses privacyFeeds.
  'service/turn.ts': [1, 1], // standing items.
  'store/experience.ts': [3, 2], // record privacy gates use privacyFeeds; the care-echo read is memory by construction.
  'store/forget.ts': [9, 0], // forget includes; agenda rows queued for rewrite are deleted instead.
  'store/items.ts': [3, 4], // by-id reads and deletes; the filters are the MEMORY_TIER / memoryTier / privacyFeeds definitions.
  'store/people.ts': [1, 1], // people index.
  'store/sweep.ts': [1, 0], // forget sweep includes.
};

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
  });
}

/** Source text without comments, so a commented-out site or filter does not count. Strings are kept (SQL lives there). */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

/** Case-insensitive, any whitespace (including newlines) between the keyword and the table name. */
const SITE = /\b(?:from|join)\s+items\b/gi;
const FILTER = /tier\s*=\s*'memory'|memoryTier\s*\(|\$\{\s*ELIGIBLE\s*\}|privacyFeeds\s*\(|feedsPrivacy\s*\(/gi;

test('the counter sees through case, newlines and comments', () => {
  const text = stripComments("db.prepare(`SELECT * from\n   Items i WHERE i.TIER = 'memory'`); // FROM items\n/* JOIN items */ x.y(`JOIN\titems`);");
  assert.equal(text.match(SITE)?.length, 2);
  assert.equal(text.match(FILTER)?.length, 1);
});

test('every item read site is classified for the agenda tier', () => {
  const found: Record<string, [number, number]> = {};
  for (const path of walk(SRC)) {
    const text = stripComments(readFileSync(path, 'utf8'));
    const sites = text.match(SITE)?.length ?? 0;
    if (!sites) continue;
    const filters = text.match(FILTER)?.length ?? 0;
    found[relative(SRC, path).split('\\').join('/')] = [sites, filters];
  }
  assert.deepEqual(found, REVIEWED);
});

test('the MCP forget preview lists memory rows only: agenda rows become a count, never a gist or a handle', () => {
  const api = stripComments(readFileSync(join(SRC, 'service/api.ts'), 'utf8'));
  assert.match(api, /memoryDeletes\s*=\s*preview\.deleted\.filter\(\s*\(\s*d\s*\)\s*=>\s*!\s*agendaRow\(\s*d\.item_id\s*\)\s*\)/);
  assert.match(api, /deletes:\s*memoryDeletes\.map\(/);
  assert.match(api, /timeline_entries/);
});
