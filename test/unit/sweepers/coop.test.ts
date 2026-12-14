// Phase I (plan I.2–I.6): room cap, host, room_security, the four permissions, district celebration,
// hunger / thirst, sold statistics, save on the last leave. Service level with the manual clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cityLayout } from '../../../src/modules/sweepers/city/cityLayout.ts';
import { parsePersonal } from '../../../src/modules/sweepers/debris/personal.ts';
import { DRINK_EMPTY_MS, FOOD_EMPTY_MS, STAMINA_MAX } from '../../../src/modules/sweepers/debris/tables.ts';
import { DISTRICT_BONUS_FT } from '../../../src/modules/sweepers/economy/tables.ts';
import { HEX_CELLS } from '../../../src/modules/sweepers/hexGrid.ts';
import { TYPE } from '../../../src/modules/sweepers/logistics/tables.ts';
import { parsePlaceStructure, parseRoomSecurity } from '../../../src/modules/sweepers/payloads.ts';
import { REGEN_IDLE } from '../../../src/modules/sweepers/SweepersRoom.ts';
import type { SweepersRoom } from '../../../src/modules/sweepers/SweepersRoom.ts';
import { parseSecurity } from '../../../src/modules/sweepers/security.ts';
import type { SecurityPayload } from '../../../src/modules/sweepers/security.ts';
import type { DistrictClearedPayload } from '../../../src/modules/sweepers/types.ts';
import { code, load, ROOM, TICK_MS } from './logisticsSupport.ts';
import { account, guest, makeService } from './support.ts';

const OFFICE = cityLayout().landmarks.office;

/** Host account `sa` (first, authenticated) and guest `sg`; every district open. */
function coop(overrides: Parameters<typeof makeService>[0] = {}) {
  const t = makeService(overrides);
  t.service.join(ROOM, 'sg0', guest('Elso'));
  t.service.leave('sg0');
  t.service.join(ROOM, 'sa', account('a1', 'Anna'));
  t.service.join(ROOM, 'sg', guest('Geza'));
  t.service.addRevenue(ROOM, 1e12);
  const room = t.service.room(ROOM);
  const host = room?.bySocket('sa');
  const guestP = room?.bySocket('sg');
  assert.ok(room && host && guestP);
  room.teamFunds = 10_000_000;
  const sec = (socket: string, body: Record<string, unknown>) => t.service.roomSecurity(socket, parseRoomSecurity({ channelId: ROOM, ...body }));
  const at = (socket: string, x: number, z: number): void => {
    const p = room.bySocket(socket);
    assert.ok(p);
    p.pose = { ...p.pose, x, y: 0, z };
  };
  const place = (socket: string, type: number, x: number, z: number): number =>
    t.service.placeStructure(socket, parsePlaceStructure({ channelId: ROOM, type, x, z, rot: 0, lvl: 0 }));
  const tick = (ms = TICK_MS): void => { t.clock.ms += ms; t.service.tick(); };
  return { ...t, room, host, guestP, sec, at, place, tick };
}

const updates = (events: ReturnType<typeof makeService>['events']): SecurityPayload[] =>
  events.of('securityUpdate').map(([, payload]) => payload as SecurityPayload);

test('room cap 8: the 9th new player is refused with the room unchanged; a graced player restores into a full room; a leave frees a slot', () => {
  const { service, events } = makeService();
  for (let i = 1; i <= 7; i++) service.join(ROOM, `s${i}`, guest(`P${i}`));
  service.join(ROOM, 's8', guest('P8'));
  service.disconnect('s8');
  const room = service.room(ROOM);
  assert.ok(room);
  assert.equal(room.playerCount, 8);
  events.clear();
  assert.equal(code(() => service.join(ROOM, 's9', guest('P9'))), 'roomFull');
  assert.equal(room.playerCount, 8);
  assert.equal(room.connectedCount, 7);
  assert.deepEqual(events.log, [], 'a refused join emits nothing');
  assert.equal(service.inRoom('s9', ROOM), false);
  // P8 is in the grace window: always accepted.
  assert.equal(code(() => service.join(ROOM, 's8b', guest('P8'))), 'ok');
  assert.equal(room.connectedCount, 8);
  service.leave('s3');
  assert.equal(code(() => service.join(ROOM, 's9', guest('P9'))), 'ok');
  assert.equal(room.playerCount, 8);
});

