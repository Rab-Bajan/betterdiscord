// Phase I restart guarantee (plan I.6, spec 147): a world seeded through the service on the isolated SQLite DB
// survives dispose() → a new service on the same DB → the same identity joins → init_state equals.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { SqliteDatabase } from '../../../src/infrastructure/database/index.ts';
import { cityLayout } from '../../../src/modules/sweepers/city/cityLayout.ts';
import { TYPE } from '../../../src/modules/sweepers/logistics/tables.ts';
import { parsePlaceStructure, parseRoomSecurity } from '../../../src/modules/sweepers/payloads.ts';
import { ROOM_STATE_VERSION } from '../../../src/modules/sweepers/roomState.ts';
import { SweepersRepository } from '../../../src/modules/sweepers/SweepersRepository.ts';
import type { InitStatePayload } from '../../../src/modules/sweepers/types.ts';
import { load } from './logisticsSupport.ts';
import { account, makeService } from './support.ts';

const dbPath = process.env['SHARKVOIC_DB_PATH'] ?? '';
assert.ok(dbPath.startsWith(os.tmpdir()), 'must run on the isolated test DB');
const database = new SqliteDatabase(dbPath);
after(() => database.close());

const ROOM = 'restart-i';
const OFFICE = cityLayout().landmarks.office;
const HOST = account('restart-host', 'Hajni');

test('restart: structures (by), vehicles (owner, bed), robots, money, unlocks, economy (cleared, sold), security and personal state restore', () => {
  const first = makeService({ store: new SweepersRepository(database) });
  const s1 = first.service;
  s1.join(ROOM, 's1', HOST);
  s1.addRevenue(ROOM, 1e12);
  const room = s1.room(ROOM);
  const player = room?.bySocket('s1');
  assert.ok(room && player);
  room.teamFunds = 5_000_000;
  const at = (x: number, z: number): void => { player.pose = { ...player.pose, x, y: 0, z }; };
  const place = (type: number, x: number, z: number): number => s1.placeStructure('s1', parsePlaceStructure({ channelId: ROOM, type, x, z, rot: 0, lvl: 0 }));
  at(4, -2);
  const found = place(TYPE.found4, 9, -9);
  const belt = place(TYPE.belt1, 9, -9);
  place(TYPE.belt1, 4, -5);
  at(12, 12);
  place(TYPE.dock, 14, 16);
  at(OFFICE.x, OFFICE.z + 3);
  s1.buyUpgrade('s1', { channelId: ROOM, item: 'vehicle', tier: 3 });
  s1.buyUpgrade('s1', { channelId: ROOM, item: 'robot', tier: 0 });
  const vehicle = [...room.vehicles.vehicles.values()][0];
  assert.ok(vehicle);
  vehicle.load = load({ iron: 12 });
  player.personal.owned |= 1 << 2;
  player.personal.backpackTier = 1;
  player.personal.food = 321;
  player.personal.drink = 654;
  s1.roomSecurity('s1', parseRoomSecurity({ channelId: ROOM, guestBuild: false, ignitionLock: true, protectBelts: true, guestRobots: false }));
  room.economy.cleared = 0b100;
  room.economy.sold.splice(0, 5, 1_000, 2_000, 3, 4_000, 5_000);
  at(0, 0);
  const before = room.initState(player, s1.tickRate, first.clock.ms);
  s1.dispose();
  const stored = new SweepersRepository(database).loadRoom(ROOM);
  assert.equal(stored?.state['v'], ROOM_STATE_VERSION);
  assert.equal(ROOM_STATE_VERSION, 4);

  const second = makeService({ store: new SweepersRepository(database) });
  second.clock.ms = first.clock.ms;
  const s2 = second.service;
  s2.join(ROOM, 's2', HOST);
  const room2 = s2.room(ROOM);
  const player2 = room2?.bySocket('s2');
  assert.ok(room2 && player2);
  assert.deepEqual(room2.loadWarnings, []);
  player2.pose = { ...player2.pose, x: 0, y: 0, z: 0 };
  const after = room2.initState(player2, s2.tickRate, second.clock.ms);
  const pick = (s: InitStatePayload) => ({
    structures: s.logistics.structures, vehicles: s.vehicles, robots: s.robots, teamFunds: s.teamFunds, lifetimeEarned: s.lifetimeEarned,
    unlocked: s.unlockedDistricts, economy: { funds: s.economy.funds, bp: s.economy.bp }, security: s.security, cleared: s.cleared, personal: s.personal
  });
  assert.deepEqual(pick(after), pick(before));
  assert.equal(room2.logistics.structures.get(belt)?.by, 'acc:restart-host');
  assert.equal(room2.logistics.structures.get(found)?.by, 'acc:restart-host');
  assert.deepEqual(room2.security.owners.get(vehicle.id), { key: 'acc:restart-host', name: 'Hajni' });
  assert.deepEqual(room2.economy.sold, [1_000, 2_000, 3, 4_000, 5_000]);
  assert.deepEqual(after.security, { ...before.security, hostId: player2.id });
  assert.deepEqual([after.personal.food, after.personal.drink], [321, 654]);
  s2.dispose();
});
