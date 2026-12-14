// Phase G behaviour (G.2): Rómeó targeting and the lawnmower, the 80 % rule, Béla's bump-and-turn, Józsi's
// follow / pickup / tether, avoidance, no-progress and stuck, jams and free, unloading, charging, refuelling,
// upgrades and the manual / robot analytics.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHUNK_CELLS, CHUNK_M, chunkAt, chunkCentre, CHUNKS_N, GRID_ORIGIN, liveIndex } from '../../../src/modules/sweepers/debris/grid.ts';
import { loadKg } from '../../../src/modules/sweepers/debris/personal.ts';
import { KIND } from '../../../src/modules/sweepers/debris/tables.ts';
import { Economy, FLEET_DAYS } from '../../../src/modules/sweepers/economy/Economy.ts';
import { districtAt } from '../../../src/modules/sweepers/hexGrid.ts';
import { BIG_BAG, LANDMARK_HOPPER, TYPE } from '../../../src/modules/sweepers/logistics/tables.ts';
import { normaliseAngle } from '../../../src/modules/sweepers/motion.ts';
import type { Robot, RobotUpdate } from '../../../src/modules/sweepers/robots/RobotWorld.ts';
import { ALERT, BELA, JOZSI, RFLAG, ROBOT, robotType, ROMEO, RS, SOLAR_DRAIN_DIV } from '../../../src/modules/sweepers/robots/tables.ts';
import { load } from './logisticsSupport.ts';
import { HOPPER_DOCK, LAB_DOCK, OFFICE, rworld } from './robotSupport.ts';

type World = ReturnType<typeof rworld>;
const EAST = -Math.PI / 2;

/** Sets every live cell of a chunk to `byte`. */
function fillChunk(w: World, chunkId: number, byte: number): void {
  const gx0 = (chunkId % CHUNKS_N) * CHUNK_CELLS;
  const gz0 = Math.floor(chunkId / CHUNKS_N) * CHUNK_CELLS;
  for (let gz = gz0; gz < gz0 + CHUNK_CELLS; gz++) {
    for (let gx = gx0; gx < gx0 + CHUNK_CELLS; gx++) {
      const i = liveIndex(w.room.debris.grid, gx, gz);
      if (i >= 0 && (w.room.debris.grid.cellHex[i] ?? -1) >= 0) w.room.debris.setCell(i, byte);
    }
  }
}

const alerts = (w: World): Array<[number, number, number]> => w.events.of('robotUpdate').flatMap((a) => (a[1] as RobotUpdate).alert ?? []);
const chunkOfPattern = (r: Robot): number => chunkAt((r.pattern[0]?.[0] ?? 0) + 0.1, (r.pattern[0]?.[1] ?? 0) + 0.01);

/** A world with Rómeó on the lab dock, the area around the Avas road (z = 0) cleaned. */
function romeoWorld(open = true) {
  const w = rworld(open);
  w.clear(55, 0, 40);
  w.dock(LAB_DOCK.x, LAB_DOCK.z);
  const romeo = w.buy(ROMEO);
  w.away();
  return { ...w, romeo };
}

