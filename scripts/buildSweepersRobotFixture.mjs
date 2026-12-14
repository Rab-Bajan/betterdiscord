// Writes a JSON fixture of real MiskolcSweepers Phase G output (robots) for the frontend tests: the G.1
// tables, the G.3 encodings, init_state.robots, robot_update samples (every state, flag and alert, upg),
// the acks and refusals of every G.4 case, a Rómeó trace (dispatch → A* transit → pattern → 80 % return
// → unload → refuel), a Béla bump trace, a Józsi follow / bag pickup / tether trace, a fleet_stats ack and
// a robots persistence blob.
// Usage: node scripts/buildSweepersRobotFixture.mjs [outFile]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALERT, DOCK_FUNNEL, RFLAG, ROBOT, ROBOT_ALERTS, ROBOT_STATES, ROBOT_TYPES, ROBOT_UPGRADES, RS, SOLAR_DRAIN_DIV, UPG, WIDE_BRUSH_M
} from '../src/modules/sweepers/robots/tables.ts';
import { CAP_NAMES, CAPS, STRUCT_TYPES, TYPE } from '../src/modules/sweepers/logistics/tables.ts';
import { GARAGE } from '../src/modules/sweepers/vehicles/tables.ts';
import { NODE_OFFSET_M, roadGraph } from '../src/modules/sweepers/robots/roadGraph.ts';
import { cityLayout } from '../src/modules/sweepers/city/cityLayout.ts';
import { Logger } from '../src/core/logging/Logger.ts';
import { AppError } from '../src/core/errors/AppError.ts';
import { SweepersService } from '../src/modules/sweepers/SweepersService.ts';
import { emptyLoad, loadKg } from '../src/modules/sweepers/debris/personal.ts';
import { chunkAt, chunkCentre } from '../src/modules/sweepers/debris/grid.ts';
import { KIND } from '../src/modules/sweepers/debris/tables.ts';
import { parseBuyUpgrade, parseDeleteStructure, parsePlaceStructure, parseRobotAction, parseRobotCommand } from '../src/modules/sweepers/payloads.ts';
import { encodeRobots } from '../src/modules/sweepers/robots/persist.ts';
import { SWEEPERS_ERRORS } from '../src/modules/sweepers/SweepersError.ts';

const DEFAULT_OUT = path.join(os.tmpdir(), 'sweepers-g-robot-fixture.json');
const out = path.resolve(process.argv[2] ?? DEFAULT_OUT);

const graph = roadGraph();
const tables = {
  robotTypes: ROBOT_TYPES.map((t, type) => ({ type, ...t })),
  states: ROBOT_STATES,
  stateIndex: RS,
  flags: RFLAG,
  alerts: ROBOT_ALERTS,
  alertIndex: ALERT,
  /** The client owns the voice lines (G.7); keys = alerts. */
  voiceLineKeys: ROBOT_ALERTS,
  upgrades: ROBOT_UPGRADES.map((u, tier) => ({ item: 'robotUpg', tier, bit: 1 << tier, ...u })),
  upgradeBits: UPG,
  solarDrainDiv: SOLAR_DRAIN_DIV,
  wideBrushM: WIDE_BRUSH_M,
  shop: { robot: ROBOT_TYPES.map((t, tier) => ({ item: 'robot', tier, ft: t.priceFt, name: t.name, cap: t.cap })) },
  dock: { type: TYPE.dock, ...STRUCT_TYPES[TYPE.dock], cap: CAPS.docks, capName: CAP_NAMES.docks, funnel: DOCK_FUNNEL },
  romeoRefuel: GARAGE,
  constants: ROBOT,
  roadGraph: { nodes: graph.nodes.length, edges: graph.edges, nodeOffsetM: NODE_OFFSET_M },
  errors: Object.fromEntries(['unknownRobot', 'wrongCommand', 'robotJammed', 'robotLowEnergy', 'noRoute', 'nothingToFree', 'fleetFull', 'noFreeDock', 'dockInUse']
    .map((k) => [k, SWEEPERS_ERRORS[k]]))
};

