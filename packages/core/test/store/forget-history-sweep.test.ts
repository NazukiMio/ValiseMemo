import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { frozenProfile, PROFILE_DIRTY } from '../../src/compile/profile.ts';
import { runCli } from '../../src/control/cli.ts';
import { getInjection, listQueue } from '../../src/control/inspect.ts';
import { auditFor } from '../../src/store/audit.ts';
import { getFlag } from '../../src/store/db.ts';
import { forgetGeneration, forgetRecords } from '../../src/store/forget.ts';
import { latestSnapshot, recordFeedback, saveSnapshot } from '../../src/store/injections.ts';
import { createItem, evidenceOf, getItem, updateItem } from '../../src/store/items.ts';
import { preTurn } from '../../src/service/turn.ts';
import { addFrom, batchCompile, freshStore, sessionStart, userSays } from '../helpers.ts';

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
  const secret = userSays(db, session, '邻居叫澹汀，珂芷也认识。另一个名字是霁甫。');
  const reminder = userSays(db, session, '每周一提醒我给窗边植物浇水。');
  const other = userSays(db, session, '我认识珂芷，她周六攀岩。');
  const control = createItem(db, {
    partition: 'user', kind: 'fact', gist: '珂芷周六去攀岩', importance: 3, source_type: 'user_stated', evidence: [other.record_id],
  });
  const controlSnapshot = saveSnapshot(db, control.gist, [control.item_id], 12);
  const controlTurn = preTurn(db, { session_id: session, text: '珂芷去哪儿攀岩？', snapshot_id: controlSnapshot });
  assert.ok(controlTurn.injection_id);
  assert.match(controlTurn.rendered, /珂芷/);
  const controlFeedback = recordFeedback(db, {
    session_id: session, injection_id: controlTurn.injection_id, text: '珂芷的记录正确。我还想说说霁甫。',
  });

  const oldGist = '每周一提醒用户和澹汀一起给窗边植物浇水';
  batchCompile(db, ({ records }) => ({
    changes: [addFrom(records, 'r', oldGist, '每周一提醒我给窗边植物浇水', { kind: 'directive', importance: 4 })],
    profile: ['r', control.item_id],
  }));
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
  recordFeedback(db, { session_id: session, injection_id: cleanTurn.injection_id, text: '画像里还留着澹汀的名字。' });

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
    feedback: Number(db.prepare('SELECT count(*) AS n FROM feedback WHERE instr(text, ?) > 0').get(forgotten)?.n),
    dbWalShm: diskCopies(path, forgotten),
  };
  t.diagnostic(`Retired literal copies after forgetting: ${JSON.stringify(remaining)}`);
  assert.deepEqual(remaining, { snapshots: 0, injections: 0, audit: 0, feedback: 0, dbWalShm: [0, 0, 0] });
  assert.deepEqual(
    [res.snapshotsDropped, res.injectionsDropped, res.feedbackDropped],
    [1, 1, 2],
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
  const unrelatedFeedback = db.prepare('SELECT text FROM feedback WHERE feedback_id = ?').get(controlFeedback.feedback_id);
  assert.match(String(unrelatedFeedback?.text), /霁甫/, 'an unsupported unit in feedback on an unaffected snapshot stays');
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
  // The compile's own audit row survives the sweep and holds no forgotten text (was `inspect compile-calls`).
  const batchRows = db.prepare("SELECT after FROM audit_log WHERE action = 'experience_batch'").all() as { after: string }[];
  assert.equal(batchRows.length, 1);
  assert.ok(!batchRows[0]!.after.includes(forgotten));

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


const now = Date.UTC(2026, 9, 19, 12) / 1000;
const cleanGist = '值班轮转按周期安排';
const cleanCondition = '排班生效时';

function makeRotation(unitDays: number, label: string): string {
  return JSON.stringify({
    shape: 'rotation', anchor: '2026-10-19', unit_days: unitDays, phases: [{ label, units: 2 }],
  });
}

for (const [unitDays, position, asException] of [[1, 'day', true], [7, 'week', false], [14, '14-day block', false]] as const) {
  test(`forget ignores a generated ${position} position and preserves the unrelated injection and feedback`, () => {
    const { db, session } = freshStore();
    const forgotten = userSays(db, session, `我想忘掉学习卡上的英文 today 和 ${position.replace(/^\d+-/, '')}。还有那次排晚场。`);
    const evidence = userSays(db, session, '值班轮转有固定安排。');
    const parent = asException ? createItem(db, {
      partition: 'user', kind: 'fact', gist: '值班轮转有固定安排', source_type: 'user_stated', evidence: [evidence.record_id],
    }) : undefined;
    const rule = createItem(db, {
      partition: 'user', kind: 'rule', gist: cleanGist, detail: makeRotation(unitDays, '晚班'), condition: cleanCondition,
      source_type: 'user_stated', evidence: [evidence.record_id], parent_id: parent?.item_id,
    });
    const turn = preTurn(db, { session_id: session, text: '值班轮转怎么安排？', now, config: { timezone: 'UTC' } });
    assert.ok(turn.injection_id);
    assert.ok(turn.rendered.includes(`[${asException ? 'exception' : 'rule'}] ${cleanGist} => today: 晚班 (${position} 1 of 2) | if: ${cleanCondition}`));
    const feedback = recordFeedback(db, { session_id: session, injection_id: turn.injection_id, text: '值班答案很清楚。' });

    const result = forgetRecords(db, [forgotten.record_id]);
    assert.equal(result.records, 1);
    assert.equal(result.itemsQueuedBySweep, 0);
    assert.equal(result.injectionsDropped, 0);
    assert.equal(result.feedbackDropped, 0);
    assert.equal(getItem(db, rule.item_id)?.gist, rule.gist);
    assert.equal(getInjection(db, turn.injection_id)?.rendered, turn.rendered);
    assert.equal(db.prepare('SELECT injection_id FROM feedback WHERE feedback_id = ?').get(feedback.feedback_id)?.injection_id, turn.injection_id);
  });
}

for (const [field, gist, label, condition] of [
  ['gist', cleanGist + '，旧名称是 week', '晚班', cleanCondition],
  ['phase label', cleanGist, 'week 晚班', cleanCondition],
  ['condition', cleanGist, '晚班', 'week 字样出现后'],
  ['ambiguous legacy gist', cleanGist + ' => today: week 轮班', '晚班', cleanCondition],
  ['condition with a legacy display lookalike', cleanGist, null, '备注写作 => today: 晚班 (week 1 of 2)'],
] as const) {
  test(`forget removes the genuine retired unit in a rule's ${field} and deletes its feedback`, () => {
    const { db, session } = freshStore();
    const forgotten = userSays(db, session, '培训卡上的词是 week。');
    const evidence = userSays(db, session, '值班轮转有固定安排。');
    const rule = createItem(db, {
      partition: 'user', kind: 'rule', gist, detail: label === null ? undefined : makeRotation(7, label), condition,
      source_type: 'user_stated', evidence: [evidence.record_id],
    });
    const turn = preTurn(db, { session_id: session, text: '值班轮转怎么安排？', now, config: { timezone: 'UTC' } });
    assert.ok(turn.injection_id);
    const display = label === null ? '' : ` => today: ${label} (week 1 of 2)`;
    assert.ok(turn.rendered.includes(`[rule] ${gist}${display} | if: ${condition}`));
    const feedback = recordFeedback(db, { session_id: session, injection_id: turn.injection_id, text: '值班答案需要更新。' });
    const corrected = updateItem(db, rule.item_id, rule.version, {
      gist: cleanGist, detail: makeRotation(7, '晚班'), condition: cleanCondition,
    }, 'user');

    const result = forgetRecords(db, [forgotten.record_id]);
    assert.equal(result.itemsQueuedBySweep, 0);
    assert.equal(result.injectionsDropped, 1);
    assert.equal(result.feedbackDropped, 1);
    assert.deepEqual(getItem(db, corrected.item_id), corrected);
    assert.equal(getInjection(db, turn.injection_id), undefined);
    assert.equal(db.prepare('SELECT 1 FROM feedback WHERE feedback_id = ?').get(feedback.feedback_id), undefined);
  });
}
