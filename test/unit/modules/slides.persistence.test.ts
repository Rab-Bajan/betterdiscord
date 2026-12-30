import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Legacy modules keep process-wide state, so each "server run" is its own process on this file's isolated DB.
const run = (step: string): unknown => {
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./slidesRestartRun.ts', import.meta.url)), step], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined }
  });
  assert.equal(child.status, 0, child.stderr);
  const line = child.stdout.split('\n').find((l) => l.startsWith('RESULT:'));
  return JSON.parse((line ?? 'RESULT:null').slice('RESULT:'.length));
};

test('decks, their edits and rev survive a restart; locks and presence do not', () => {
  assert.ok(process.env['SHARKVOIC_DB_PATH'], 'must run on the isolated test DB');
  const before = run('edit') as { rev: number; state: unknown; deck: unknown; locks: unknown[] };
  assert.equal(before.rev, 2);
  assert.equal(before.locks.length, 1);
  const after = run('reopen') as { rev: number; state: unknown; deck: unknown; locks: unknown[]; people: unknown[]; nextRev: number };
  assert.deepEqual([after.deck, after.state, after.rev], [before.deck, before.state, 2]);
  assert.deepEqual([after.locks, after.people.length, after.nextRev], [[], 1, 3]);
});