const encodings = {
  RobotRow: '[id, type, xCm, zCm, rot16, state, energyPm (0..1000 of the type energy), binKgDg (kg × 100), flags, dock (structure id), follow (short player id | 0), zxM, zzM, zrM] — zone 0,0,0 when none',
  flags: 'bits 0 hazard, 1 blocked (player within 1.5 m), 2 brushes on, 3 stuck, 4 dead (energy 0), 5 noHopper, 6 tether (Józsi), 7 on dock (≤ 0.5 m)',
  AlertRow: '[robotId, alert (0 binFull, 1 jammed, 2 lowEnergy, 3 zoneClean), cmdBy (short player id | 0)]',
  robotUpdate: '{ t, r?: RobotRow[] (changed rows only), upg?: bits, alert?: AlertRow[] }',
  initState: 'init_state.robots = { rows: RobotRow[], upg }',
  energy: 'Béla / Józsi: Wh (battery), Rómeó: L of diesel; energyPm = energy / type.energy × 1000',
  dock: 'structure type 19 (3 × 3, collider none); funnel point = dock-local (0, −2) rotated with rot, unloading goes into the hopper whose intake contains it',
  robotsBlob: 'state_json.robots = { v: 1, upg, list: [id, type, xCm, zCm, rot16, state, energy, LoadC, [tier, tint, LoadC][], dock, [xM, zM, rM] | null][] }',
  fleetStats: 'ack { ok: true, days: [day, manualKg, robotKg][] } (last 10 game days, kg to 0.01)'
};

// ---- a real service ----
const layout = cityLayout();
const CHANNEL = 'hang-chill';
const SOCKET = 'fixture-socket';
const SOCKET2 = 'fixture-socket-2';
const clock = { ms: 1_750_000_000_000, now() { return this.ms; } };
const store = {
  loadRoom: () => null, loadPlayerStats: () => null, loadStructures: () => [], saveRoom: () => undefined, savePlayerStats: () => undefined
};
const emitted = [];
const record = (event) => (...args) => { emitted.push({ event, payload: args.find((a) => typeof a === 'object' && a !== null) }); };
const noop = () => undefined;
const events = {
  initState: noop, tickSync: noop, playerJoined: noop, playerLeft: noop, sessionUpdated: noop, kicked: noop, districtUnlocked: noop, clock: noop, clockTo: noop,
  weather: noop, debrisUpdate: noop, personalUpdate: noop, structureSpawned: record('miskolc:structure_spawned'), logisticsUpdate: record('miskolc:logistics_update'),
  logisticsTelemetry: noop, scaleWeighed: noop, inspection: noop, economy: noop, vehicleUpdate: noop, robotUpdate: record('miskolc:robot_update'),
  securityUpdate: noop, districtCleared: noop
};
const service = new SweepersService({ store, events, clock, scheduler: () => () => undefined, logger: new Logger({ minLevel: 'error', sink: () => undefined }) });
const since = (from, event) => emitted.slice(from).filter((e) => e.event === event).map((e) => e.payload);
const ack = (fn) => {
  try {
    return fn();
  } catch (err) {
    if (err instanceof AppError) return { ok: false, error: err.message, code: err.code };
    throw err;
  }
};
const tick = (ms = 84) => { clock.ms += ms; service.tick(); };

