import assert from 'node:assert/strict';
import { prefixRule } from '../../packages/core/src/capture/host.ts';
import { PROFILE_DIRTY } from '../../packages/core/src/compile/profile.ts';
import { executeForget } from '../../packages/core/src/control/forget.ts';
import { preTurn, sessionStart } from '../../packages/core/src/hooks.ts';
import { TextIndex } from '../../packages/core/src/retrieve/text-index.ts';
import { estimateTokens } from '../../packages/core/src/retrieve/tokens.ts';
import { openStore, setFlag } from '../../packages/core/src/store/db.ts';
import { saveSnapshot } from '../../packages/core/src/store/injections.ts';
import { createItem, getItem, supersede } from '../../packages/core/src/store/items.ts';
import { appendRecord } from '../../packages/core/src/store/records.ts';
import { DISPLAY_TIME_ZONE, HOST_PREFIX, utcSeconds } from './fixtures.mjs';

export const CONFIG = Object.freeze({ timezone: DISPLAY_TIME_ZONE });

/** Seed a store for an observer. The observer owns the returned database connection. */
export function openScenarioStore(scenario, probe) {
  const db = openStore(':memory:');
  const originalClock = Date.now;
  const itemIds = new Map();
  const nativeIds = new Map();
  const deletedItemIds = [];
  const sessionIds = new Map();
  const events = [...scenario.items, ...(scenario.mutations ?? [])].sort((a, b) => utcSeconds(a.at) - utcSeconds(b.at));
  let now;
  Date.now = () => now * 1000;
  try {
    for (const event of events) {
      now = utcSeconds(event.at);
      if (event.operation === 'forget') {
        const itemId = itemIds.get(event.itemId);
        const result = executeForget(db, { type: 'item', itemId });
        assert.ok(result.itemsDeleted >= 1 && !getItem(db, itemId), `Native forget failed for ${event.itemId}`);
        deletedItemIds.push(event.itemId);
        continue;
      }
      if (event.operation === 'break-link') {
        // Synthesize an imported/legacy gap with the predecessor row still physically present.
        const itemId = itemIds.get(event.itemId);
        const result = db.prepare('UPDATE items SET supersedes_id = NULL WHERE item_id = ? AND supersedes_id IS NOT NULL').run(itemId);
        assert.equal(result.changes, 1, event.itemId);
        continue;
      }

      if (!sessionIds.has(event.at)) {
        const seeded = sessionStart(db, { now, hostSessionId: `${scenario.id}/seed/${event.at}` });
        sessionIds.set(event.at, seeded.session_id);
      }
      const record = appendRecord(db, {
        session_id: sessionIds.get(event.at),
        role: 'user',
        source: 'user',
        content: [event.gist, event.condition, event.detail].filter(Boolean).join('。'),
        ts: now,
      });
      const input = {
        partition: 'user', kind: 'fact', source_type: 'user_stated', evidence: [record.record_id],
        gist: event.gist, detail: event.detail, condition: event.condition, aliases: event.aliases,
        status: event.status, visibility: event.visibility, scope: event.scope,
        valid_from_ts: utcSeconds(event.validFrom ?? event.at),
        ...(event.validTo && { valid_to_ts: utcSeconds(event.validTo) }),
      };
      const row = event.supersedes
        ? supersede(db, itemIds.get(event.supersedes), input, 'user', now)
        : createItem(db, input, 'user');
      itemIds.set(event.id, row.item_id);
      nativeIds.set(row.item_id, event.id);
    }

    // Verify the effective store after native forget and after any synthetic lineage gap.
    const brokenIds = new Set((scenario.mutations ?? []).filter((m) => m.operation === 'break-link').map((m) => m.itemId));
    for (const item of scenario.items) {
      const row = getItem(db, itemIds.get(item.id));
      if (deletedItemIds.includes(item.id)) {
        assert.equal(row, undefined, item.id);
        continue;
      }
      assert.ok(row, `Unexpected deletion of ${item.id}`);
      assert.equal(row.gist, item.gist, `Unexpected rewrite of ${item.id}`);
      const hasPredecessor = item.supersedes && !deletedItemIds.includes(item.supersedes) && !brokenIds.has(item.id);
      assert.equal(row.supersedes_id, hasPredecessor ? itemIds.get(item.supersedes) : null, item.id);
      const next = scenario.items.find((version) => version.supersedes === item.id);
      if (next) {
        assert.equal(row.status, 'superseded', item.id);
        assert.equal(row.valid_to_ts, utcSeconds(next.at), item.id);
      }
    }

    now = utcSeconds(probe.at);
    const profileItems = scenario.items.filter((item) => item.profile);
    const profile = profileItems.map((item) => '- ' + item.gist).join('\n');
    saveSnapshot(db, profile, profileItems.map((item) => itemIds.get(item.id)), estimateTokens(profile));
    // The deterministic snapshot models completed profile compilation after all setup/forget events.
    setFlag(db, PROFILE_DIRTY, '0');
    const session = sessionStart(db, { now, hostSessionId: probe.id });
    const toSemanticId = (nativeId) => {
      assert.ok(nativeIds.has(nativeId), 'Unexpected native item ID');
      return nativeIds.get(nativeId);
    };
    assert.deepEqual(session.profileItemIds.map(toSemanticId), profileItems.map((item) => item.id), probe.id);
    return { db, now, session, toSemanticId, itemIds, deletedItemIds };
  } catch (error) {
    db.close();
    throw error;
  } finally {
    Date.now = originalClock;
  }
}

