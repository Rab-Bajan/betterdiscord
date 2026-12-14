// Phase G through SweepersService / SweepersRoom: tables, buying onto docks, upgrades, the road graph and
// A*, the FSM transitions, the G.4 refusal order and persistence (G.6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mainRoadSegments } from '../../../src/modules/sweepers/city/roads.ts';
import { exceededCap } from '../../../src/modules/sweepers/logistics/placement.ts';
import { footprint } from '../../../src/modules/sweepers/logistics/shapes.ts';
import { CAP_NAMES, CAPS, STRUCT_TYPES, TYPE } from '../../../src/modules/sweepers/logistics/tables.ts';
import { parseBuyUpgrade, parseRobotAction, parseRobotCommand } from '../../../src/modules/sweepers/payloads.ts';
import { structureRecords } from '../../../src/modules/sweepers/logistics/persist.ts';
import { encodeRobots, restoreRobots } from '../../../src/modules/sweepers/robots/persist.ts';
import { NODE_OFFSET_M, roadGraph, route } from '../../../src/modules/sweepers/robots/roadGraph.ts';
import type { RobotUpdate } from '../../../src/modules/sweepers/robots/RobotWorld.ts';
import {
  ALERT, BELA, JOZSI, RFLAG, ROBOT_ALERTS, ROBOT_STATES, ROBOT_TYPES, ROBOT_UPGRADES, ROMEO, RS
} from '../../../src/modules/sweepers/robots/tables.ts';
import { ROOM_STATE_VERSION } from '../../../src/modules/sweepers/roomState.ts';
import { SweepersRoom } from '../../../src/modules/sweepers/SweepersRoom.ts';
import { code, load, ROOM } from './logisticsSupport.ts';
import { guest, makeService } from './support.ts';
import { LAB_DOCK, OFFICE, rworld } from './robotSupport.ts';

test('tables: G.1 types, states, flags, alerts, upgrades; dock type 19 with its cap of 9', () => {
  assert.deepEqual(ROBOT_TYPES.map((t) => [t.key, t.binKg, t.bags, t.energy, t.cap, t.priceFt]), [
    ['bela', 15, 0, 500, 2, 45_000], ['jozsi', 160, 8, 1_000, 4, 95_000], ['romeo', 400, 0, 20, 3, 380_000]
  ]);
  assert.deepEqual(ROBOT_TYPES.map((t) => [t.mps, t.r, t.brush?.widthM ?? 0]), [[0.4, 0.35, 0.6], [5, 0.5, 0], [12 / 3.6, 0.8, 1.2]]);
  assert.equal(ROBOT_STATES.length, 9);
  assert.deepEqual([RS.idle, RS.jammed, RS.follow, RS.home], [0, 6, 7, 8]);
  assert.deepEqual(Object.values(RFLAG), [1, 2, 4, 8, 16, 32, 64, 128]);
  assert.deepEqual(ROBOT_ALERTS, ['binFull', 'jammed', 'lowEnergy', 'zoneClean']);
  assert.deepEqual(ROBOT_UPGRADES.map((u) => u.ft), [60_000, 40_000, 50_000]);
  const spec = STRUCT_TYPES[TYPE.dock];
  assert.deepEqual([TYPE.dock, spec?.key, spec?.w, spec?.d, spec?.collider.kind], [19, 'dock', 3, 3, 'none']);
  const docks = Array.from({ length: 9 }, (_, i) => ({
    id: i + 1, type: TYPE.dock, x: 0, z: 0, rot: 0, lvl: 0, base: 0, flags: 0, wear: 0, rect: footprint(TYPE.dock, 0, 0, 0), by: null
  }));
  assert.equal(CAPS.docks, 9);
  assert.equal(exceededCap(docks, TYPE.dock), CAP_NAMES.docks);
  assert.equal(exceededCap(docks.slice(1), TYPE.dock), null);
});

