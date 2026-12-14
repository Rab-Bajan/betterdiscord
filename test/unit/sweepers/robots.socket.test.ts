// Phase G end to end through the real Application (127.0.0.1:<ephemeral>, isolated DB): a dock beside the
// landmark hopper → buy Béla → (bin seeded to 11.9 kg, dust around the dock) dispatch → robot_update state 2
// → alert binFull → state 4 → the hopper's kg rises → state 5 / 0; then with the jam draw at 1 and an iron
// item ahead: alert jammed → robot_action free → state 2; fleet_stats robotKg > 0. The sweepers module is
// mounted by the test so the room can be seeded (same wiring as `sweepersModule`).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import type { Socket as ClientSocket } from 'socket.io-client';
import type { ModuleFactory } from '../../../src/app/modules/ModuleFactory.ts';
import { voiceChannels } from '../../../src/config/channels.ts';
import { SqliteDatabase } from '../../../src/infrastructure/database/index.ts';
import { emptyLoad } from '../../../src/modules/sweepers/debris/personal.ts';
import { KIND } from '../../../src/modules/sweepers/debris/tables.ts';
import type { LogisticsUpdate } from '../../../src/modules/sweepers/logistics/LogisticsWorld.ts';
import { LANDMARK_HOPPER, TYPE } from '../../../src/modules/sweepers/logistics/tables.ts';
import type { RobotRow, RobotUpdate } from '../../../src/modules/sweepers/robots/RobotWorld.ts';
import { ALERT, RS } from '../../../src/modules/sweepers/robots/tables.ts';
import { InputRateLimiter } from '../../../src/modules/sweepers/InputRateLimiter.ts';
import { SweepersBroadcaster } from '../../../src/modules/sweepers/SweepersBroadcaster.ts';
import { SweepersController } from '../../../src/modules/sweepers/SweepersController.ts';
import { ensureSweepersSchema } from '../../../src/modules/sweepers/sweepersModule.ts';
import { SweepersRepository } from '../../../src/modules/sweepers/SweepersRepository.ts';
import { SweepersService } from '../../../src/modules/sweepers/SweepersService.ts';
import type { InitStatePayload } from '../../../src/modules/sweepers/types.ts';
import { TestApp, waitFor } from '../support/TestApp.ts';
import { paint } from './debrisSupport.ts';
import { HOPPER_DOCK } from './robotSupport.ts';

const ROOM = 'hang-chill';
/** 5.6 m from the MÉH office (the workbench), and 8.9 m from the dock (placement reach 10 m). */
const SPOT = { x: 10, z: -4 };
const BUILD = { x: 10, z: 8 };
const dbPath = process.env['SHARKVOIC_DB_PATH'] ?? '';
assert.ok(dbPath.startsWith(os.tmpdir()), 'must run on the isolated test DB');

let service: SweepersService | null = null;
const sweepers: ModuleFactory<'sweepers'> = (deps) => {
  const logger = deps.logger.child('Sweepers');
  assert.ok(ensureSweepersSchema(deps.database, logger));
  const own = new SweepersService({ store: new SweepersRepository(deps.database), events: new SweepersBroadcaster(deps.io), logger });
  service = own;
  return {
    controller: new SweepersController(own, deps.users, voiceChannels, logger, undefined, undefined, { shout: new InputRateLimiter(0.5, 2, () => 0) }),
    dispose: () => own.dispose(),
    api: { getSweepersSessions: () => own.summaries(), getSession: (channelId: string) => own.summaryOf(channelId) }
  };
};

let t: TestApp;
before(async () => { t = await TestApp.start({ moduleOverrides: { sweepers } }); });
after(async () => { await t.stop(); });

const ack = (client: ClientSocket, event: string, payload: unknown): Promise<Record<string, unknown>> =>
  client.timeout(2000).emitWithAck(event, payload) as Promise<Record<string, unknown>>;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

