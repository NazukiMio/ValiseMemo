// Offline stub: deterministic compile replies, answers and judge verdicts. No network, no keys.
import { parseJsonReply } from './chain.mjs';
import { currentQuestion, summarizeCalls } from './calllog.mjs';

const tokens = (s) => new Set(String(s).toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);

export class StubChain {
  constructor({ onRecord } = {}) {
    this.calls = [];
    this.switches = [];
    this.retries = [];
    this.judgeProvider = 'stub';
    this.onRecord = onRecord;
  }
  halt() {}
  #log(task) {
    const rec = { at: new Date().toISOString(), question_id: currentQuestion(), task, provider: 'stub', model: 'stub', ms: 0, tokens: { input: null, output: null }, cost: 0, outcome: 'ok' };
    this.calls.push(rec);
    this.onRecord?.('call', rec);
  }

  /** Compile: one fact candidate per user record line; merges are always "unrelated". */
  async complete(req) {
    this.#log('compile');
    if (req.task === 'extract') {
      const candidates = [...req.user.matchAll(/^\[(\S+)\] user\/user: (.+)$/gm)].map((m) => ({
        partition: 'user', kind: 'fact', gist: m[2].slice(0, 110), detail: null, condition: null, importance: 3,
        evidence: [m[1]], source: 'user_stated', negative: false, assistant_action_claim: false, category: null,
      }));
      return { candidates };
    }
    if (req.task === 'merge') return { relation: 'unrelated', target: null };
    if (req.task === 'profile') return { profile: 'Stub profile.' };
    return { gist: 'stub', detail: null };
  }

  /** Answers with the context line that shares the most words with the question, or "I don't know". */
  async answer({ user }) {
    this.#log('answer');
    const q = /Question:\s*(.+)$/m.exec(user)?.[1] ?? '';
    const qt = tokens(q);
    let best = ['', 0];
    for (const line of user.split('\n')) {
      if (/^Question:/.test(line)) continue;
      const score = [...tokens(line)].filter((t) => qt.has(t)).length;
      if (score > best[1]) best = [line, score];
    }
    return best[1] >= 2 ? best[0] : "I don't know.";
  }

  /** Verdict is yes when the gold answer text appears in the answer. Prompt format: see judge.mjs stubPrompt. */
  async judge({ user }) {
    this.#log('judge');
    const gold = /Gold: (.*)/.exec(user)?.[1] ?? '';
    const resp = /Response: (.*)/s.exec(user)?.[1] ?? '';
    return /Abstain: true/.test(user) ? (/don't know|do not know|not mentioned/i.test(resp) ? 'yes' : 'no') : (resp.toLowerCase().includes(gold.toLowerCase()) && gold ? 'yes' : 'no');
  }

  summary() {
    return { ...summarizeCalls(this.calls.map((c) => ({ event: 'call', ...c }))), judgeProvider: 'stub' };
  }
}
export { parseJsonReply };