test('buy: workbench → fleetFull → noFreeDock → funds; lowest-id free dock, spawns on it; upgrades once each', () => {
  const w = rworld();
  const buy = (tier: number, item: 'robot' | 'robotUpg' = 'robot') => code(() => w.service.buyUpgrade('s1', parseBuyUpgrade({ channelId: ROOM, item, tier })));
  w.at(0, 0);
  assert.equal(buy(0), 'notAtWorkbench');
  w.at(OFFICE.x, OFFICE.z + 3);
  assert.equal(buy(0), 'noFreeDock');
  const d1 = w.dock(LAB_DOCK.x, LAB_DOCK.z);
  const d2 = w.dock(LAB_DOCK.x + 5, LAB_DOCK.z);
  const d3 = w.dock(LAB_DOCK.x + 10, LAB_DOCK.z, 1);
  w.room.teamFunds = 44_999;
  w.at(OFFICE.x, OFFICE.z + 3);
  assert.equal(buy(0), 'notEnoughTeamFunds');
  w.room.teamFunds = 1_000_000;
  const funds = w.room.teamFunds;
  const a = w.buy(BELA);
  assert.deepEqual([a.id, a.dock, a.x, a.z, a.state, a.energy, w.room.teamFunds], [1, d1, LAB_DOCK.x, LAB_DOCK.z, RS.idle, 500, funds - 45_000]);
  const b = w.buy(BELA);
  assert.equal(b.dock, d2);
  w.at(OFFICE.x, OFFICE.z + 3);
  assert.equal(buy(BELA), 'fleetFull');
  const c = w.buy(ROMEO);
  assert.deepEqual([c.id, c.dock, c.x, c.z], [3, d3, LAB_DOCK.x + 10, LAB_DOCK.z]);
  assert.equal(buy(JOZSI), 'noFreeDock');
  assert.ok((w.robots.row(c)[8] & RFLAG.onDock) !== 0);
  // Upgrades: once each, team funds.
  w.at(0, 0);
  assert.equal(buy(0, 'robotUpg'), 'notAtWorkbench');
  w.at(OFFICE.x, OFFICE.z + 3);
  w.room.teamFunds = 59_999;
  assert.equal(buy(0, 'robotUpg'), 'notEnoughTeamFunds');
  w.room.teamFunds = 200_000;
  assert.equal(buy(0, 'robotUpg'), 'ok');
  assert.equal(buy(0, 'robotUpg'), 'alreadyOwned');
  assert.deepEqual([w.robots.upg, w.room.teamFunds], [1, 140_000]);
  w.tick();
  const update = w.events.of('robotUpdate').at(-1)?.[1] as RobotUpdate | undefined;
  assert.equal(update?.upg, 1);
  // A dock with a robot cannot be deleted.
  w.at(LAB_DOCK.x, LAB_DOCK.z + 3);
  assert.equal(code(() => w.service.deleteStructure('s1', ROOM, d1)), 'dockInUse');
});