test('dock → buy Béla → dispatch → binFull → unload into the landmark hopper → recharge; jam → free → sweeping; fleet_stats', async () => {
  const database = new SqliteDatabase(dbPath);
  new SweepersRepository(database).saveRoom({ roomId: ROOM, state: { v: 4 }, cleanliness: {}, teamFunds: 100_000, lastSaved: 1 }, [], null);
  database.close();
  const { client } = await t.joinAsGuest('SwRobot');
  const robots: RobotUpdate[] = [];
  const logistics: LogisticsUpdate[] = [];
  client.on('miskolc:robot_update', (u: RobotUpdate) => { robots.push(u); });
  client.on('miskolc:logistics_update', (u: LogisticsUpdate) => { logistics.push(u); });
  const initP = waitFor<InitStatePayload>(client, 'miskolc:init_state');
  assert.deepEqual(await ack(client, 'miskolc:join_room', { channelId: ROOM }), { ok: true });
  const init = await initP;
  assert.deepEqual(init.robots, { rows: [], upg: 0 });
  const self = init.players.find((p) => p.id === init.selfId);
  assert.ok(self);
  let seq = 0;
  let x = self.x;
  let z = self.z;
  const walkTo = async (tx: number, tz: number): Promise<void> => {
    while (Math.hypot(tx - x, tz - z) > 1e-6) {
      const d = Math.hypot(tx - x, tz - z);
      const step = Math.min(0.6, d);
      x += ((tx - x) / d) * step;
      z += ((tz - z) / d) * step;
      client.emit('miskolc:player_input', { channelId: ROOM, seq: ++seq, x, y: 0, z, rotY: 0, state: 'WALK' });
      await sleep(100);
    }
    client.emit('miskolc:player_input', { channelId: ROOM, seq: ++seq, x, y: 0, z, rotY: 0, state: 'IDLE' });
    await sleep(200);
  };
  await walkTo(BUILD.x, BUILD.z);
  const placed = await ack(client, 'miskolc:place_structure', { channelId: ROOM, type: TYPE.dock, x: HOPPER_DOCK.x, z: HOPPER_DOCK.z, rot: 0, lvl: 0 });
  assert.equal(placed['ok'], true, JSON.stringify(placed));
  await walkTo(SPOT.x, SPOT.z);
  assert.deepEqual(await ack(client, 'miskolc:buy_upgrade', { channelId: ROOM, item: 'robot', tier: 0 }), { ok: true, cash: 2_000, teamFunds: 55_000 });
  await sleep(200);
  const bought = robots.flatMap((u) => u.r ?? []).find((r) => r[1] === 0);
  assert.ok(bought, 'robot_update with the new Béla');
  const id = bought[0];
  assert.deepEqual(bought.slice(2, 10), [1_400, 1_600, 0, RS.idle, 1_000, 0, 128, placed['id']]);
  // Seed the room: 11.9 kg in the bin, dust around the dock.
  const room = service?.room(ROOM);
  assert.ok(room);
  room.robotChance = () => false;
  const bela = room.robots.get(id);
  bela.bin = { ...emptyLoad(), dustG: 11_900 };
  paint(room.debris, HOPPER_DOCK.x, HOPPER_DOCK.z, 6, 0xf0);
  const hopperKg = (): number[] => logistics.flatMap((u) => u.hop ?? []).filter((h) => h[0] === LANDMARK_HOPPER).map((h) => h[1]);
  const rows = (): RobotRow[] => robots.flatMap((u) => u.r ?? []).filter((r) => r[0] === id);
  const stateSeen = (state: number) => (u: RobotUpdate): boolean => (u.r ?? []).some((r) => r[0] === id && r[5] === state);
  const sweepingP = waitFor<RobotUpdate>(client, 'miskolc:robot_update', stateSeen(RS.sweeping));
  const binFullP = waitFor<RobotUpdate>(client, 'miskolc:robot_update', (u) => (u.alert ?? []).some((a) => a[0] === id && a[1] === ALERT.binFull), 15_000);
  const unloadingP = waitFor<RobotUpdate>(client, 'miskolc:robot_update', stateSeen(RS.unloading), 30_000);
  assert.deepEqual(await ack(client, 'miskolc:robot_command', { channelId: ROOM, id, cmd: 'dispatch' }), { ok: true, state: RS.sweeping });
  await sweepingP;
  const full = await binFullP;
  assert.deepEqual(full.alert?.find((a) => a[0] === id), [id, ALERT.binFull, init.selfId]);
  await unloadingP;
  const kgBefore = hopperKg().at(-1) ?? 0;
  const doneP = waitFor<RobotUpdate>(client, 'miskolc:robot_update', (u) => (u.r ?? []).some((r) => r[0] === id && (r[5] === RS.recharging || r[5] === RS.idle)), 10_000);
  await doneP;
  await sleep(1_200);
  assert.ok(Math.max(0, ...hopperKg()) >= kgBefore + 1_200, JSON.stringify(hopperKg().slice(-3)));
  assert.equal(rows().at(-1)?.[7], 0);

  // Jam: the draw at 1 and an iron item ahead of Béla on open ground beside the player (2.1 m: no avoidance).
  room.robotChance = () => true;
  const freeAt = { x: SPOT.x, z: SPOT.z + 2.1 };
  Object.assign(bela, { x: freeAt.x, z: freeAt.z, rotY: Math.PI / 2, brushX: freeAt.x, brushZ: freeAt.z, energy: 500 });
  room.debris.place(KIND.iron, freeAt.x - 0.6, freeAt.z, 400, 0, 0);
  const jammedP = waitFor<RobotUpdate>(client, 'miskolc:robot_update', (u) => (u.alert ?? []).some((a) => a[0] === id && a[1] === ALERT.jammed), 10_000);
  assert.deepEqual(await ack(client, 'miskolc:robot_command', { channelId: ROOM, id, cmd: 'dispatch' }), { ok: true, state: RS.sweeping });
  await jammedP;
  room.robotChance = () => false;
  const jammed = rows().at(-1);
  assert.ok(jammed && jammed[5] === RS.jammed && (jammed[8] & 1) === 1, JSON.stringify(jammed));
  assert.equal((await ack(client, 'miskolc:robot_action', { channelId: ROOM, id, kind: 'free' }))['ok'], false);
  await walkTo(jammed[2] / 100, jammed[3] / 100 - 1.2);
  assert.deepEqual(await ack(client, 'miskolc:robot_action', { channelId: ROOM, id, kind: 'free' }), { ok: true, state: RS.sweeping });
  const stats = await ack(client, 'miskolc:fleet_stats', { channelId: ROOM });
  const days = stats['days'] as Array<[number, number, number]>;
  assert.equal(stats['ok'], true);
  assert.ok((days.at(-1)?.[2] ?? 0) > 0, JSON.stringify(days));
  client.close();
});

