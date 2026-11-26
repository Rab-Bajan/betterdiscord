// Phase I end to end through the real Application (127.0.0.1:<ephemeral>, isolated DB): the room cap of 8, the host
// (registered account) and a guest, each permission refusal with its I.8 text and the security_update broadcasts, and
// the district celebration (district 1 seeded to just below 95 % → one sweep → exactly one district_cleared with
// 150 000 Ft). The sweepers module is mounted by the test (own voice channel `coop-i`, so no other file's rows mix in);
// poses are seeded on the server, as the G e2e does with the robot.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import type { Socket as ClientSocket } from 'socket.io-client';
import type { ModuleFactory } from '../../../src/app/modules/ModuleFactory.ts';
import { SqliteDatabase } from '../../../src/infrastructure/database/index.ts';
import { cityLayout } from '../../../src/modules/sweepers/city/cityLayout.ts';
import { cellCentre, cellCoord, liveIndex } from '../../../src/modules/sweepers/debris/grid.ts';
import { axialToWorld, HEX_CELLS } from '../../../src/modules/sweepers/hexGrid.ts';
import { TYPE } from '../../../src/modules/sweepers/logistics/tables.ts';
import type { SecurityPayload } from '../../../src/modules/sweepers/security.ts';
import { SweepersBroadcaster } from '../../../src/modules/sweepers/SweepersBroadcaster.ts';
import { SweepersController } from '../../../src/modules/sweepers/SweepersController.ts';
import { SWEEPERS_ERRORS } from '../../../src/modules/sweepers/SweepersError.ts';
import { ensureSweepersSchema } from '../../../src/modules/sweepers/sweepersModule.ts';
import { SweepersRepository } from '../../../src/modules/sweepers/SweepersRepository.ts';
import { SweepersService } from '../../../src/modules/sweepers/SweepersService.ts';
import type { DistrictClearedPayload, InitStatePayload } from '../../../src/modules/sweepers/types.ts';
import { TestApp, waitFor } from '../support/TestApp.ts';

const ROOM = 'coop-i';
const OFFICE = cityLayout().landmarks.office;
const dbPath = process.env['SHARKVOIC_DB_PATH'] ?? '';
assert.ok(dbPath.startsWith(os.tmpdir()), 'must run on the isolated test DB');