test('road graph: nodes / edges from mainRoadSegments; A* is the shortest path, skips locked nodes, noRoute; the short direct case', () => {
  const g = roadGraph();
  const segments = mainRoadSegments();
  assert.equal(g.edges, segments.length);
  const ends = new Set(segments.flatMap((s) => [s.a, s.b]).map(([x, z]) => `${x.toFixed(6)},${z.toFixed(6)}`));
  assert.equal(g.nodes.length, ends.size);
  assert.equal(g.adj.reduce((s, a) => s + a.length, 0), 2 * segments.length);
  // Dijkstra over the same graph (the reference shortest path between two far nodes).
  const len = (i: number, j: number): number => Math.hypot((g.nodes[i]?.[0] ?? 0) - (g.nodes[j]?.[0] ?? 0), (g.nodes[i]?.[1] ?? 0) - (g.nodes[j]?.[1] ?? 0));
  const dijkstra = (from: number, open: (i: number) => boolean): number[] => {
    const dist = g.nodes.map(() => Infinity);
    dist[from] = 0;
    const done = new Set<number>();
    while (done.size < g.nodes.length) {
      let u = -1;
      dist.forEach((d, i) => { if (!done.has(i) && (u < 0 || d < (dist[u] ?? Infinity))) u = i; });
      if (u < 0 || dist[u] === Infinity) break;
      done.add(u);
      for (const v of g.adj[u] ?? []) if (open(v)) dist[v] = Math.min(dist[v] ?? Infinity, (dist[u] ?? 0) + len(u, v));
    }
    return dist;
  };
  const far = g.nodes.map((n, i) => ({ i, d: Math.hypot(n[0], n[1]) })).sort((a, b) => b.d - a.d);
  const s = far[0]?.i ?? 0;
  const t = far.find(({ i }) => Math.hypot((g.nodes[i]?.[0] ?? 0) + (g.nodes[s]?.[0] ?? 0), (g.nodes[i]?.[1] ?? 0) + (g.nodes[s]?.[1] ?? 0)) < 50)?.i ?? 1;
  const node = (i: number) => ({ x: g.nodes[i]?.[0] ?? 0, z: g.nodes[i]?.[1] ?? 0 });
  const clear = { isOpen: () => true, clear: () => true };
  const path = route(node(s), node(t), clear);
  assert.ok(path);
  // Waypoints sit 1.5 m beside the junctions; un-offset length = Dijkstra within 2 × 1.5 m per node.
  const pathLen = path.reduce((acc, p, i) => acc + Math.hypot(p[0] - (path[i - 1] ?? [node(s).x, node(s).z])[0], p[1] - (path[i - 1] ?? [node(s).x, node(s).z])[1]), 0);
  const best = dijkstra(s, () => true)[t] ?? Infinity;
  assert.ok(Math.abs(pathLen - best) <= 2 * NODE_OFFSET_M * path.length, `${pathLen} vs ${best}`);
  // Locked nodes are skipped: block the first junction of that path → a longer route, never through it.
  const firstNode = g.nodes.findIndex((n) => Math.hypot(n[0] - (path[1]?.[0] ?? 0), n[1] - (path[1]?.[1] ?? 0)) <= NODE_OFFSET_M + 1e-6);
  assert.ok(firstNode >= 0);
  const blocked = g.nodes[firstNode] ?? [0, 0];
  const isOpen = (x: number, z: number): boolean => Math.hypot(x - blocked[0], z - blocked[1]) > 1e-6;
  const detour = route(node(s), node(t), { isOpen, clear: () => true });
  const alt = dijkstra(s, (i) => i !== firstNode)[t] ?? Infinity;
  if (alt === Infinity) assert.equal(detour, null);
  else {
    assert.ok(detour);
    assert.ok(detour.every((p) => Math.hypot(p[0] - blocked[0], p[1] - blocked[1]) > NODE_OFFSET_M - 1e-6));
  }
  // No node at all reachable → null (noRoute); a short clear line → [to].
  assert.equal(route({ x: 0, z: 0 }, { x: 200, z: 0 }, { isOpen: () => true, clear: () => false }), null);
  assert.deepEqual(route({ x: 0, z: 0 }, { x: 10, z: 5 }, clear), [[10, 5]]);
});

