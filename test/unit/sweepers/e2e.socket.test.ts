// Phase J (spec 149–150) end to end through the real Application (127.0.0.1:<ephemeral>, isolated DB) with real
// socket.io clients. The sweepers module is mounted by the test with a manual clock and scheduler (the tick loop runs
// only when the test fires it) and clock-driven limiters, so nothing depends on wall time. Each test has its own
// channel (no other file's rows mix in); poses and loads are seeded on the server, as the G / I e2e do. It mounts the
// real `createSweepersModule` (providers, api, prewarm), only with the clock, scheduler, channels and limiters swapped.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import type { Socket as ClientSocket } from 'socket.io-client';
import { cityLayout } from '../../../src/modules/sweepers/city/cityLayout.ts';
import { emptyLoad } from '../../../src/modules/sweepers/debris/personal.ts';
import type { PersonalStatePayload } from '../../../src/modules/sweepers/debris/personal.ts';
import { HAND, KIND, PACK_KG } from '../../../src/modules/sweepers/debris/tables.ts';
import type { EconomyUpdate } from '../../../src/modules/sweepers/economy/Economy.ts';
import { lmeEpoch, lmeRow } from '../../../src/modules/sweepers/economy/lme.ts';
import { receipt, split } from '../../../src/modules/sweepers/economy/payout.ts';
import { hexAt } from '../../../src/modules/sweepers/hexGrid.ts';
import { InputRateLimiter } from '../../../src/modules/sweepers/InputRateLimiter.ts';
import type { LogisticsUpdate } from '../../../src/modules/sweepers/logistics/LogisticsWorld.ts';
import { pathPoint } from '../../../src/modules/sweepers/logistics/shapes.ts';
import { TYPE } from '../../../src/modules/sweepers/logistics/tables.ts';
import { SWEEPERS_ERRORS } from '../../../src/modules/sweepers/SweepersError.ts';
import { createSweepersModule } from '../../../src/modules/sweepers/sweepersModule.ts';
import type { SweepersService } from '../../../src/modules/sweepers/SweepersService.ts';
import type { InitStatePayload, PlayerSnapshot, ScaleWeighedPayload, SweepersSessionUpdate, TickSyncPayload } from '../../../src/modules/sweepers/types.ts';
import { TestApp, waitFor } from '../support/TestApp.ts';
import { paint } from './debrisSupport.ts';
import { TICK_MS } from './logisticsSupport.ts';
import { ManualClock, ManualScheduler } from './support.ts';

const CHANNELS = ['e2e-j1', 'e2e-j2', 'e2e-j3', 'e2e-j4', 'e2e-j5', 'e2e-j6'].map((id) => ({ id, name: `E2E ${id}`, userLimit: 20 }));
const WB = cityLayout().landmarks.weighbridge;
const OFFICE = cityLayout().landmarks.office;
const dbPath = process.env['SHARKVOIC_DB_PATH'] ?? '';
assert.ok(dbPath.startsWith(os.tmpdir()), 'must run on the isolated test DB');

const clock = new ManualClock();
const scheduler = new ManualScheduler();
let service: SweepersService | null = null;
// The real factory with test seams: rate limits have their own tests, here they run on the manual clock and never bind.
const open = (): InputRateLimiter => new InputRateLimiter(1_000, 1_000, () => clock.now());
const sweepers = createSweepersModule({
  clock,
  scheduler: scheduler.schedule,
  channels: CHANNELS,
  limits: { input: open(), room: open(), sweep: open(), action: open(), buy: open(), tie: open(), build: open(), logistics: open(), vehicle: open(), robot: open(), shout: open(), security: open() },
  onService: (own) => { service = own; }
});

let t: TestApp;
before(async () => { t = await TestApp.start({ moduleOverrides: { sweepers } }); });
after(async () => { await t.stop(); });

const ack = (client: ClientSocket, event: string, payload: unknown): Promise<Record<string, unknown>> =>
  client.timeout(2000).emitWithAck(event, payload) as Promise<Record<string, unknown>>;

/** Fires `n` ticks of the scheduled loop, `ms` of manual time each. */
function ticks(n: number, ms = TICK_MS): void {
  for (let i = 0; i < n; i++) {
    clock.ms += ms;
    for (const loop of scheduler.loops) if (!loop.cancelled) loop.task();
  }
}

/** An acked read-only round trip: every event the server emitted to `client` before it has arrived. */
async function flush(client: ClientSocket, channelId: string): Promise<void> {
  assert.equal((await ack(client, 'miskolc:fleet_stats', { channelId }))['ok'], true);
}