test('Rómeó targeting: a > 8 kg/m² chunk first (nearest), else the densest; off-corridor chunks ignored; below 0.3 → zoneClean', () => {
  const w = romeoWorld();
  const a = chunkAt(52, 4);
  const b = chunkAt(44, 4);
  const c = chunkAt(60, -4);
  const offRoad = chunkAt(52, 12);
  fillChunk(w, a, 0xf0);
  fillChunk(w, b, 0x80);
  fillChunk(w, offRoad, 0xff);
  const cc = chunkCentre(c);
  for (let i = 0; i < 40; i++) w.room.debris.place(KIND.iron, cc.x - 3.5 + (i % 8), cc.z - 3.5 + Math.floor(i / 8), 1_500, 0, 0);
  for (let i = 0; i < 40; i++) w.room.debris.place(KIND.iron, 48.5 + (i % 8), 8.5 + Math.floor(i / 8), 1_500, 0, 0);
  assert.ok(w.robots.chunkDensity(c) > ROBOT.denseKgM2);
  assert.ok(w.robots.chunkDensity(offRoad) > ROBOT.denseKgM2);
  const densityA = w.robots.chunkDensity(a);
  assert.ok(densityA > w.robots.chunkDensity(b) && densityA > ROBOT.floorKgM2, String(densityA));
  const zone = { x: 52, z: 2, r: 15 };
  assert.deepEqual(w.cmd(w.romeo.id, 'dispatch', zone), { ok: true, state: RS.transit });
  assert.equal(chunkOfPattern(w.romeo), c);
  // Without the dense chunk: the densest by score (the off-road one is never a candidate).
  for (const { item } of w.room.debris.itemsNear(cc.x, cc.z, 6)) w.room.debris.remove(item.id);
  w.cmd(w.romeo.id, 'recall');
  w.cmd(w.romeo.id, 'dispatch', zone);
  assert.equal(chunkOfPattern(w.romeo), a);
  // Everything below 0.3 kg/m²: zoneClean, home.
  for (const id of [a, b, offRoad]) fillChunk(w, id, 0);
  w.cmd(w.romeo.id, 'recall');
  assert.deepEqual(w.cmd(w.romeo.id, 'dispatch', zone), { ok: true, state: RS.home });
  w.tick();
  assert.deepEqual(alerts(w).at(-1), [w.romeo.id, ALERT.zoneClean, w.player.id]);
});

test('Rómeó: locked chunks are not targets; the lawnmower covers the whole chunk; the 2.0 m brush halves the lanes', () => {
  const w = romeoWorld();
  const pattern = w.robots.pattern(chunkAt(52, 4), 1.2);
  const x0 = GRID_ORIGIN + (chunkAt(52, 4) % CHUNKS_N) * CHUNK_M;
  const z0 = GRID_ORIGIN + Math.floor(chunkAt(52, 4) / CHUNKS_N) * CHUNK_M;
  assert.equal(pattern.length, 14);
  for (let i = 0; i < 16; i++) {
    const z = z0 + (i + 0.5) * 0.5;
    assert.ok(pattern.some(([, lz]) => Math.abs(lz - z) <= 0.6 + 1e-9), `cell row ${z}`);
  }
  assert.ok(pattern.every(([x]) => x === x0 || x === x0 + CHUNK_M));
  // Alternate ends: lane i goes x0 → x0+8 for even i.
  assert.deepEqual([pattern[0]?.[0], pattern[1]?.[0], pattern[2]?.[0], pattern[3]?.[0]], [x0, x0 + CHUNK_M, x0 + CHUNK_M, x0]);
  assert.equal(w.robots.pattern(chunkAt(52, 4), 2).length, 8);
  fillChunk(w, chunkAt(52, 4), 0xf0);
  w.upgrade(2);
  w.cmd(w.romeo.id, 'dispatch', { x: 52, z: 4, r: 6 });
  assert.equal(w.romeo.pattern.length, 8);
  // Locked: only district 0 open; a zone on the boundary picks the open chunk although the locked one is dirtier.
  const l = rworld(false);
  l.clear(32, 0, 20);
  l.dock(28, -12);
  const romeo = l.buy(ROMEO);
  const open = chunkAt(28, 4);
  const locked = chunkAt(36, 4);
  assert.deepEqual([districtAt(28, 4), districtAt(36, 4)], [0, 1]);
  fillChunk(l, open, 0x40);
  fillChunk(l, locked, 0xff);
  l.away();
  assert.deepEqual(l.cmd(romeo.id, 'dispatch', { x: 33, z: 4, r: 12 }), { ok: true, state: RS.transit });
  assert.equal(chunkOfPattern(romeo), open);
});