test('FSM: idle → transit / sweeping / follow on command, recall → home → idle, jam ↔ free, refusals in the G.4 order', () => {
  const w = rworld();
  w.dock(LAB_DOCK.x, LAB_DOCK.z);
  w.dock(LAB_DOCK.x + 5, LAB_DOCK.z);
  w.dock(LAB_DOCK.x + 10, LAB_DOCK.z);
  const bela = w.buy(BELA);
  const jozsi = w.buy(JOZSI);
  const romeo = w.buy(ROMEO);
  const c = (id: number, cmd: 'dispatch' | 'follow' | 'recall', zone?: { x: number; z: number; r: number }) => code(() => w.cmd(id, cmd, zone));
  w.away();
  assert.equal(c(9, 'recall'), 'unknownRobot');
  assert.equal(c(jozsi.id, 'dispatch'), 'wrongCommand');
  assert.equal(c(bela.id, 'follow'), 'wrongCommand');
  bela.state = RS.jammed;
  assert.equal(c(bela.id, 'recall'), 'robotJammed');
  bela.state = RS.idle;
  bela.energy = 0.29 * 500;
  assert.equal(c(bela.id, 'dispatch'), 'robotLowEnergy');
  assert.deepEqual(w.cmd(bela.id, 'recall'), { ok: true, state: RS.idle });
  bela.energy = 500;
  assert.equal(c(romeo.id, 'dispatch'), 'VALIDATION_ERROR');
  assert.equal(c(romeo.id, 'dispatch', { x: 50, z: 0, r: 4.9 }), 'VALIDATION_ERROR');
  assert.equal(c(romeo.id, 'dispatch', { x: 50, z: 0, r: 100.1 }), 'VALIDATION_ERROR');
  assert.equal(code(() => parseRobotCommand({ channelId: ROOM, id: 1, cmd: 'dispatch', zone: { x: 1, z: Infinity, r: 5 } })), 'VALIDATION_ERROR');
  assert.equal(code(() => parseRobotCommand({ channelId: ROOM, id: 16, cmd: 'recall' })), 'VALIDATION_ERROR');
  assert.equal(code(() => parseRobotAction({ channelId: ROOM, id: 1, kind: 'kick' })), 'VALIDATION_ERROR');
  // Follow: on foot, ≤ 15 m.
  w.at(jozsi.x + 16, jozsi.z);
  assert.equal(c(jozsi.id, 'follow'), 'tooFar');
  w.at(jozsi.x + 5, jozsi.z);
  w.player.vehicle = 7;
  assert.equal(c(jozsi.id, 'follow'), 'alreadySeated');
  w.player.vehicle = 0;
  assert.deepEqual(w.cmd(jozsi.id, 'follow'), { ok: true, state: RS.follow });
  assert.equal(jozsi.follow, w.player.id);
  assert.deepEqual(w.cmd(jozsi.id, 'recall'), { ok: true, state: RS.home });
  w.away();
  w.ticks(5);
  assert.equal(jozsi.state, RS.idle);
  // Béla: dispatch → 2; recall → 8 → back on its dock → 0 (full) or 5.
  assert.deepEqual(w.cmd(bela.id, 'dispatch'), { ok: true, state: RS.sweeping });
  w.ticks(30);
  assert.deepEqual(w.cmd(bela.id, 'recall'), { ok: true, state: RS.home });
  w.ticks(60);
  // Home with dust in the bin: unloading, and without a hopper at the funnel it waits (noHopper).
  assert.equal(bela.state, RS.unloading);
  assert.ok((w.robots.row(bela)[8] & RFLAG.noHopper) !== 0);
  // Rómeó: a zone in a dirty road chunk → transit (route planned).
  w.clear(LAB_DOCK.x, 0, 30);
  const update = (): RobotUpdate[] => w.events.of('robotUpdate').map((a) => a[1] as RobotUpdate);
  const ack = w.cmd(romeo.id, 'dispatch', { x: 52, z: 4, r: 10 });
  assert.deepEqual(ack, { ok: true, state: RS.home });
  w.tick();
  assert.deepEqual(update().at(-1)?.alert, [[romeo.id, ALERT.zoneClean, w.player.id]]);
});