async function enter(client: ClientSocket, channelId: string): Promise<InitStatePayload> {
  const initP = waitFor<InitStatePayload>(client, 'miskolc:init_state', () => true, 10_000);
  // A first join generates the room's debris world: more headroom than the 2 s of the other acks.
  assert.deepEqual(await client.timeout(10_000).emitWithAck('miskolc:join_room', { channelId }), { ok: true });
  return initP;
}

/** The server room and the player of `client` in it. */
function serverSide(channelId: string, client: ClientSocket) {
  const room = service?.room(channelId);
  assert.ok(room);
  const player = room.bySocket(client.id ?? '');
  assert.ok(player);
  const at = (x: number, z: number, rotY = 0): void => { player.pose = { ...player.pose, x, y: 0, z, rotY }; };
  /** Removes every item and empties every cell within `radius` of (x, z). */
  const clear = (x: number, z: number, radius: number): void => {
    for (const { item } of room.debris.itemsNear(x, z, radius)) room.debris.remove(item.id);
    paint(room.debris, x, z, radius, 0);
  };
  return { room, player, at, clear };
}

test('149/1: two clients join one room and see each other (init_state, player_joined, tick_sync)', async () => {
  const ROOM = 'e2e-j1';
  const { client: a } = await t.joinAsGuest('SwJAnna');
  const { client: b } = await t.joinAsGuest('SwJBeni');
  const initA = await enter(a, ROOM);
  assert.equal(initA.roomId, ROOM);
  assert.deepEqual(initA.players.map((p) => p.username), ['SwJAnna']);
  const joined = waitFor<PlayerSnapshot>(a, 'miskolc:player_joined');
  const initB = await enter(b, ROOM);
  assert.equal((await joined).id, initB.selfId);
  assert.equal((await joined).username, 'SwJBeni');
  assert.deepEqual(initB.players.map((p) => p.username).sort(), ['SwJAnna', 'SwJBeni']);
  assert.notEqual(initA.selfId, initB.selfId);
  // A moves; B sees the new pose in the next tick_sync.
  const self = initA.players[0];
  assert.ok(self);
  const seen = waitFor<TickSyncPayload>(b, 'miskolc:tick_sync', (s) => s.p.some(([id]) => id === initA.selfId));
  clock.ms += 100;
  assert.deepEqual(await ack(a, 'miskolc:player_input', { channelId: ROOM, seq: 1, x: self.x + 0.4, y: 0, z: self.z, rotY: 0, state: 'WALK' }), { ok: true });
  ticks(1);
  const row = (await seen).p.find(([id]) => id === initA.selfId);
  assert.deepEqual(row?.slice(0, 4), [initA.selfId, Math.round((self.x + 0.4) * 100), 0, Math.round(self.z * 100)]);
  a.close();
  b.close();
});

test('149/2: picking up 20 × 1 kg copper clamps at the 10 kg pack: 10 taken, then tooHeavy; server totals match', async () => {
  const ROOM = 'e2e-j2';
  const { client } = await t.joinAsGuest('SwJCopper');
  const init = await enter(client, ROOM);
  assert.equal(init.personal.caps.packKg, PACK_KG[0]);
  const s = serverSide(ROOM, client);
  const SPOT = { x: 4, z: 4 };
  s.clear(SPOT.x, SPOT.z, 4);
  s.at(SPOT.x, SPOT.z, 0);
  // 20 copper pieces of 1 kg in a row 1 m ahead (rotY 0 faces −z), inside the hand's 2 m / 80° sector.
  const ids = Array.from({ length: 20 }, (_, i) => {
    const item = s.room.debris.place(KIND.copper, SPOT.x - 0.38 + i * 0.04, SPOT.z - 1, 100, 0, 0);
    assert.ok(item);
    return item.id;
  });
  assert.deepEqual(await ack(client, 'miskolc:player_action', { channelId: ROOM, kind: 'select', tool: HAND }), { ok: true });
  const acks: Array<Record<string, unknown>> = [];
  for (let seq = 1; seq <= 20; seq++) {
    clock.ms += 1_000;
    acks.push(await ack(client, 'miskolc:sweep_hit', { channelId: ROOM, seq, tool: HAND, alt: 0, x: SPOT.x, z: SPOT.z, rotY: 0 }));
  }
  const taken = acks.filter((a) => a['ok'] === true);
  assert.equal(taken.length, 10, JSON.stringify(acks));
  assert.ok(taken.every((a) => a['kg'] === 1 && (a['items'] as number[]).length === 1));
  assert.ok(acks.slice(0, 10).every((a) => a['ok'] === true), 'the first 10 are taken');
  for (const refusal of acks.slice(10)) assert.deepEqual(refusal, { ok: false, error: SWEEPERS_ERRORS.tooHeavy, code: 'SWEEPERS_REFUSED' });
  // Server totals: exactly the pack limit in the pack, the other 10 pieces still in the world.
  assert.equal(s.player.personal.pack.copperG, PACK_KG[0]! * 1000);
  assert.equal(ids.filter((id) => s.room.debris.items.has(id)).length, 10);
  const personal = waitFor<PersonalStatePayload>(client, 'miskolc:personal_update');
  ticks(1);
  assert.equal((await personal).pack.copperG, 10_000);
  client.close();
});

