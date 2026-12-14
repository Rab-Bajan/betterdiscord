// Account takeover regression (review-admin.md HIGH): a guest must not resume or edit a password account.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import type { Socket as ClientSocket } from 'socket.io-client';
import { TestApp, waitFor } from '../support/TestApp.ts';

interface User { accountId: string | null; username: string; avatarColor: string; isAdmin: boolean }

let t: TestApp;
before(async () => { t = await TestApp.start(); });
after(async () => { await t.stop(); });

async function register(username: string): Promise<{ client: ClientSocket; user: User; token: string }> {
  const client = await t.connectClient();
  const ok = waitFor<{ user: User; token: string }>(client, 'auth:success');
  client.emit('auth:register', { username, password: 'jelszo1' });
  return { client, ...(await ok) };
}

async function guest(username: string, accountId?: string): Promise<{ client: ClientSocket; self: User }> {
  const client = await t.connectClient();
  const init = waitFor<{ self: User }>(client, 'init:data');
  client.emit('user:join', { username, accountId });
  return { client, self: (await init).self };
}

/** Sends a profile update and resolves with whichever answer comes back. */
function updateProfile(c: ClientSocket, payload: Record<string, unknown>): Promise<{ ok: User } | { error: string }> {
  return new Promise((resolve) => {
    const done = (r: { ok: User } | { error: string }): void => { c.off('user:profile-updated'); c.off('profile:error'); resolve(r); };
    c.once('user:profile-updated', (ok: User) => done({ ok }));
    c.once('profile:error', ({ error }: { error: string }) => done({ error }));
    c.emit('user:update-profile', payload);
  });
}

test('a guest claiming the owner accountId cannot rename it away and take the owner name', async () => {
  const owner = await register('bajan');
  assert.equal(owner.user.isAdmin, true);

  const g = await guest('Mallory', owner.user.accountId as string);
  assert.equal(g.self.accountId, null, 'a password account id is not resumed by a guest');
  const res = await updateProfile(g.client, { username: 'renamed_owner' });
  assert.ok(!('ok' in res) || res.ok.accountId !== owner.user.accountId, 'owner account untouched');

  const a = await t.connectClient();
  const err = waitFor<{ error: string }>(a, 'auth:error');
  a.emit('auth:register', { username: 'bajan', password: 'attacker1' });
  assert.equal((await err).error, 'Ez a felhasználónév már foglalt!');

  const relogin = await t.connectClient();
  const back = waitFor<{ user: User }>(relogin, 'auth:success');
  relogin.emit('auth:login', { username: 'bajan', password: 'jelszo1' });
  assert.equal((await back).user.accountId, owner.user.accountId);
  [owner.client, g.client, a, relogin].forEach((c) => c.close());
});

test('a guest cannot re-avatar a password account by claiming its id or its name', async () => {
  const alice = await register('Alice');
  const byId = await guest('Eve', alice.user.accountId as string);
  assert.equal(byId.self.accountId, null);
  const byName = await guest('Eve2');
  assert.deepEqual(await updateProfile(byName.client, { username: 'Alice', avatarColor: '#000000' }),
    { error: 'Ez a név már foglalt egy másik felhasználó által!' });

  const relogin = await t.connectClient();
  const back = waitFor<{ user: User }>(relogin, 'auth:success');
  relogin.emit('auth:login', { username: 'Alice', password: 'jelszo1' });
  assert.equal((await back).user.avatarColor, alice.user.avatarColor);
  [alice.client, byId.client, byName.client, relogin].forEach((c) => c.close());
});

test('normal flows: guest re-join by name or id, token resume, and own profile edits', async () => {
  const g1 = await guest('Vendeg1');
  const made = await updateProfile(g1.client, { username: 'Vendeg1', avatarColor: '#111111' });
  assert.ok('ok' in made);
  g1.client.close();
  // reload: same name edits the same guest account
  const g2 = await guest('Vendeg1');
  const again = await updateProfile(g2.client, { username: 'Vendeg1', avatarColor: '#222222' });
  assert.ok('ok' in again && again.ok.avatarColor === '#222222');
  g2.client.close();
  // a guest account id is still resumed without auth
  const db = new Database(process.env['SHARKVOIC_DB_PATH'] as string, { readonly: true });
  const guestId = (db.prepare('SELECT id FROM accounts WHERE username = ?').get('Vendeg1') as { id: string }).id;
  db.close();
  const g3 = await guest('Vendeg1', guestId);
  assert.equal(g3.self.accountId, guestId);
  g3.client.close();

  const bob = await register('Bob');
  const tok = await t.connectClient();
  const resumed = waitFor<{ user: User }>(tok, 'auth:success');
  tok.emit('auth:verify-token', { token: bob.token });
  assert.equal((await resumed).user.accountId, bob.user.accountId);
  const edit = await updateProfile(tok, { username: 'Bobby', avatarColor: '#333333' });
  assert.ok('ok' in edit && edit.ok.username === 'Bobby' && edit.ok.accountId === bob.user.accountId);
  [bob.client, tok].forEach((c) => c.close());
});