test('persistence: robots, upg and days round-trip through state_json v4; corrupt rows dropped; moving states load as RETURN_HOME', () => {
  const w = rworld();
  w.dock(LAB_DOCK.x, LAB_DOCK.z);
  w.dock(LAB_DOCK.x + 5, LAB_DOCK.z);
  w.dock(LAB_DOCK.x + 10, LAB_DOCK.z);
  const bela = w.buy(BELA);
  const jozsi = w.buy(JOZSI);
  const romeo = w.buy(ROMEO);
  w.upgrade(2);
  bela.bin = load({ dust: 3, iron: 1 });
  jozsi.bags = [{ tier: 1, tint: 2, load: load({ iron: 20 }) }];
  Object.assign(romeo, { state: RS.sweeping, energy: 7.5, zone: { x: 52, z: 4, r: 10 }, x: 55.25, z: 3.5 });
  jozsi.state = RS.follow;
  w.room.economy.credit(1, 4, false);
  w.room.economy.credit(1, 2.5, true);
  const record = w.room.record(w.clock.ms);
  assert.equal(record.state['v'], ROOM_STATE_VERSION);
  const blob = record.state['robots'];
  const structures = structureRecords(w.room.logistics, ROOM);
  const restored = new SweepersRoom(ROOM, null, JSON.parse(JSON.stringify(record)), w.clock.ms, structures);
  assert.deepEqual(restored.loadWarnings, []);
  assert.equal(restored.robots.upg, 4);
  assert.deepEqual(restored.robots.rows().map((r) => r.slice(0, 10)), w.robots.rows().map((r) => {
    const row = r.slice(0, 10);
    if (row[5] === RS.sweeping || row[5] === RS.follow) row[5] = RS.home;
    // Béla parked IDLE with dust in its bin loads as UNLOADING.
    if (row[5] === RS.idle && (row[7] ?? 0) > 0) row[5] = RS.unloading;
    row[8] = (row[8] ?? 0) & ~RFLAG.brushes;
    return row;
  }));
  assert.deepEqual(restored.robots.get(romeo.id).zone, { x: 52, z: 4, r: 10 });
  assert.deepEqual(restored.robots.get(jozsi.id).bags, jozsi.bags);
  assert.deepEqual(restored.economy.days, [[1, 4, 2.5]]);
  const expected = JSON.parse(JSON.stringify(blob)) as { list: unknown[][] };
  for (const row of expected.list) {
    if (row[5] === RS.sweeping || row[5] === RS.follow) row[5] = RS.home;
    if (row[0] === bela.id) row[5] = RS.unloading;
  }
  assert.deepEqual(encodeRobots(restored.robots), expected);
  // Corrupt rows: duplicate id, unknown type, duplicate dock, unknown dock, NaN, a bin over its cap, over the type cap.
  const good = (blob as { list: unknown[][] }).list[0] ?? [];
  const row = (id: unknown, type: number, dock: number, bin: unknown = good[7]): unknown[] => [id, type, ...good.slice(2, 7), bin, [], dock, null];
  const [d1, d2, d3] = [bela.dock, jozsi.dock, romeo.dock];
  const list = [
    good, row(1, 0, d2), row(7, 3, d2), row(2, 0, d1), row(4, 0, 999), row('x', 0, d2), row(8, 0, d2), row(9, ROMEO, d3, [500_000, 0, 0, 0, 0, 0, []]),
    row(10, 0, d3)
  ];
  /** The saved room without its robots (the docks stand in unlocked districts). */
  const bare = (): typeof record => JSON.parse(JSON.stringify({ ...record, state: { ...record.state, robots: null } })) as typeof record;
  const fresh = new SweepersRoom(ROOM, null, bare(), w.clock.ms, structures);
  const warnings = restoreRobots(fresh.robots, { v: 1, upg: 99, list }, fresh.logistics.structures, w.clock.ms);
  assert.deepEqual([...fresh.robots.robots.keys()], [1, 8]);
  assert.equal(warnings.length, 7);
  assert.equal(fresh.robots.upg, 0);
  assert.deepEqual(restoreRobots(fresh.robots, { v: 2, list: [] }, fresh.logistics.structures, 0), ['invalid robots blob']);
  // Loaded states: 1, 2, 7, 8 → 8; 3 stays; 4, 5, 0, 6 kept.
  // IDLE never charges or unloads: below full energy it loads as 5, with a load as 4 (review L2).
  const empty = [0, 0, 0, 0, 0, 0, []];
  for (const [state, energy, bin, loaded] of [
    [1, 400, empty, 8], [2, 400, empty, 8], [3, 400, empty, 3], [4, 400, empty, 4], [5, 400, empty, 5], [0, 500, empty, 0], [0, 400, empty, 5],
    [0, 500, [2_000, 0, 0, 0, 0, 0, []], 4], [6, 400, empty, 6], [7, 400, empty, 8], [8, 400, empty, 8]
  ] as const) {
    const room = new SweepersRoom(ROOM, null, bare(), w.clock.ms, structures);
    restoreRobots(room.robots, { v: 1, upg: 0, list: [[1, 0, 5000, -1000, 0, state, energy, bin, [], d1, null]] }, room.logistics.structures, 0);
    assert.equal(room.robots.get(1).state, loaded, `state ${state}, energy ${energy}`);
  }
});