service.join(CHANNEL, SOCKET, { key: 'name:fixture', accountId: null, username: 'Fixture', avatarColor: '#7655F5' });
service.join(CHANNEL, SOCKET2, { key: 'name:second', accountId: null, username: 'Second', avatarColor: '#55F576' });
const room = service.room(CHANNEL);
const player = room.bySocket(SOCKET);
const second = room.bySocket(SOCKET2);
const office = layout.landmarks.office;
const at = (p, x, z, rotY = 0) => { p.pose = { ...p.pose, x, y: 0, z, rotY }; };
const ACKS = {};
const REFUSALS = {};
const buy = (request, socket = SOCKET) => ack(() => ({ ok: true, ...service.buyUpgrade(socket, parseBuyUpgrade({ channelId: CHANNEL, ...request })) }));
const place = (type, x, z, rot = 0) => ack(() => ({ ok: true, id: service.placeStructure(SOCKET, parsePlaceStructure({ channelId: CHANNEL, type, x, z, rot, lvl: 0 })) }));
const cmd = (body, socket = SOCKET) => ack(() => service.robotCommand(socket, parseRobotCommand({ channelId: CHANNEL, ...body })));
const free = (id, socket = SOCKET) => ack(() => service.robotAction(socket, parseRobotAction({ channelId: CHANNEL, id, kind: 'free' })));
const rowOf = (r) => room.robots.row(r);
const samples = { states: {}, flags: {}, alerts: {} };
/** Keeps the first robot_update row of every state / flag and the first update of every alert since `from`. */
const harvest = (from) => {
  for (const u of since(from, 'miskolc:robot_update')) {
    for (const row of u.r ?? []) {
      samples.states[ROBOT_STATES[row[5]]] ??= { t: u.t, r: [row] };
      for (const [name, bit] of Object.entries(RFLAG)) if ((row[8] & bit) !== 0) samples.flags[name] ??= { t: u.t, r: [row] };
    }
    for (const a of u.alert ?? []) samples.alerts[ROBOT_ALERTS[a[1]]] ??= u;
  }
};

// ---- docks and buying (G.1 / G.4); only district 0 is open here ----
room.teamFunds = 10_000_000;
at(player, office.x, office.z + 3);
REFUSALS.buy_upgrade = { noFreeDock: buy({ item: 'robot', tier: 0 }) };
at(player, 12, 18 - 6);
ACKS.place_structure = { dock: place(TYPE.dock, 14, 16) };
const dockSpawned = since(0, 'miskolc:structure_spawned').at(-1) ?? null;
// Rómeó's dock beside a built hopper (its intake = the hopper footprint), Józsi's in the open yard.
at(player, 2, 9);
const hopper2 = place(TYPE.hopper, 2, 10).id;
place(TYPE.dock, 2, 13.5);
at(player, 3, 4);
place(TYPE.dock, 3, 3.5, 0);
at(player, 0, 0);
REFUSALS.buy_upgrade.notAtWorkbench = buy({ item: 'robot', tier: 0 });
at(player, office.x, office.z + 3);
const funds0 = room.teamFunds;
room.teamFunds = 10_000;
REFUSALS.buy_upgrade.notEnoughTeamFunds = buy({ item: 'robot', tier: 0 });
room.teamFunds = funds0;
const buyFrom = emitted.length;
ACKS.buy_upgrade = { robot: buy({ item: 'robot', tier: 0 }) };
tick();
const boughtUpdate = since(buyFrom, 'miskolc:robot_update')[0] ?? null;
buy({ item: 'robot', tier: 2 });
buy({ item: 'robot', tier: 1 });
const bela = room.robots.get(1);
const romeo = room.robots.get(2);
const jozsi = room.robots.get(3);
REFUSALS.buy_upgrade.noFreeDockFull = buy({ item: 'robot', tier: 0 });
// A second Béla on a fourth dock reaches its cap of 2.
at(player, -3, 8);
place(TYPE.dock, -3, 10.5);
at(player, office.x, office.z + 3);
buy({ item: 'robot', tier: 0 });
REFUSALS.buy_upgrade.fleetFull = buy({ item: 'robot', tier: 0 });
const upgFrom = emitted.length;
ACKS.buy_upgrade.robotUpg = buy({ item: 'robotUpg', tier: 1 });
REFUSALS.buy_upgrade.alreadyOwned = buy({ item: 'robotUpg', tier: 1 });
room.teamFunds = 100;
REFUSALS.buy_upgrade.notEnoughTeamFundsUpg = buy({ item: 'robotUpg', tier: 0 });
at(player, 0, 0);
REFUSALS.buy_upgrade.notAtWorkbenchUpg = buy({ item: 'robotUpg', tier: 0 });
room.teamFunds = funds0;
tick();
const upgUpdate = since(upgFrom, 'miskolc:robot_update').find((u) => u.upg !== undefined) ?? null;
room.robots.upg = 0;
tick();
const initRobots = room.initState(player, 12, clock.ms).robots;

