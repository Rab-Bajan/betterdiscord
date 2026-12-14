// End-to-end admin overhaul: the full Application with real socket.io clients (plan §5 A1-2).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import type { Socket as ClientSocket } from 'socket.io-client';
import { TestApp, waitFor } from '../../support/TestApp.ts';

type Ack = Record<string, unknown> & { ok: boolean; error?: string };
interface Authed { client: ClientSocket; user: { id: string; accountId: string; isAdmin: boolean }; token: string }

let t: TestApp;
before(async () => { t = await TestApp.start(); });
after(async () => { await t.stop(); });

const ack = (c: ClientSocket, event: string, payload: unknown = {}): Promise<Ack> =>
  c.timeout(3000).emitWithAck(event, payload) as Promise<Ack>;

/** Waits briefly and fails if `event` arrives. */
const never = (c: ClientSocket, event: string, ms = 300): Promise<void> => new Promise((resolve, reject) => {
  const on = (): void => { reject(new Error(`unexpected ${event}`)); };
  c.on(event, on);
  setTimeout(() => { c.off(event, on); resolve(); }, ms);
});

async function authed(event: 'auth:register' | 'auth:login', username: string, password = 'jelszo1'): Promise<Authed> {
  const client = await t.connectClient();
  const ok = waitFor<{ user: Authed['user']; token: string }>(client, 'auth:success');
  client.emit(event, { username, password });
  const res = await ok;
  return { client, user: res.user, token: res.token };
}
const login = (username: string): Promise<Authed> => authed('auth:login', username);

// The default owner name (ADMIN_USERNAMES unset) is `bajan`.
let ownerAccountId = '';
const owner = async (): Promise<Authed> => login('bajan'); // a fresh socket per test keeps the per-socket rate limit clear

test('a non-admin socket is refused every admin event, old and new', async () => {
  const { client } = await t.joinAsGuest('Nobody');
  const events = [
    'casino-list', 'casino-set-balance', 'casino-set-rig', 'dm-reports', 'dm-report-context', 'dm-remove-message', 'dm-resolve',
    'chess-force-move', 'chess-put', 'chess-set-turn', 'roles', 'role-grant', 'role-revoke', 'users', 'kick', 'timeout', 'ban',
    'unban', 'reset-avatar', 'rename', 'chat-recent', 'chat-delete', 'chat-purge', 'announce', 'audit', 'stats'
  ];
  for (const e of events) assert.deepEqual(await ack(client, `admin:${e}`, {}), { ok: false, error: 'Nincs jogosultságod ehhez.' }, e);
  client.close();
});

test('a DB admin is admin at login, and the last admin cannot demote itself', async () => {
  const solo = await authed('auth:register', 'Solo');
  assert.equal(solo.user.isAdmin, false);
  const db = new Database(process.env['SHARKVOIC_DB_PATH'] as string);
  db.prepare("INSERT INTO account_roles (account_id, role, granted_by, granted_at) VALUES (?, 'admin', 'seed', 1)").run(solo.user.accountId);
  db.close();
  const again = await login('Solo');
  assert.equal(again.user.isAdmin, true);
  assert.deepEqual(await ack(again.client, 'admin:role-revoke', { accountId: solo.user.accountId }), { ok: false, error: 'Az utolsó admin nem távolítható el.' });
  const audit = await ack(again.client, 'admin:audit', { action: 'role-revoke' });
  assert.equal((audit['entries'] as Array<{ outcome: string }>)[0]?.outcome, 'refused');
  solo.client.close();
  again.client.close();
});