test('80 % (112): Rómeó at 319.9 kg flips to BIN_FULL_RETURN with one binFull at ≥ 320 kg, brushes off, heads home', () => {
  const w = romeoWorld();
  const a = chunkAt(52, 4);
  fillChunk(w, a, 0xff);
  w.cmd(w.romeo.id, 'dispatch', { x: 52, z: 4, r: 6 });
  for (let i = 0; i < 200 && w.romeo.state !== RS.sweeping; i++) w.tick();
  assert.equal(w.romeo.state, RS.sweeping);
  assert.ok((w.robots.row(w.romeo)[8] & RFLAG.brushes) !== 0);
  w.romeo.bin = load({ dust: 319.9 });
  for (let i = 0; i < 60 && w.romeo.state === RS.sweeping; i++) w.tick();
  w.tick();
  assert.equal(w.romeo.state, RS.binFull);
  const kg = loadKg(w.romeo.bin);
  assert.ok(kg >= 320 - 1e-6 && kg <= 400, String(kg));
  assert.equal(alerts(w).filter(([id, a2]) => id === w.romeo.id && a2 === ALERT.binFull).length, 1);
  assert.equal(w.robots.row(w.romeo)[8] & RFLAG.brushes, 0);
  // Robot kg go to today's robot column (120), not to a player.
  assert.ok((w.room.economy.days.at(-1)?.[2] ?? 0) > 0);
  assert.equal(w.player.personal.totalKg, 0);
});

test('Béla (106): drives straight, turns 90..180° (injected) at the 20 m edge and on a hit', () => {
  const w = rworld();
  w.clear(LAB_DOCK.x, LAB_DOCK.z, 25);
  w.dock(LAB_DOCK.x, LAB_DOCK.z);
  const bela = w.buy(BELA);
  w.away();
  w.cmd(bela.id, 'dispatch');
  Object.assign(bela, { x: LAB_DOCK.x + 19.99, z: LAB_DOCK.z, rotY: normaliseAngle(EAST) });
  // random() = 0.5: angle 90 + 45 = 135°, side + (0.5 is not < 0.5).
  w.tick();
  assert.deepEqual([bela.x, bela.z], [LAB_DOCK.x + 19.99, LAB_DOCK.z]);
  assert.ok(Math.abs(bela.rotY - normaliseAngle(EAST + (135 * Math.PI) / 180)) < 1e-9);
  // Straight: heading kept while nothing is hit.
  Object.assign(bela, { x: LAB_DOCK.x + 5, z: LAB_DOCK.z, rotY: normaliseAngle(EAST) });
  w.tick();
  assert.ok(bela.x > LAB_DOCK.x + 5 && Math.abs(bela.z - LAB_DOCK.z) < 1e-9);
  // A fence 0.6 m ahead: the hit turns it the other way (random 0.2 → angle 108°, side −).
  w.at(LAB_DOCK.x + 8, LAB_DOCK.z + 3);
  w.place(TYPE.fence, LAB_DOCK.x + 8, LAB_DOCK.z, 1);
  w.away();
  w.room.robotRandom = () => 0.2;
  Object.assign(bela, { x: LAB_DOCK.x + 7.4, z: LAB_DOCK.z, rotY: normaliseAngle(EAST) });
  for (let i = 0; i < 40 && Math.abs(bela.rotY - normaliseAngle(EAST)) < 1e-9; i++) w.tick();
  assert.ok(Math.abs(bela.rotY - normaliseAngle(EAST - (108 * Math.PI) / 180)) < 1e-9, String(bela.rotY));
  assert.ok(bela.x < LAB_DOCK.x + 8 - 0.1 - robotType(BELA).r + 0.05);
});

