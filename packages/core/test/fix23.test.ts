import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  auditFor, compile, createItem, evidenceOf, forgetGeneration, forgetRecords, frozenProfile, getFlag, getInjection,
  getItem, latestSnapshot, listQueue, preTurn, PROFILE_DIRTY, recordFeedback, runCli, saveSnapshot, sessionStart, updateItem,
} from '../src/index.ts';
import { freshStore, userSays } from './helpers.ts';

const forgotten = '澹汀';
const supported = '珂芷';

function diskCopies(path: string, text: string) {
  const needle = Buffer.from(text, 'utf8');
  return ['', '-wal', '-shm'].map((suffix) => {
    const filename = path + suffix;
    if (!existsSync(filename)) return 0;
    const bytes = readFileSync(filename);
    let copies = 0;
    for (let pos = bytes.indexOf(needle); pos !== -1; pos = bytes.indexOf(needle, pos + needle.length)) copies++;
    return copies;
  });
}

test('forget sweeps retired literal copies while keeping the corrected item and independently supported history', async (t) => {
  const { db, path, session } = freshStore();
  const secret = userSays(db, session, '邻居叫澹汀，珂芷也认识。');
  const reminder = userSays(db, session, '每周一提醒我给窗边植物浇水。');
  const other = userSays(db, session, '我认识珂芷，她周六攀岩。');
  const control = createItem(db, {
    partition: 'user', kind: 'fact', gist: '珂芷周六去攀岩', importance: 3, source_type: 'user_stated', evidence: [other.record_id],
  });
  const controlSnapshot = saveSnapshot(db, control.gist, [control.item_id], 12);
  const controlTurn = preTurn(db, { session_id: session, text: '珂芷去哪儿攀岩？', snapshot_id: controlSnapshot });
  assert.ok(controlTurn.injection_id);
  assert.match(controlTurn.rendered, /珂芷/);
  const controlFeedback = recordFeedback(db, { session_id: session, injection_id: controlTurn.injection_id, text: '珂芷的记录正确。' });

  const oldGist = '每周一提醒用户和澹汀一起给窗边植物浇水';
  await compile(db, {
    async complete(req) {
      if (req.task === 'extract') {
        const row = /^\[(r\d+)\] user\/user: 每周一提醒我给窗边植物浇水。/m.exec(req.user);
        assert.ok(row);
        return {
          candidates: [{ partition: 'user', kind: 'directive', gist: oldGist, importance: 4, source: 'user_stated', evidence: [row[1]] }],
        };
      }
      if (req.task === 'merge') return { relation: 'unrelated', target: null };
      return { profile: oldGist + '\n' + control.gist };
    },
  });
  const item = db.prepare('SELECT item_id FROM items WHERE gist = ?').get(oldGist) as { item_id: string } | undefined;
  assert.ok(item);
  const previous = getItem(db, item.item_id)!;
  assert.deepEqual(evidenceOf(db, item.item_id).map((row) => row.record_id), [reminder.record_id]);

  const oldSnapshot = latestSnapshot(db);
  assert.ok(oldSnapshot);
  assert.match(oldSnapshot.content, /澹汀/);
  assert.deepEqual(new Set(oldSnapshot.item_ids), new Set([item.item_id, control.item_id]));
  const oldTurn = preTurn(db, { session_id: session, text: '自行车怎么打气？' });
  assert.ok(oldTurn.injection_id);
  assert.match(oldTurn.rendered, /澹汀/);
  recordFeedback(db, { session_id: session, injection_id: oldTurn.injection_id, text: '澹汀的提醒需要改。' });

  const cleanTurn = preTurn(db, {
    session_id: session, text: '今天适合骑车吗？', snapshot_id: oldSnapshot.snapshot_id, profileItemIds: oldSnapshot.item_ids,
  });
  assert.ok(cleanTurn.injection_id);
  assert.doesNotMatch(cleanTurn.rendered, /澹汀/);
  const cleanFeedback = recordFeedback(db, { session_id: session, injection_id: cleanTurn.injection_id, text: '这一轮的回答可以。' });

  const corrected = updateItem(db, item.item_id, previous.version, { gist: '每周一提醒用户给窗边植物浇水' }, 'user');
  const before = auditFor(db, item.item_id).find((row) => row.action === 'update');
  assert.ok(before);
  assert.ok(before.before?.includes(forgotten));
  assert.match(frozenProfile(db).profile, /澹汀/, 'the saved snapshot is still used before forget');
  assert.ok(diskCopies(path, forgotten).some((copies) => copies > 0));

  const generation = forgetGeneration(db);
  const res = forgetRecords(db, [secret.record_id]);
  assert.equal(res.records, 1);
  assert.equal(res.itemsDeleted, 0);
  assert.equal(res.itemsQueuedBySweep, 0);
  assert.equal(res.itemsQueuedForRewrite, 0);
  assert.equal(res.residueMayRemain, false);
  assert.equal(forgetGeneration(db), generation + 1);
  assert.ok(res.sweepUnitsSupported > 0);
  assert.doesNotMatch(JSON.stringify(res), /澹汀|珂芷/);

  const remaining = {
    snapshots: Number(db.prepare('SELECT count(*) AS n FROM profile_snapshots WHERE instr(content, ?) > 0').get(forgotten)?.n),
    injections: Number(db.prepare('SELECT count(*) AS n FROM injections WHERE instr(rendered, ?) > 0').get(forgotten)?.n),
    audit: Number(db.prepare('SELECT count(*) AS n FROM audit_log WHERE instr(before, ?) > 0 OR instr(after, ?) > 0').get(forgotten, forgotten)?.n),
    dbWalShm: diskCopies(path, forgotten),
  };
  t.diagnostic(`Retired literal copies after forgetting: ${JSON.stringify(remaining)}`);
  assert.deepEqual(remaining, { snapshots: 0, injections: 0, audit: 0, dbWalShm: [0, 0, 0] });
  assert.deepEqual(
    [res.snapshotsDropped, res.injectionsDropped, res.feedbackDropped],
    [1, 1, 1],
  );
  assert.equal(getFlag(db, PROFILE_DIRTY), '1');
  assert.deepEqual(getItem(db, corrected.item_id), corrected);
  assert.equal(getItem(db, control.item_id)?.gist, control.gist);
  assert.deepEqual(listQueue(db), []);
  assert.equal(latestSnapshot(db)?.snapshot_id, controlSnapshot);
  assert.ok(latestSnapshot(db)?.content.includes(supported));

  const edit = auditFor(db, item.item_id).find((row) => row.action === 'update');
  assert.equal(edit?.before, null);
  assert.equal(edit?.after, before.after);
  assert.equal(getInjection(db, oldTurn.injection_id), undefined);
  assert.equal(getInjection(db, cleanTurn.injection_id)?.snapshot_id, null);
  assert.equal(getInjection(db, controlTurn.injection_id)?.snapshot_id, controlSnapshot);
  assert.deepEqual(
    (db.prepare('SELECT feedback_id FROM feedback').all() as { feedback_id: string }[]).map((row) => row.feedback_id).sort(),
    [cleanFeedback.feedback_id, controlFeedback.feedback_id].sort(),
  );

  const next = sessionStart(db);
  assert.equal(next.snapshot_id, null);
  assert.ok(next.profile.includes(corrected.gist));
  assert.ok(next.profile.includes(control.gist));
  assert.doesNotMatch(next.profile, /澹汀/);

  async function inspect(...args: string[]) {
    let output = '';
    await runCli(['--db', path, 'inspect', ...args], {
      out: (text) => void (output += text),
      err: (text) => void (output += text),
      confirm: async () => true,
      env: {},
    });
    assert.doesNotMatch(output, /澹汀/);
    return output;
  }
  assert.ok((await inspect('item', item.item_id)).includes(corrected.gist));
  assert.match(await inspect('injection', oldTurn.injection_id), /Injection not found/);
  assert.ok((await inspect('profile')).includes(corrected.gist));
  assert.match(await inspect('compile-calls'), /total calls: [1-9]/);

  db.close();
  assert.deepEqual(diskCopies(path, forgotten), [0, 0, 0]);
});


