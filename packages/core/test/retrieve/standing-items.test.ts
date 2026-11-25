// Standing items: budget, scope and which turns count (moved by RETIRE-1 from v1-abort-retry N1/N2; the v1
// sessionStart there only opened a fresh session, so it is openSession now). Retrieval only, no compile.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { prefixRule } from '../../src/capture/host.ts';
import { estimateTokens } from '../../src/retrieve/tokens.ts';
import { type Db } from '../../src/store/db.ts';
import { createItem } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { preTurn } from '../../src/service/turn.ts';
import { freshStore } from '../helpers.ts';

const config = { timezone: 'UTC' };
const user = (db: Db, session: string, content: string, ts?: number) =>
  appendRecord(db, { session_id: session, role: 'user', source: 'user', content, ...(ts !== undefined && { ts }) });

describe('N1/N2: standing items have a budget, a scope and count only user turns', () => {
  function seedDirectives(db: Db, n: number, session: string) {
    for (let i = 0; i < n; i++) {
      const r = user(db, session, `以后第${i}条规矩是回答时附带编号${i}并且保持简短清楚`);
      createItem(db, { partition: 'user', kind: 'directive', gist: `回答时附带编号${i}并且保持简短清楚，不要绕弯子`, importance: 3, source_type: 'user_stated', status: 'confirmed', evidence: [r.record_id] }, 'user');
    }
  }

  test('40 standing directives: the block stays within the standing budget and count', () => {
    const { db, session } = freshStore();
    seedDirectives(db, 40, session);
    const s = { session_id: openSession(db, 'h2') };
    const r = preTurn(db, { session_id: s.session_id, text: '早上好', config: { ...config, retrieval_budget_tokens: 200 } });
    const shown = (r.rendered.match(/编号\d+/g) ?? []).length;
    assert.ok(shown > 0 && shown <= 8, `shown ${shown}`);
    assert.ok(estimateTokens(r.rendered) <= 200 + 400 + 50, `tokens ${estimateTokens(r.rendered)}`);
  });

  test('a standing item scoped to a project does not show in an unrelated session', () => {
    const { db, session } = freshStore();
    const rec = user(db, session, '在秘密项目里回答一律用代号');
    createItem(db, { partition: 'user', kind: 'directive', gist: '在秘密项目里回答一律用代号', importance: 3, source_type: 'user_stated', status: 'confirmed', scope: 'project:secret', evidence: [rec.record_id] }, 'user');
    const s = { session_id: openSession(db, 'h2') };
    const r = preTurn(db, { session_id: s.session_id, text: '早上好', config });
    assert.doesNotMatch(r.rendered, /代号/);
  });

  test('host-text turns do not use up the first-K standing slots', () => {
    const { db, session } = freshStore();
    const rec = user(db, session, '以后回答先给结论');
    createItem(db, { partition: 'user', kind: 'directive', gist: '回答用户时先给结论', importance: 3, source_type: 'user_stated', status: 'confirmed', evidence: [rec.record_id] }, 'user');
    const s = { session_id: openSession(db, 'h2') };
    const cron = [prefixRule('cron', '[cron]')];
    for (let i = 0; i < 5; i++) preTurn(db, { session_id: s.session_id, text: `[cron] 每日检查 ${i}`, config, hostRules: cron });
    const r = preTurn(db, { session_id: s.session_id, text: '早上好', config, hostRules: cron });
    assert.match(r.rendered, /先给结论/);
  });
});
