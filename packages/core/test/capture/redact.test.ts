import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, redactDeep } from '../../src/capture/redact.ts';
import { logInjection, saveSnapshot } from '../../src/store/injections.ts';
import { appendRecord } from '../../src/store/records.ts';
import { freshStore, userSays } from '../helpers.ts';

function assertRedacted(input: string, rule: string, secret?: string): void {
  const { text, hits } = redact(input);
  assert.ok(hits[rule], `expected ${rule} hit on ${JSON.stringify(input)}, got ${JSON.stringify(hits)} -> ${text}`);
  assert.match(text, new RegExp(`\\[REDACTED:${rule}\\]`));
  if (secret) assert.ok(!text.includes(secret), `${secret} still in ${text}`);
}

function assertKept(input: string): void {
  assert.equal(redact(input).text, input);
}

// ---- 06 §6.2 regression table (minimum set) ----

const TABLE_KEEP = [
  '密码是什么我忘了',
  '密码是多少来着',
  '密码是不是太简单了',
  '验证码为什么收不到',
  '密钥是在哪里配置的',
  'the password is incorrect',
  'my password is weak',
  'the password is Incorrect',
  '密码：在便签上',
  'pwd: /home/mio',
];
const TABLE_REDACT: [string, string, string][] = [
  ['密码：abc12345', 'secret-value', 'abc12345'],
  ['password=hunter2hunter2', 'secret-value', 'hunter2hunter2'],
  ['验证码: 482913', 'secret-value', '482913'],
];
for (const s of TABLE_KEEP) test(`§6.2 keep: ${s}`, () => assertKept(s));
for (const [s, rule, secret] of TABLE_REDACT) test(`§6.2 redact: ${s}`, () => assertRedacted(s, rule, secret));

// ---- Chinese key names: each needs a keep/redact pair (06 §6.2) ----

const CN_PAIRS: [string, string, string, string][] = [
  // key, keep sentence, redact sentence, secret
  ['密码', '密码为什么老是记不住', '新密码：Qw3rty!9', 'Qw3rty!9'],
  ['口令', '口令是什么意思', '口令：zx81spectrum', 'zx81spectrum'],
  ['密钥', '密钥为何要定期轮换', '密钥=AbCdEf123456', 'AbCdEf123456'],
  ['验证码', '验证码是多少啊我没看到', '验证码: 8F3k2Q', '8F3k2Q'],
];
for (const [key, keep, red, secret] of CN_PAIRS) {
  test(`cn key ${key}: keep`, () => assertKept(keep));
  test(`cn key ${key}: redact`, () => {
    const { text } = redact(red);
    assert.ok(!text.includes(secret), text);
  });
}

// ---- M0-fix-2 Part 0 (06 §6.2, updated 2026-11-18): keep/redact pairs ----

test('strict separator + CJK value counts as no value', () => {
  assertKept('secret: 今晚吃火锅');
  assertKept('密码：忘了');
  assertRedacted('secret: x9Kq-22', 'secret-value', 'x9Kq-22');
});

test('bare pwd is not a key name; pwd= in structured meta still is', () => {
  assertKept('pwd: /home/mio');
  assertKept('$ pwd\n/home/mio');
  assert.deepEqual(redactDeep({ DB_PWD: 'hunter2hunter2' }).value, { DB_PWD: '[REDACTED:secret-value]' });
});

// ---- Minimal rule set (2026-11-26): a secret written in prose is kept by design ----

test('prose, spaced, PIN, seed-phrase and passport forms are kept: only certain shapes are masked', () => {
  const words = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
  for (const s of ['我的密码是 Tr0ub4dor&3', 'my password is hunter2', '我的密码是 123456', '验证码是 482913', '我的密码 Hunter2pass',
    'wifi password Kx9#mm2q', '银行卡取款密码 1234', 'PIN 0420', `助记词 ${words}`, '护照号码 E12345678',
    '密码 2025 版本', '帮我生成一个 RSA 密钥 2048 位', '用密钥 ~/.ssh/id_ed25519 登录', '密码是 12345 吗']) assertKept(s);
});

test('ordinary text near key words is kept', () => {
  for (const s of ['帮我去查一下157392号文件', 'token ERC20 的合约地址', 'password reset 链接过期了', '护照号码在哪一页', '密码长度 8 位以上',
    'pin 2 items to the top', '密码 2024 年改过一次', 'set api_key OPENAI_API_KEY', '我在用 password manager 管密码']) assertKept(s);
});

