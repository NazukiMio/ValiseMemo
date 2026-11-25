// Day boundary and CLI time parsing (moved verbatim by RETIRE-1 from the v1 compile tests, where they had lived
// for historical reasons: v1-hardening F11 / F14, v1-abort-retry N11). Nothing here depends on compile.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { checkRollover } from '../../src/capture/rollover.ts';
import { parseTime } from '../../src/control/cli.ts';
import { ConfigError, resolveConfig } from '../../src/retrieve/config.ts';
import { type Db } from '../../src/store/db.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { preTurn } from '../../src/service/turn.ts';
import { freshStore } from '../helpers.ts';

describe('F11: day boundary on the wall clock (DST) and config validation', () => {
  const MADRID = { timezone: 'Europe/Madrid' };
  const NO_IDLE = { idle_rollover_seconds: 10 * 24 * 3600 };
  const at = (iso: string) => Date.parse(iso) / 1000;

  function sessionWithLastUser(db: Db, ts: number): string {
    const sid = openSession(db, 'h', ts - 60);
    appendRecord(db, { session_id: sid, role: 'user', source: 'user', content: '晚上好', ts });
    return sid;
  }

  test('2026-10-25 (DST ends): 03:30 local still belongs to the 24th; 04:00 rolls', () => {
    const { db } = freshStore();
    const sid = sessionWithLastUser(db, at('2026-10-24T23:00:00Z')); // 01:00 CEST on the 25th = the 24th's program day
    assert.equal(checkRollover(db, sid, { now: at('2026-10-25T02:30:00Z'), config: MADRID, rollover: NO_IDLE }), null, '03:30 CET');
    assert.equal(checkRollover(db, sid, { now: at('2026-10-25T03:00:00Z'), config: MADRID, rollover: NO_IDLE }), 'day_boundary', '04:00 CET');
  });

  test('2026-03-29 (DST starts): 04:30 local rolls', () => {
    const { db } = freshStore();
    const sid = sessionWithLastUser(db, at('2026-03-28T21:00:00Z')); // 22:00 CET on the 28th
    assert.equal(checkRollover(db, sid, { now: at('2026-03-29T01:30:00Z'), config: MADRID, rollover: NO_IDLE }), null, '03:30 CEST');
    assert.equal(checkRollover(db, sid, { now: at('2026-03-29T02:30:00Z'), config: MADRID, rollover: NO_IDLE }), 'day_boundary', '04:30 CEST');
  });

  test('a bad timezone or day_boundary_hour is a ConfigError at config time, not a RangeError per turn', () => {
    assert.throws(() => resolveConfig({ timezone: 'Mars/Olympus_Mons' }), ConfigError);
    for (const h of [24, -1, 1.5]) assert.throws(() => resolveConfig({ day_boundary_hour: h }), ConfigError, String(h));
    const { db, session } = freshStore();
    assert.throws(() => preTurn(db, { session_id: session, text: '你好', config: { timezone: 'Nowhere/City' } }), ConfigError);
    assert.doesNotThrow(() => resolveConfig({ timezone: 'Europe/Madrid', day_boundary_hour: 0 }));
  });
});

describe('F14: CLI dates are local midnight in the configured timezone', () => {
  test('YYYY-MM-DD in Europe/Madrid, across DST', () => {
    assert.equal(parseTime('2026-11-18', '--from', 'Europe/Madrid'), Date.parse('2026-11-17T23:00:00Z') / 1000);
    assert.equal(parseTime('2026-03-29', '--from', 'Europe/Madrid'), Date.parse('2026-03-28T23:00:00Z') / 1000);
    assert.equal(parseTime('2026-07-01', '--from', 'Europe/Madrid'), Date.parse('2026-06-30T22:00:00Z') / 1000);
    assert.equal(parseTime('2026-11-18', '--from', 'UTC'), Date.parse('2026-11-18T00:00:00Z') / 1000);
    assert.equal(parseTime('1763424000', '--from', 'Europe/Madrid'), 1763424000, 'epoch seconds untouched');
  });
});

describe('N11: CLI time edges', () => {
  test('a date without a local midnight gives the first valid instant of that day', () => {
    // America/Santiago: 2026-09-06 00:00 does not exist (clocks jump to 01:00, UTC-3).
    assert.equal(parseTime('2026-09-06', '--from', 'America/Santiago'), Date.parse('2026-09-06T04:00:00Z') / 1000);
    assert.equal(parseTime('2026-09-07', '--from', 'America/Santiago'), Date.parse('2026-09-07T03:00:00Z') / 1000);
  });

  // Tokyo, not the machine's zone, so the test cannot pass through system-local parsing by accident.
  test('a date-time without an offset is local in the configured zone; an explicit offset stays absolute', () => {
    assert.equal(parseTime('2026-11-18T10:00', '--from', 'Asia/Tokyo'), Date.parse('2026-11-18T01:00:00Z') / 1000);
    assert.equal(parseTime('2026-11-18 10:00:30', '--from', 'Asia/Tokyo'), Date.parse('2026-11-18T01:00:30Z') / 1000);
    assert.equal(parseTime('2026-11-18T10:00Z', '--from', 'Asia/Tokyo'), Date.parse('2026-11-18T10:00:00Z') / 1000);
    assert.equal(parseTime('2026-11-18T10:00+02:00', '--from', 'Asia/Tokyo'), Date.parse('2026-11-18T08:00:00Z') / 1000);
  });
});