let service: SweepersService | null = null;
const sweepers: ModuleFactory<'sweepers'> = (deps) => {
  const logger = deps.logger.child('Sweepers');
  assert.ok(ensureSweepersSchema(deps.database, logger));
  const own = new SweepersService({ store: new SweepersRepository(deps.database), events: new SweepersBroadcaster(deps.io), logger });
  service = own;
  return {
    controller: new SweepersController(own, deps.users, [{ id: ROOM, name: 'Co-op teszt', userLimit: 20 }], logger),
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
const refused = (key: keyof typeof SWEEPERS_ERRORS) => ({ ok: false, error: SWEEPERS_ERRORS[key], code: 'SWEEPERS_REFUSED' });

async function enter(client: ClientSocket): Promise<InitStatePayload> {
  const initP = waitFor<InitStatePayload>(client, 'miskolc:init_state');
  assert.deepEqual(await ack(client, 'miskolc:join_room', { channelId: ROOM }), { ok: true });
  return initP;
}

test('cap 8, host and guest permissions with security_update, one district_cleared of 150 000 Ft', async () => {
  const database = new SqliteDatabase(dbPath);
  new SweepersRepository(database).saveRoom({ roomId: ROOM, state: { v: 4, unlockedDistricts: [0, 1] }, cleanliness: {}, teamFunds: 10_000_000, lastSaved: 1 }, [], null);
  database.close();

  // A: a registered (authenticated) account, first in → host. B: a guest.
  const a = await t.connectClient();
  const registered = waitFor(a, 'auth:success');
  a.emit('auth:register', { username: 'SwHostI', password: 'jelszo', avatarColor: '#444444' });
  await registered;
  const initA = await enter(a);
  assert.deepEqual(initA.security, { hostId: initA.selfId, hostName: 'SwHostI', guestBuild: true, ignitionLock: false, protectBelts: false, guestRobots: true, owners: [] });
  assert.equal(initA.cleared, 0);
  assert.deepEqual([initA.personal.food, initA.personal.drink], [1000, 1000]);
  const { client: b } = await t.joinAsGuest('SwGuestI');
  const initB = await enter(b);
  assert.equal(initB.security.hostId, initA.selfId);
  const secA: SecurityPayload[] = [];
  const secB: SecurityPayload[] = [];
  a.on('miskolc:security_update', (p: SecurityPayload) => { secA.push(p); });
  b.on('miskolc:security_update', (p: SecurityPayload) => { secB.push(p); });

  // Cap: 6 more guests fill the room to 8; the 9th is refused; a leave frees the slot.
  const extras: ClientSocket[] = [];
  for (let i = 3; i <= 8; i++) {
    const { client } = await t.joinAsGuest(`SwExtraI${i}`);
    await enter(client);
    extras.push(client);
  }
  const { client: ninth } = await t.joinAsGuest('SwNinthI');
  assert.deepEqual(await ack(ninth, 'miskolc:join_room', { channelId: ROOM }), refused('roomFull'));
  const leaver = extras[0];
  assert.ok(leaver);
  assert.deepEqual(await ack(leaver, 'miskolc:leave_room', { channelId: ROOM }), { ok: true });
  await enter(ninth);

  const room = service?.room(ROOM);
  assert.ok(room);
  const pa = room.bySocket(a.id ?? '');
  const pb = room.bySocket(b.id ?? '');
  assert.ok(pa && pb);
  const at = (p: typeof pa, x: number, z: number): void => { p.pose = { ...p.pose, x, y: 0, z }; };
  const sec = (client: ClientSocket, body: Record<string, unknown>) => ack(client, 'miskolc:room_security', { channelId: ROOM, ...body });

  // B is not the host.
  assert.deepEqual(await sec(b, { guestBuild: false }), refused('notHost'));
  // Build access off → B refused; both get the update.
  const off = await sec(a, { guestBuild: false });
  assert.equal(off['ok'], true);
  await sleep(150);
  assert.equal(secA.at(-1)?.guestBuild, false);
  assert.equal(secB.at(-1)?.guestBuild, false);
  at(pa, 4, -2);
  at(pb, 4, -2.5);
  assert.deepEqual(await ack(b, 'miskolc:place_structure', { channelId: ROOM, type: TYPE.belt1, x: 4, z: -7, rot: 0, lvl: 0 }), refused('noBuildAccess'));
  // A belt by the host, belt protection on → B may not delete it.
  const belt = await ack(a, 'miskolc:place_structure', { channelId: ROOM, type: TYPE.belt1, x: 4, z: -5, rot: 0, lvl: 0 });
  assert.equal(belt['ok'], true, JSON.stringify(belt));
  assert.equal((await sec(a, { guestBuild: true, protectBelts: true }))['ok'], true);
  assert.deepEqual(await ack(b, 'miskolc:delete_structure', { channelId: ROOM, id: belt['id'] }), refused('beltProtected'));

  // A buys the Lada (owner A), ignition lock on → B refused the driver seat, a passenger seat is free.
  at(pa, OFFICE.x, OFFICE.z + 3);
  const bought = await ack(a, 'miskolc:buy_upgrade', { channelId: ROOM, item: 'vehicle', tier: 3 });
  assert.equal(bought['ok'], true, JSON.stringify(bought));
  const vehicle = [...room.vehicles.vehicles.values()][0];
  assert.ok(vehicle);
  await sleep(150);
  assert.deepEqual(secB.at(-1)?.owners, [[vehicle.id, 'SwHostI']]);
  assert.equal((await sec(a, { ignitionLock: true }))['ok'], true);
  at(pb, vehicle.x + 1, vehicle.z);
  assert.deepEqual(await ack(b, 'miskolc:vehicle_enter', { channelId: ROOM, id: vehicle.id, seat: 0 }), refused('ignitionLocked'));
  assert.deepEqual(await ack(b, 'miskolc:vehicle_enter', { channelId: ROOM, id: vehicle.id, seat: 1 }), { ok: true, seat: 1 });
  assert.equal((await ack(b, 'miskolc:vehicle_action', { channelId: ROOM, kind: 'exit' }))['ok'], true);

  // A dock and Béla; guest robots off → B refused.
  at(pa, 12, 12);
  assert.equal((await ack(a, 'miskolc:place_structure', { channelId: ROOM, type: TYPE.dock, x: 14, z: 16, rot: 0, lvl: 0 }))['ok'], true);
  at(pa, OFFICE.x, OFFICE.z + 3);
  assert.equal((await ack(a, 'miskolc:buy_upgrade', { channelId: ROOM, item: 'robot', tier: 0 }))['ok'], true);
  const robot = [...room.robots.robots.values()][0];
  assert.ok(robot);
  assert.equal((await sec(a, { guestRobots: false }))['ok'], true);
  assert.deepEqual(await ack(b, 'miskolc:robot_command', { channelId: ROOM, id: robot.id, cmd: 'recall' }), refused('robotsLocked'));

  // Celebration: district 1 spotless except dust around a hex centre, just below the 95 % mean (one synchronous block,
  // so no server tick sees the spotless state).
  const cleared: DistrictClearedPayload[] = [];
  a.on('miskolc:district_cleared', (p: DistrictClearedPayload) => { cleared.push(p); });
  const hexes = HEX_CELLS.filter((c) => c.district === 1);
  const mean = (): number => hexes.reduce((s, c) => s + room.debris.c10(c.id), 0) / hexes.length;
  const spotless = (): void => {
    for (let i = 0; i < room.debris.cells.length; i++) {
      const hex = room.debris.grid.cellHex[i] ?? -1;
      if (hex >= 0 && HEX_CELLS[hex]?.district === 1) room.debris.setCell(i, 0);
    }
    for (const item of [...room.debris.items.values()]) if (HEX_CELLS[item.hex]?.district === 1) room.debris.remove(item.id);
  };
  const target = hexes[0];
  assert.ok(target);
  const centre = axialToWorld(target);
  const fundsBefore = room.teamFunds;
  spotless();
  // The broom patch (≤ 1 m around the centre) first, then the rest of the hex far → near, cell by cell, until the mean
  // drops below 95 %: the slack is under one cell, so the sweep over the patch crosses back.
  const cells: Array<{ index: number; d: number }> = [];
  for (let gz = cellCoord(centre.z - 40); gz <= cellCoord(centre.z + 40); gz++) {
    for (let gx = cellCoord(centre.x - 40); gx <= cellCoord(centre.x + 40); gx++) {
      const index = liveIndex(room.debris.grid, gx, gz);
      if (index >= 0 && room.debris.grid.cellHex[index] === target.id) cells.push({ index, d: Math.hypot(cellCentre(gx) - centre.x, cellCentre(gz) - centre.z) });
    }
  }
  const patch = cells.filter((c) => c.d <= 1);
  assert.ok(patch.length >= 4, String(patch.length));
  for (const c of patch) room.debris.setCell(c.index, 0xf0);
  // Whole cells until just before the crossing, then the next cell one dust level at a time (slack < one level).
  for (const c of cells.filter((x) => x.d > 1).sort((x, y) => y.d - x.d)) {
    room.debris.setCell(c.index, 0xf0);
    if (mean() >= 950) continue;
    room.debris.setCell(c.index, 0);
    for (let level = 1; level <= 15 && mean() >= 950; level++) room.debris.setCell(c.index, level << 4);
    break;
  }
  assert.ok(mean() < 950 && mean() >= 940, String(mean()));
  at(pb, centre.x, centre.z);
  const clearedP = waitFor<DistrictClearedPayload>(a, 'miskolc:district_cleared', () => true, 5_000);
  const swept = await ack(b, 'miskolc:sweep_hit', { channelId: ROOM, seq: 1, tool: 0, alt: 0, x: centre.x, z: centre.z, rotY: 0 });
  assert.equal(swept['ok'], true, JSON.stringify(swept));
  assert.ok((swept['kg'] as number) > 0);
  const event = await clearedP;
  assert.deepEqual([event.district, event.bonus, event.cleared & 2], [1, 150_000, 2]);
  assert.equal(event.teamFunds, fundsBefore + 150_000);
  // A second crossing sends nothing.
  spotless();
  await sleep(400);
  assert.equal(cleared.filter((p) => p.district === 1).length, 1);
  for (const c of [a, b, ninth, ...extras]) c.close();
});
