import { DatabaseSync } from 'node:sqlite';
import { chineseWords, ftsQueryFor, segmentForIndex } from './tokenize.ts';

export interface IndexHit {
  id: string;
  /** FTS5 bm25 rank, lower (more negative) is better. */
  rank: number;
}

/**
 * A throwaway FTS5 index in a separate in-memory database. The store has no CJK-aware FTS table,
 * and nothing here touches disk, so forgetting leaves no residue. Built per call; the corpora
 * (injectable items, records in a time range) are small enough for that in the MVP.
 */
export class TextIndex {
  readonly #db: DatabaseSync;

  constructor(rows: Iterable<{ id: string; text: string }>, channel: 'bigrams' | 'words' = 'bigrams') {
    this.#db = new DatabaseSync(':memory:');
    this.#db.exec('CREATE VIRTUAL TABLE t USING fts5(body, tokenize = "unicode61 remove_diacritics 0")');
    this.#db.exec('CREATE TABLE ids (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL)');
    const insFts = this.#db.prepare('INSERT INTO t(rowid, body) VALUES (?, ?)');
    const insId = this.#db.prepare('INSERT INTO ids(rowid, id) VALUES (?, ?)');
    this.#db.exec('BEGIN');
    let n = 0;
    for (const r of rows) {
      n++;
      insFts.run(n, channel === 'bigrams' ? segmentForIndex(r.text) : chineseWords(r.text).join(' '));
      insId.run(n, r.id);
    }
    this.#db.exec('COMMIT');
  }

  search(query: string, limit: number): IndexHit[] {
    return this.#search(ftsQueryFor(query), limit);
  }

  searchWords(query: string, limit: number): IndexHit[] {
    const terms = [...new Set(chineseWords(query))];
    return this.#search(terms.map((word) => `"${word}"`).join(' OR '), limit);
  }

  #search(match: string, limit: number): IndexHit[] {
    if (!match) return [];
    return this.#db
      .prepare('SELECT i.id AS id, t.rank AS rank FROM t JOIN ids i ON i.rowid = t.rowid WHERE t MATCH ? ORDER BY t.rank LIMIT ?')
      .all(match, limit) as unknown as IndexHit[];
  }

  close(): void {
    if (this.#db.isOpen) this.#db.close();
  }
}
