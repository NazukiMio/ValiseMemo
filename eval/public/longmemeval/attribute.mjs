// Failure attribution (docs/07 §7.8 rule 5) for a wrong answer, from the store and the recall observations.
//   a: evidence never became an item      b: item exists but was not a recall candidate
//   c: candidate rejected (reason named)  d: evidence item was in context, answer still wrong
//   abstention: wrong answer on an abstention question (no evidence session to trace)
const ITEMS_FROM_SESSIONS = `SELECT DISTINCT e.item_id FROM item_evidence e
       JOIN records r ON r.record_id = e.record_id
       JOIN sessions s ON s.session_id = r.session_id
       JOIN items i ON i.item_id = e.item_id
      WHERE s.host_session_id IN (SELECT value FROM json_each(?))`;

/** The dataset's has_answer turns of the evidence sessions: [{session, text}]. */
export function answerTurns(q) {
  const out = [];
  q.haystack_sessions.forEach((turns, i) => {
    if (!q.answer_session_ids.includes(q.haystack_session_ids[i])) return;
    for (const t of turns) if (t.has_answer) out.push({ session: q.haystack_session_ids[i], text: String(t.content).trim() });
  });
  return out;
}

/**
 * Items whose evidence includes a has_answer turn's record (turn level). When no has_answer turn can be matched
 * to a stored record (redaction changed the text, or the field is absent), falls back to every item evidenced by
 * any record of the evidence sessions (session level). Returns { ids, granularity }.
 */
export function evidenceItems(db, q) {
  const turns = answerTurns(q);
  if (turns.length) {
    const ids = new Set();
    const find = db.prepare(
      `SELECT DISTINCT e.item_id FROM item_evidence e
         JOIN records r ON r.record_id = e.record_id
         JOIN sessions s ON s.session_id = r.session_id
         JOIN items i ON i.item_id = e.item_id
        WHERE s.host_session_id = ? AND trim(r.content) = ?`,
    );
    let matched = false;
    const rec = db.prepare('SELECT 1 FROM records r JOIN sessions s ON s.session_id = r.session_id WHERE s.host_session_id = ? AND trim(r.content) = ?');
    for (const t of turns) {
      if (rec.get(t.session, t.text)) matched = true;
      for (const row of find.all(t.session, t.text)) ids.add(row.item_id);
    }
    if (matched) return { ids: [...ids], granularity: 'turn' };
  }
  return { ids: evidenceItemIds(db, q.answer_session_ids), granularity: 'session' };
}

export function evidenceItemIds(db, answerSessionIds) {
  if (!answerSessionIds.length) return [];
  return db.prepare(ITEMS_FROM_SESSIONS).all(JSON.stringify(answerSessionIds)).map((r) => r.item_id);
}

export function injectedItemIds(db, injectionId, profileItemIds) {
  const row = db.prepare('SELECT item_ids FROM injections WHERE injection_id = ?').get(injectionId);
  const shown = row ? JSON.parse(row.item_ids).map((x) => (typeof x === 'string' ? x : x.item_id)) : [];
  return new Set([...shown, ...profileItemIds]);
}

export function attribute({ db, q, ask }) {
  if (String(q.question_id).endsWith('_abs')) return { class: 'abstention', evidenceItems: 0 };
  const { ids: evidence, granularity } = evidenceItems(db, q);
  if (!evidence.length) return { class: 'a', evidenceItems: 0, granularity };
  const injected = injectedItemIds(db, ask.injectionId, ask.profileItemIds);
  const inContext = evidence.filter((id) => injected.has(id));
  if (inContext.length) return { class: 'd', evidenceItems: evidence.length, inContext: inContext.length, granularity };
  const candidates = new Set(ask.observations.filter((o) => o.stage === 'candidate').map((o) => o.item_id));
  const asCandidate = evidence.filter((id) => candidates.has(id));
  if (!asCandidate.length) return { class: 'b', evidenceItems: evidence.length, granularity };
  const gate = new Map(ask.observations.filter((o) => o.stage === 'gate').map((o) => [o.item_id, o.decision]));
  const reasons = [...new Set(asCandidate.map((id) => gate.get(id) ?? 'unknown'))].sort();
  // A passed gate that still did not reach the context was cut by ranking or the token budget.
  return { class: 'c', evidenceItems: evidence.length, granularity, reasons: reasons.map((r) => (r === 'pass' ? 'budget_or_rank' : r)) };
}
