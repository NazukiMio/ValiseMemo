// M-fix-10: forget-time sweep (reviews/M-final-4.md H1; docs/04 §4.6 "遗忘时再扫一遍").
// A forget extracts short units from the forgotten records' text and tombstones every remaining item that
// contains one, whether or not lineage links them. All content is invented.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  appendRecord, compile, createItem, forgetItem, forgetRange, forgetRecords, listQueue, runCli,
  type Db, type ForgetResult, type ItemRow, type ModelClient,
} from '../../src/index.ts';
import { freshStore } from '../helpers.ts';

const TOMB = '[pending rewrite]';
const user = (db: Db, s: string, content: string) => appendRecord(db, { session_id: s, role: 'user', source: 'user', content });
const gistOf = (db: Db, id: string) => (db.prepare('SELECT gist FROM items WHERE item_id = ?').get(id) as { gist: string } | undefined)?.gist;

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

/** A store with one record to forget and one item citing a different record, whose gist copies words. */
function copyCase(forgotten: string, gist: string, opts: { locked?: boolean } = {}) {
  const s = freshStore();
  const secret = user(s.db, s.session, forgotten);
  const origin = user(s.db, s.session, '我最近在学吉他');
  const it = createItem(
    s.db,
    { partition: 'user', kind: 'fact', gist, importance: 2, source_type: 'user_stated', evidence: [origin.record_id], locked: opts.locked },
    opts.locked ? 'user' : 'compiler',
  );
  return { ...s, secret, origin, item: it };
}

// The audit's battery (reviews/M-final-4.md §H1): 8 copies the compile-time linker missed, then 15 built
// from its "linked correctly" list. Each is a verbatim copy of a token of the forgotten record.
const MISSED: [string, string, string][] = [
  ['2-char name', '我前任叫小雨', '用户提到小雨'],
  ['2-char name', '她叫王芳', '用户的同事王芳'],
  ['1-char name (caught through 前任)', '我前任叫雨', '用户提到前任雨'],
  ['short name, English to Chinese', 'My cat is called Mimi', '用户养了一只叫 Mimi 的猫'],
  ['short place, English to Chinese', 'I live in Brno now', '用户住在 Brno'],
  ['acronym', 'bank is ING', '用户用 ING 银行'],
  ['full-width copy', '京A12345', '京Ａ１２３４５'],
  ['space-split', '那个地方叫钟楼', '用户提到钟 楼'],
];
const LINKED: [string, string, string][] = [
  ['short name in Chinese source', '我养的猫叫 Mimi', '用户的猫叫 Mimi'],
  ['short place in Chinese source', '我搬到 Brno 了', 'The user lives in Brno'],
  ['band name', '我最喜欢的乐队是 Muse', '用户喜欢 Muse'],
  ['upper case to title case', '我同事 TOMASZ 下周来', '用户的同事 Tomasz'],
  ['lower case to title case', '我同事叫 tomasz', '用户同事叫 Tomasz'],
  ['room code', '我住 A73 房间', '用户住在A73'],
  ['digits', '我生日是0315', '用户生日0315'],
  ['house number', '我家在42号', '用户住42号楼'],
  ['drug', '我在吃阿莫西林', '用户正在服用阿莫西林'],
  ['allergy', '我对花生过敏', '用户花生过敏'],
  ['punctuation-split', '密室、钟楼', '用户提到密室和钟楼'],
  ['hyphen to space', 'my handle is purple-otter', '用户的网名是 purple otter'],
  ['quoted words', '他说“别等我”', '用户记得那句"别等我"'],
  ['pet name', '我家狗叫豆豆', '用户的狗豆豆'],
  ['the H1 sentence', '密室在钟楼背后，只有我知道', '用户喜欢散步，常去密室在钟楼背后'],
];

