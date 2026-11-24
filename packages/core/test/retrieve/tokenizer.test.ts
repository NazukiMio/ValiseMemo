import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TextIndex } from '../../src/retrieve/text-index.ts';

// Tokenizer comparison on a synthetic Chinese set (written for this test; no real conversations).
// A: SQLite's built-in `trigram` tokenizer, query = OR of all 3-grams of each word run.
// B: character split (every CJK char its own token), query = OR of adjacent-pair phrases + Latin words.

const CORPUS: [string, string][] = [
  ['i01', '用户喜欢喝黑咖啡，不加糖'],
  ['i02', '用户住在上海浦东，通勤坐地铁'],
  ['i03', '交付设计方案时分文档输出，正文不铺垫'],
  ['i04', '汇报先给结论，不要铺垫'],
  ['i05', '用户的猫叫团子，三岁，是只橘猫'],
  ['i06', '每周三晚上要去游泳'],
  ['i07', '用户对花生过敏'],
  ['i08', '在用 Python 写数据分析脚本，偏好 pandas'],
  ['i09', '周末喜欢去爬山，不喜欢人多的路线'],
  ['i10', '项目 Atlas 的发布日期定在十二月五日'],
  ['i11', '母亲生日是三月十二日，要提前订蛋糕'],
  ['i12', '不要在早上八点之前提醒我任何事'],
  ['i13', '偏好深色主题的编辑器界面'],
  ['i14', '最近在学西班牙语，每天练习二十分钟'],
  ['i15', '经常加班，晚上十点之后才吃晚饭'],
  ['i16', '预算有限，买电子产品时优先考虑性价比'],
  ['i17', '讨厌被打断，说话时请等我说完'],
  ['i18', '喜欢读科幻小说，尤其是刘慈欣的作品'],
  ['i19', '开车上班，车是白色的电动车'],
  ['i20', '对话里请使用简体中文，技术名词保留英文'],
  ['i21', 'Prefers meetings to be scheduled in the afternoon'],
  ['i22', '每月十五号还信用卡账单'],
  ['i23', '想把头像换成新的形象图'],
  ['i24', '晚饭后习惯散步半小时'],
  ['i25', '咖啡机坏了，打算下个月买新的'],
];

const QUERIES: [string, string[]][] = [
  ['咖啡', ['i01', 'i25']],
  ['我想喝点咖啡', ['i01', 'i25']],
  ['猫', ['i05']],
  ['我家的猫多大了', ['i05']],
  ['晚上去游泳吗', ['i06']],
  ['我能吃花生酱吗', ['i07']],
  ['帮我写个pandas脚本', ['i08']],
  ['爬山路线推荐', ['i09']],
  ['Atlas 什么时候发布', ['i10']],
  ['生日蛋糕订了吗', ['i11']],
  ['明天早上八点提醒我开会', ['i12']],
  ['编辑器用什么主题', ['i13']],
  ['西班牙语练习', ['i14']],
  ['今晚加班晚饭吃什么', ['i15']],
  ['买什么电子产品比较划算', ['i16']],
  ['别打断我', ['i17']],
  ['推荐几本科幻小说', ['i18']],
  ['今天开车还是坐地铁', ['i19', 'i02']],
  ['用英文回答吗', ['i20']],
  ['信用卡什么时候还', ['i22']],
  ['schedule the meeting in the afternoon', ['i21']],
  ['头像', ['i23']],
  ['散步', ['i24']],
  ['汇报怎么写', ['i04']],
];

function trigramRank(query: string): string[] {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE VIRTUAL TABLE t USING fts5(body, tokenize = 'trigram')");
  db.exec('CREATE TABLE ids (rowid INTEGER PRIMARY KEY, id TEXT)');
  CORPUS.forEach(([id, text], i) => {
    db.prepare('INSERT INTO t(rowid, body) VALUES (?, ?)').run(i + 1, text);
    db.prepare('INSERT INTO ids VALUES (?, ?)').run(i + 1, id);
  });
  const grams = new Set<string>();
  for (const m of query.normalize('NFKC').toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const chars = [...m[0]];
    for (let i = 0; i + 3 <= chars.length; i++) grams.add(chars.slice(i, i + 3).join(''));
  }
  if (grams.size === 0) return [];
  const match = [...grams].map((g) => `"${g}"`).join(' OR ');
  const rows = db.prepare('SELECT i.id AS id FROM t JOIN ids i ON i.rowid = t.rowid WHERE t MATCH ? ORDER BY t.rank').all(match) as { id: string }[];
  db.close();
  return rows.map((r) => r.id);
}

function charSplitRank(query: string): string[] {
  const idx = new TextIndex(CORPUS.map(([id, text]) => ({ id, text })));
  try {
    return idx.search(query, 50).map((h) => h.id);
  } finally {
    idx.close();
  }
}

function evaluate(rank: (q: string) => string[]) {
  let hit1 = 0, hit3 = 0, empty = 0, rr = 0, avgReturned = 0;
  const misses: string[] = [];
  for (const [q, relevant] of QUERIES) {
    const r = rank(q);
    avgReturned += r.length;
    if (r.length === 0) empty++;
    const first = r.findIndex((id) => relevant.includes(id));
    if (first === 0) hit1++;
    if (first >= 0 && first < 3) hit3++;
    else misses.push(q);
    if (first >= 0) rr += 1 / (first + 1);
  }
  const n = QUERIES.length;
  return { hit1, hit3, empty, mrr: rr / n, avgReturned: avgReturned / n, misses };
}

test('tokenizer comparison: character split vs trigram on a synthetic Chinese set', () => {
  const tri = evaluate(trigramRank);
  const chr = evaluate(charSplitRank);
  console.log(`queries=${QUERIES.length}`);
  console.log('trigram    ', JSON.stringify(tri));
  console.log('char-split ', JSON.stringify(chr));
  assert.ok(chr.hit3 >= tri.hit3, 'character split must be at least as good as trigram at hit@3');
  assert.ok(chr.empty <= tri.empty, 'character split must not return nothing more often than trigram');
  assert.ok(chr.hit3 >= QUERIES.length - 2, `char-split hit@3 too low: ${chr.hit3}/${QUERIES.length}`);
});

test('character split matches two-character words, trigram cannot', () => {
  assert.deepEqual(trigramRank('咖啡'), []);
  assert.ok(charSplitRank('咖啡').includes('i01'));
});