test('Józsi (107): stays 2.5 m behind, tethers beyond 15 m, takes a tied bag within 3 m, never a Big-Bag', () => {
  const w = rworld();
  w.dock(LAB_DOCK.x, LAB_DOCK.z);
  const jozsi = w.buy(JOZSI);
  w.at(LAB_DOCK.x + 6, LAB_DOCK.z);
  w.cmd(jozsi.id, 'follow');
  w.ticks(20);
  assert.ok(Math.abs(Math.hypot(w.player.pose.x - jozsi.x, w.player.pose.z - jozsi.z) - ROBOT.followM) < 0.05);
  // A tied bag in front of the player is taken; a Big-Bag next to it is not.
  const tied = w.tieAt(LAB_DOCK.x + 6, LAB_DOCK.z, { dust: 10 }, 0, EAST);
  const big = w.logistics.newBag(BIG_BAG, load({ dust: 50 }), LAB_DOCK.x + 7, LAB_DOCK.z + 1.5, 0, 1, 0);
  assert.ok(big);
  w.tick();
  assert.equal(w.logistics.bags.has(tied.id), false);
  assert.equal(w.logistics.bags.has(big.id), true);
  assert.deepEqual(jozsi.bags.map((b) => [b.tier, loadKg(b.load)]), [[0, 10]]);
  assert.equal(w.robots.row(jozsi)[7], 1_000);
  // Beyond 15 m: stands still with the tether flag.
  w.at(jozsi.x + 15.5, jozsi.z);
  const before = [jozsi.x, jozsi.z];
  w.ticks(3);
  assert.deepEqual([jozsi.x, jozsi.z], before);
  assert.ok((w.robots.row(jozsi)[8] & RFLAG.tether) !== 0);
  // The commander removed (after the grace window): follow clears, RETURN_HOME.
  w.room.remove(w.player, w.clock.ms);
  w.tick();
  assert.deepEqual([jozsi.state, jozsi.follow], [RS.home, 0]);
});

test('avoidance (119): a player on foot at 1.4 m stops Béla (blocked), 1.6 m does not; seated players are ignored', () => {
  const w = rworld();
  w.clear(LAB_DOCK.x, LAB_DOCK.z, 25);
  w.dock(LAB_DOCK.x, LAB_DOCK.z);
  const bela = w.buy(BELA);
  w.away();
  w.cmd(bela.id, 'dispatch');
  const place = (): void => { Object.assign(bela, { x: LAB_DOCK.x + 5, z: LAB_DOCK.z, rotY: normaliseAngle(EAST) }); };
  place();
  w.at(LAB_DOCK.x + 6.4, LAB_DOCK.z);
  w.tick();
  assert.equal(bela.x, LAB_DOCK.x + 5);
  assert.ok((w.robots.row(bela)[8] & RFLAG.blocked) !== 0);
  place();
  w.at(LAB_DOCK.x + 6.6, LAB_DOCK.z);
  w.tick();
  assert.ok(bela.x > LAB_DOCK.x + 5);
  place();
  w.at(LAB_DOCK.x + 6.4, LAB_DOCK.z);
  w.player.vehicle = 3;
  w.tick();
  assert.ok(bela.x > LAB_DOCK.x + 5);
  w.player.vehicle = 0;
});

test('no progress: a waypoint without 0.05 m of progress for 2 s is skipped; 3 skips in a row → stuck; free → dock, RECHARGING', () => {
  const w = rworld();
  w.dock(LAB_DOCK.x, LAB_DOCK.z);
  const romeo = w.buy(ROMEO);
  w.away();
  const wall: [number, number] = [OFFICE.x, OFFICE.z];
  Object.assign(romeo, { x: OFFICE.x, z: OFFICE.z + 2.1, state: RS.home, route: [wall, wall, wall], progAt: w.clock.ms });
  w.ticks(20);
  assert.equal(romeo.route.length, 3);
  w.ticks(6);
  assert.deepEqual([romeo.route.length, romeo.skips], [2, 1]);
  w.ticks(60);
  assert.equal(romeo.state, RS.jammed);
  const row = w.robots.row(romeo);
  assert.equal(row[8] & (RFLAG.hazard | RFLAG.stuck), RFLAG.hazard | RFLAG.stuck);
  w.at(romeo.x + 1, romeo.z);
  assert.deepEqual(w.free(romeo.id), { ok: true, state: RS.recharging });
  assert.deepEqual([romeo.x, romeo.z], [LAB_DOCK.x, LAB_DOCK.z]);
});

