import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStore } from '../../src/store/db.ts';
import { freshStore, userSays } from '../helpers.ts';

const BIN = new URL('../../bin/valise.mjs', import.meta.url).pathname;

test('`valise ... | head` closing the pipe early ends quietly, with no EPIPE stack', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'valise-pipe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  openStore(join(dir, 'm.db')).close(); // an existing store prints the longer two-part output
  const child = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', BIN, '--db', join(dir, 'm.db'), 'privacy', 'show'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  child.stdout.once('data', () => child.stdout.destroy());
  const code = await new Promise<number | null>((r) => child.on('close', r));
  assert.doesNotMatch(stderr, /EPIPE|Unhandled 'error'/);
  assert.equal(code, 0);
});

test('a closed pipe keeps the command exit code: an aborted forget still exits 1', async () => {
  const { db, path, session } = freshStore();
  const rec = userSays(db, session, '我对花生过敏');
  db.close();
  const child = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', BIN, '--db', path, 'forget', 'record', rec.record_id], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.once('data', () => child.stdout.destroy());
  const code = await new Promise<number | null>((r) => child.on('close', r));
  assert.equal(code, 1);
});
