// Phase H backend: the `miskolc:voice_shout` guard and the service broadcast (H.8b).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ValidationError } from '../../../src/core/errors/ValidationError.ts';
import { parseVoiceShout } from '../../../src/modules/sweepers/payloads.ts';
import { SWEEPERS_ERRORS } from '../../../src/modules/sweepers/SweepersError.ts';
import { guest, makeService } from './support.ts';

const ROOM = 'hang-chill';

test('guard: line is an int 0..7 and the channel id is required', () => {
  for (let line = 0; line < 8; line += 1) assert.deepEqual(parseVoiceShout({ channelId: ROOM, line }), { channelId: ROOM, line });
  for (const bad of [{ channelId: ROOM, line: -1 }, { channelId: ROOM, line: 8 }, { channelId: ROOM, line: 1.5 }, { channelId: ROOM, line: '3' },
    { channelId: ROOM }, { line: 3 }, { channelId: 7, line: 3 }, null, 'x']) {
    assert.throws(() => parseVoiceShout(bad), ValidationError, JSON.stringify(bad));
  }
});

test('service: not in a room is refused; in a room it broadcasts { id, line, x, z } with the server pose (0.01 m)', () => {
  const { service, events } = makeService();
  assert.throws(() => service.voiceShout('s1', { channelId: ROOM, line: 2 }), { message: SWEEPERS_ERRORS.notInRoom });
  assert.deepEqual(events.of('voiceShout'), []);
  service.join(ROOM, 's1', guest('Shouter'));
  const player = service.room(ROOM)?.bySocket('s1');
  assert.ok(player);
  player.pose = { ...player.pose, x: 12.3456, z: -7.891 };
  assert.deepEqual(service.voiceShout('s1', { channelId: ROOM, line: 5 }), { ok: true });
  assert.deepEqual(events.of('voiceShout'), [[ROOM, { id: player.id, line: 5, x: 12.35, z: -7.89 }]]);
  assert.throws(() => service.voiceShout('s1', { channelId: 'other', line: 5 }), { message: SWEEPERS_ERRORS.notInRoom });
});
