import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHEATS, parseCheat } from '../../../src/modules/sweepers/payloads.ts';
import { DISTRICT_IDS } from '../../../src/modules/sweepers/progression.ts';
import { guest, makeService } from './support.ts';

const ROOM = 'hang-chill';

test('F8 cheats: +100 000 Ft cash, +1 000 000 Ft team funds, every district unlocked and announced', () => {
  const { service, events } = makeService();
  service.join(ROOM, 's1', guest('Alice'));
  const room = service.room(ROOM);
  assert.ok(room);
  assert.deepEqual(service.cheat('s1', ROOM, 'cash'), { cash: 102_000, teamFunds: 0 });
  assert.deepEqual(service.cheat('s1', ROOM, 'funds'), { cash: 102_000, teamFunds: 1_000_000 });
  service.cheat('s1', ROOM, 'unlock');
  assert.deepEqual(room.unlockedDistricts(), [...DISTRICT_IDS]);
  assert.equal(events.of('districtUnlocked').length, DISTRICT_IDS.length - 1);
  service.cheat('s1', ROOM, 'unlock');
  assert.equal(events.of('districtUnlocked').length, DISTRICT_IDS.length - 1, 'a second unlock announces nothing');
});

test('parseCheat accepts only the listed cheats', () => {
  for (const cheat of CHEATS) assert.deepEqual(parseCheat({ channelId: ROOM, cheat }), { channelId: ROOM, cheat });
  assert.throws(() => parseCheat({ channelId: ROOM, cheat: 'god' }));
});
