// MIGRATE-1: paired mask / keep tests for the migration redaction rules. Invented values only.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { redactMigrate } from '../../src/capture/redact-migrate.ts';

const masked = (s: string, rule: string) => {
  const r = redactMigrate(s);
  assert.ok(r.text.includes(`[REDACTED:${rule}]`), `${rule} not masked in: ${r.text}`);
  assert.ok((r.hits[rule] ?? 0) >= 1);
  return r.text;
};
const kept = (s: string) => assert.equal(redactMigrate(s).text, s);

describe('migration redaction: mask', () => {
  test('e-mail', () => {
    assert.doesNotMatch(masked('发到 lin.qiao+notes@example.co.uk 就行', 'email'), /example/);
    masked('Mail me at someone@mail.example.org tomorrow', 'email');
  });
  test('IPv4, Tailscale and IPv6', () => {
    masked('服务器在 192.168.31.20 上', 'ip');
    masked('tailscale ip is 100.101.12.7', 'ip');
    masked('ssh into fd7a:115c:a1e0::3 later', 'ip');
    masked('full 2001:0db8:85a3:0000:0000:8a2e:0370:7334 address', 'ip');
  });
  test('SSH public keys', () => {
    masked('key: ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJq3exampleexampleexampleexample mio@laptop', 'ssh-key');
    masked('ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7exampleexample', 'ssh-key');
  });
  test('token-shaped strings (hex and base64 runs of 32+)', () => {
    masked('session 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 expired', 'token');
    masked('use Zm9vYmFyQmF6UXV4MTIzNDU2Nzg5MEFiQ2RFZkdo as the value', 'token');
  });
  test('phone numbers', () => {
    masked('Call +34 612 345 678 after six', 'phone');
    masked('我的手机 13812345678 晚上打', 'phone');
    masked('US line +1-415-555-0142', 'phone');
  });
  test('numeric account ids', () => {
    masked('我的 QQ 号是 284719305', 'account-id');
    masked('Telegram user id 5123456789 sent it', 'account-id');
  });
  test('handles', () => {
    masked('follow @lin_qiao on there', 'handle');
    masked('他的推特是 @mio.dev', 'handle');
  });
});

describe('migration redaction: keep ordinary text', () => {
  test('dates, times, versions, amounts and distances', () => {
    kept('2026-11-25 10:30:00 开会，预算 12,500 元');
    kept('Upgrade to node 24.11.1 and python 3.12.4');
    kept('I ran 4.5 km in 25:30, then paid €1,299.00');
    kept('订单号 20261125 已发货'); // 8 digits: a date, not an account id
  });
  test('UUIDs, git short hashes and paths', () => {
    kept('item 3f2a9c1e-7b44-4d2e-9a10-5c8e2f1b6d77 updated in commit 9d6fb3a');
    kept('see packages/core/src/service/batch-compile.ts for details');
    kept('the function prepareExperienceBatchWithRecordLimit is long');
  });
  test('npm scopes, @-mentions inside words, and code', () => {
    kept('install @valisememo/core and @types/node');
    kept('ping me@ some time'); // no domain
    kept('use std::vector and a::b in the snippet');
    kept('the ssh key is on the laptop');
  });
  test('Chinese prose', () => {
    kept('我每周三晚上去攀岩，周末带孩子去公园');
  });
});