test('jam (114): an iron item with the draw at 1 jams Béla (jammed alert, hazard); free resumes SWEEPING; blades: never; dead → dock', () => {
  const w = rworld();
  w.clear(LAB_DOCK.x, LAB_DOCK.z, 25);
  w.dock(LAB_DOCK.x, LAB_DOCK.z);
  const bela = w.buy(BELA);
  w.away();
  w.cmd(bela.id, 'dispatch');
  w.room.robotChance = () => true;
  const run = (): void => {
    Object.assign(bela, { x: LAB_DOCK.x + 3, z: LAB_DOCK.z, rotY: normaliseAngle(EAST), brushX: LAB_DOCK.x + 3, brushZ: LAB_DOCK.z });
    w.room.debris.place(KIND.iron, LAB_DOCK.x + 3.5, LAB_DOCK.z, 300, 0, 0);
    for (let i = 0; i < 30 && bela.state === RS.sweeping; i++) w.tick();
  };
  run();
  assert.equal(bela.state, RS.jammed);
  w.tick();
  assert.deepEqual(alerts(w).at(-1), [bela.id, ALERT.jammed, w.player.id]);
  assert.ok((w.robots.row(bela)[8] & RFLAG.hazard) !== 0);
  const at = [bela.x, bela.z];
  w.at(bela.x + 1.9, bela.z);
  assert.equal((() => { try { w.free(bela.id); return 'ok'; } catch (e) { return (e as { details?: { reason?: string } }).details?.reason; } })(), 'tooFar');
  w.at(bela.x + 1, bela.z);
  assert.deepEqual(w.free(bela.id), { ok: true, state: RS.sweeping });
  assert.deepEqual([bela.x, bela.z], at);
  w.away();
  w.upgrade(1);
  run();
  assert.equal(bela.state, RS.sweeping);
  assert.ok(bela.bin.ironG >= 3_000);
  // Energy 0 away from home: dead (state 6, no jammed alert); free → its dock, UNLOADING (its iron is still in the bin, review L2).
  const count = alerts(w).length;
  bela.energy = 1e-6;
  w.tick();
  assert.equal(bela.state, RS.jammed);
  assert.ok((w.robots.row(bela)[8] & RFLAG.dead) !== 0);
  w.at(bela.x + 1, bela.z);
  assert.deepEqual(w.free(bela.id), { ok: true, state: RS.unloading });
  assert.deepEqual([bela.x, bela.z], [LAB_DOCK.x, LAB_DOCK.z]);
  w.tick();
  assert.equal(alerts(w).length, count);
});