test('grant and revoke update every live session of the account; rank rules hold', async () => {
  const boss = await authed('auth:register', 'bajan');
  ownerAccountId = boss.user.accountId;
  assert.equal(boss.user.isAdmin, true);
  const bea1 = await authed('auth:register', 'Bea');
  const bea2 = await login('Bea');
  const solo = await login('Solo');

  const both = Promise.all([bea1, bea2].map((b) => waitFor<{ isAdmin: boolean }>(b.client, 'user:role-updated')));
  const granted = await ack(boss.client, 'admin:role-grant', { accountId: bea1.user.accountId });
  assert.equal(granted.ok, true);
  assert.deepEqual((granted['admin'] as Record<string, unknown>)['grantedBy'], 'bajan');
  assert.deepEqual(await both, [{ isAdmin: true }, { isAdmin: true }]);
  assert.equal((await ack(bea2.client, 'admin:stats')).ok, true);
  assert.deepEqual(await ack(boss.client, 'admin:role-grant', { accountId: bea1.user.accountId }), { ok: false, error: 'Már admin.' });

  // A guest placeholder account (created by a guest's profile update) cannot be granted.
  const ghost = await t.joinAsGuest('Ghost');
  ghost.client.emit('user:update-profile', { username: 'Ghost' });
  await waitFor(ghost.client, 'user:profile-updated');
  const found = await ack(boss.client, 'admin:users', { query: 'Ghost' });
  const ghostRow = (found['users'] as Array<{ accountId: string; guestAccount: boolean }>).find((u) => u.guestAccount);
  assert.ok(ghostRow);
  assert.deepEqual(await ack(boss.client, 'admin:role-grant', { accountId: ghostRow.accountId }), { ok: false, error: 'Vendég fiók nem lehet admin.' });

  // A banned account cannot be granted.
  const benny = await authed('auth:register', 'Benny');
  assert.equal((await ack(boss.client, 'admin:ban', { accountId: benny.user.accountId })).ok, true);
  assert.deepEqual(await ack(boss.client, 'admin:role-grant', { accountId: benny.user.accountId }), { ok: false, error: 'Kitiltott fiók nem lehet admin.' });
  assert.equal((await ack(boss.client, 'admin:unban', { accountId: benny.user.accountId })).ok, true);
  benny.client.close();

  // Bea (admin) against the owner and against another admin.
  assert.deepEqual(await ack(bea1.client, 'admin:role-revoke', { accountId: ownerAccountId }), { ok: false, error: 'A tulajdonos jogai nem vonhatók vissza.' });
  assert.deepEqual(await ack(bea1.client, 'admin:kick', { accountId: ownerAccountId }), { ok: false, error: 'Ezt a felhasználót nem módosíthatod.' });
  assert.deepEqual(await ack(bea1.client, 'admin:ban', { accountId: ownerAccountId }), { ok: false, error: 'Ezt a felhasználót nem módosíthatod.' });
  assert.deepEqual(await ack(bea1.client, 'admin:kick', { accountId: solo.user.accountId }), { ok: false, error: 'Ezt a felhasználót nem módosíthatod.' });
  assert.deepEqual(await ack(bea1.client, 'admin:ban', { accountId: solo.user.accountId }), { ok: false, error: 'Adminnal ezt nem teheted – előbb vond vissza az admin jogot.' });
  assert.deepEqual(await ack(boss.client, 'admin:ban', { accountId: solo.user.accountId }), { ok: false, error: 'Adminnal ezt nem teheted – előbb vond vissza az admin jogot.' });
  assert.deepEqual(await ack(boss.client, 'admin:ban', { accountId: ownerAccountId }), { ok: false, error: 'Ezt a felhasználót nem módosíthatod.' }, 'not yourself');

  const roles = await ack(boss.client, 'admin:roles');
  assert.deepEqual(roles['me'], { accountId: ownerAccountId, username: 'bajan', isOwner: true });
  assert.deepEqual((roles['admins'] as Array<{ username: string; role: string }>).map((a) => [a.username, a.role]), [['bajan', 'owner'], ['Bea', 'admin'], ['Solo', 'admin']]);
  assert.equal(roles['adminCount'], 3);

  const revoked = Promise.all([bea1, bea2].map((b) => waitFor<{ isAdmin: boolean }>(b.client, 'user:role-updated')));
  assert.deepEqual(await ack(boss.client, 'admin:role-revoke', { accountId: bea1.user.accountId }), { ok: true, accountId: bea1.user.accountId });
  assert.deepEqual(await revoked, [{ isAdmin: false }, { isAdmin: false }]);
  assert.deepEqual(await ack(bea2.client, 'admin:stats'), { ok: false, error: 'Nincs jogosultságod ehhez.' });

  // Self-demote is allowed while another admin remains.
  assert.equal((await ack(solo.client, 'admin:role-revoke', { accountId: solo.user.accountId })).ok, true);
  for (const c of [boss, bea1, bea2, solo]) c.client.close();
  ghost.client.close();
});

test('ban terminates the sessions and blocks login, token and guest name; unban restores login', async () => {
  const boss = await owner();
  const troll = await authed('auth:register', 'Troll');
  const terminated = waitFor<Record<string, unknown>>(troll.client, 'session:terminated');
  const gone = waitFor(troll.client, 'disconnect');
  assert.deepEqual(await ack(boss.client, 'admin:ban', { accountId: troll.user.accountId, reason: 'spam' }), { ok: true, disconnected: 1 });
  assert.deepEqual(await terminated, { reason: 'ban', message: 'spam', by: 'bajan' });
  await gone;

  const c = await t.connectClient();
  const loginErr = waitFor<{ error: string }>(c, 'auth:error');
  c.emit('auth:login', { username: 'troll', password: 'jelszo1' });
  assert.deepEqual(await loginErr, { error: 'A fiókod ki van tiltva.' });
  const tokenErr = waitFor(c, 'auth:token-invalid');
  c.emit('auth:verify-token', { token: troll.token });
  await tokenErr;
  const guestErr = waitFor<{ error: string }>(c, 'auth:error');
  c.emit('user:join', { username: 'TROLL' });
  assert.deepEqual(await guestErr, { error: 'A fiókod ki van tiltva.' });

  const banned = await ack(boss.client, 'admin:users', { filter: 'banned' });
  assert.deepEqual((banned['users'] as Array<{ username: string; bannedReason: string }>).map((u) => [u.username, u.bannedReason]), [['Troll', 'spam']]);
  assert.deepEqual(await ack(boss.client, 'admin:unban', { accountId: troll.user.accountId }), { ok: true });
  const back = await login('Troll');
  assert.equal(back.user.accountId, troll.user.accountId);
  c.close();
  back.client.close();
  boss.client.close();
});

