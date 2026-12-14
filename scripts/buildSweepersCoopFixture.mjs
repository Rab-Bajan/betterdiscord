// Writes a JSON fixture of real MiskolcSweepers Phase I output (co-op, HUD, persistence, permissions) for the
// frontend tests: the I.1 constants, the I.8 texts, the I.3 encodings, init_state.security / cleared / personal
// food + drink, security_update samples (host online, offline, none, with owners), a district_cleared sample,
// room_security acks and every refusal, the enforcement refusals, a fleet_stats ack with `sold` and the
// persistence blobs (security, a structure config with `by`, economy with cleared / sold, stats_json food / drink).
// Usage: node scripts/buildSweepersCoopFixture.mjs [outFile]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cityLayout } from '../src/modules/sweepers/city/cityLayout.ts';
import { Logger } from '../src/core/logging/Logger.ts';
import { AppError } from '../src/core/errors/AppError.ts';
import { SweepersService } from '../src/modules/sweepers/SweepersService.ts';
import { MAX_PLAYERS } from '../src/modules/sweepers/SweepersRoom.ts';
import { serialisePersonal } from '../src/modules/sweepers/debris/personal.ts';
import { DRINK_EMPTY_MS, FOOD_EMPTY_MS, NEEDS_EMPTY_REGEN, NEEDS_MAX, REFRESHMENTS } from '../src/modules/sweepers/debris/tables.ts';
import { CLEARED_C10, DISTRICT_BONUS_FT } from '../src/modules/sweepers/economy/tables.ts';
import { TYPE } from '../src/modules/sweepers/logistics/tables.ts';
import { structureRecords } from '../src/modules/sweepers/logistics/persist.ts';
import { HEX_CELLS } from '../src/modules/sweepers/hexGrid.ts';
import {
  parseBuyUpgrade, parseDeleteStructure, parsePlaceStructure, parseRobotCommand, parseRoomSecurity, parseVehicleEnter
} from '../src/modules/sweepers/payloads.ts';
import { encodeSecurity, freshSecurity, SECURITY_DEFAULTS, SECURITY_TOGGLES, securityPayload } from '../src/modules/sweepers/security.ts';
import { SWEEPERS_ERRORS } from '../src/modules/sweepers/SweepersError.ts';
import { SWEEPERS_EVENTS } from '../src/modules/sweepers/types.ts';

const DEFAULT_OUT = path.join(os.tmpdir(), 'sweepers-i-fixture.json');
const out = path.resolve(process.argv[2] ?? DEFAULT_OUT);
const I8_KEYS = ['roomFull', 'notHost', 'hostNeedsAccount', 'unknownPlayer', 'noBuildAccess', 'beltProtected', 'ignitionLocked', 'robotsLocked'];

const constants = {
  maxPlayers: MAX_PLAYERS,
  clearedC10: CLEARED_C10,
  districtBonusFt: DISTRICT_BONUS_FT,
  needs: {
    max: NEEDS_MAX, foodEmptyMs: FOOD_EMPTY_MS, drinkEmptyMs: DRINK_EMPTY_MS, emptyRegenFactor: NEEDS_EMPTY_REGEN,
    refills: Object.fromEntries(Object.entries(REFRESHMENTS).map(([item, r]) => [item, { name: r.name, food: r.food, drink: r.drink }])),
    personalUpdateStep: 'food / drink are sent when floor(value / 10) changes (1 %)'
  },
  securityDefaults: SECURITY_DEFAULTS,
  securityToggles: SECURITY_TOGGLES,
  events: {
    roomSecurity: SWEEPERS_EVENTS.roomSecurity, securityUpdate: SWEEPERS_EVENTS.securityUpdate, districtCleared: SWEEPERS_EVENTS.districtCleared
  },
  rates: { roomSecurity: { perSecond: 2, burst: 4 } },
  errors: Object.fromEntries(I8_KEYS.map((k) => [k, SWEEPERS_ERRORS[k]]))
};