test('unload (109): into the landmark hopper after 3 s (fill cap, bag queue); charge 2 kW × pf; Rómeó refuels while funds last', () => {
  const w = rworld();
  w.dock(HOPPER_DOCK.x, HOPPER_DOCK.z);
  const bela = w.buy(BELA);
  w.away();
  const hop = w.logistics.nodes.get(LANDMARK_HOPPER);
  assert.ok(hop?.buffer);
  const before = loadKg(hop.buffer);
  Object.assign(bela, { state: RS.home, bin: load({ dust: 10 }), energy: 400 });
  w.tick();
  assert.equal(bela.state, RS.unloading);
  w.ticks(34);
  assert.equal(bela.state, RS.unloading);
  w.ticks(3);
  assert.equal(bela.state, RS.recharging);
  assert.ok(Math.abs(loadKg(hop.buffer) - before - 10) < 1e-6);
  // Charging: 2 kW extra demand, Wh × pf.
  assert.equal(w.robots.demandW(), ROBOT.chargeW);
  const e0 = bela.energy;
  w.room.economy.grid.pf = 1;
  w.robots.tick(1_000, w.clock.ms);
  assert.ok(Math.abs(bela.energy - e0 - 2_000 / 3_600) < 1e-9);
  w.room.economy.grid.pf = 0.5;
  w.robots.tick(1_000, w.clock.ms);
  assert.ok(Math.abs(bela.energy - e0 - 3_000 / 3_600) < 1e-9);
  // Fill cap: the hopper takes only 5 of 10 kg; the rest waits (retry each second).
  hop.buffer.dustG = (2_000 - loadKg(hop.buffer) + hop.buffer.dustG / 1000 - 5) * 1000;
  Object.assign(bela, { state: RS.home, bin: load({ dust: 10 }) });
  w.ticks(40);
  assert.equal(bela.state, RS.unloading);
  assert.ok(Math.abs(loadKg(bela.bin) - 5) < 1e-6);
  hop.buffer.dustG = 0;
  w.ticks(14);
  assert.notEqual(bela.state, RS.unloading);
  // Józsi's bags go into the hopper's bag queue.
  const j = rworld();
  j.dock(HOPPER_DOCK.x, HOPPER_DOCK.z);
  const jozsi = j.buy(JOZSI);
  j.away();
  const queue = j.logistics.nodes.get(LANDMARK_HOPPER)?.queue.length ?? 0;
  Object.assign(jozsi, { state: RS.home, bags: [{ tier: 0, tint: 0, load: load({ dust: 5 }) }, { tier: 1, tint: 2, load: load({ iron: 8 }) }] });
  j.ticks(40);
  assert.deepEqual([jozsi.bags.length, j.logistics.nodes.get(LANDMARK_HOPPER)?.queue.length], [0, queue + 2]);
  // Rómeó at its dock: 2 L per second at 400 Ft/L, stops when the team funds run out.
  const r = rworld();
  r.dock(LAB_DOCK.x, LAB_DOCK.z);
  const romeo = r.buy(ROMEO);
  Object.assign(romeo, { state: RS.recharging, energy: 10 });
  r.room.teamFunds = 1_000;
  r.robots.tick(3_000, r.clock.ms);
  r.robots.tick(1_000, r.clock.ms);
  assert.deepEqual([romeo.energy, r.room.teamFunds, romeo.state], [12, 200, RS.recharging]);
  assert.equal(r.robots.demandW(), 0);
});

test('energy: battery drain by active time ÷ 1.4 with the solar roof; low energy (≤ 15 %) alerts and returns home', () => {
  const w = rworld();
  w.clear(LAB_DOCK.x, LAB_DOCK.z, 25);
  w.dock(LAB_DOCK.x, LAB_DOCK.z);
  const bela = w.buy(BELA);
  w.away();
  w.cmd(bela.id, 'dispatch');
  const e0 = bela.energy;
  w.robots.tick(1_000, w.clock.ms);
  const plain = e0 - bela.energy;
  assert.ok(Math.abs(plain - 500 / 2_700) < 1e-9);
  w.upgrade(0);
  const e1 = bela.energy;
  w.robots.tick(1_000, w.clock.ms);
  assert.ok(Math.abs(e1 - bela.energy - plain / SOLAR_DRAIN_DIV) < 1e-9);
  bela.energy = 0.15 * 500 + 0.01;
  w.robots.tick(1_000, w.clock.ms);
  assert.equal(bela.state, RS.home);
  w.tick();
  assert.deepEqual(alerts(w).at(-1), [bela.id, ALERT.lowEnergy, w.player.id]);
});