// ---- robot_command refusals (G.4 order) ----
at(player, 20, 10);
REFUSALS.robot_command = {
  unknownRobot: cmd({ id: 9, cmd: 'recall' }),
  wrongCommandDispatch: cmd({ id: jozsi.id, cmd: 'dispatch' }),
  wrongCommandFollow: cmd({ id: bela.id, cmd: 'follow' }),
  validationZoneMissing: cmd({ id: romeo.id, cmd: 'dispatch' }),
  validationZoneRange: cmd({ id: romeo.id, cmd: 'dispatch', zone: { x: 30, z: 0, r: 150 } }),
  validationGuard: cmd({ id: romeo.id, cmd: 'dispatch', zone: { x: 'a', z: 0, r: 10 } }),
  lockedDistrict: cmd({ id: romeo.id, cmd: 'dispatch', zone: { x: 69, z: 0, r: 30 } })
};
service.addRevenue(CHANNEL, 1e12);
romeo.energy = 5;
REFUSALS.robot_command.robotLowEnergy = cmd({ id: romeo.id, cmd: 'dispatch', zone: { x: 69, z: 0, r: 30 } });
romeo.energy = 20;
// A dirty zone whose chunks no route reaches (found by the G review's probe).
REFUSALS.robot_command.noRoute = cmd({ id: romeo.id, cmd: 'dispatch', zone: { x: 120, z: -100, r: 5 } });
at(player, jozsi.x + 20, jozsi.z);
REFUSALS.robot_command.tooFar = cmd({ id: jozsi.id, cmd: 'follow' });
ACKS.robot_command = { recallAtHome: cmd({ id: bela.id, cmd: 'recall' }) };

// ---- Béla: dispatch, bump-and-turn (injected turns), blocked, jam / free, 80 % → home → unload → charge ----
const turns = [0.5, 0.2, 0.9, 0.7];
let turn = 0;
room.robotRandom = () => turns[turn++ % turns.length];
room.robotChance = () => false;
at(player, 30, -10);
const belaFrom = emitted.length;
ACKS.robot_command.dispatchBela = cmd({ id: bela.id, cmd: 'dispatch' });
const belaTrace = [];
let lastRot = rowOf(bela)[4];
for (let i = 0; i < 1_200 && belaTrace.filter((s) => s.turned).length < 4; i++) {
  tick();
  const row = rowOf(bela);
  if (row[4] !== lastRot || i % 60 === 0) belaTrace.push({ i, turned: row[4] !== lastRot, row });
  lastRot = row[4];
}
// Avoidance (119): a player on foot 1.4 m ahead.
at(second, bela.x - Math.sin(bela.rotY) * 1.4, bela.z - Math.cos(bela.rotY) * 1.4);
tick();
const blockedRow = rowOf(bela);
at(second, 30, -12);
// Jam: an iron item in front of the brush with the draw forced (blades not bought).
room.robotChance = () => true;
const ahead = { x: bela.x - Math.sin(bela.rotY) * 0.5, z: bela.z - Math.cos(bela.rotY) * 0.5 };
room.debris.place(KIND.iron, ahead.x, ahead.z, 300, 0, 0);
for (let i = 0; i < 40 && bela.state !== RS.jammed; i++) tick();
room.robotChance = () => false;
REFUSALS.robot_command.robotJammed = cmd({ id: bela.id, cmd: 'recall' });
at(player, bela.x + 3, bela.z);
REFUSALS.robot_action = { tooFar: free(bela.id) };
at(player, bela.x + 1, bela.z);
REFUSALS.robot_action.unknownRobot = free(9);
ACKS.robot_action = { freeJam: free(bela.id) };
REFUSALS.robot_action.nothingToFree = free(bela.id);
// 80 % (112): seed the bin just under 12 kg and paint dust ahead.
bela.bin = { ...emptyLoad(), dustG: 11_900 };
for (let i = 0; i < 1_500 && bela.state !== RS.idle; i++) tick();
harvest(belaFrom);
const belaDone = rowOf(bela);

