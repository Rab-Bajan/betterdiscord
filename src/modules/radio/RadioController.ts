import type { Server, Socket } from 'socket.io';
import type { Logger } from '../../core/logging/Logger.ts';
import { SocketController } from '../../core/socket/SocketController.ts';
import type { UserRegistry } from '../presence/UserRegistry.ts';
import { legacyDefaultedFields } from '../shared/legacyDefaultedPayload.ts';

/**
 * What a voice room is listening to. Only the station id travels (never a stream URL): every client
 * looks it up in its own directory, so a member cannot make the others load an address of their choice.
 */
export interface RadioSession {
  stationId: string;
  name: string;
  playing: boolean;
  by: string;
}

const MAX_ID = 100;
const MAX_NAME = 200;
/** Every change makes the whole room reconnect a stream, so one member gets this many per window. */
const MAX_CHANGES = 10;
const WINDOW_MS = 5000;

/** Shared radio per voice channel (`radio:*`). Only channel members may act; state lives in memory. */
export class RadioController extends SocketController {
  readonly #io: Server;
  readonly #users: UserRegistry;
  readonly #sessions = new Map<string, RadioSession>();

  constructor(io: Server, users: UserRegistry, logger: Logger) {
    super(logger);
    this.#io = io;
    this.#users = users;
  }

  register(socket: Socket): void {
    const on = (event: string, handler: (channelId: string, fields: Readonly<Record<string, unknown>>, username: string) => void): void => {
      this.listen(socket, event, (payload) => {
        const fields = legacyDefaultedFields(payload);
        const user = this.#users.get(socket.id);
        const channelId = fields?.['channelId'];
        if (!fields || !user || typeof channelId !== 'string' || !channelId || user.voiceChannel !== channelId) return;
        handler(channelId, fields, user.username);
      });
    };

    const recent: number[] = [];
    /** A refused member is told what the room really plays, so their client goes back to it. */
    const change: typeof on = (event, handler) => on(event, (channelId, fields, username) => {
      const now = Date.now();
      while (recent.length && recent[0]! <= now - WINDOW_MS) recent.shift();
      if (recent.length >= MAX_CHANGES) {
        socket.emit('radio:state', { channelId, session: this.#sessions.get(channelId) ?? null });
        return;
      }
      recent.push(now);
      handler(channelId, fields, username);
    });

    on('radio:get', (channelId) => {
      // The first one back into an empty room must not get last week's station.
      if (this.#members(channelId) <= 1) this.#sessions.delete(channelId);
      socket.emit('radio:state', { channelId, session: this.#sessions.get(channelId) ?? null });
    });

    change('radio:set', (channelId, fields, by) => {
      const { stationId, name } = fields;
      if (typeof stationId !== 'string' || !stationId || stationId.length > MAX_ID || typeof name !== 'string') return;
      this.#sessions.set(channelId, { stationId, name: name.slice(0, MAX_NAME), playing: true, by });
      this.#broadcast(channelId);
    });

    change('radio:playing', (channelId, fields, by) => {
      const session = this.#sessions.get(channelId);
      const { playing } = fields;
      if (!session || typeof playing !== 'boolean') return;
      this.#sessions.set(channelId, { ...session, playing, by });
      this.#broadcast(channelId);
    });

    change('radio:stop', (channelId) => {
      if (this.#sessions.delete(channelId)) this.#broadcast(channelId);
    });
  }

  /** To the whole room, sender included, so everyone ends up with the order the server saw. */
  #broadcast(channelId: string): void {
    this.#io.to(channelId).emit('radio:state', { channelId, session: this.#sessions.get(channelId) ?? null });
  }

  #members(channelId: string): number {
    let count = 0;
    for (const user of this.#users.values()) if (user.voiceChannel === channelId) count++;
    return count;
  }
}
