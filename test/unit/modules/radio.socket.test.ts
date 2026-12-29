import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Socket as ClientSocket } from 'socket.io-client';
import { TestApp, waitFor } from '../support/TestApp.ts';

interface Update { channelId: string; session: { stationId: string; name: string; playing: boolean; by: string } | null }

let app: TestApp;
before(async () => { app = await TestApp.start(); });
after(async () => { await app.stop(); });

const ROOM = 'voice-general';
const next = (client: ClientSocket) => waitFor<Update>(client, 'radio:state');
/** Events of one socket arrive in order, so a `radio:get` answer proves everything before it was handled. */
const ask = (client: ClientSocket) => { const reply = next(client); client.emit('radio:get', { channelId: ROOM }); return reply; };
async function member(name: string): Promise<ClientSocket> {
  const { client } = await app.joinAsGuest(name);
  const joined = waitFor(client, 'voice:joined');
  client.emit('voice:join', { channelId: ROOM });
  await joined;
  return client;
}

test('a voice room shares one station; outsiders and bad payloads change nothing', async () => {
  const anna = await member('Anna');
  const bela = await member('Bela');
  const { client: outsider } = await app.joinAsGuest('Kulso');

  const heard = next(bela);
  anna.emit('radio:set', { channelId: ROOM, stationId: 'klubradio', name: 'Klubrádió' });
  assert.deepEqual(await heard, { channelId: ROOM, session: { stationId: 'klubradio', name: 'Klubrádió', playing: true, by: 'Anna' } });

  const paused = next(anna);
  bela.emit('radio:playing', { channelId: ROOM, playing: false });
  assert.equal((await paused).session?.playing, false);

  outsider.emit('radio:set', { channelId: ROOM, stationId: 'x', name: 'x' });
  outsider.emit('radio:stop', { channelId: ROOM });
  anna.emit('radio:set', { channelId: ROOM, stationId: 'x'.repeat(101), name: 'x' });
  anna.emit('radio:set', { channelId: ROOM, stationId: 7, name: 'x' });
  anna.emit('radio:playing', { channelId: ROOM, playing: 'yes' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const state = await ask(anna);
  assert.deepEqual([state.session?.stationId, state.session?.playing], ['klubradio', false]);

  const stopped = next(anna);
  bela.emit('radio:stop', { channelId: ROOM });
  assert.equal((await stopped).session, null);
});

test('whoever comes back alone to a room does not get the old station', async () => {
  const cili = await member('Cili');
  const set = next(cili);
  cili.emit('radio:set', { channelId: ROOM, stationId: 'klubradio', name: 'Klubrádió' });
  await set;
  // Anna and Bela from the first test are still in the room.
  assert.equal((await ask(cili)).session?.stationId, 'klubradio');

  for (const user of app.app.users.values()) if (user.username !== 'Cili') user.voiceChannel = null;
  assert.equal((await ask(cili)).session, null);
});

test('one member cannot keep the room switching', async () => {
  const dani = await member('Dani');
  for (let i = 1; i <= 12; i++) dani.emit('radio:set', { channelId: ROOM, stationId: `s${i}`, name: 'x' });
  await new Promise((resolve) => setTimeout(resolve, 200)); // the broadcasts, before asking
  assert.equal((await ask(dani)).session?.stationId, 's10');
});
