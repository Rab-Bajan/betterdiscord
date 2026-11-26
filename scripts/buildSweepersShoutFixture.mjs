// Writes a JSON fixture of real MiskolcSweepers Phase H backend output (`miskolc:voice_shout`) for the
// frontend tests: the ack, refusal samples (guard failures, not in a room, rate limit) and one broadcast.
// Usage: node scripts/buildSweepersShoutFixture.mjs [outFile]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '../src/core/errors/AppError.ts';
import { Logger } from '../src/core/logging/Logger.ts';
import { InputRateLimiter } from '../src/modules/sweepers/InputRateLimiter.ts';
import { SHOUT_LINES, parseChannel, parseVoiceShout } from '../src/modules/sweepers/payloads.ts';
import { SweepersService } from '../src/modules/sweepers/SweepersService.ts';
import { SWEEPERS_ERRORS, SweepersError } from '../src/modules/sweepers/SweepersError.ts';
import { SWEEPERS_EVENTS } from '../src/modules/sweepers/types.ts';

const out = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'sweepers-h-shout-fixture.json'));
const CHANNEL = 'hang-chill';
const SOCKET = 'fixture-socket';
const emitted = [];
const noop = () => undefined;
const events = new Proxy({}, { get: (_t, name) => (name === 'voiceShout' ? (channelId, payload) => { emitted.push({ channelId, payload }); } : noop) });
const store = { loadRoom: () => null, loadPlayerStats: () => null, loadStructures: () => [], saveRoom: () => undefined, savePlayerStats: () => undefined };
const service = new SweepersService({
  store, events, clock: { now: () => 1_750_000_000_000 }, scheduler: () => () => undefined, logger: new Logger({ minLevel: 'error', sink: () => undefined })
});
const wire = (err) => ({ ok: false, error: err.message, code: err.code });
/** Mirrors the controller: room → bucket → guard → service (the bucket here is frozen at burst 2). */
const limiter = new InputRateLimiter(0.5, 2, () => 0);
const shout = (socket, payload) => {
  try {
    service.assertInRoom(socket, parseChannel(payload));
    if (!limiter.take(socket)) throw new SweepersError(SWEEPERS_ERRORS.tooManyRequests, undefined, SweepersError.RATE_LIMITED_CODE);
    return service.voiceShout(socket, parseVoiceShout(payload));
  } catch (err) {
    if (err instanceof AppError) return wire(err);
    throw err;
  }
};

const refusals = { notInRoom: shout(SOCKET, { channelId: CHANNEL, line: 0 }) };
service.join(CHANNEL, SOCKET, { key: 'name:fixture', accountId: null, username: 'Fixture', avatarColor: '#7655F5' });
const player = service.room(CHANNEL).bySocket(SOCKET);
player.pose = { ...player.pose, x: 12.3456, z: -7.891 };
const acks = { ok: shout(SOCKET, { channelId: CHANNEL, line: 5 }) };
const broadcast = emitted.at(-1);
for (const [name, payload] of Object.entries({
  validationLineLow: { channelId: CHANNEL, line: -1 },
  validationLineHigh: { channelId: CHANNEL, line: SHOUT_LINES },
  validationLineFraction: { channelId: CHANNEL, line: 1.5 },
  validationLineMissing: { channelId: CHANNEL },
  validationChannelMissing: { line: 3 }
})) {
  const socket = `bad-${name}`;
  service.join(CHANNEL, socket, { key: `name:${name}`, accountId: null, username: name.slice(0, 20), avatarColor: '#55F576' });
  refusals[name] = shout(socket, payload);
}
shout(SOCKET, { channelId: CHANNEL, line: 0 });
refusals.rateLimited = shout(SOCKET, { channelId: CHANNEL, line: 1 });

const fixture = {
  description: 'Real backend output of MiskolcSweepers Phase H (voice_shout). Regenerate from the backend repo: node scripts/buildSweepersShoutFixture.mjs <out.json>',
  milestone: 'M1',
  event: SWEEPERS_EVENTS.voiceShout,
  encodings: {
    request: '{ channelId, line: int 0..7 } client -> server, acked; rate limit 1 per 2 s, burst 2 (refused silently as SWEEPERS_RATE_LIMITED)',
    broadcast: `${SWEEPERS_EVENTS.voiceShout} { id: shouter short id (init_state player id), line, x, z } to every socket of the world incl. the sender; x, z = the server pose in m, rounded to 0.01. Not persisted; the texts live on the client.`,
    errors: 'order: room (notInRoom) -> bucket (rateLimited, code SWEEPERS_RATE_LIMITED) -> guard (VALIDATION_ERROR)'
  },
  lines: SHOUT_LINES,
  shouter: { id: player.id, x: 12.3456, z: -7.891 },
  acks,
  broadcast: { event: SWEEPERS_EVENTS.voiceShout, ...broadcast },
  /** The wire refusal ack `{ ok: false, error, code }`. */
  refusals
};
service.dispose();
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, `${JSON.stringify(fixture, null, 1)}\n`);
console.log(`wrote ${out} (${fs.statSync(out).size} bytes)`);