describe('M-fix-10 sweep: the audit battery (23 verbatim copies)', () => {
  for (const [what, forgotten, gist] of [...MISSED, ...LINKED]) {
    test(`${what}: ${forgotten} → ${gist}`, () => {
      const s = copyCase(forgotten, gist);
      const r = forgetRecords(s.db, [s.secret.record_id]);
      assert.equal(gistOf(s.db, s.item.item_id), TOMB, 'item tombstoned');
      assert.equal(r.itemsQueuedBySweep, 1);
      assert.equal(r.itemsQueuedForRewrite, 1);
      assert.deepEqual(r.sweepHits.map((h) => h.item_id), [s.item.item_id]);
      assert.equal(listQueue(s.db)[0]?.reason, 'forget');
    });
  }
});

describe('M-fix-10 sweep: end to end and edge cases', () => {
  test('audit end-to-end: 小雨 copied into an item citing only the guitar line; 0 bytes before any compile', async () => {
    const { db, session, path } = freshStore();
    const ex = user(db, session, '我前任叫小雨，别再提了');
    user(db, session, '我最近在学吉他');
    const client: ModelClient = {
      async complete(req) {
        if (req.task === 'extract') {
          const g = /^\[(r\d+)\] user\/user: 我最近在学吉他/m.exec(req.user);
          return { candidates: g ? [{ partition: 'user', kind: 'fact', gist: '用户在学吉他，想弹给小雨听', importance: 2, evidence: [g[1]], source: 'user_stated' }] : [] };
        }
        if (req.task === 'profile') return { profile: '用户在学吉他' };
        return { relation: 'unrelated', target: null };
      },
    };
    await compile(db, client);
    const [it] = db.prepare('SELECT * FROM items').all() as unknown as ItemRow[];
    assert.match(it!.gist, /小雨/);
    const r = forgetRecords(db, [ex.record_id]);
    assert.equal(r.itemsQueuedBySweep, 1);
    assert.equal(gistOf(db, it!.item_id), TOMB);
    assert.equal(r.residueMayRemain, false);
    assert.equal(diskHits(path, '小雨'), 0);
  });

  test('full-width ASCII in the record matches half-width in the item', () => {
    const s = copyCase('我的工号是 ＫＸ７７', '用户的工号是KX77');
    assert.equal(forgetRecords(s.db, [s.secret.record_id]).itemsQueuedBySweep, 1);
  });

  test('hit report holds only id, unit length and kind, never the text', () => {
    const s = copyCase('我前任叫小雨', '用户提到小雨');
    const r = forgetRecords(s.db, [s.secret.record_id]);
    assert.deepEqual(Object.keys(r.sweepHits[0]!).sort(), ['item_id', 'unit_kind', 'unit_len']);
    assert.ok(!JSON.stringify(r).includes('小雨'));
    const audit = JSON.stringify(s.db.prepare("SELECT * FROM audit_log WHERE action = 'forget'").all());
    assert.ok(!audit.includes('小雨'));
  });

  test('locked items hit by the sweep go to forget_locked, tombstoned', () => {
    const s = copyCase('我前任叫小雨', '助手记得小雨', { locked: true });
    const r = forgetRecords(s.db, [s.secret.record_id]);
    assert.equal(r.itemsQueuedForUser, 1);
    assert.equal(r.itemsQueuedBySweep, 1);
    assert.equal(listQueue(s.db)[0]?.reason, 'forget_locked');
    assert.equal(gistOf(s.db, s.item.item_id), TOMB);
    assert.equal(diskHits(s.path, '小雨'), 0);
  });

  test('detail and condition are searched too', () => {
    const s = freshStore();
    const secret = user(s.db, s.session, '我前任叫小雨');
    const o = user(s.db, s.session, '我周末去爬山');
    const a = createItem(s.db, { partition: 'user', kind: 'fact', gist: '用户周末爬山', detail: '有时和小雨一起', importance: 2, source_type: 'user_stated', evidence: [o.record_id] });
    const b = createItem(s.db, { partition: 'user', kind: 'directive', gist: '别提爬山的事', condition: '当小雨在场', importance: 2, source_type: 'user_stated', evidence: [o.record_id] });
    const r = forgetRecords(s.db, [secret.record_id]);
    assert.deepEqual(new Set(r.sweepHits.map((h) => h.item_id)), new Set([a.item_id, b.item_id]));
  });

  test('forgetItem and forgetRange sweep the records they delete', () => {
    const s = copyCase('我前任叫小雨', '用户提到小雨');
    const own = createItem(s.db, { partition: 'user', kind: 'fact', gist: '用户有过前任', importance: 2, source_type: 'user_stated', evidence: [s.secret.record_id] });
    const r = forgetItem(s.db, own.item_id);
    assert.equal(r.itemsDeleted, 1);
    assert.equal(r.itemsQueuedBySweep, 1);
    assert.equal(gistOf(s.db, s.item.item_id), TOMB);

    const t = freshStore();
    appendRecord(t.db, { session_id: t.session, role: 'user', source: 'user', content: '她叫王芳', ts: 1000 });
    const o = appendRecord(t.db, { session_id: t.session, role: 'user', source: 'user', content: '我最近在学吉他', ts: 5000 });
    const it = createItem(t.db, { partition: 'user', kind: 'fact', gist: '用户的同事王芳', importance: 2, source_type: 'user_stated', evidence: [o.record_id] });
    const rr = forgetRange(t.db, 0, 2000);
    assert.equal(rr.records, 1);
    assert.equal(rr.itemsQueuedBySweep, 1);
    assert.equal(gistOf(t.db, it.item_id), TOMB);
  });

  test('items already deleted or queued by lineage are not counted again by the sweep', () => {
    const s = freshStore();
    const secret = user(s.db, s.session, '我前任叫小雨');
    const cited = createItem(s.db, { partition: 'user', kind: 'fact', gist: '用户的前任叫小雨', importance: 2, source_type: 'user_stated', evidence: [secret.record_id] });
    const r = forgetRecords(s.db, [secret.record_id]);
    assert.equal(r.itemsDeleted, 1);
    assert.equal(r.itemsQueuedBySweep, 0);
    assert.equal(gistOf(s.db, cited.item_id), undefined);
  });

  test('pinned miss: a paraphrase that shares no unit is not caught (documented limit)', () => {
    const s = copyCase('密室在钟楼背后', '用户知道隐秘房间藏在高塔下');
    const r = forgetRecords(s.db, [s.secret.record_id]);
    assert.equal(r.itemsQueuedBySweep, 0);
    assert.equal(gistOf(s.db, s.item.item_id), '用户知道隐秘房间藏在高塔下');
  });

  test('a record made only of function characters sweeps nothing', () => {
    const s = copyCase('是的，就是这个了吧', '用户觉得这个方案可行');
    assert.equal(forgetRecords(s.db, [s.secret.record_id]).itemsQueuedBySweep, 0);
  });
});