test('the history sweep decodes audit text and skips stored format labels', () => {
  const { db, session } = freshStore();
  const secret = userSays(db, session, '联系人叫澹汀。标签用 memory、recalled、a1、directive、gist。');
  const reminder = userSays(db, session, '请提醒我每周三整理花架。');
  const item = createItem(db, {
    partition: 'user', kind: 'directive', gist: '每周三整理花架', detail: '澹\n汀', importance: 3,
    source_type: 'user_stated', evidence: [reminder.record_id],
  });
  const corrected = updateItem(db, item.item_id, item.version, { gist: '每周三擦洗花架', detail: '下雨时在门边整理' }, 'user');
  const turn = preTurn(db, { session_id: session, text: '今天适合骑车吗？' });
  assert.ok(turn.injection_id);
  assert.match(turn.rendered, /<memory now=.*\n<recalled>\n- #a1 \[directive\]/);

  const res = forgetRecords(db, [secret.record_id]);
  assert.equal(res.itemsQueuedBySweep, 0);
  assert.equal(res.injectionsDropped, 0);
  assert.equal(getInjection(db, turn.injection_id)?.rendered, turn.rendered);
  const edit = auditFor(db, item.item_id).find((row) => row.action === 'update');
  assert.equal(edit?.before, null);
  assert.deepEqual(JSON.parse(edit?.after ?? 'null'), { gist: corrected.gist, detail: corrected.detail });
});