const encodings = {
  SecurityPayload: '{ hostId: short id of the connected host | 0 (host offline or none), hostName: string | null, guestBuild, ignitionLock, protectBelts, guestRobots: boolean, owners: [vehicleId, ownerName][] } (owner keys never leave the server)',
  cleared: 'uint, bit d = district d celebrated (once per room, never re-armed)',
  sold: 'fleet_stats ack `sold` = [dustKg, seedKg, cans (incl. crushed), ironKg, copperKg], kg to 0.01, team-wide, counted at the scale',
  personal: 'PersonalState gains food, drink: ints 0..1000 (permille)',
  districtCleared: '{ district, bonus (Ft into the team funds), teamFunds, lifetimeEarned, cleared } after the bonus',
  roomSecurity: 'client → server { channelId, guestBuild?, ignitionLock?, protectBelts?, guestRobots?, transfer?: shortId } (at least one); ack { ok: true, security: SecurityPayload }',
  refusalOrder: {
    roomSecurity: 'room → bucket → guard (VALIDATION_ERROR, also for an empty change) → notHost → transfer: unknownPlayer (not connected) → hostNeedsAccount',
    placeStructure: 'room → bucket → guard → noBuildAccess → D.3 rules',
    deleteStructure: 'room → bucket → guard → noBuildAccess → unknownStructure → beltProtected → tooFar → supportsStructures → dockInUse',
    vehicleEnter: 'room → bucket → guard → unknownVehicle → ignitionLocked (seat 0 only) → F.4 rules',
    robotCommand: 'room → bucket → guard → unknownRobot → robotsLocked → G.4 rules',
    joinRoom: 'roomFull only for a new player record (graced and same-account records keep their slot)'
  }
};