test('chat separators 是： 为： is: ＝ mask only the value; the words after it stay', () => {
  for (const [s, out] of [
    ['我家wifi密码是：Abc12345别告诉别人', '我家wifi密码是：[REDACTED:secret-value]别告诉别人'],
    ['密码是：abc123然后我就登录了', '密码是：[REDACTED:secret-value]然后我就登录了'],
    ['新密码为：Qw3rty!9记住了', '新密码为：[REDACTED:secret-value]记住了'],
    ['密码是：abc12345。', '密码是：[REDACTED:secret-value]。'],
    ['my password is: hunter2x', 'my password is: [REDACTED:secret-value]'],
    ['密码＝abc12345', '密码＝[REDACTED:secret-value]'],
  ] as const) assert.equal(redact(s).text, out);
  for (const s of ['密码为：在抽屉里', 'the password is: 忘了', '密码是：忘了', '密码＝生日']) assertKept(s);
});

test('Chinese quotes: a quoted value is masked whole; quoted CJK text or punctuation is no value', () => {
  for (const [s, out] of [
    ['WiFi 密码是：“Abc 12345”', 'WiFi 密码是：“[REDACTED:secret-value]”'],
    ['密码是：「my pass word」', '密码是：「[REDACTED:secret-value]」'],
    ['密码为：『Qw3 rty!9』', '密码为：『[REDACTED:secret-value]』'],
    ['password ＝ “hunter2 two”', 'password ＝ “[REDACTED:secret-value]”'],
  ] as const) assert.equal(redact(s).text, out);
  for (const s of ['密码是：“忘了”', '密码是：「忘了」', '密码是：（不告诉你）', '密码＝“生日”', '密码是：。。。。']) assertKept(s);
});

test('review round 2: unclosed or mixed quotes, fullwidth letters and digits, ASCII-quoted CJK values are masked', () => {
  for (const [s, out] of [
    ['密码：“Abc12345', '密码：[REDACTED:secret-value]'],
    ['password: “abc12345"', 'password: [REDACTED:secret-value]"'],
    ['验证码：６６６６６６', '验证码：[REDACTED:secret-value]'],
    ['密码：Ａｂｃ１２３４５', '密码：[REDACTED:secret-value]'],
    ['password=abc１２３４５', 'password=[REDACTED:secret-value]'],
    ['{"password": "张三1990abc"}', '{"password": "[REDACTED:secret-value]"}'],
  ] as const) assert.equal(redact(s).text, out);
  assertKept('密码是：“忘了');
});

test('english natural separator keeps plain words', () => {
  for (const s of ['the token is expired', 'my passphrase is long', 'the secret is out', 'my password is the same as before']) assertKept(s);
});

test('strict separator redacts plain words too (accepted cost, 06 §6.2)', () => {
  assertRedacted('token: expired', 'secret-value');
});

// ---- fixed-shape secrets ----

