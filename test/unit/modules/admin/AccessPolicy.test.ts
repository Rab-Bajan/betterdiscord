import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IN_MEMORY, SqliteDatabase } from '../../../../src/infrastructure/database/index.ts';
import { AccessPolicy } from '../../../../src/modules/admin/AccessPolicy.ts';
import type { PresenceUser } from '../../../../src/modules/presence/UserRegistry.ts';

const setup = (t: { after(fn: () => void): void }) => {
  const database = new SqliteDatabase(IN_MEMORY);
  t.after(() => database.close());
  let now = 1000;
  const policy = new AccessPolicy(database, ['Boss'], () => now);
  const acc = (id: string, username: string) =>
    policy.accounts.createAccount({ id, username, passwordHash: 'h', salt: 's', createdAt: 1 });
  return { database, policy, acc, setNow: (v: number) => { now = v; } };
};

const session = (over: Partial<PresenceUser>): PresenceUser => ({
  id: 's', accountId: null, username: 'x', avatarColor: '#000', avatarUrl: null, voiceChannel: null,
  isMuted: false, isDeafened: false, authenticated: false, ...over
});

test('for() memoizes per connection and applies the migration', (t) => {
  const database = new SqliteDatabase(IN_MEMORY);
  t.after(() => database.close());
  database.connection.exec('DROP TABLE account_roles');
  const deps = { database, config: { adminUsernames: ['boss'] } };
  const p = AccessPolicy.for(deps);
  assert.equal(AccessPolicy.for(deps), p);
  assert.deepEqual(p.repo.listRoles(), []);
});

test('rank: owner by env name (case-insensitive), admin by role, guests 0', (t) => {
  const { policy, acc } = setup(t);
  acc('o', 'BOSS');
  acc('a', 'Ann');
  acc('u', 'Uma');
  policy.repo.grantRole('a', null, 1);
  assert.equal(policy.accountRank('o', 'BOSS'), 2);
  assert.equal(policy.accountRank('a', 'Ann'), 1);
  assert.equal(policy.accountRank('u', 'Uma'), 0);
  assert.equal(policy.sessionRank(session({ accountId: 'o', username: 'BOSS', authenticated: true })), 2);
  assert.equal(policy.sessionRank(session({ accountId: 'o', username: 'BOSS', authenticated: false })), 0, 'a guest with the owner name is no owner');
  assert.equal(policy.sessionRank(session({ accountId: 'a', username: 'Ann', authenticated: true })), 1);
  assert.equal(policy.isAdmin('a', 'Ann'), true);
  assert.equal(policy.isAdmin('u', 'Uma'), false);
  assert.equal(policy.isAdmin(null, 'boss'), true);
});

test('adminCount: existing owner accounts plus DB admins, each once', (t) => {
  const { policy, acc } = setup(t);
  assert.equal(policy.adminCount(), 0, 'owner name without an account does not count');
  acc('o', 'boss');
  assert.equal(policy.adminCount(), 1);
  acc('a', 'Ann');
  policy.repo.grantRole('a', null, 1);
  policy.repo.grantRole('o', null, 1);
  assert.equal(policy.adminCount(), 2);
});

test('ban checks by id and, for guests, by name', (t) => {
  const { policy, acc } = setup(t);
  acc('b', 'Bad');
  policy.repo.ban('b', 'boss', null, 1);
  assert.equal(policy.isBanned('b'), true);
  assert.equal(policy.isBanned(null), false);
  assert.equal(policy.isBannedGuest('bad', null), true);
  assert.equal(policy.isBannedGuest('Good', 'b'), true);
  assert.equal(policy.isBannedGuest('Good', null), false);
});

test('mutedUntil: active, expired, by guest name; last seen', (t) => {
  const { policy, acc, setNow } = setup(t);
  acc('m', 'Mia');
  policy.repo.setMute('m', 2000, 'boss', 'r');
  assert.deepEqual(policy.mutedUntil({ accountId: 'm', username: 'Mia' }), { until: 2000, reason: 'r' });
  assert.deepEqual(policy.mutedUntil({ accountId: null, username: 'mia' }), { until: 2000, reason: 'r' });
  assert.deepEqual(policy.mutedUntil({ accountId: 'fake', username: 'MIA' }), { until: 2000, reason: 'r' }, 'a fake id does not dodge the mute');
  setNow(2000);
  assert.equal(policy.mutedUntil({ accountId: 'm', username: 'Mia' }), null);
  policy.touchLastSeen('m');
  assert.equal(policy.repo.searchAccounts('Mia', 'all', 0)[0]?.lastSeenAt, 2000);
});