test('analytics (120): credit splits manual / robot per game day, keeps the last 10; days persist per field', () => {
  const e = Economy.restore({});
  e.credit(0, 3);
  e.credit(9, 2, true);
  e.credit(1, 0);
  assert.deepEqual(e.days, [[1, 3, 2]]);
  for (let d = 2; d <= 13; d++) {
    e.day = d;
    e.credit(0, d, d % 2 === 0);
  }
  assert.equal(e.days.length, FLEET_DAYS);
  assert.deepEqual(e.days[0], [4, 0, 4]);
  assert.deepEqual(e.days.at(-1), [13, 13, 0]);
  assert.deepEqual(Economy.restore(JSON.parse(JSON.stringify(e.record()))).days, e.days);
  assert.deepEqual(Economy.restore({ ...e.record(), days: [[1, 'x', 0]] }).days, []);
  assert.deepEqual(Economy.restore({ ...e.record(), days: 'no' }).kg, e.kg);
  // A clock that went back (review L3): history restarts; stored days out of order are dropped.
  e.day = 2;
  e.credit(0, 1);
  assert.deepEqual(e.days, [[2, 1, 0]]);
  assert.deepEqual(Economy.restore({ days: [[3, 1, 0], [2, 1, 0]] }).days, []);
  // Through the service: a manual sweep and a robot pass land in their columns.
  const w = rworld();
  assert.deepEqual(w.service.fleetStats('s1', 'hang-chill'), { ok: true, days: [], sold: [0, 0, 0, 0, 0] });
  w.room.economy.credit(0, 1.234);
  w.room.economy.credit(0, 2.5, true);
  assert.deepEqual(w.service.fleetStats('s1', 'hang-chill'), { ok: true, days: [[1, 1.23, 2.5]], sold: [0, 0, 0, 0, 0] });
});

test('an unreachable best chunk falls back to the next one (review M2); a retarget with only unreachable chunks goes home without zoneClean', () => {
  const w = romeoWorld();
  const a = chunkAt(52, 4);
  const b = chunkAt(44, 4);
  fillChunk(w, a, 0xff);
  fillChunk(w, b, 0x80);
  // A fence on chunk a's pattern start (48, 0.6): that corner is inside a collider.
  w.at(48, 3);
  w.place(TYPE.fence, 48, 0.5, 0);
  w.away();
  w.tick();
  assert.ok(w.robots.chunkDensity(a) > w.robots.chunkDensity(b));
  assert.deepEqual(w.cmd(w.romeo.id, 'dispatch', { x: 50, z: 4, r: 8 }), { ok: true, state: RS.transit });
  assert.equal(chunkOfPattern(w.romeo), b);
  // Only a left (dirty, unreachable): the retarget ends the job quietly.
  fillChunk(w, b, 0);
  const count = alerts(w).length;
  Object.assign(w.romeo, { state: RS.sweeping, pattern: [], route: [] });
  w.tick();
  assert.equal(w.romeo.state, RS.home);
  w.tick();
  assert.equal(alerts(w).length, count);
  // Every candidate unreachable at dispatch: noRoute (not zoneClean).
  w.romeo.state = RS.idle;
  assert.throws(() => w.cmd(w.romeo.id, 'dispatch', { x: 50, z: 4, r: 8 }), (err: unknown) => (err as { details?: { reason?: string } }).details?.reason === 'noRoute');
});

test('free of a stuck robot with a load (review L2): back on its dock it unloads instead of parking full', () => {
  const w = rworld();
  w.dock(HOPPER_DOCK.x, HOPPER_DOCK.z);
  const bela = w.buy(BELA);
  Object.assign(bela, { state: RS.jammed, stuck: true, jamFrom: null, x: 10, z: 0, bin: load({ dust: 6 }) });
  w.at(11, 0);
  assert.deepEqual(w.free(bela.id), { ok: true, state: RS.unloading });
  w.away();
  w.ticks(40);
  assert.equal(loadKg(bela.bin), 0);
  assert.notEqual(bela.state, RS.unloading);
});