test('kick by session disconnects only that socket', async () => {
  const boss = await owner();
  const g = await t.joinAsGuest('Kicky');
  const term = waitFor<Record<string, unknown>>(g.client, 'session:terminated');
  assert.deepEqual(await ack(boss.client, 'admin:kick', { sessionId: g.client.id }), { ok: true, disconnected: 1 });
  assert.deepEqual(await term, { reason: 'kick', message: null, by: 'bajan' });
  boss.client.close();
});

test('timeout blocks chat and voice and force-leaves voice; 0 lifts it', async () => {
  const boss = await owner();
  const mute = await authed('auth:register', 'Mute');
  const watcher = await t.joinAsGuest('Watcher');
  const joined = waitFor(mute.client, 'voice:joined');
  mute.client.emit('voice:join', { channelId: 'hang-altalanos' });
  await joined;

  const notice = waitFor<{ until: number; reason: string }>(mute.client, 'moderation:muted');
  const left = waitFor<Record<string, Array<{ id: string }>>>(watcher.client, 'voice:states-updated', (s) => !(s['hang-altalanos'] ?? []).some((m) => m.id === mute.client.id));
  const res = await ack(boss.client, 'admin:timeout', { accountId: mute.user.accountId, minutes: 5, reason: 'nyugi' });
  assert.equal(res.ok, true);
  assert.equal((await notice).reason, 'nyugi');
  await left;

  const blocked = waitFor(mute.client, 'moderation:muted');
  const quiet = never(watcher.client, 'chat:new-message');
  mute.client.emit('chat:message', { channelId: 'altalanos', text: 'hallo?' });
  await blocked;
  await quiet;
  const voiceBlocked = waitFor(mute.client, 'moderation:muted');
  const noJoin = never(mute.client, 'voice:joined');
  mute.client.emit('voice:join', { channelId: 'hang-altalanos' });
  await voiceBlocked;
  await noJoin;

  assert.deepEqual(await ack(boss.client, 'admin:timeout', { accountId: mute.user.accountId, minutes: 0 }), { ok: true, mutedUntil: null });
  const msg = waitFor<{ text: string }>(watcher.client, 'chat:new-message');
  mute.client.emit('chat:message', { channelId: 'altalanos', text: 'újra itt' });
  assert.equal((await msg).text, 'újra itt');
  for (const c of [boss.client, mute.client, watcher.client]) c.close();
});

test('chat-delete and chat-purge broadcast the ids and remove the rows', async () => {
  const boss = await owner();
  const other = await t.joinAsGuest('Reader');
  const ids: string[] = [];
  for (const text of ['egy', 'ketto', 'harom', 'negy']) {
    const got = waitFor<{ id: string; text: string }>(other.client, 'chat:new-message', (m) => m.text === text);
    boss.client.emit('chat:message', { channelId: 'gaming', text });
    ids.push((await got).id);
  }
  const del = waitFor<{ channelId: string; ids: string[] }>(other.client, 'chat:messages-deleted');
  assert.deepEqual(await ack(boss.client, 'admin:chat-delete', { channelId: 'gaming', messageId: ids[0] }), { ok: true, deleted: [ids[0]] });
  assert.deepEqual(await del, { channelId: 'gaming', ids: [ids[0]] });
  assert.deepEqual(await ack(boss.client, 'admin:chat-delete', { channelId: 'gaming', messageId: ids[0] }), { ok: false, error: 'Az üzenet már nem létezik.' });

  const purge = waitFor<{ ids: string[] }>(other.client, 'chat:messages-deleted');
  const purged = await ack(boss.client, 'admin:chat-purge', { channelId: 'gaming', count: 2 });
  assert.deepEqual(purged['deleted'], [ids[3], ids[2]]);
  assert.deepEqual((await purge).ids, [ids[3], ids[2]]);

  const recent = await ack(boss.client, 'admin:chat-recent', { channelId: 'gaming' });
  assert.deepEqual((recent['messages'] as Array<{ id: string }>).map((m) => m.id).filter((id) => ids.includes(id)), [ids[1]]);
  const fresh = await t.joinAsGuest('Fresh');
  const cached = ((fresh.init['channelMessages'] as Record<string, Array<{ id: string }>>)['gaming'] ?? []).map((m) => m.id);
  assert.deepEqual(cached.filter((id) => ids.includes(id)), [ids[1]]);
  for (const c of [boss.client, other.client, fresh.client]) c.close();
});

