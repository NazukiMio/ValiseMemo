// M-priv-1: privacy presets and visibility tiers (docs/06 §6.2, 04 §4.4, parameters "隐私"). Privacy decides where a
// memory shows up, not whether it is kept: under the default preset nothing waits on consent. Invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import {
  appendRecord, compile, createItem, prefixRule, forgetRecords, frozenProfile, getItem, openStore, preTurn, privacyLevel, profilePicks,
  resolveConfig, sessionStart, updateItem, ConfigError, MIGRATIONS, PRIVACY_CATEGORIES,
  type Db, type ModelClient, type ModelRequest, type PrivacyCategory, type RetrieveConfig,
} from '../../src/index.ts';
import { analyze, relevanceOf } from '../../src/retrieve/tokenize.ts';
import { freshStore } from '../helpers.ts';

const user = (db: Db, s: string, content: string) => appendRecord(db, { session_id: s, role: 'user', source: 'user', content });
function diskHits(path: string, marker: string): number {
  const needle = Buffer.from(marker, 'utf8');
  let n = 0;
  for (const f of [path, `${path}-wal`, `${path}-shm`]) {
    if (!existsSync(f)) continue;
    const buf = readFileSync(f);
    for (let i = buf.indexOf(needle); i !== -1; i = buf.indexOf(needle, i + 1)) n++;
  }
  return n;
}

/** extract: one candidate for the last user line, with the given category (or the legacy boolean). */
function extractWith(gist: string, extra: Record<string, unknown>): ModelClient & { calls: ModelRequest[] } {
  const calls: ModelRequest[] = [];
  return {
    calls,
    async complete(r) {
      calls.push(r);
      if (r.task === 'extract') {
        const last = [...r.user.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)].at(-1)!;
        return { candidates: [{ partition: 'user', kind: 'fact', gist, importance: 2, evidence: [last[1]], source: 'user_stated', ...extra }] };
      }
      if (r.task === 'profile') return { profile: [...r.user.matchAll(/^\[[a-z]+, \d\] (.*)$/gm)].map((m) => m[1]).join('。') || '空' };
      return { relation: 'unrelated', target: null };
    },
  };
}
async function compileOne(text: string, gist: string, extra: Record<string, unknown>, config: Partial<RetrieveConfig> = {}) {
  const { db, session } = freshStore();
  user(db, session, text);
  await compile(db, extractWith(gist, extra), { config });
  return { db, item: db.prepare('SELECT * FROM items').get() as { visibility: string; status: string; gist: string } };
}

describe('M-priv-1 presets × categories', () => {
  const EXPECT: Record<string, Record<string, string>> = {
    local: { health: 'open', money: 'open', intimacy: 'open', trauma: 'open', others: 'open', null: 'open' },
    balanced: { health: 'private', money: 'private', intimacy: 'private', trauma: 'private', others: 'open', null: 'open' },
    strict: { health: 'ask', money: 'ask', intimacy: 'ask', trauma: 'ask', others: 'ask', null: 'open' },
  };
  for (const mode of ['local', 'balanced', 'strict'] as const) {
    test(`privacy_mode ${mode}`, () => {
      const cfg = resolveConfig({ privacy_mode: mode });
      for (const cat of [...PRIVACY_CATEGORIES, null] as (PrivacyCategory | null)[]) {
        assert.equal(privacyLevel(cfg, cat), EXPECT[mode]![String(cat)], `${mode} × ${cat}`);
      }
    });
  }
  test('defaults: balanced, cloud', () => {
    const cfg = resolveConfig();
    assert.equal(cfg.privacy_mode, 'balanced');
    assert.equal(cfg.model_location, 'cloud');
  });
  test('a per-category override wins over the preset', () => {
    const cfg = resolveConfig({ privacy_mode: 'balanced', privacy: { health: 'open', others: 'sealed' } });
    assert.equal(privacyLevel(cfg, 'health'), 'open');
    assert.equal(privacyLevel(cfg, 'others'), 'sealed');
    assert.equal(privacyLevel(cfg, 'money'), 'private');
  });
  test('invalid settings are ConfigErrors', () => {
    assert.throws(() => resolveConfig({ privacy_mode: 'paranoid' as never }), ConfigError);
    assert.throws(() => resolveConfig({ model_location: 'edge' as never }), ConfigError);
    assert.throws(() => resolveConfig({ privacy: { health: 'secret' } as never }), ConfigError);
    assert.throws(() => resolveConfig({ privacy: { pets: 'open' } as never }), ConfigError);
  });
});