test('host: the first authenticated joiner (never a guest), persisted; transfer rules; refusal order; security_update triggers', () => {
  const w = coop();
  const { room, host, guestP, events } = w;
  assert.equal(room.security.hostKey, 'acc:a1');
  assert.equal(room.securityPayload().hostId, host.id);
  assert.equal(room.securityPayload().hostName, 'Anna');
  // Host assignment saved at once.
  assert.deepEqual(w.store.rooms.get(ROOM)?.state['security'], {
    v: 1, hostKey: 'acc:a1', hostName: 'Anna', guestBuild: true, ignitionLock: false, protectBelts: false, guestRobots: true, owners: []
  });
  // Refusals: guard (also empty) → notHost → transfer target.
  assert.equal(code(() => w.sec('sa', {})), 'VALIDATION_ERROR');
  assert.equal(code(() => w.sec('sa', { guestBuild: 1 })), 'VALIDATION_ERROR');
  assert.equal(code(() => w.sec('sg', {})), 'VALIDATION_ERROR');
  assert.equal(code(() => w.sec('sg', { guestBuild: false })), 'notHost');
  assert.equal(code(() => w.sec('sa', { guestBuild: false, transfer: 99 })), 'unknownPlayer');
  assert.equal(code(() => w.sec('sa', { guestBuild: false, transfer: guestP.id })), 'hostNeedsAccount');
  assert.equal(room.security.guestBuild, true, 'a refused request changes nothing');
  // A toggle: ack, security_update, save.
  events.clear();
  const saves = w.store.saves;
  const acked = w.sec('sa', { guestBuild: false });
  assert.equal(acked.ok, true);
  assert.equal(acked.security.guestBuild, false);
  assert.deepEqual(updates(events), [acked.security]);
  assert.equal(w.store.saves, saves + 1);
  // Host leaving / coming back changes hostId (no save needed for that alone).
  events.clear();
  w.service.disconnect('sa');
  assert.equal(updates(events).at(-1)?.hostId, 0);
  w.service.join(ROOM, 'sa2', account('a1', 'Anna'));
  assert.equal(updates(events).at(-1)?.hostId, host.id);
  // Transfer to a connected account.
  w.service.join(ROOM, 'sb', account('b2', 'Bela'));
  const bela = room.bySocket('sb');
  assert.ok(bela);
  w.service.disconnect('sb');
  assert.equal(code(() => w.sec('sa2', { transfer: bela.id })), 'unknownPlayer', 'a graced player is not connected');
  w.service.join(ROOM, 'sb', account('b2', 'Bela'));
  events.clear();
  const moved = w.sec('sa2', { transfer: bela.id });
  assert.deepEqual([moved.security.hostId, moved.security.hostName], [bela.id, 'Bela']);
  assert.equal(updates(events).length, 1);
  assert.equal(code(() => w.sec('sa2', { guestBuild: true })), 'notHost');
  assert.equal(w.store.rooms.get(ROOM)?.state['security'] !== undefined, true);
  assert.equal((w.store.rooms.get(ROOM)?.state['security'] as { hostKey: string }).hostKey, 'acc:b2');
});

test('a room whose only players are guests has no host and stays open', () => {
  const { service } = makeService();
  service.join(ROOM, 's1', guest('A'));
  const room = service.room(ROOM);
  assert.ok(room);
  assert.equal(room.security.hostKey, null);
  assert.deepEqual(room.securityPayload(), { hostId: 0, hostName: null, guestBuild: true, ignitionLock: false, protectBelts: false, guestRobots: true, owners: [] });
  assert.equal(code(() => service.roomSecurity('s1', parseRoomSecurity({ channelId: ROOM, guestBuild: false }))), 'notHost');
});

