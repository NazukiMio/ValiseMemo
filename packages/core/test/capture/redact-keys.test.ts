// M0-fix-4 (reviews/M0-2.md N1, N4, N9): prefixed / quoted keys, more separators, structured meta.
// Corpus by source shape; every redact case names the secret that must disappear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, redactDeep } from '../../src/capture/redact.ts';

const REDACT: [shape: string, input: string, secrets: string[]][] = [
  // .env lines and shell exports (N1)
  ['.env', 'DB_PASSWORD=hunter2hunter2', ['hunter2hunter2']],
  ['.env', 'export MYSQL_PWD=s3cretPW99', ['s3cretPW99']],
  ['.env', 'GITHUB_TOKEN=abcd1234efgh5678', ['abcd1234efgh5678']],
  ['.env', 'SMTP_PASS=MyMailPass2026', ['MyMailPass2026']],
  ['.env', 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', ['wJalrXUtnFEMI']],
  ['.env', 'REDIS_AUTH="p4ss w0rd!"', ['p4ss', 'w0rd!']],
  // JSON / Python dict / docker inspect (N1)
  ['json', '{"password": "hunter2hunter2"}', ['hunter2hunter2']],
  ['json', '{"api_key":"abc123def456ghi"}', ['abc123def456ghi']],
  ['dict', "config = {'token': 'abc123def456'}", ['abc123def456']],
  ['docker', '"Env": ["POSTGRES_PASSWORD=pgS3cret!", "PATH=/usr/local/bin"]', ['pgS3cret!']],
  // URL query strings and URL credentials (N1, N4)
  ['url', 'https://api.x.com/cb?access_token=abcdef123456&state=ok', ['abcdef123456']],
  ['url', 'redis://:p4ssw0rdX@host:6379', ['p4ssw0rdX']],
  // headers (N4)
  ['header', 'Authorization: Basic dXNlcjpwYXNzd29yZA==', ['dXNlcjpwYXNzd29yZA==']],
  ['header', 'Authorization: Bearer abcdefghijklmnop123', ['abcdefghijklmnop123']],
  ['header', 'Cookie: sessionid=abc123def456; csrftoken=zzz999yyy888', ['abc123def456', 'zzz999yyy888']],
  ['header', 'auth: abcdef123456', ['abcdef123456']],
  // CLI args (N1)
  ['cli', 'mysql -u root --password=hunter2hunter2 mydb', ['hunter2hunter2']],
  // quoted values (N4)
  ['quoted', 'password = "hunter2 two"', ['hunter2', 'two"']],
  // Chinese chat (N4)
  ['zh', '密码是：abc12345', ['abc12345']],
  ['zh', '密码＝abc12345', ['abc12345']],
  ['zh', '我家wifi密码是：Abc12345，别告诉别人', ['Abc12345']],
  // numbers after strict separators stay redacted unless the key is a token count (N9)
  ['n9', 'password: 123456', ['123456']],
];

const KEEP: [shape: string, input: string][] = [
  ['n9', 'token: 1500'],
  ['n9', 'max_tokens: 4096'],
  ['n9', 'TOKEN_COUNT=12'],
  ['n9', '"max_tokens": 4096'],
  ['env', 'PATH=/usr/local/bin'],
  ['env', 'PASSWORD_MIN_LENGTH_HINT'],
  ['word', 'author: Jane Doe'],
  ['word', 'OAuth: enabled'],
  ['word', 'passport photo is ready'],
  ['word', 'the cookie: chocolate chip'],
  ['zh', '密码是什么我忘了'],
  ['zh', '密码是：忘了'],
  ['zh', '密码＝生日'],
  ['zh', '验证码是 6 位数'],
  // minimal rule set (2026-11-26): no explicit separator, so prose is kept even when quoted
  ['zh', 'WiFi 密码是 "Abc12345"'],
  ['cli', 'pwd: /home/mio'],
  ['url', 'https://example.com/search?q=token+limits&page=2'],
];

for (const [shape, input, secrets] of REDACT) {
  test(`fix-4 redact [${shape}]: ${input}`, () => {
    const out = redact(input).text;
    for (const s of secrets) assert.ok(!out.includes(s), `${JSON.stringify(s)} survived: ${out}`);
    assert.match(out, /\[REDACTED:/);
  });
}

for (const [shape, input] of KEEP) {
  test(`fix-4 keep [${shape}]: ${input}`, () => assert.equal(redact(input).text, input));
}

test('fix-4: non-secret parts of a line survive (query string, docker PATH, Bearer prefix)', () => {
  assert.match(redact('https://api.x.com/cb?access_token=abcdef123456&state=ok').text, /&state=ok$/);
  assert.match(redact('"Env": ["POSTGRES_PASSWORD=pgS3cret!", "PATH=/usr/local/bin"]').text, /"PATH=\/usr\/local\/bin"/);
  assert.equal(redact('Authorization: Bearer abcdefghijklmnop123').text, 'Authorization: Bearer [REDACTED:bearer]');
  assert.equal(redact('Authorization: Basic dXNlcjpwYXNzd29yZA==').text, 'Authorization: Basic [REDACTED:basic-auth]');
});

// ---- redactDeep (06 §6.2 "records.meta 的深层规则") ----

test('fix-4 deep: numbers are checked as strings, with their key as card context', () => {
  const { value } = redactDeep({ credit_card_number: 4111111111111111, card_number: 4111111111111111, ticket: 4111111111111111, count: 12, max_tokens: 4096 }) as { value: Record<string, unknown> };
  assert.equal(typeof value.credit_card_number, 'string');
  assert.match(String(value.credit_card_number), /\[REDACTED:/);
  assert.equal(value.card_number, 4111111111111111, 'card_number alone does not name a bank card');
  assert.equal(value.ticket, 4111111111111111);
  assert.equal(value.count, 12);
  assert.equal(value.max_tokens, 4096);
});

test('deep: a meta string that starts with a bank-card word is masked; an underscore-prefixed card key is context', () => {
  const n = 4111111111111111;
  const { value } = redactDeep({ note: `Visa ${n}`, notes: [`credit card ${n}`], billing_credit_card_number: n, user_bank_card: n }) as { value: Record<string, unknown> };
  assert.deepEqual(value, {
    note: 'Visa [REDACTED:card-number]',
    notes: ['credit card [REDACTED:card-number]'],
    billing_credit_card_number: '[REDACTED:card-number]',
    user_bank_card: '[REDACTED:card-number]',
  });
});

test('fix-4 deep: credential key context is inherited into nested values', () => {
  const { value } = redactDeep({ password: { value: 'hunter2hunter2', parts: ['abcd1234', 'efgh5678'] } });
  const s = JSON.stringify(value);
  for (const leak of ['hunter2hunter2', 'abcd1234', 'efgh5678']) assert.ok(!s.includes(leak), s);
});

test('fix-4 deep: CLI flag/value pairs in arrays', () => {
  const { value } = redactDeep({ args: ['mysql', '-u', 'root', '--password', 'hunter2hunter2', '--token', 'abcd1234efgh', 'mydb'] });
  const args = (value as { args: string[] }).args;
  assert.deepEqual(args.filter((a) => !a.startsWith('[REDACTED')), ['mysql', '-u', 'root', '--password', '--token', 'mydb']);
});

test('fix-4 deep: env strings and header objects inside meta', () => {
  const { value } = redactDeep({
    cmd: 'DB_PASSWORD=hunter2hunter2 ./run',
    headers: { Authorization: 'Basic dXNlcjpwYXNzd29yZA==', Cookie: 'sid=abc123def456' },
    env: { DB_PWD: 'pw12345678', HOME: '/home/mio' },
  });
  const s = JSON.stringify(value);
  for (const leak of ['hunter2hunter2', 'dXNlcjpwYXNzd29yZA', 'abc123def456', 'pw12345678']) assert.ok(!s.includes(leak), s);
  assert.ok(s.includes('/home/mio'));
  assert.ok(s.includes('./run'));
});