test('149/3: miskolc:tie_bag creates a bag at finite, in-bounds coordinates, broadcast to both clients', async () => {
  const ROOM = 'e2e-j3';
  const { client: a } = await t.joinAsGuest('SwJTier');
  const { client: b } = await t.joinAsGuest('SwJWatcher');
  await enter(a, ROOM);
  await enter(b, ROOM);
  const updatesA: LogisticsUpdate[] = [];
  const updatesB: LogisticsUpdate[] = [];
  a.on('miskolc:logistics_update', (u: LogisticsUpdate) => { updatesA.push(u); });
  b.on('miskolc:logistics_update', (u: LogisticsUpdate) => { updatesB.push(u); });
  const s = serverSide(ROOM, a);
  s.at(4, 4, 0);
  s.player.personal.pack = { ...emptyLoad(), dustG: 6_000 };
  clock.ms += 2_000;
  const tied = await ack(a, 'miskolc:tie_bag', { channelId: ROOM, tier: 0 });
  assert.equal(tied['ok'], true, JSON.stringify(tied));
  assert.equal(tied['kg'], 6);
  const id = tied['id'] as number;
  ticks(1);
  await flush(a, ROOM);
  await flush(b, ROOM);
  for (const updates of [updatesA, updatesB]) {
    const row = updates.flatMap((u) => u.b ?? []).find((r) => r[0] === id);
    assert.ok(row, 'the bag row reached the client');
    const [x, y, z] = [row[4] / 100, row[5] / 100, row[6] / 100];
    assert.ok([x, y, z].every(Number.isFinite), JSON.stringify(row));
    assert.equal(row[3], 0, 'on the ground');
    assert.ok(hexAt(x, z) !== null && y >= 0 && y < 2, `in bounds: ${JSON.stringify(row)}`);
    assert.ok(Math.hypot(x - 4, z - 3.4) < 0.7, 'in front of the player');
  }
  const bag = s.room.logistics.bags.get(id);
  assert.ok(bag);
  assert.equal(Math.round(bag.x * 100), updatesB.flatMap((u) => u.b ?? []).find((r) => r[0] === id)?.[4]);
  a.close();
  b.close();
});