test('build access and belt protection: guests refused when off, host bypass, an account builder may delete, guest-built and legacy by null host-only', () => {
  const w = coop();
  w.service.join(ROOM, 'sb', account('b2', 'Bela'));
  w.at('sa', 4, -2);
  w.at('sg', 4, -2.5);
  w.at('sb', 4, -2.5);
  const guestBuilt = w.place('sg', TYPE.belt1, 4, -9);
  assert.equal(w.room.logistics.structures.get(guestBuilt)?.by, null, 'a guest name records no builder (it can be claimed by anyone)');
  const own = w.place('sb', TYPE.belt1, 4, -5);
  assert.equal(w.room.logistics.structures.get(own)?.by, 'acc:b2');
  w.sec('sa', { guestBuild: false });
  assert.equal(code(() => w.place('sg', TYPE.belt1, 4, -7)), 'noBuildAccess');
  assert.equal(code(() => w.service.deleteStructure('sg', ROOM, own)), 'noBuildAccess');
  assert.equal(code(() => w.service.deleteStructure('sg', ROOM, 999)), 'noBuildAccess', 'before unknownStructure');
  const hosts = w.place('sa', TYPE.belt1, 4, -7);
  w.sec('sa', { guestBuild: true, protectBelts: true });
  assert.equal(code(() => w.service.deleteStructure('sg', ROOM, 999)), 'unknownStructure');
  assert.equal(code(() => w.service.deleteStructure('sg', ROOM, hosts)), 'beltProtected');
  assert.equal(code(() => w.service.deleteStructure('sg', ROOM, guestBuilt)), 'beltProtected', 'guest-built: host only, even for that guest');
  assert.equal(code(() => w.service.deleteStructure('sg', ROOM, own)), 'beltProtected', 'not the builder');
  const legacy = w.room.logistics.structures.get(own);
  assert.ok(legacy);
  legacy.by = null;
  assert.equal(code(() => w.service.deleteStructure('sb', ROOM, own)), 'beltProtected', 'built before I: host only');
  legacy.by = 'acc:b2';
  assert.equal(code(() => w.service.deleteStructure('sb', ROOM, own)), 'ok', 'its builder');
  // A non-belt structure is not protected.
  const fence = w.place('sa', TYPE.fence, 6, -5);
  assert.equal(code(() => w.service.deleteStructure('sg', ROOM, fence)), 'ok');
  assert.equal(code(() => w.service.deleteStructure('sa', ROOM, hosts)), 'ok', 'host bypass');
});