test('announce reaches every socket and is limited to one per 30 s', async () => {
  const boss = await owner();
  const g = await t.joinAsGuest('Listener');
  const heard = Promise.all([boss.client, g.client].map((c) => waitFor<Record<string, unknown>>(c, 'server:announcement')));
  const res = await ack(boss.client, 'admin:announce', { text: '  Karbantartás 22:00-kor  ', level: 'warn' });
  assert.equal(res.ok, true);
  for (const a of await heard) {
    assert.equal(a['id'], res['id']);
    assert.equal(a['text'], 'Karbantartás 22:00-kor');
    assert.equal(a['level'], 'warn');
    assert.equal(a['by'], 'bajan');
  }
  assert.deepEqual(await ack(boss.client, 'admin:announce', { text: 'még egy' }), { ok: false, error: 'Túl sok művelet, várj egy kicsit.' });
  boss.client.close();
  g.client.close();
});

test('rename and avatar reset by admin; renames into an owner name are refused', async () => {
  const boss = await owner();
  const r = await authed('auth:register', 'Renamee');
  const updated = waitFor<{ username: string }>(r.client, 'user:profile-updated');
  assert.deepEqual(await ack(boss.client, 'admin:rename', { accountId: r.user.accountId, username: '  Renamed  ' }), { ok: true, username: 'Renamed' });
  assert.equal((await updated).username, 'Renamed');
  assert.deepEqual(await ack(boss.client, 'admin:rename', { accountId: r.user.accountId, username: 'BAJAN' }), { ok: false, error: 'Ez a név fenntartott.' });
  assert.deepEqual(await ack(boss.client, 'admin:rename', { accountId: r.user.accountId, username: 'x' }), { ok: false, error: 'A felhasználónév 2 és 24 karakter közötti legyen!' });
  assert.deepEqual(await ack(boss.client, 'admin:rename', { accountId: r.user.accountId, username: 'Bea' }), { ok: false, error: 'Ez a név már foglalt egy másik felhasználó által!' });
  const avatar = waitFor<{ avatarUrl: string | null }>(r.client, 'user:profile-updated');
  assert.deepEqual(await ack(boss.client, 'admin:reset-avatar', { accountId: r.user.accountId }), { ok: true });
  assert.equal((await avatar).avatarUrl, null);

  const refused = waitFor<{ error: string }>(r.client, 'profile:error');
  r.client.emit('user:update-profile', { username: 'Bajan' });
  assert.deepEqual(await refused, { error: 'Ez a név fenntartott.' });
  const ownSame = waitFor<{ username: string }>(boss.client, 'user:profile-updated');
  boss.client.emit('user:update-profile', { username: 'bajan', avatarColor: '#123456' });
  assert.equal((await ownSame).username, 'bajan', 'the owner keeps its own name');
  boss.client.close();
  r.client.close();
});

test('every mutating event left an audit row; the cursor pages newest first', async () => {
  const boss = await owner();
  const all = await ack(boss.client, 'admin:audit', { limit: 200 });
  const actions = new Set((all['entries'] as Array<{ action: string }>).map((e) => e.action));
  for (const a of ['role-grant', 'role-revoke', 'ban', 'unban', 'kick', 'timeout', 'chat-delete', 'chat-purge', 'announce', 'rename', 'reset-avatar']) {
    assert.ok(actions.has(a), `audit has ${a}`);
  }
  const page = await ack(boss.client, 'admin:audit', { limit: 2 });
  const entries = page['entries'] as Array<{ id: number }>;
  assert.equal(entries.length, 2);
  assert.ok((entries[0]?.id ?? 0) > (entries[1]?.id ?? 0));
  const next = await ack(boss.client, 'admin:audit', { limit: 2, before: page['nextBefore'] });
  assert.ok((next['entries'] as Array<{ id: number }>).every((e) => e.id < (entries[1]?.id ?? 0)));
  const purge = (all['entries'] as Array<{ action: string; details: Record<string, unknown> }>).find((e) => e.action === 'chat-purge');
  assert.equal((purge?.details['deleted'] as unknown[]).length, 2, 'purged ids are kept in the audit');
  const stats = await ack(boss.client, 'admin:stats');
  assert.ok((stats['messages'] as { total: number }).total >= 2);
  boss.client.close();
});