describe('M-priv-1 compile assigns visibility', () => {
  const MIRA = ['My sister Mira lives in Hobart and works at a marine institute', '用户的姐妹 Mira 住在 Hobart，在海洋研究所上班'] as const;
  const HEALTH = ['我最近睡得不好，医生说是焦虑引起的失眠', '用户最近失眠，医生说是焦虑引起的'] as const;

  test('Mira-type sentence: open under local and balanced even when the model says "others"; candidate under strict', async () => {
    for (const mode of ['local', 'balanced'] as const) {
      for (const extra of [{ category: null }, { category: 'others' }, { sensitive: true }]) {
        const { item } = await compileOne(MIRA[0], MIRA[1], extra, { privacy_mode: mode });
        assert.equal(item.visibility, 'open', `${mode} ${JSON.stringify(extra)}`);
        assert.equal(item.status, 'confirmed');
      }
    }
    const strict = await compileOne(MIRA[0], MIRA[1], { category: 'others' }, { privacy_mode: 'strict' });
    assert.equal(strict.item.status, 'candidate');
    const plain = await compileOne(MIRA[0], MIRA[1], { category: null }, { privacy_mode: 'strict' });
    assert.deepEqual([plain.item.visibility, plain.item.status], ['open', 'confirmed']);
  });

  test('health sentence: private under balanced, open under local, candidate under strict; nothing else waits on consent', async () => {
    const b = await compileOne(HEALTH[0], HEALTH[1], { category: 'health' }, { privacy_mode: 'balanced' });
    assert.deepEqual([b.item.visibility, b.item.status], ['private', 'confirmed']);
    const l = await compileOne(HEALTH[0], HEALTH[1], { category: 'health' }, { privacy_mode: 'local' });
    assert.deepEqual([l.item.visibility, l.item.status], ['open', 'confirmed']);
    const s = await compileOne(HEALTH[0], HEALTH[1], { category: 'health' }, { privacy_mode: 'strict' });
    assert.deepEqual([s.item.visibility, s.item.status], ['private', 'candidate']);
  });

  test('a sealed override stores the item sealed', async () => {
    const { item } = await compileOne(HEALTH[0], HEALTH[1], { category: 'health' }, { privacy: { health: 'sealed' } });
    assert.deepEqual([item.visibility, item.status], ['sealed', 'confirmed']);
  });

  test('strict + cloud: records explicitly marked sensitive are not sent to the model; strict + local sends them', async () => {
    for (const [loc, sent] of [['cloud', false], ['local', true]] as const) {
      const { db, session } = freshStore();
      appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我的体检报告显示肝功能异常', sensitivity: 'sensitive' });
      user(db, session, '我周末去爬山');
      const c = extractWith('用户周末去爬山', { category: null });
      await compile(db, c, { config: { privacy_mode: 'strict', model_location: loc } });
      const prompt = c.calls.find((r) => r.task === 'extract')!.user;
      assert.equal(prompt.includes('肝功能'), sent, loc);
      assert.ok(prompt.includes('爬山'));
    }
  });
});