test('ignition lock: seat 0 only for the owner or the host, passengers free, owner-less vehicles host-only; guest robots', () => {
  const w = coop();
  w.at('sa', OFFICE.x, OFFICE.z + 3);
  w.events.clear();
  w.service.buyUpgrade('sa', { channelId: ROOM, item: 'vehicle', tier: 3 });
  const v = [...w.room.vehicles.vehicles.values()][0];
  assert.ok(v);
  assert.deepEqual(updates(w.events).at(-1)?.owners, [[v.id, 'Anna']]);
  assert.deepEqual(w.room.security.owners.get(v.id), { key: 'acc:a1', name: 'Anna' });
  w.at('sg', v.x + 1, v.z);
  w.sec('sa', { ignitionLock: true });
  assert.equal(code(() => w.service.vehicleEnter('sg', { channelId: ROOM, id: 77, seat: 0 })), 'unknownVehicle');
  assert.equal(code(() => w.service.vehicleEnter('sg', { channelId: ROOM, id: v.id, seat: 0 })), 'ignitionLocked');
  assert.equal(w.service.vehicleEnter('sg', { channelId: ROOM, id: v.id, seat: 1 }), 1);
  w.service.vehicleAction('sg', { channelId: ROOM, kind: 'exit' });
  // The owner (here also the host) drives; an owner-less vehicle is host only.
  w.room.security.owners.set(v.id, { key: 'name:geza', name: 'Geza' });
  assert.equal(w.service.vehicleEnter('sg', { channelId: ROOM, id: v.id, seat: 0 }), 0);
  w.service.vehicleAction('sg', { channelId: ROOM, kind: 'exit' });
  w.room.security.owners.clear();
  assert.equal(code(() => w.service.vehicleEnter('sg', { channelId: ROOM, id: v.id, seat: 0 })), 'ignitionLocked');
  w.at('sa', v.x - 1, v.z);
  assert.equal(w.service.vehicleEnter('sa', { channelId: ROOM, id: v.id, seat: 0 }), 0, 'host bypass');
  // A driver already seated is not ejected when the lock turns on.
  w.sec('sa', { ignitionLock: false });
  w.service.vehicleAction('sa', { channelId: ROOM, kind: 'exit' });

  // Robots: a dock and Béla; guests refused robot_command when off; free stays open.
  w.at('sa', 12, 12);
  w.place('sa', TYPE.dock, 14, 16);
  w.at('sa', OFFICE.x, OFFICE.z + 3);
  w.service.buyUpgrade('sa', { channelId: ROOM, item: 'robot', tier: 0 });
  const robot = [...w.room.robots.robots.values()][0];
  assert.ok(robot);
  assert.equal(code(() => w.service.robotCommand('sg', { channelId: ROOM, id: robot.id, cmd: 'recall' })), 'ok');
  w.sec('sa', { guestRobots: false });
  assert.equal(code(() => w.service.robotCommand('sg', { channelId: ROOM, id: 9, cmd: 'recall' })), 'unknownRobot');
  assert.equal(code(() => w.service.robotCommand('sg', { channelId: ROOM, id: robot.id, cmd: 'recall' })), 'robotsLocked');
  // free is not locked: it fails on its own G rule (reach), not robotsLocked.
  assert.equal(code(() => w.service.robotAction('sg', { channelId: ROOM, id: robot.id, kind: 'free' })), 'tooFar');
  assert.equal(code(() => w.service.robotCommand('sa', { channelId: ROOM, id: robot.id, cmd: 'recall' })), 'ok', 'host bypass');
});

test('security persistence: per field, bad → default with a warning, owners of a missing vehicle dropped, keys whole or not at all, names capped', () => {
  const { security, warnings } = parseSecurity({
    v: 1, hostKey: 'acc:x'.padEnd(200, 'y'), hostName: 7, guestBuild: 'no', ignitionLock: true, protectBelts: true, guestRobots: false,
    owners: [[1, 'acc:x', 'X'], [2, 'name:y', 'Y'], ['3', 'k', 'n'], [1, 'acc:z', 'Z']]
  }, new Set([1]));
  assert.equal(security.hostKey, 'acc:x'.padEnd(200, 'y'), 'stored untruncated, so it still matches');
  assert.equal(security.hostName, null);
  assert.deepEqual([security.guestBuild, security.ignitionLock, security.protectBelts, security.guestRobots], [true, true, true, false]);
  assert.deepEqual([...security.owners], [[1, { key: 'acc:x', name: 'X' }]]);
  assert.deepEqual(warnings, ['security.guestBuild invalid', 'security owner row invalid', 'security owner row invalid', 'security owner row invalid']);
  assert.equal(parseSecurity({ hostKey: 'acc:x'.padEnd(201, 'y') }, new Set()).security.hostKey, null, 'an over-long key is never cut');
  assert.equal(parseSecurity({ owners: [[1, 'acc:o', 'N'.repeat(300)]] }, new Set([1])).security.owners.get(1)?.name.length, 80);
  assert.equal(parseSecurity({ hostKey: 'name:guest' }, new Set()).security.hostKey, null, 'a guest key is never host');
  assert.deepEqual(parseSecurity('garbage', new Set()).warnings, ['security is not an object']);
  assert.deepEqual(parseSecurity(null, new Set()).warnings, []);
});