// A 30-item store of ordinary memory (invented). Each item cites its own record.
const FIXTURE: [string, string][] = [
  ['我在马德里做UI设计', '用户在马德里做UI设计'],
  ['我周六一般去攀岩', '用户周六常去攀岩'],
  ['我不吃香菜', '用户不吃香菜'],
  ['我早上只喝美式', '用户早上喝美式咖啡'],
  ['我养了一只橘猫叫年糕', '用户养了橘猫年糕'],
  ['我对青霉素过敏', '用户青霉素过敏'],
  ['我妈妈下个月生日', '用户的妈妈下个月过生日'],
  ['我在学西班牙语，B1了', '用户的西班牙语是B1水平'],
  ['回答我的时候简短一点', '回答用户时要简短'],
  ['别在晚上十一点后提醒我工作', '晚上十一点后不提工作提醒'],
  ['我今天要去医院复查', '用户今天要去医院复查'],
  ['我最近睡得不太好', '用户最近睡眠不好'],
  ['我在准备十二月的作品集', '用户在准备十二月的作品集'],
  ['我喜欢听坂本龙一', '用户喜欢坂本龙一的音乐'],
  ['我用的是 Fedora', 'The user runs Fedora'],
  ['我每周三晚上踢球', '用户每周三晚上踢球'],
  ['我弟弟在柏林读书', '用户的弟弟在柏林读书'],
  ['我不喜欢被叫全名', '不要叫用户全名'],
  ['我心情不好的时候喜欢散步', '用户心情不好时会去散步'],
  ['我家阳台种了薄荷', '用户在阳台种薄荷'],
  ['我在存钱买一台相机', '用户在存钱买相机'],
  ['我讨厌开视频会议', '用户不喜欢视频会议'],
  ['我周末想去托莱多', '用户计划周末去托莱多'],
  ['我的工位靠窗', '用户的工位靠窗'],
  ['我晚饭一般七点吃', '用户晚饭七点左右'],
  ['我最近在读《百年孤独》', '用户在读百年孤独'],
  ['我住的公寓没有电梯', '用户住的公寓没电梯'],
  ['我每天通勤四十分钟', '用户通勤四十分钟'],
  ['我是左撇子', '用户是左撇子'],
  ['今天的会开得很好', '用户觉得今天的会开得不错'],
];