/** Run a synchronous comparison against a newly seeded store. */
export function withScenarioStore(scenario, probe, evaluate) {
  const state = openScenarioStore(scenario, probe);
  const originalClock = Date.now;
  Date.now = () => state.now * 1000;
  try {
    return evaluate(state);
  } finally {
    Date.now = originalClock;
    const { db } = state;
    db.close();
  }
}

/** Observe the actual retrieval calls; these wrappers neither rebuild a pool nor affect hit selection. */
function traceRecall(db, call) {
  const fts = new Set();
  const historyPredecessors = new Set();
  const nativeSearch = TextIndex.prototype.search;
  const nativePrepare = db.prepare;
  TextIndex.prototype.search = function (...args) {
    const hits = nativeSearch.apply(this, args);
    for (const { id } of hits) fts.add(id);
    return hits;
  };
  db.prepare = function (sql) {
    const statement = nativePrepare.call(this, sql);
    // recall.ts makes this one read after finding a unique history anchor. It still checks
    // supportsHistoryValue and applies budget after the read. No synthetic chain walk here.
    if (/SELECT \* FROM items WHERE item_id = \? AND kind = 'fact' AND status = 'superseded'/u.test(sql)) {
      const get = statement.get;
      statement.get = function (...args) {
        const row = get.apply(this, args);
        if (row) historyPredecessors.add(row.item_id);
        return row;
      };
    }
    return statement;
  };
  try {
    return { result: call(), fts: [...fts], historyPredecessors: [...historyPredecessors] };
  } finally {
    TextIndex.prototype.search = nativeSearch;
    db.prepare = nativePrepare;
  }
}

export function observeNative(scenario, probe) {
  return withScenarioStore(scenario, probe, ({ db, now, session, toSemanticId, deletedItemIds }) => {
    const { result, fts, historyPredecessors } = traceRecall(db, () => preTurn(db, {
      session_id: session.session_id,
      text: probe.text,
      now,
      config: CONFIG,
      handles: session.handles,
      snapshot_id: session.snapshot_id,
      profileItemIds: session.profileItemIds,
      hostRules: [prefixRule('stress-fixture', HOST_PREFIX)],
    }));
    assert.equal(result.source, probe.trigger, probe.id);
    const log = db.prepare('SELECT item_ids, rendered, snapshot_id FROM injections WHERE injection_id = ?').get(result.injection_id);
    assert.equal(log.snapshot_id, session.snapshot_id, probe.id);
    assert.equal(log.rendered, result.rendered, probe.id);
    const logged = JSON.parse(log.item_ids);
    const semanticIds = (ids) => ids.map(toSemanticId).sort();
    const recallItemIds = semanticIds(logged.map((item) => item.item_id));
    const profileItemIds = semanticIds(session.profileItemIds);
    const contextGistByItemId = {};
    for (const item of scenario.items) {
      const context = recallItemIds.includes(item.id) ? log.rendered : profileItemIds.includes(item.id) ? session.profile : null;
      if (context === null) continue;
      assert.ok(context.includes(item.gist), `Missing rendered gist for ${item.id} in ${probe.id}`);
      contextGistByItemId[item.id] = item.gist;
    }
    return {
      ftsItemIds: semanticIds(fts),
      historyPredecessorItemIds: semanticIds(historyPredecessors),
      recallItemIds,
      privateRecallItemIds: semanticIds(logged.filter((item) => item.visibility === 'private').map((item) => item.item_id)),
      profileItemIds,
      contextGistByItemId,
      deletedItemIds: [...deletedItemIds].sort(),
    };
  });
}
