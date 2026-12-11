import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IN_MEMORY, SqliteDatabase } from '../../../../src/infrastructure/database/index.ts';
import { ChannelMessageRepository } from '../../../../src/infrastructure/database/repositories/ChannelMessageRepository.ts';
import { AuthTokenRepository } from '../../../../src/infrastructure/database/repositories/AuthTokenRepository.ts';
import { DirectMessageRepository } from '../../../../src/infrastructure/database/repositories/DirectMessageRepository.ts';
import { DmReportRepository } from '../../../../src/infrastructure/database/repositories/DmReportRepository.ts';
import { AccessPolicy, AdminController, AdminService, ModerationService } from '../../../../src/modules/admin/index.ts';
import { UserRegistry, type PresenceUser } from '../../../../src/modules/presence/UserRegistry.ts';
import { FakeSocket, captureLogger } from '../../socket/fakes.ts';

const ME: PresenceUser = {
  id: 'sock-1', accountId: 'acc-owner', username: 'boss', avatarColor: '#000', avatarUrl: null, voiceChannel: null,
  isMuted: false, isDeafened: false, authenticated: true, isAdmin: true
};

function setup(t: { after(fn: () => void): void }, opts: { chat?: boolean; voice?: boolean } = {}) {
  const database = new SqliteDatabase(IN_MEMORY);
  t.after(() => database.close());
  let now = 1_000_000;
  const policy = new AccessPolicy(database, ['boss'], () => now);
  policy.accounts.createAccount({ id: 'acc-owner', username: 'boss', passwordHash: 'h', salt: 's' });
  policy.accounts.createAccount({ id: 'acc-u', username: 'user', passwordHash: 'h', salt: 's' });
  const users = new UserRegistry(new Map([[ME.id, { ...ME }]]));
  const broadcast: Array<[string, unknown]> = [];
  const io = {
    emit: (e: string, p: unknown) => { broadcast.push([e, p]); },
    to: () => ({ emit: () => true }),
    sockets: { sockets: new Map() }
  };
  const service = new AdminService({
    casino: { admin: { listAccounts: () => [], setBalance: (id: string, b: unknown) => ({ id, balance: b }), setRig: () => ({}) } },
    chess: { admin: { forceMove: () => ({}), putPiece: () => ({}), setTurn: () => ({ turn: 'w' }) } },
    dm: { notifyMessageRemoved: () => {} },
    messages: new DirectMessageRepository(database),
    reports: new DmReportRepository(database)
  });
  const moderation = new ModerationService({
    policy, users, io, broadcastPresence: () => {},
    tokens: new AuthTokenRepository(database),
    messages: new ChannelMessageRepository(database),
    chat: opts.chat === false ? {} : { deleteMessages: (_c, ids) => [...ids] },
    voice: opts.voice === false ? undefined : { forceLeave: () => {} },
    buildInitialState: () => ({ chessSessions: { 'hang-chill': { active: true } }, casinoSessions: {} }),
    arenaSession: (id) => (id === 'hang-altalanos' ? { active: true } : null)
  });
  const { logger, logs } = captureLogger();
  const controller = new AdminController(service, users, logger, moderation, policy.repo, () => now);
  const socket = new FakeSocket(ME.id);
  controller.register(socket.asSocket());
  const call = (event: string, payload: unknown = {}): Record<string, unknown> => {
    let reply: unknown;
    socket.receive(event, payload, (r: unknown) => { reply = r; });
    return reply as Record<string, unknown>;
  };
  return { policy, call, logs, broadcast, advance: (ms: number) => { now += ms; } };
}

const INVALID = { ok: false, error: 'Érvénytelen kérés.' };

test('old mutating events write an audit row; read-only ones do not', (t) => {
  const { call, policy } = setup(t);
  assert.deepEqual(call('admin:casino-set-balance', { playerId: 'p1', balance: 5 }), { ok: true, id: 'p1', balance: 5 });
  assert.equal(call('admin:chess-set-turn', { channelId: 'hang-chill', turn: 'w' })['ok'], true);
  call('admin:casino-list');
  call('admin:stats');
  const rows = policy.repo.queryAudit({ limit: 10 });
  assert.deepEqual(rows.map((r) => [r.action, r.targetType, r.targetId]), [
    ['chess-set-turn', 'channel', 'hang-chill'],
    ['casino-set-balance', 'casino-player', 'p1']
  ]);
  assert.deepEqual(rows[1]?.details, { playerId: 'p1', balance: 5, outcome: 'ok' });
  assert.equal(rows[1]?.actorUsername, 'boss');
});