describe('M-fix-10 sweep: spurious tombstones on a generic forget', () => {
  test('forgetting "我今天心情很好" tombstones at most 3 of 30 unrelated items', () => {
    const { db, session } = freshStore();
    const ids: string[] = [];
    for (const [rec, gist] of FIXTURE) {
      const r = user(db, session, rec);
      ids.push(createItem(db, { partition: 'user', kind: 'fact', gist, importance: 2, source_type: 'user_stated', evidence: [r.record_id] }).item_id);
    }
    const g = user(db, session, '我今天心情很好');
    const r = forgetRecords(db, [g.record_id]);
    const hit = ids.filter((id) => gistOf(db, id) === TOMB);
    console.log(`# fix10 generic forget: ${hit.length}/30 tombstoned (${r.sweepHits.map((h) => `${h.unit_kind}:${h.unit_len}`).join(', ')})`);
    assert.equal(hit.length, r.itemsQueuedBySweep);
    assert.ok(hit.length <= 3, `${hit.length} tombstoned`);
  });

  test('the DF filter: a unit in more than 30% of ≥ 5 documents is not used; forget_sweep_df_max = 1 turns it off', () => {
    const build = () => {
      const { db, session } = freshStore();
      const ids: string[] = [];
      for (let i = 0; i < 8; i++) {
        // Records with other words (M-fix-13): a unit a surviving record holds is skipped before the DF filter.
        const r = user(db, session, `第${i}件事`);
        ids.push(createItem(db, { partition: 'user', kind: 'fact', gist: `用户的周末计划第${i}条`, importance: 2, source_type: 'user_stated', evidence: [r.record_id] }).item_id);
      }
      return { db, ids, g: user(db, session, '这个周末计划取消') };
    };
    const a = build();
    assert.equal(forgetRecords(a.db, [a.g.record_id]).itemsQueuedBySweep, 0, '周末 / 末计 / 计划 are in 8 of 16 other documents');
    const b = build();
    assert.equal(forgetRecords(b.db, [b.g.record_id], 'user', { sweepDfMax: 1 }).itemsQueuedBySweep, 8);
  });
});

describe('M-fix-10 sweep: CLI', () => {
  test('forget record prints the sweep count, unit length and kind, and the paraphrase reminder; no unit text', async () => {
    const s = copyCase('我前任叫小雨', '用户提到小雨');
    s.db.close();
    let out = '';
    const code = await runCli(['--db', s.path, 'forget', 'record', s.secret.record_id, '--yes'], {
      out: (t) => void (out += t),
      err: (t) => void (out += t),
      confirm: async () => true,
      env: {},
    });
    assert.equal(code, 0);
    assert.match(out, /found by the forget-time sweep[^\n]*: 1/);
    assert.match(out, new RegExp(`${s.item.item_id}.*2-char cjk`));
    assert.match(out, /paraphrase/i);
    assert.match(out, /inspect items --text/);
    assert.ok(!out.includes('小雨'), out);
    assert.equal(diskHits(s.path, '小雨'), 0);
  });
});

export type { ForgetResult };