test('route cost is bounded (review H1): the repro zones and a boxed-in start answer within a tick', () => {
  // the unbounded bug cost 2–5 s; 250 ms keeps that caught without flaking on a loaded CI box
  const BOUND_MS = 250;
  const w = rworld();
  w.dock(LAB_DOCK.x, LAB_DOCK.z);
  const romeo = w.buy(ROMEO);
  w.away();
  for (const [x, z] of [[20, -160], [120, -100]] as const) {
    const t0 = performance.now();
    const result = code(() => w.cmd(romeo.id, 'dispatch', { x, z, r: 5 }));
    const ms = performance.now() - t0;
    assert.ok(ms < BOUND_MS, `dispatch (${x}, ${z}) took ${ms.toFixed(1)} ms (${result})`);
    Object.assign(romeo, { x: LAB_DOCK.x, z: LAB_DOCK.z, state: RS.idle, route: [], pattern: [] });
  }
  // A start inside the office container: refused at once, no sweep to every node.
  const world = w.room.moveWorld;
  const clear = (ax: number, az: number, bx: number, bz: number): boolean => !world.sweep(ax, az, bx, bz, 0.8).hit;
  const t0 = performance.now();
  assert.equal(route({ x: OFFICE.x, z: OFFICE.z }, { x: 200, z: 150 }, { isOpen: () => true, clear }), null);
  assert.ok(performance.now() - t0 < BOUND_MS);
  // Entry legs are bounded too: a far point (> 60 m from every node) gets no route rather than a 300 m sweep.
  const t1 = performance.now();
  assert.equal(route({ x: 250, z: 250 }, { x: 0, z: 0 }, { isOpen: () => true, clear }), null);
  assert.ok(performance.now() - t1 < BOUND_MS);
});

test('unreadable structures (review M1): the stored robots are written back unchanged and come back on the next good load', () => {
  const w = rworld();
  w.dock(LAB_DOCK.x, LAB_DOCK.z);
  const bela = w.buy(BELA);
  bela.bin = load({ dust: 2 });
  w.service.dispose();
  const stored = JSON.stringify(w.store.rooms.get(ROOM)?.state['robots']);
  assert.ok(stored.includes('"list":[['));
  const store = w.store;
  store.loadStructures = () => { throw new Error('disk'); };
  const broken = makeService({ store });
  broken.service.join(ROOM, 's1', guest('Builder'));
  assert.equal(broken.service.room(ROOM)?.robots.robots.size, 0);
  broken.service.dispose();
  assert.equal(JSON.stringify(store.rooms.get(ROOM)?.state['robots']), stored);
  Reflect.deleteProperty(store, 'loadStructures');
  const good = makeService({ store });
  good.service.join(ROOM, 's1', guest('Builder'));
  const back = good.service.room(ROOM)?.robots.robots.get(bela.id);
  assert.deepEqual([back?.type, back?.dock, back?.bin.dustG], [BELA, bela.dock, 2_000]);
  good.service.dispose();
});