// ---- Rómeó: dispatch into a zone, A* transit, pattern, 80 % return, unload into the built hopper, refuel ----
room.robotRandom = () => 0.5;
const zone = { x: 69, z: 0, r: 30 };
const romeoFrom = emitted.length;
ACKS.robot_command.dispatchRomeo = cmd({ id: romeo.id, cmd: 'dispatch', zone });
const romeoPlan = { route: romeo.route.map(([x, z]) => [Math.round(x * 100), Math.round(z * 100)]), pattern: romeo.pattern.map(([x, z]) => [Math.round(x * 100), Math.round(z * 100)]) };
const target = romeo.pattern[0];
const targetChunk = target ? chunkAt(target[0] + 4, target[1] + 0.1) : -1;
const romeoTrace = [];
let lastState = -1;
let seeded = false;
room.teamFunds = 10_000;
for (let i = 0; i < 6_000; i++) {
  tick();
  if (romeo.state === RS.sweeping && !seeded) {
    // Skip the long fill: 4 kg short of 80 % on its first lane.
    seeded = true;
    romeo.bin = { ...emptyLoad(), dustG: 316_000 };
    romeo.energy = 12;
  }
  const row = rowOf(romeo);
  if (row[5] !== lastState || i % 100 === 0) romeoTrace.push({ i, row, teamFunds: room.teamFunds, hopperKg: Math.round(loadKg(room.logistics.nodes.get(hopper2)?.buffer ?? emptyLoad())) });
  lastState = row[5];
  if (romeo.state === RS.idle && seeded) break;
}
harvest(romeoFrom);
// zoneClean: a zone over a dead (empty) area of the yard.
const cleanFrom = emitted.length;
ACKS.robot_command.dispatchClean = cmd({ id: romeo.id, cmd: 'dispatch', zone: { x: -60, z: -150, r: 5 } });
tick();
harvest(cleanFrom);
for (let i = 0; i < 400 && romeo.state !== RS.idle; i++) tick();

// ---- Józsi: follow, bag pickup within 3 m, tether at > 15 m, recall ----
const jozsiFrom = emitted.length;
at(player, jozsi.x + 5, jozsi.z);
ACKS.robot_command.follow = cmd({ id: jozsi.id, cmd: 'follow' });
const jozsiTrace = [];
for (let i = 0; i < 40; i++) { tick(); jozsiTrace.push({ i, row: rowOf(jozsi), player: [Math.round(player.pose.x * 100), Math.round(player.pose.z * 100)] }); }
clock.ms += 2_000;
player.personal.pack = { ...emptyLoad(), dustG: 8_000 };
const tied = service.tieBag(SOCKET, CHANNEL, 0);
for (let i = 0; i < 12; i++) { tick(); jozsiTrace.push({ i: 40 + i, row: rowOf(jozsi), tied: tied.id, bagLeft: room.logistics.bags.has(tied.id) }); }
at(player, jozsi.x + 20, jozsi.z);
for (let i = 0; i < 6; i++) { tick(); jozsiTrace.push({ i: 52 + i, row: rowOf(jozsi), player: [Math.round(player.pose.x * 100), Math.round(player.pose.z * 100)] }); }
REFUSALS.robot_command.alreadySeated = (() => { player.vehicle = 99; const r = cmd({ id: jozsi.id, cmd: 'follow' }); player.vehicle = 0; return r; })();
ACKS.robot_command.recall = cmd({ id: jozsi.id, cmd: 'recall' });
for (let i = 0; i < 400 && jozsi.state !== RS.idle; i++) tick();
harvest(jozsiFrom);