// ---- a real service ----
const layout = cityLayout();
const office = layout.landmarks.office;
const CHANNEL = 'hang-chill';
const clock = { ms: 1_750_000_000_000, now() { return this.ms; } };
const store = { loadRoom: () => null, loadPlayerStats: () => null, loadStructures: () => [], saveRoom: () => undefined, savePlayerStats: () => undefined };
const emitted = [];
const record = (event) => (...args) => { emitted.push({ event, payload: args.find((a) => typeof a === 'object' && a !== null) }); };
const noop = () => undefined;
const events = {
  initState: record('miskolc:init_state'), tickSync: noop, playerJoined: noop, playerLeft: noop, sessionUpdated: noop, kicked: noop, districtUnlocked: noop,
  clock: noop, clockTo: noop, weather: noop, debrisUpdate: noop, personalUpdate: record('miskolc:personal_update'), structureSpawned: noop, logisticsUpdate: noop,
  logisticsTelemetry: noop, scaleWeighed: noop, inspection: noop, economy: noop, vehicleUpdate: noop, robotUpdate: noop, voiceShout: noop,
  securityUpdate: record('miskolc:security_update'), districtCleared: record('miskolc:district_cleared')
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
const at = (p, x, z, rotY = 0) => { p.pose = { ...p.pose, x, y: 0, z, rotY }; };
const HOST = { socket: 'fixture-host', identity: { key: 'acc:fixture-host', accountId: 'fixture-host', username: 'Gazda', avatarColor: '#7655F5' } };
const GUEST = { socket: 'fixture-guest', identity: { key: 'name:vendeg', accountId: null, username: 'Vendég', avatarColor: '#55F576' } };
const security = (socket, body) => ack(() => service.roomSecurity(socket, parseRoomSecurity({ channelId: CHANNEL, ...body })));
const ACKS = {};
const REFUSALS = {};

const noneSample = securityPayload(freshSecurity(), 0);
const hostFrom = emitted.length;
service.join(CHANNEL, HOST.socket, HOST.identity);
const hostOnline = since(hostFrom, 'miskolc:security_update')[0] ?? null;
service.join(CHANNEL, GUEST.socket, GUEST.identity);
const room = service.room(CHANNEL);
const host = room.bySocket(HOST.socket);
const guest = room.bySocket(GUEST.socket);
const initState = since(0, 'miskolc:init_state').at(-1);

// ---- room_security ----
REFUSALS.room_security = {
  validationEmpty: security(HOST.socket, {}),
  validationType: security(HOST.socket, { guestBuild: 'no' }),
  notHost: security(GUEST.socket, { guestBuild: false }),
  unknownPlayer: security(HOST.socket, { transfer: 99 }),
  hostNeedsAccount: security(HOST.socket, { transfer: guest.id })
};
ACKS.room_security = { guestBuildOff: security(HOST.socket, { guestBuild: false }) };

// ---- enforcement ----
at(host, 4, -2);
at(guest, 4, -2.5);
const place = (socket, type, x, z) => ack(() => ({ ok: true, id: service.placeStructure(socket, parsePlaceStructure({ channelId: CHANNEL, type, x, z, rot: 0, lvl: 0 })) }));
const del = (socket, id) => ack(() => { service.deleteStructure(socket, parseDeleteStructure({ channelId: CHANNEL, id }).channelId, id); return { ok: true }; });
REFUSALS.place_structure = { noBuildAccess: place(GUEST.socket, TYPE.belt1, 4, -5) };
const belt = place(HOST.socket, TYPE.belt1, 4, -5);
REFUSALS.delete_structure = { noBuildAccess: del(GUEST.socket, belt.id) };
ACKS.room_security.protectBelts = security(HOST.socket, { guestBuild: true, protectBelts: true });
REFUSALS.delete_structure.beltProtected = del(GUEST.socket, belt.id);

room.teamFunds = 10_000_000;
at(host, office.x, office.z + 3);
const buyFrom = emitted.length;
ACKS.buy_upgrade = { vehicle: ack(() => ({ ok: true, ...service.buyUpgrade(HOST.socket, parseBuyUpgrade({ channelId: CHANNEL, item: 'vehicle', tier: 3 })) })) };
const withOwner = since(buyFrom, 'miskolc:security_update')[0] ?? null;
const vehicle = [...room.vehicles.vehicles.values()][0];
ACKS.room_security.ignitionLock = security(HOST.socket, { ignitionLock: true });
at(guest, vehicle.x + 1, vehicle.z);
const enter = (socket, seat) => ack(() => ({ ok: true, seat: service.vehicleEnter(socket, parseVehicleEnter({ channelId: CHANNEL, id: vehicle.id, seat })) }));
REFUSALS.vehicle_enter = { ignitionLocked: enter(GUEST.socket, 0) };
ACKS.vehicle_enter = { passengerSeat: enter(GUEST.socket, 1) };

at(host, 12, 12);
place(HOST.socket, TYPE.dock, 14, 16);
at(host, office.x, office.z + 3);
ack(() => service.buyUpgrade(HOST.socket, parseBuyUpgrade({ channelId: CHANNEL, item: 'robot', tier: 0 })));
const robot = [...room.robots.robots.values()][0];
ACKS.room_security.guestRobotsOff = security(HOST.socket, { guestRobots: false });
REFUSALS.robot_command = { robotsLocked: ack(() => service.robotCommand(GUEST.socket, parseRobotCommand({ channelId: CHANNEL, id: robot.id, cmd: 'recall' }))) };

// ---- district_cleared: district 0 swept spotless ----
for (let i = 0; i < room.debris.cells.length; i++) {
  const hex = room.debris.grid.cellHex[i] ?? -1;
  if (hex >= 0 && HEX_CELLS[hex]?.district === 0) room.debris.setCell(i, 0);
}
for (const item of [...room.debris.items.values()]) if (HEX_CELLS[item.hex]?.district === 0) room.debris.remove(item.id);
const clearFrom = emitted.length;
tick();
const districtCleared = since(clearFrom, 'miskolc:district_cleared')[0] ?? null;

// ---- hunger / thirst, sold ----
host.personal.food = 420;
host.personal.drink = 0;
room.economy.sold.splice(0, 5, 12_340, 5_600, 17, 8_900, 2_150);
ACKS.fleet_stats = ack(() => service.fleetStats(HOST.socket, CHANNEL));
const personal = room.initState(host, 12, clock.ms).personal;

// ---- persistence ----
const persistence = {
  security: encodeSecurity(room.security),
  structureConfig: structureRecords(room.logistics, CHANNEL).find((r) => r.type === 'belt1')?.config ?? null,
  economy: room.economy.record(),
  statsJson: serialisePersonal(host.personal, clock.ms)
};

// ---- join_room cap, host offline (the host's socket drops; guest stays) ----
const offFrom = emitted.length;
service.disconnect(HOST.socket);
const hostOffline = since(offFrom, 'miskolc:security_update')[0] ?? null;
for (let i = room.playerCount; i < MAX_PLAYERS; i++) {
  service.join(CHANNEL, `fixture-extra-${i}`, { key: `name:extra${i}`, accountId: null, username: `Extra${i}`, avatarColor: '#123456' });
}
REFUSALS.join_room = { roomFull: ack(() => service.join(CHANNEL, 'fixture-ninth', { key: 'name:ninth', accountId: null, username: 'Ninth', avatarColor: '#123456' })) };

const fixture = {
  description: 'Real backend output of MiskolcSweepers Phase I (co-op, HUD, persistence, permissions). Regenerate from the backend repo: node scripts/buildSweepersCoopFixture.mjs <out.json>',
  milestone: 'M3 (full)',
  constants,
  encodings,
  initState: { security: initState?.security ?? null, cleared: initState?.cleared ?? null, personal: { food: personal.food, drink: personal.drink } },
  securityUpdate: { hostOnline, hostOffline, none: noneSample, withOwners: withOwner, afterToggles: room.securityPayload() },
  districtCleared,
  acks: ACKS,
  /** The wire refusal ack `{ ok: false, error, code }`; each key is the I.8 reason, `validation*` a guard failure. */
  refusals: REFUSALS,
  persistence
};
service.dispose();

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, `${JSON.stringify(fixture, null, 1)}\n`);
console.log(`wrote ${out} (${fs.statSync(out).size} bytes)`);