test('validation edges answer invalid', (t) => {
  const { call } = setup(t);
  for (const minutes of [-1, 10081, 1.5, '5']) assert.deepEqual(call('admin:timeout', { accountId: 'acc-u', minutes }), INVALID, `minutes ${minutes}`);
  for (const count of [0, 101]) assert.deepEqual(call('admin:chat-purge', { channelId: 'altalanos', count }), INVALID, `count ${count}`);
  assert.deepEqual(call('admin:announce', { text: '   ' }), INVALID);
  assert.deepEqual(call('admin:announce', { text: 'x'.repeat(501) }), INVALID);
  assert.deepEqual(call('admin:users', { query: 'x'.repeat(25) }), INVALID);
  assert.deepEqual(call('admin:users', { filter: 'weird' }), INVALID);
  assert.deepEqual(call('admin:kick', { accountId: 'acc-u', sessionId: 'x' }), INVALID, 'exactly one target');
  assert.deepEqual(call('admin:kick', {}), INVALID);
  assert.deepEqual(call('admin:ban', { accountId: 'acc-u', reason: 'r'.repeat(201) }), INVALID);
  assert.deepEqual(call('admin:audit', { limit: 0 }), INVALID);
  assert.deepEqual(call('admin:chat-recent', { channelId: 'nope' }), { ok: false, error: 'Ismeretlen csatorna.' });
  assert.deepEqual(call('admin:ban', { accountId: 'missing' }), { ok: false, error: 'Ismeretlen felhasználó.' });
});

test('users search binds wildcards literally', (t) => {
  const { call, policy } = setup(t);
  policy.accounts.createAccount({ id: 'acc-p', username: '50%off', passwordHash: 'h', salt: 's' });
  const names = (q: string) => (call('admin:users', { query: q })['users'] as Array<{ username: string }>).map((u) => u.username);
  assert.deepEqual(names('%'), ['50%off']);
  assert.deepEqual(names('_'), []);
  const all = call('admin:users');
  assert.equal(all['total'], 3);
  assert.deepEqual((all['users'] as Array<{ username: string; online: boolean; role: string }>)[0], { ...(all['users'] as object[])[0], username: 'boss', online: true, role: 'owner' });
});

test('without the TS chat/voice apis the dependent events answer invalid', (t) => {
  const { call } = setup(t, { chat: false, voice: false });
  assert.deepEqual(call('admin:chat-delete', { channelId: 'altalanos', messageId: 'm1' }), INVALID);
  assert.deepEqual(call('admin:chat-purge', { channelId: 'altalanos', count: 3 }), INVALID);
  assert.deepEqual(call('admin:timeout', { accountId: 'acc-u', minutes: 5 }), INVALID);
  assert.deepEqual(call('admin:timeout', { accountId: 'acc-u', minutes: 0 }), { ok: true, mutedUntil: null }, 'lifting needs no voice');
});

test('rate limits: 40 events per 10 s per socket, one announcement per 30 s', (t) => {
  const { call, advance } = setup(t);
  for (let i = 0; i < 40; i++) assert.equal(call('admin:casino-list')['ok'], true);
  assert.deepEqual(call('admin:casino-list'), { ok: false, error: 'Túl sok művelet, várj egy kicsit.' });
  advance(10_001);
  assert.equal(call('admin:announce', { text: 'hi' })['ok'], true);
  assert.deepEqual(call('admin:announce', { text: 'again' }), { ok: false, error: 'Túl sok művelet, várj egy kicsit.' });
  advance(30_001);
  assert.equal(call('admin:announce', { text: 'later', level: 'warn' })['ok'], true);
});

test('stats: activities, voice, online and moderation counts', (t) => {
  const { call } = setup(t);
  const s = call('admin:stats');
  assert.deepEqual(s['online'], { sockets: 0, sessions: 1, authenticated: 1, guests: 0, admins: 1 });
  assert.deepEqual((s['activities'] as Array<{ kind: string; channelId: string }>).map((a) => [a.kind, a.channelId]), [
    ['arena', 'hang-altalanos'], ['chess', 'hang-chill']
  ]);
  assert.deepEqual(s['moderation'], { banned: 0, muted: 0, openDmReports: 0 });
  assert.equal((s['voice'] as unknown[]).length, 3);
});

test('refusals on protected targets are audited as refused', (t) => {
  const { call, policy } = setup(t);
  assert.deepEqual(call('admin:ban', { accountId: 'acc-owner' }), { ok: false, error: 'Ezt a felhasználót nem módosíthatod.' });
  assert.deepEqual(call('admin:role-revoke', { accountId: 'acc-owner' }), { ok: false, error: 'A tulajdonos jogai nem vonhatók vissza.' });
  const rows = policy.repo.queryAudit({ limit: 10 });
  assert.deepEqual(rows.map((r) => [r.action, r.details?.['outcome']]), [['role-revoke', 'refused'], ['ban', 'refused']]);
});