describe('M-priv-1 where a private item shows up', () => {
  function seed() {
    const { db, session, path } = freshStore();
    const r1 = user(db, session, '我最近睡得不好，医生说是焦虑引起的失眠');
    const priv = createItem(db, { partition: 'user', kind: 'fact', gist: '用户最近失眠，睡得不好，医生说是焦虑引起的', importance: 3, source_type: 'user_stated', visibility: 'private', evidence: [r1.record_id] });
    const r2 = user(db, session, '我喝咖啡只喝燕麦拿铁');
    const open = createItem(db, { partition: 'user', kind: 'preference', gist: '用户只喝燕麦拿铁', importance: 3, source_type: 'user_stated', evidence: [r2.record_id] });
    const r3 = user(db, session, '以后提醒我按时吃药');
    const dir = createItem(db, { partition: 'user', kind: 'directive', gist: '提醒用户按时吃药', importance: 3, source_type: 'user_stated', visibility: 'private', evidence: [r3.record_id] });
    return { db, path, priv, open, dir, r1 };
  }

  test('never in the profile picks or the deterministic render', () => {
    const { db, priv, open } = seed();
    const ids = profilePicks(db).map((i) => i.item_id);
    assert.ok(ids.includes(open.item_id) && !ids.includes(priv.item_id));
    const p = frozenProfile(db);
    assert.doesNotMatch(p.profile, /失眠/);
  });

  test('absent on a non-matching turn and from standing; present in <memory-private> on a matching turn; logged as private', () => {
    const { db, priv, dir } = seed();
    const s = sessionStart(db);
    const off = preTurn(db, { session_id: s.session_id, text: '推荐一家咖啡店', handles: s.handles, config: { timezone: 'UTC' } });
    assert.doesNotMatch(off.rendered, /失眠|吃药/);
    assert.doesNotMatch(off.rendered, /<memory-private>/);
    const on = preTurn(db, { session_id: s.session_id, text: '我最近还是睡得不好，失眠怎么办', handles: off.handles, config: { timezone: 'UTC' } });
    assert.match(on.rendered, /<memory-private>[\s\S]*失眠[\s\S]*<\/memory-private>/);
    assert.doesNotMatch(on.rendered.split('<memory-private>')[0]!, /失眠/, 'not in <recalled>');
    const inj = db.prepare('SELECT item_ids FROM injections WHERE injection_id = ?').get(on.injection_id) as { item_ids: string };
    const logged = JSON.parse(inj.item_ids) as { item_id: string; visibility?: string }[];
    assert.equal(logged.find((x) => x.item_id === priv.item_id)?.visibility, 'private');
    void dir;
  });

  test('a weak word match (below the relevance threshold) shows the open twin but not the private item', () => {
    const { db, session } = freshStore();
    const r = user(db, session, 'x');
    const gist = (who: string) => `用户最近${who}，医生说是焦虑引起的`;
    createItem(db, { partition: 'user', kind: 'fact', gist: gist('失眠'), importance: 3, source_type: 'user_stated', visibility: 'private', evidence: [r.record_id] });
    createItem(db, { partition: 'user', kind: 'fact', gist: gist('头疼'), importance: 3, source_type: 'user_stated', evidence: [r.record_id] });
    const text = '周末我想约一个当医生的老同学一起去郊外爬山看日出顺便拍照';
    const rel = relevanceOf(analyze(text), analyze(gist('失眠')));
    assert.ok(rel > 0 && rel < 0.5, `relevance ${rel}`);
    const s = sessionStart(db);
    const t = preTurn(db, { session_id: s.session_id, text, handles: s.handles });
    assert.match(t.rendered, /头疼/, 'the open item is recalled on the weak match');
    assert.doesNotMatch(t.rendered, /失眠/, 'the private one is not');
  });

  test('a host turn (not the user) never surfaces a private item', () => {
    const { db } = seed();
    const s = sessionStart(db);
    const r = preTurn(db, { session_id: s.session_id, text: '[cron] 睡得不好 失眠 提醒', handles: s.handles, hostRules: [prefixRule('cron', '[cron]')] });
    assert.doesNotMatch(r.rendered, /失眠/);
  });

  test('sealed items are never injected', () => {
    const { db, session } = freshStore();
    const r = user(db, session, '我的病历号是 B-7781，别乱说');
    createItem(db, { partition: 'user', kind: 'fact', gist: '用户的病历号是 B-7781', importance: 4, source_type: 'user_stated', visibility: 'sealed', evidence: [r.record_id] });
    const s = sessionStart(db);
    const t = preTurn(db, { session_id: s.session_id, text: '我的病历号是多少', handles: s.handles });
    assert.doesNotMatch(t.rendered, /B-7781/);
    assert.equal(profilePicks(db).length, 0);
  });

  test('the static instructions explain <memory-private>', async () => {
    const { STATIC_INSTRUCTIONS } = await import('../../src/index.ts');
    assert.match(STATIC_INSTRUCTIONS, /<memory-private>/);
  });

  test('forgetting a private item leaves 0 bytes', () => {
    const { db, path, r1 } = seed();
    const r = forgetRecords(db, [r1.record_id]);
    assert.equal(r.itemsDeleted, 1);
    assert.equal(diskHits(path, '焦虑'), 0);
  });
});

