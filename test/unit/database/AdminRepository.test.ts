import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_MIGRATION } from '../../../src/infrastructure/database/index.ts';
import { AdminRepository } from '../../../src/infrastructure/database/repositories/AdminRepository.ts';
import { openMemory } from './support.ts';

const setup = (t: Parameters<typeof openMemory>[0]) => {
  const repos = openMemory(t);
  const admin = new AdminRepository(repos.database);
  const acc = (id: string, username: string, passwordHash = 'h') =>
    repos.accounts.createAccount({ id, username, passwordHash, salt: 's', createdAt: 1 });
  return { ...repos, admin, acc };
};

test('ADMIN_MIGRATION is idempotent', (t) => {
  const { database } = setup(t);
  ADMIN_MIGRATION.apply(database.connection);
  ADMIN_MIGRATION.apply(database.connection);
});

test('roles: grant once, get, list by name, revoke', (t) => {
  const { admin, acc } = setup(t);
  acc('a1', 'Zed');
  acc('a2', 'amy');
  assert.equal(admin.grantRole('a1', 'boss', 10), true);
  assert.equal(admin.grantRole('a1', 'other', 11), false);
  admin.grantRole('a2', null, 12);
  assert.deepEqual(admin.getRole('a1'), { accountId: 'a1', username: 'Zed', grantedBy: 'boss', grantedAt: 10 });
  assert.deepEqual(admin.listRoles().map((r) => r.username), ['amy', 'Zed']);
  assert.equal(admin.revokeRole('a1'), true);
  assert.equal(admin.revokeRole('a1'), false);
  assert.equal(admin.getRole('a1'), null);
});

test('sanctions: ban/unban, mute set/clear/expiry, lookup by name', (t) => {
  const { admin, acc } = setup(t);
  acc('a1', 'Bob');
  assert.equal(admin.getSanction('a1'), null);
  admin.ban('a1', 'boss', 'spam', 100);
  assert.equal(admin.getSanction('a1')?.bannedAt, 100);
  assert.equal(admin.getSanctionByUsername('BOB')?.banReason, 'spam');
  admin.setMute('a1', 500, 'boss', 'chill');
  const s = admin.getSanction('a1');
  assert.equal(s?.bannedAt, 100, 'mute keeps the ban');
  assert.equal(s?.mutedUntil, 500);
  assert.equal(admin.unban('a1'), true);
  assert.equal(admin.unban('a1'), false);
  assert.equal(admin.getSanction('a1')?.mutedUntil, 500, 'unban keeps the mute');
  assert.deepEqual(admin.moderationCounts(400), { banned: 0, muted: 1, openDmReports: 0 });
  assert.deepEqual(admin.moderationCounts(500), { banned: 0, muted: 0, openDmReports: 0 }, 'expired at until');
  admin.setMute('a1', null, 'boss', 'x');
  assert.equal(admin.getSanction('a1')?.muteReason, null);
});

test('searchAccounts: query with literal wildcards, filters, ids, guest flag, last seen', (t) => {
  const { admin, acc } = setup(t);
  acc('a1', 'al_pha');
  acc('a2', 'alXpha');
  acc('a3', '100%real', 'guest_no_pass');
  admin.touchLastSeen('a1', 7);
  admin.touchLastSeen('a1', 9);
  admin.grantRole('a2', null, 1);
  admin.ban('a3', 'x', null, 1);
  admin.setMute('a2', 1000, 'x', null);
  assert.deepEqual(admin.searchAccounts('l_p', 'all', 0).map((a) => a.id), ['a1']);
  assert.deepEqual(admin.searchAccounts('%', 'all', 0).map((a) => a.id), ['a3']);
  assert.deepEqual(admin.searchAccounts(null, 'all', 0).map((a) => a.id), ['a3', 'a1', 'a2']);
  assert.deepEqual(admin.searchAccounts(null, 'banned', 0).map((a) => a.id), ['a3']);
  assert.deepEqual(admin.searchAccounts(null, 'muted', 999).map((a) => a.id), ['a2']);
  assert.deepEqual(admin.searchAccounts(null, 'muted', 1000), []);
  assert.deepEqual(admin.searchAccounts(null, 'all', 0, ['a2']).map((a) => a.id), ['a2']);
  const [a1] = admin.searchAccounts('al_', 'all', 0);
  assert.equal(a1?.lastSeenAt, 9);
  assert.equal(a1?.hasRole, false);
  const [a3] = admin.searchAccounts('real', 'all', 0);
  assert.equal(a3?.guestAccount, true);
  assert.equal(admin.searchAccounts('alX', 'all', 2000)[0]?.mutedUntil, null, 'expired mute reads as null');
});

test('audit: insert, newest first, id cursor, action and actor filters, JSON details', (t) => {
  const { admin } = setup(t);
  const ids = [1, 2, 3, 4].map((i) => admin.insertAudit({
    at: i, actorAccountId: null, actorUsername: i % 2 ? 'Boss' : 'mod', action: i < 3 ? 'ban' : 'kick',
    targetType: 'account', targetId: `t${i}`, targetLabel: null, details: { n: i }
  }));
  const page1 = admin.queryAudit({ limit: 2 });
  assert.deepEqual(page1.map((r) => r.id), [ids[3], ids[2]]);
  assert.deepEqual(page1[0]?.details, { n: 4 });
  assert.deepEqual(admin.queryAudit({ limit: 10, before: ids[2] }).map((r) => r.id), [ids[1], ids[0]]);
  assert.deepEqual(admin.queryAudit({ limit: 10, action: 'ban' }).map((r) => r.targetId), ['t2', 't1']);
  assert.deepEqual(admin.queryAudit({ limit: 10, actor: 'boss' }).map((r) => r.targetId), ['t3', 't1']);
});

test('channel messages: recent, latest ids, delete by ids, counts', (t) => {
  const { channelMessages } = setup(t);
  for (let i = 1; i <= 5; i++) channelMessages.saveChannelMessage({ id: `m${i}`, channelId: 'c', username: 'u', createdAt: i * 10 });
  channelMessages.saveChannelMessage({ id: 'x', channelId: 'd', username: 'u', createdAt: 1 });
  assert.deepEqual(channelMessages.getRecent('c', 2).map((m) => m.id), ['m4', 'm5']);
  assert.deepEqual(channelMessages.getLatestIds('c', 3), ['m5', 'm4', 'm3']);
  assert.deepEqual(channelMessages.deleteByIds('c', ['m5', 'x', 'nope']), ['m5'], 'scoped to the channel');
  assert.deepEqual(channelMessages.counts(30), [{ channelId: 'c', count: 4, recent: 2 }, { channelId: 'd', count: 1, recent: 0 }]);
});