const SHAPED: [string, string][] = [
  ['my key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz', 'api-key'],
  ['token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 'api-key'],
  ['-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3Nza\n-----END OPENSSH PRIVATE KEY-----', 'private-key'],
  ['postgres://admin:s3cretpw@db.local/x', 'url-credential'],
  ['Authorization: Bearer abcdefghijklmnop123', 'bearer'],
];
for (const [s, rule] of SHAPED) test(`shaped ${rule}`, () => assertRedacted(s, rule));

const KEEP_MISC = [
  'session id 20261117_093012_a1b2c3',
  'password: $(cat ~/.pw)',
  'the token budget is 1500',
  '我今天跑了 5 公里',
];
for (const s of KEEP_MISC) test(`keep: ${s}`, () => assertKept(s));

// ---- L6: short values are not guaranteed to be redacted (06 §6.2) ----

test('short values (<4 chars) stay by design', () => {
  assertKept('密码：123');
  assertKept('pwd=abc');
});

// ---- numbers: card and ID ----

test('card number with a bank-card word', () => {
  assertRedacted('credit card 4111 1111 1111 1111 exp 12/29', 'card-number', '4111');
  assertRedacted('我的银行卡号 6222 0212 3456 7894', 'card-number', '6222');
  assertRedacted('amex 378282246310005', 'card-number'); // Amex test number, 15 digits
});

test('ISBN is kept', () => assertKept('ISBN 9787111213826'));

test('cn-id needs checksum and a valid birth date', () => {
  assertRedacted('身份证 11010519491231002X', 'cn-id');
  assertKept('110105194912310021'); // bad checksum
  assertKept('110105194913310026'); // month 13 (checksum valid)
});

// ---- measured false-positive rates (06 §6.2: batches, not hand-picked) ----

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function digits(rnd: () => number, n: number): string {
  let s = String(1 + Math.floor(rnd() * 9));
  while (s.length < n) s += String(Math.floor(rnd() * 10));
  return s;
}

function rate(samples: string[], wrap: (s: string) => string): number {
  let hit = 0;
  for (const s of samples) if (redact(wrap(s)).text.includes('[REDACTED')) hit++;
  return hit / samples.length;
}

const N = 10_000;

test('false-positive rates on long numbers', (t) => {
  const rnd = prng(20261118);
  const timestamps = Array.from({ length: N }, () => String(1_500_000_000_000 + Math.floor(rnd() * 400_000_000_000)));
  const snowflakes = Array.from({ length: N }, () => {
    const ms = BigInt(1_700_000_000_000 + Math.floor(rnd() * 100_000_000_000)) - 1_420_070_400_000n;
    return ((ms << 22n) | BigInt(Math.floor(rnd() * 4_194_304))).toString();
  });
  const uniform19 = Array.from({ length: N }, () => digits(rnd, 19));
  const uniform16 = Array.from({ length: N }, () => digits(rnd, 16));
  const uniform18 = Array.from({ length: N }, () => digits(rnd, 18));
  const ctx = (s: string) => `message ${s} received`;
  const nearCard = (s: string) => `membership card number ${s}，饭卡 ${s}`;

  const rates = {
    'ms timestamp (13 digits)': rate(timestamps, ctx),
    'snowflake id (19 digits)': rate(snowflakes, ctx),
    'uniform 19 digits': rate(uniform19, ctx),
    'uniform 16 digits': rate(uniform16, ctx),
    'uniform 18 digits (cn-id path)': rate(uniform18, ctx),
    'uniform 16 digits after a non-bank card word': rate(uniform16, nearCard),
  };
  for (const [k, v] of Object.entries(rates)) t.diagnostic(`FP ${k}: ${(v * 100).toFixed(2)}% of ${N}`);

  assert.equal(rates['ms timestamp (13 digits)'], 0);
  assert.equal(rates['snowflake id (19 digits)'], 0);
  assert.ok(rates['uniform 18 digits (cn-id path)'] < 0.001);
  // Without a bank-card word no long number is a card (was ~4.4% before the card rule was narrowed).
  assert.equal(rates['uniform 19 digits'], 0);
  assert.equal(rates['uniform 16 digits'], 0);
  assert.equal(rates['uniform 16 digits after a non-bank card word'], 0);
});

test('true-positive rates on generated valid numbers', (t) => {
  const rnd = prng(42);
  const luhnComplete = (body: string) => {
    for (let d = 0; d < 10; d++) {
      const s = body + d;
      let sum = 0;
      for (let i = 0; i < s.length; i++) {
        let x = s.charCodeAt(s.length - 1 - i) - 48;
        if (i % 2 === 1) { x *= 2; if (x > 9) x -= 9; }
        sum += x;
      }
      if (sum % 10 === 0) return s;
    }
    throw new Error('unreachable');
  };
  const cards = Array.from({ length: 2000 }, () => luhnComplete('4' + digits(rnd, 15).slice(1, 15)));
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const ids = Array.from({ length: 2000 }, () => {
    const y = 1940 + Math.floor(rnd() * 80), m = 1 + Math.floor(rnd() * 12), d = 1 + Math.floor(rnd() * 28);
    const body = '110105' + y + String(m).padStart(2, '0') + String(d).padStart(2, '0') + digits(rnd, 3);
    let s = 0;
    for (let i = 0; i < 17; i++) s += (body.charCodeAt(i) - 48) * w[i]!;
    return body + '10X98765432'[s % 11];
  });
  const cardRate = rate(cards, (s) => `pay with credit card ${s} please`);
  const idRate = rate(ids, (s) => `证件 ${s}`);
  t.diagnostic(`TP visa 16 digits: ${(cardRate * 100).toFixed(2)}%`);
  t.diagnostic(`TP cn-id: ${(idRate * 100).toFixed(2)}%`);
  assert.equal(cardRate, 1);
  assert.equal(idRate, 1);
});

// ---- H4 / L7: every stored string is redacted ----

test('records.meta string values are redacted recursively', () => {
  const { db, session } = freshStore();
  const r = appendRecord(db, {
    session_id: session,
    role: 'tool',
    source: 'tool:bash',
    content: 'ok',
    meta: {
      args: 'export OPENAI_API_KEY=sk-proj-ZZZZZZZZZZZZZZZZZZZZZZZZ',
      env: [{ name: 'X', password: 'hunter2hunter2' }],
      headers: { Authorization: 'Bearer abcdefghijklmnop123' },
      duration_ms: 12,
    },
  });
  const raw = (db.prepare('SELECT meta FROM records WHERE record_id = ?').get(r.record_id) as { meta: string }).meta;
  for (const leak of ['ZZZZ', 'hunter2hunter2', 'abcdefghijklmnop123']) assert.ok(!raw.includes(leak), `${leak} leaked: ${raw}`);
  const meta = JSON.parse(raw);
  assert.equal(meta.duration_ms, 12);
  assert.equal(meta.env[0].name, 'X');
  assert.ok(meta.redactions['api-key'] >= 1);
});

test('redactDeep leaves non-credential keys alone', () => {
  const { value } = redactDeep({ token_count: 'abcdef', max_tokens: 1000, note: '密码是什么' });
  assert.deepEqual(value, { token_count: 'abcdef', max_tokens: 1000, note: '密码是什么' });
});

test('injection rendered text and snapshot content are redacted', () => {
  const { db, session } = freshStore();
  const u = userSays(db, session, 'hi');
  const inj = logInjection(db, { session_id: session, record_id: u.record_id, rendered: '- key sk-ant-QQQQQQQQQQQQQQQQQQQQQQQQ', items: [], token_estimate: 1 });
  const snap = saveSnapshot(db, '用户的密码：Tr0ub4dor&3', [], 1);
  const rendered = (db.prepare('SELECT rendered FROM injections WHERE injection_id = ?').get(inj) as { rendered: string }).rendered;
  const content = (db.prepare('SELECT content FROM profile_snapshots WHERE snapshot_id = ?').get(snap) as { content: string }).content;
  assert.ok(!rendered.includes('QQQQ'), rendered);
  assert.ok(!content.includes('Tr0ub4dor'), content);
});

test('card number: masked only right after a bank-card word', () => {
  for (const s of ['银行卡号 4111111111111111', '信用卡：4532015112830366', '我的招商银行信用卡卡号是 5555555555554444',
    'my credit card number is 4111 1111 1111 1111', 'bank card: 4111111111111111', 'Visa 4111-1111-1111-1111', 'VISA卡 4111111111111111',
    'debit-card 4111-1111-1111-1111']) assertRedacted(s, 'card-number', '1111');
  assertKept('信用卡 4111111111111112'); // Luhn miss
});

test('card number: a Luhn-valid number that is not a bank card is kept (IMEI, tickets, membership and canteen cards)', () => {
  for (const s of ['售后让我报手机 IMEI，359361464182842，帮我记一下', '报修工单 5405075643285457，师傅明天来', '4111111111111111',
    '我的健身房会员卡号 4111111111111111，续费时要报', '饭卡丢了，卡上印的号是 4111111111111111', '银行卡寄到了，快件号 4111111111111111',
    '订单号 4111111111111111 还没发货', '昨天买的那件外套，单子是 4463864260970630092', 'No. 4532015112830366',
    'membership card number 4111111111111111', 'gym membership card no. 4111111111111111', 'my SIM card number is 8986001234567890120',
    'library card number 21111000123455', 'transit card no 4111111111111111', 'card nothing 4111111111111111',
    'I discard nothing 4111111111111111', 'improvisation 4111111111111111']) assertKept(s);
});

test('C5 review: a strict separator keeps itself and masks only the value', () => {
  assert.equal(redact('密码:Hunter2pass').text, '密码:[REDACTED:secret-value]', 'the separator stays');
});

test('C5 review: long runs of whitespace or key prefixes stay fast (no quadratic backtracking)', () => {
  const t = Date.now();
  redact('密码' + ' '.repeat(40000) + 'x');
  redact('password' + '\t'.repeat(40000) + ': x');
  redact('a_'.repeat(20000) + 'password x');
  redact('密码' + ' '.repeat(40000) + '是' + ' '.repeat(40000) + 'x');
  redact('password is '.repeat(10000));
  redact('密码：“' + 'a'.repeat(80000));
  redact('密码：“xx'.repeat(40000));
  redact(' password: “ab'.repeat(20000));
  assert.ok(Date.now() - t < 500, `${Date.now() - t} ms`);
});