// Phase H: one shout reaches every socket of the world (sender included) with the shouter's id and server pose;
// the shout bucket (clock frozen in the module above: burst 2) refuses the 3rd silently; a guard failure is a validation ack.
test('voice_shout: A shouts line 5 → both sockets receive { id: A, line: 5, x, z }; 3rd shout refused; bad line refused', async () => {
  const a = await t.joinAsGuest('SwShoutA');
  const b = await t.joinAsGuest('SwShoutB');
  const initA = waitFor<InitStatePayload>(a.client, 'miskolc:init_state');
  assert.deepEqual(await ack(a.client, 'miskolc:join_room', { channelId: ROOM }), { ok: true });
  const selfA = (await initA).selfId;
  assert.deepEqual(await ack(b.client, 'miskolc:join_room', { channelId: ROOM }), { ok: true });
  const pose = service?.room(ROOM)?.bySocket(a.client.id ?? '')?.pose;
  assert.ok(pose);
  const expected = { id: selfA, line: 5, x: Math.round(pose.x * 100) / 100, z: Math.round(pose.z * 100) / 100 };
  const gotA = waitFor<unknown>(a.client, 'miskolc:voice_shout');
  const gotB = waitFor<unknown>(b.client, 'miskolc:voice_shout');
  assert.deepEqual(await ack(a.client, 'miskolc:voice_shout', { channelId: ROOM, line: 5 }), { ok: true });
  assert.deepEqual(await gotA, expected);
  assert.deepEqual(await gotB, expected);
  assert.equal((await ack(a.client, 'miskolc:voice_shout', { channelId: ROOM, line: 0 }))['ok'], true);
  const limited = await ack(a.client, 'miskolc:voice_shout', { channelId: ROOM, line: 1 });
  assert.equal(limited['ok'], false);
  assert.equal(limited['code'], 'SWEEPERS_RATE_LIMITED');
  const bad = await ack(b.client, 'miskolc:voice_shout', { channelId: ROOM, line: 9 });
  assert.deepEqual([bad['ok'], bad['code']], [false, 'VALIDATION_ERROR']);
  a.client.close();
  b.client.close();
});