test('149/4: a loaded Simson driven onto the weighbridge pays the receipt formula; team funds and the wage update', async () => {
  const ROOM = 'e2e-j4';
  const { client } = await t.joinAsGuest('SwJDriver');
  await enter(client, ROOM);
  const s = serverSide(ROOM, client);
  s.room.teamFunds = 100_000;
  const economy: EconomyUpdate[] = [];
  client.on('miskolc:economy', (u: EconomyUpdate) => { economy.push(u); });
  s.at(OFFICE.x - 5, OFFICE.z + 2.6);
  assert.equal((await ack(client, 'miskolc:buy_upgrade', { channelId: ROOM, item: 'vehicle', tier: 2 }))['ok'], true);
  const simson = [...s.room.vehicles.vehicles.values()].find((v) => v.type === 2);
  assert.ok(simson);
  const fundsAfterBuy = s.room.teamFunds;
  // Heading +x the bed point is 1.6 m behind the Simson: dump a 5 kg copper pack into it.
  const pack = { ...emptyLoad(), copperG: 5_000 };
  s.player.personal.pack = { ...pack };
  s.at(simson.x - 1.6, simson.z + 0.6);
  assert.deepEqual(await ack(client, 'miskolc:player_action', { channelId: ROOM, kind: 'dump' }), { ok: true, bedKg: 5 });
  s.at(simson.x, simson.z + 1);
  assert.deepEqual(await ack(client, 'miskolc:vehicle_enter', { channelId: ROOM, id: simson.id, seat: 0 }), { ok: true, seat: 0 });
  const cashBefore = s.player.personal.cash;
  // Drive at 8 m/s (top 10.6) in 50 ms steps of manual time: east along z = −10 to x = 6, then to the scale centre.
  let x = simson.x;
  let z = simson.z;
  let seq = 0;
  for (const [tx, tz] of [[6, z], [WB.x, WB.z]] as const) {
    while (Math.hypot(tx - x, tz - z) > 1e-6) {
      const d = Math.hypot(tx - x, tz - z);
      const step = Math.min(0.4, d);
      const rotY = Math.atan2(-(tx - x), -(tz - z));
      x += ((tx - x) / d) * step;
      z += ((tz - z) / d) * step;
      clock.ms += 50;
      assert.deepEqual(await ack(client, 'miskolc:vehicle_drive', { channelId: ROOM, seq: ++seq, x, y: 0, z, rotY }), { ok: true });
    }
  }
  assert.ok(Math.hypot(simson.x - WB.x, simson.z - WB.z) < 0.05, `on the scale: ${simson.x}, ${simson.z}`);
  const weighedP = waitFor<ScaleWeighedPayload>(client, 'miskolc:scale_weighed');
  ticks(23); // 1.93 s still: not yet
  await flush(client, ROOM);
  assert.equal(s.room.teamFunds, fundsAfterBuy);
  ticks(2);
  const sale = await weighedP;
  // The LME epoch comes from the room's (manual) clock, not from the payload.
  const epoch = lmeEpoch(clock.now());
  assert.equal(sale.epoch, epoch);
  const bill = receipt([{ load: pack, proc: 0 }], lmeRow(epoch).pct);
  const { each, team } = split(bill.total, 1);
  assert.deepEqual(sale.veh, { id: simson.id, type: 2, tareKg: 140 });
  assert.deepEqual([sale.scale, sale.by, sale.kgDg, sale.total, sale.each, sale.team], [0, s.player.id, 500, bill.total, each, team]);
  assert.deepEqual(sale.lines, bill.lines);
  assert.ok(bill.total > 0);
  ticks(1);
  await flush(client, ROOM);
  assert.equal(s.room.teamFunds, fundsAfterBuy + team);
  assert.equal(economy.map((u) => u.funds).filter((f) => f !== undefined).at(-1), fundsAfterBuy + team);
  assert.equal(s.player.personal.cash, cashBefore + each);
  assert.equal(simson.load.copperG, 0, 'the bed is emptied');
  client.close();
});

test('149/5: a conveyor is built and a bag thrown onto it moves along the belt vector over ticks', async () => {
  const ROOM = 'e2e-j5';
  const { client } = await t.joinAsGuest('SwJBelt');
  await enter(client, ROOM);
  const s = serverSide(ROOM, client);
  s.room.teamFunds = 10_000_000;
  const updates: LogisticsUpdate[] = [];
  client.on('miskolc:logistics_update', (u: LogisticsUpdate) => { updates.push(u); });
  s.clear(4, -5, 6);
  s.at(4, -2);
  const placed = await ack(client, 'miskolc:place_structure', { channelId: ROOM, type: TYPE.belt5, x: 4, z: -7, rot: 0, lvl: 0 });
  assert.equal(placed['ok'], true, JSON.stringify(placed));
  const beltId = placed['id'] as number;
  s.at(4, -2.5);
  s.player.personal.pack = { ...emptyLoad(), dustG: 10_000 };
  clock.ms += 2_000;
  const tied = await ack(client, 'miskolc:tie_bag', { channelId: ROOM, tier: 0 });
  assert.equal(tied['ok'], true, JSON.stringify(tied));
  const bagId = tied['id'] as number;
  assert.deepEqual(await ack(client, 'miskolc:logistics_action', { channelId: ROOM, kind: 'pickup', id: bagId }), { ok: true });
  const thrown = await ack(client, 'miskolc:logistics_action', { channelId: ROOM, kind: 'throw', power: 3, pitch: 0, rotY: 0 });
  assert.equal(thrown['into'], 'belt', JSON.stringify(thrown));
  ticks(1);
  await flush(client, ROOM);
  const row = updates.flatMap((u) => u.c ?? []).find((c) => c[0] === bagId && c[4] === beltId);
  assert.ok(row, 'the client got the bag cargo row on the belt');
  assert.equal(row[7], 1, 'a moving row (the client advances it along the belt)');
  const cargo = s.room.logistics.cargo.get(bagId);
  assert.ok(cargo && cargo.node === beltId && cargo.mv === 1);
  const s0 = cargo.s;
  const belt = s.room.logistics.structures.get(beltId);
  assert.ok(belt);
  const p0 = pathPoint(belt, cargo.s, cargo.way);
  // 12 ticks ≈ 1 s at the 1.4 m/s belt speed.
  ticks(12);
  const advanced = cargo.s - s0;
  const expected = 1.4 * (12 * TICK_MS) / 1000;
  assert.ok(Math.abs(advanced - expected) < 0.1 * expected, `advanced ${advanced} m, expected ${expected}`);
  // The belt (rot 0) runs along −z: the bag's world point on the belt moved that whole distance toward −z.
  const p1 = pathPoint(belt, cargo.s, cargo.way);
  assert.ok(Math.abs(p1.x - p0.x) < 1e-9 && Math.abs((p0.z - p1.z) - advanced) < 1e-9, `moved (${p1.x - p0.x}, ${p1.z - p0.z})`);
  client.close();
});