/** Sets every cell of `district` to 0 and removes its items, then gives hex `dirtyHex` back a little dust. */
function clean(room: SweepersRoom, district: number): void {
  for (let i = 0; i < room.debris.cells.length; i++) {
    const hex = room.debris.grid.cellHex[i] ?? -1;
    if (hex >= 0 && HEX_CELLS[hex]?.district === district) room.debris.setCell(i, 0);
  }
  for (const item of [...room.debris.items.values()]) if (HEX_CELLS[item.hex]?.district === district) room.debris.remove(item.id);
}

test('celebration: mean ≥ 95 % fires once with the bonus, lifetime and unlock follow; a locked district never; persisted bit', () => {
  const t = makeService();
  t.service.join(ROOM, 's1', guest('A'));
  const room = t.service.room(ROOM);
  assert.ok(room);
  const tick = (): void => { t.clock.ms += TICK_MS; t.service.tick(); };
  // District 1 is locked: clean, never celebrated.
  clean(room, 1);
  tick();
  assert.deepEqual(t.events.of('districtCleared'), []);
  clean(room, 0);
  const saves = t.store.saves;
  tick();
  const cleared = t.events.of('districtCleared').map(([, p]) => p as DistrictClearedPayload);
  assert.equal(cleared.length, 1);
  assert.deepEqual(cleared[0], { district: 0, bonus: DISTRICT_BONUS_FT[0], teamFunds: DISTRICT_BONUS_FT[0], lifetimeEarned: DISTRICT_BONUS_FT[0], cleared: 1 });
  assert.equal(room.teamFunds, 60_000);
  assert.ok(t.store.saves > saves, 'saved at once');
  assert.equal((t.store.rooms.get(ROOM)?.state['economy'] as { cleared: number }).cleared, 1);
  // Opened by the bonus (lifetime) → district 1, already spotless, celebrates on the next tick with 150 000.
  t.events.clear();
  tick();
  const next = t.events.of('districtCleared').map(([, p]) => p as DistrictClearedPayload);
  assert.ok(room.unlockedDistricts().includes(1), 'the bonus counts into lifetimeEarned (25 000 opens Avas)');
  assert.deepEqual(next.map((p) => [p.district, p.bonus, p.cleared]), [[1, 150_000, 3]]);
  // Dirty again → no second event.
  t.events.clear();
  room.debris.place(0, 1, 1, 50_000, 0, 0);
  clean(room, 0);
  tick();
  assert.deepEqual(t.events.of('districtCleared'), []);
  t.service.dispose();
  const t2 = makeService({ store: t.store });
  t2.service.join(ROOM, 's1', guest('A'));
  assert.equal(t2.service.room(ROOM)?.economy.cleared, room.economy.cleared);
});