describe('M-priv-1 only the user lowers visibility (N6 on the new column)', () => {
  test('compiler and assistant may raise, never lower; the user may do both', () => {
    const { db, session } = freshStore();
    const r = user(db, session, '我在看心理医生');
    const it = createItem(db, { partition: 'user', kind: 'fact', gist: '用户在看心理医生', source_type: 'user_stated', visibility: 'private', evidence: [r.record_id] });
    assert.throws(() => updateItem(db, it.item_id, 1, { visibility: 'open' }, 'compiler'), /visibility/);
    assert.throws(() => updateItem(db, it.item_id, 1, { visibility: 'open' }, 'assistant'), /visibility/);
    assert.equal(updateItem(db, it.item_id, 1, { visibility: 'sealed' }, 'compiler').visibility, 'sealed');
    assert.throws(() => updateItem(db, it.item_id, 2, { visibility: 'private' }, 'compiler'), /visibility/);
    assert.equal(updateItem(db, it.item_id, 2, { visibility: 'open' }, 'user').visibility, 'open');
  });
});

describe('M-priv-1 migration v3 → v4', () => {
  test('sensitive → private; a sensitive candidate → tentative + private; normal → open; the old column is gone', () => {
    const { dir } = freshStore();
    const path = join(dir, 'v3.db');
    const raw = new DatabaseSync(path);
    for (let i = 0; i < 3; i++) raw.exec(MIGRATIONS[i]!);
    raw.exec('PRAGMA user_version = 3');
    raw.exec(`INSERT INTO sessions (session_id, start_ts, start_tick) VALUES ('s', 0, 0);
      INSERT INTO records (record_id, session_id, ts, tick, role, source, trust, content) VALUES ('r', 's', 0, 0, 'user', 'user', 'high', 'x');
      INSERT INTO items (item_id, partition, kind, gist, importance, source_type, status, sensitivity, last_evidence_tick, created_tick, updated_ts) VALUES
        ('a', 'user', 'fact', '普通', 2, 'user_stated', 'confirmed', 'normal', 0, 0, 0),
        ('b', 'user', 'fact', '敏感已确认', 2, 'user_stated', 'confirmed', 'sensitive', 0, 0, 0),
        ('c', 'relation', 'fact', '用户的姐姐 Mira 住在 Hobart', 2, 'user_stated', 'candidate', 'sensitive', 0, 0, 0),
        ('d', 'user', 'fact', '普通候选', 2, 'user_stated', 'candidate', 'normal', 0, 0, 0);
      INSERT INTO item_evidence (item_id, record_id, relation) VALUES ('c', 'r', 'origin');`);
    raw.close();
    const db = openStore(path);
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
    const rows = db.prepare('SELECT item_id, visibility, status FROM items ORDER BY item_id').all().map((r) => ({ ...r }));
    assert.deepEqual(rows, [
      { item_id: 'a', visibility: 'open', status: 'confirmed' },
      { item_id: 'b', visibility: 'private', status: 'confirmed' },
      { item_id: 'c', visibility: 'private', status: 'tentative' },
      { item_id: 'd', visibility: 'open', status: 'candidate' },
    ]);
    const cols = (db.prepare('PRAGMA table_info(items)').all() as { name: string }[]).map((c) => c.name);
    assert.ok(!cols.includes('sensitivity') && cols.includes('visibility'));
    assert.throws(() => db.prepare("UPDATE items SET visibility = 'secret' WHERE item_id = 'a'").run(), /CHECK/);
    assert.equal(getItem(db, 'c')!.visibility, 'private');
    db.close();
  });
});

describe('M-priv-1 topic match for a Chinese health question (measured)', () => {
  test('lexical relevance of "我最近睡得不好" against stored private gists', () => {
    const q = analyze('我最近睡得不好');
    const pairs: [string, string][] = [
      ['copied words', '用户最近睡得不好，医生说是焦虑引起的'],
      ['paraphrase: 失眠', '用户最近失眠，医生说是焦虑引起的'],
      ['paraphrase: 睡眠质量差', '用户睡眠质量差'],
    ];
    const got = pairs.map(([what, gist]) => [what, Number(relevanceOf(q, analyze(gist)).toFixed(3))] as const);
    console.log(`# priv1 relevance (threshold ${resolveConfig().use_relevance_threshold}): ${got.map(([w, v]) => `${w}=${v}`).join(', ')}`);
    assert.ok(got[0]![1] >= resolveConfig().use_relevance_threshold, 'the copied-words case matches');
  });
});