test('150: while a sweepers world runs in the channel, voice join, screen share and a watch party still work', async () => {
  const ROOM = 'e2e-j6';
  const { client: a } = await t.joinAsGuest('SwJVoiceA');
  const { client: b } = await t.joinAsGuest('SwJVoiceB');
  const voiceA = waitFor<{ channelId: string }>(a, 'voice:joined');
  a.emit('voice:join', { channelId: ROOM });
  assert.equal((await voiceA).channelId, ROOM);
  const started = waitFor<SweepersSessionUpdate>(a, 'miskolc:session-updated', (u) => u.state !== null);
  const initA = await enter(a, ROOM);
  assert.equal((await started).state?.active, true);

  // B joins voice: the voice events of the channel, then the sweepers room state last.
  const peerJoined = waitFor<{ peerId: string }>(a, 'voice:peer-joined');
  const voiceB = waitFor<{ channelId: string; peers: Array<{ id: string }> }>(b, 'voice:joined');
  const sessionB = waitFor<SweepersSessionUpdate>(b, 'miskolc:session-updated');
  b.emit('voice:join', { channelId: ROOM });
  assert.deepEqual((await voiceB).peers.map((p) => p.id), [a.id]);
  assert.equal((await peerJoined).peerId, b.id);
  assert.deepEqual(await sessionB, { channelId: ROOM, state: { active: true, startedBy: 'SwJVoiceA', playerCount: 1 } });

  // Screen share and WebRTC signalling relay inside the channel.
  const sharing = waitFor<{ userId: string; isSharing: boolean }>(b, 'voice:user-screen-sharing');
  a.emit('voice:screen-share', { isSharing: true });
  assert.deepEqual(await sharing, { userId: a.id, isSharing: true });
  const signal = waitFor<{ senderPeerId: string }>(b, 'webrtc:signal');
  a.emit('webrtc:signal', { targetPeerId: b.id, signal: { type: 'offer', sdp: 'x' } });
  assert.equal((await signal).senderPeerId, a.id);

  // Another activity in the same channel: a watch party.
  const watchA = waitFor<{ videoId: string } | null>(a, 'watch:state', (s) => s !== null);
  const watchB = waitFor<{ videoId: string } | null>(b, 'watch:state', (s) => s !== null);
  b.emit('watch:update-media', { channelId: ROOM, url: 'https://youtu.be/dQw4w9WgXcQ', videoId: 'dQw4w9WgXcQ', title: 'Klip' });
  assert.equal((await watchA)?.videoId, 'dQw4w9WgXcQ');
  assert.equal((await watchB)?.videoId, 'dQw4w9WgXcQ');

  // The sweepers world keeps ticking for its player meanwhile.
  const tick = waitFor<TickSyncPayload>(a, 'miskolc:tick_sync', (p) => p.p.some(([id]) => id === initA.selfId));
  clock.ms += 100;
  const self = initA.players[0];
  assert.ok(self);
  assert.deepEqual(await ack(a, 'miskolc:player_input', { channelId: ROOM, seq: 1, x: self.x + 0.3, y: 0, z: self.z, rotY: 0, state: 'WALK' }), { ok: true });
  ticks(1);
  await tick;
  a.close();
  b.close();
});