test('hunger / thirst: drain rates while connected only, refills, stamina regen × 0.5 at 0, 1 % personal updates, stats_json round trip', () => {
  const w = coop();
  const { host, guestP } = w;
  w.service.disconnect('sg');
  const ms = 60_000;
  for (let i = 0; i < ms / 1_000; i++) w.tick(1_000);
  assert.ok(Math.abs(host.personal.food - (1000 - (1000 * ms) / FOOD_EMPTY_MS)) < 1e-6, String(host.personal.food));
  assert.ok(Math.abs(host.personal.drink - (1000 - (1000 * ms) / DRINK_EMPTY_MS)) < 1e-6, String(host.personal.drink));
  assert.deepEqual([guestP.personal.food, guestP.personal.drink], [1000, 1000], 'a graced player does not drain');
  // 1 % steps: personal_update carries food / drink.
  const sent = w.events.of('personalUpdate').filter(([socket]) => socket === 'sa').map(([, p]) => p as { food: number; drink: number });
  // Drink crosses 990 and 980 within the minute (every 24 s), food 990 at 36 s.
  assert.deepEqual(sent.slice(1).map((p) => [p.food, p.drink]), [[993, 990], [990, 985], [986, 980]]);
  // Regeneration halves at 0.
  host.personal.stamina = 500;
  host.pose = { ...host.pose, state: 'IDLE' };
  w.tick(1_000);
  assert.ok(Math.abs(host.personal.stamina - (500 + REGEN_IDLE)) < 1e-6);
  host.personal.drink = 0;
  w.tick(1_000);
  assert.ok(Math.abs(host.personal.stamina - (500 + REGEN_IDLE * 1.5)) < 1e-6, String(host.personal.stamina));
  // Refills at the office büfé, capped at 1000.
  w.at('sa', OFFICE.x, OFFICE.z + 2);
  host.personal.cash = 10_000;
  host.personal.food = 100;
  w.service.buyUpgrade('sa', { channelId: ROOM, item: 'zsiros' });
  w.service.buyUpgrade('sa', { channelId: ROOM, item: 'kofola' });
  w.service.buyUpgrade('sa', { channelId: ROOM, item: 'beer' });
  assert.deepEqual([host.personal.food, host.personal.drink, host.personal.stamina], [700, 800, STAMINA_MAX]);
  w.service.buyUpgrade('sa', { channelId: ROOM, item: 'beer' });
  assert.equal(host.personal.drink, 1000);
  // stats_json: kept; bad / missing → 1000.
  const extra = w.room.statsRecord(host, w.clock.ms).extra;
  assert.deepEqual([extra['food'], extra['drink']], [700, 1000]);
  const stats = { cash: 0, toolTier: 0, backpackTier: 0, totalKg: 0 };
  assert.deepEqual([parsePersonal(stats, { food: 12.5, drink: -3 }, 0).data.food, parsePersonal(stats, { food: 12.5, drink: -3 }, 0).data.drink], [12.5, 0]);
  assert.deepEqual([parsePersonal(stats, { food: 'x' }, 0).data.food, parsePersonal(stats, null, 0).data.drink], [1000, 1000]);
});

test('sold grows per class at the scale (team-wide); fleet_stats carries it; the last leave / disconnect saves at once', () => {
  const w = coop();
  const wb = cityLayout().landmarks.weighbridge;
  w.host.personal.pack = { ...load({ dust: 2, iron: 1.5, copper: 0.25, cans: 3 }), crushed: 2, seedG: 400 };
  w.at('sa', wb.x, wb.z);
  w.room.afterInput(w.host, w.clock.ms);
  for (let i = 0; i < 30; i++) w.tick();
  assert.equal(w.events.of('scaleWeighed').length, 1);
  assert.deepEqual(w.room.economy.sold, [2_000, 400, 5, 1_500, 250]);
  assert.deepEqual(w.service.fleetStats('sg', ROOM).sold, [2, 0.4, 5, 1.5, 0.25]);
  // Save on empty (no 60 s wait).
  w.service.leave('sg');
  const saves = w.store.saves;
  w.service.disconnect('sa');
  assert.equal(w.store.saves, saves + 1);
  assert.deepEqual((w.store.rooms.get(ROOM)?.state['economy'] as { sold: number[] }).sold, [2_000, 400, 5, 1_500, 250]);
  const t = makeService();
  t.service.join(ROOM, 's1', guest('A'));
  const before = t.store.saves;
  t.service.leave('s1');
  assert.equal(t.store.saves, before + 1, 'an explicit last leave saves too');
});