// ---- remaining states / flags: lowEnergy, dead, stuck, noHopper ----
const restFrom = emitted.length;
at(player, 30, -10);
cmd({ id: bela.id, cmd: 'dispatch' });
bela.energy = 0.16 * 500;
for (let i = 0; i < 400 && bela.state !== RS.idle && bela.state !== RS.recharging; i++) tick();
bela.energy = 160;
cmd({ id: bela.id, cmd: 'dispatch' });
tick();
bela.energy = 0.0001;
tick();
const deadRow = rowOf(bela);
at(player, bela.x + 1, bela.z);
ACKS.robot_action.freeDead = free(bela.id);
tick();
// noHopper: Józsi (open-yard dock, no hopper) with a bag in its bin.
jozsi.bags = [{ tier: 0, tint: 0, load: { ...emptyLoad(), dustG: 5_000 } }];
jozsi.state = RS.home;
for (let i = 0; i < 60; i++) tick();
const noHopperRow = rowOf(jozsi);
jozsi.bags = [];
for (let i = 0; i < 30; i++) tick();
// stuck: three skipped waypoints (a route into a wall).
Object.assign(romeo, { state: RS.home, route: [[office.x, office.z], [office.x, office.z], [office.x, office.z]] });
for (let i = 0; i < 600 && romeo.state !== RS.jammed; i++) tick();
const stuckRow = rowOf(romeo);
at(player, romeo.x + 1, romeo.z);
ACKS.robot_action.freeStuck = free(romeo.id);
tick();
harvest(restFrom);

// ---- dock delete refusal, dock cap ----
at(player, 14, 13);
REFUSALS.delete_structure = { dockInUse: ack(() => { service.deleteStructure(SOCKET, CHANNEL, parseDeleteStructure({ channelId: CHANNEL, id: bela.dock }).id); return { ok: true }; }) };

// ---- fleet_stats ----
ACKS.fleet_stats = ack(() => service.fleetStats(SOCKET, CHANNEL));

// ---- persistence ----
const persistence = encodeRobots(room.robots);

const fixture = {
  description: 'Real backend output of MiskolcSweepers Phase G (robots). Regenerate from the backend repo: node scripts/buildSweepersRobotFixture.mjs <out.json>',
  milestone: 'M4 (full)',
  tables,
  encodings,
  initState: { robots: initRobots },
  robotUpdate: { bought: boughtUpdate, upg: upgUpdate, states: samples.states, flags: samples.flags, alerts: samples.alerts },
  rows: { blocked: blockedRow, dead: deadRow, noHopper: noHopperRow, stuck: stuckRow, belaDone },
  structureSpawned: { dock: dockSpawned },
  traces: {
    note: 'ticks of 84 ms; `row` = RobotRow after that tick; teleports / seeded bins are marked in the script',
    bela: { turns, ticks: belaTrace },
    romeo: { zone, plan: romeoPlan, targetChunk, targetCentre: targetChunk >= 0 ? chunkCentre(targetChunk) : null, ticks: romeoTrace },
    jozsi: { ticks: jozsiTrace }
  },
  persistence,
  acks: ACKS,
  /** The wire refusal ack `{ ok: false, error, code }`; each key is the G.8 / F.8 / D.8 reason, `validation*` a guard failure. */
  refusals: REFUSALS
};
service.dispose();

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, `${JSON.stringify(fixture)}\n`);
console.log(`wrote ${out} (${fs.statSync(out).size} bytes)`);