test('review M1: a join refused roomFull leaves the player in its current world (still a member, still receiving)', () => {
  const { service, events } = makeService();
  service.join('other', 'x', guest('Xavér'));
  for (let i = 1; i <= 8; i++) service.join(ROOM, `s${i}`, guest(`P${i}`));
  events.clear();
  assert.equal(code(() => service.join(ROOM, 'x', guest('Xavér'))), 'roomFull');
  assert.equal(service.inRoom('x', 'other'), true);
  assert.equal(service.room('other')?.playerCount, 1);
  assert.equal(service.room('other')?.bySocket('x')?.connected, true);
  assert.deepEqual(events.of('playerLeft'), [], 'no player_left from the old world');
  assert.equal(service.room(ROOM)?.playerCount, 8);
});

test('review M2: guest names hold no builder or ignition rights (a spoofed name gains nothing); accounts do', () => {
  const w = coop();
  w.at('sg', OFFICE.x, OFFICE.z + 3);
  w.service.buyUpgrade('sg', { channelId: ROOM, item: 'vehicle', tier: 3 });
  const v = [...w.room.vehicles.vehicles.values()][0];
  assert.ok(v);
  assert.equal(w.room.security.owners.has(v.id), false, 'bought by a guest: owner-less');
  assert.deepEqual(w.room.securityPayload().owners, []);
  w.sec('sa', { ignitionLock: true });
  // "GEZA" on a new socket takes over the graced name:geza record; it is not an owner either way.
  w.service.disconnect('sg');
  w.service.join(ROOM, 'spoof', guest('GEZA'));
  w.at('spoof', v.x + 1, v.z);
  assert.equal(code(() => w.service.vehicleEnter('spoof', { channelId: ROOM, id: v.id, seat: 0 })), 'ignitionLocked');
  // An account buyer is recorded (and persisted with its whole key).
  w.at('sa', OFFICE.x, OFFICE.z + 3);
  w.service.buyUpgrade('sa', { channelId: ROOM, item: 'vehicle', tier: 2 });
  const owned = [...w.room.vehicles.vehicles.values()].find((x) => x.id !== v.id);
  assert.ok(owned);
  assert.deepEqual(w.room.security.owners.get(owned.id), { key: 'acc:a1', name: 'Anna' });
});

test('review L1: the host is admitted even when 8 graced records fill the room', () => {
  const { service } = makeService();
  service.join(ROOM, 'h', account('h1', 'Hanna'));
  service.disconnect('h');
  for (let i = 1; i <= 7; i++) {
    service.join(ROOM, `g${i}`, guest(`G${i}`));
    service.disconnect(`g${i}`);
  }
  const room = service.room(ROOM);
  assert.ok(room);
  // The host's own record is gone (grace over), so the host is not graced: a fresh guest takes the 8th slot.
  room.remove([...room.players()].find((p) => p.key === 'acc:h1') ?? assert.fail('host record'), 0);
  service.join(ROOM, 'g8', guest('G8'));
  service.disconnect('g8');
  assert.equal(room.playerCount, 8);
  assert.equal(code(() => service.join(ROOM, 'x', guest('Uj'))), 'roomFull');
  assert.equal(code(() => service.join(ROOM, 'h2', account('h1', 'Hanna'))), 'ok', 'host always admitted');
  assert.equal(room.playerCount, 9);
  assert.equal(room.securityPayload().hostId, room.bySocket('h2')?.id);
});

test('frontend review M1: owner names follow the account on its next join, persisted and broadcast', () => {
  const w = coop();
  w.at('sa', OFFICE.x, OFFICE.z + 3);
  w.service.buyUpgrade('sa', { channelId: ROOM, item: 'vehicle', tier: 3 });
  const v = [...w.room.vehicles.vehicles.values()][0];
  assert.ok(v);
  w.service.disconnect('sa');
  w.events.clear();
  w.service.join(ROOM, 'sa2', account('a1', 'Annamari'));
  const last = updates(w.events).at(-1);
  assert.deepEqual([last?.hostName, last?.owners], ['Annamari', [[v.id, 'Annamari']]]);
  const stored = w.store.rooms.get(ROOM)?.state['security'] as { owners: unknown[] };
  assert.deepEqual(stored.owners, [[v.id, 'acc:a1', 'Annamari']]);
});
