import { randomUUID } from 'node:crypto';
import type { Server, Socket } from 'socket.io';
import { voiceChannels } from '../../config/channels.ts';
import { ForbiddenError, NotFoundError, ValidationError } from '../../core/errors/index.ts';
import type { Logger } from '../../core/logging/Logger.ts';
import { SocketController } from '../../core/socket/SocketController.ts';
import { PayloadReader } from '../../core/validation/PayloadReader.ts';
import type { PresenceUser, UserRegistry } from '../presence/UserRegistry.ts';
import { InputRateLimiter } from '../sweepers/InputRateLimiter.ts';
import { applyOp, initialState } from './ops.ts';
import { parseCreate, parseLockTarget, parseOp, parseSlideId } from './payloads.ts';
import type { LockTarget } from './payloads.ts';
import type { DeckSummary, SlidesRepository, StoredDeck } from './SlidesRepository.ts';

const MAX_DECKS = 20;
/** Every op stores and may resend the whole state, and copied slides multiply it. */
const MAX_STATE_CHARS = 300_000;
/** Per socket, all events. The burst lets a client resend the edits it made while offline. */
const EVENTS_PER_SECOND = 40;
const EVENT_BURST = 300;
/** `slides:open` answers with the whole state, so it has its own limit on top of the general one. */
const OPENS_PER_SECOND = 2;
const OPEN_BURST = 10;

const TOO_FAST = 'Túl sok művelet, várj egy kicsit.';
const DECK_GONE = 'Ez a dia már nem létezik.';
const CHANNELS: ReadonlySet<string> = new Set(voiceChannels.map((c) => c.id));

/** The one deck a socket has open. */
interface Viewer {
  channelId: string;
  deckId: string;
  slideId: string | null;
  lock: LockTarget | null;
}

interface Request {
  socket: Socket;
  user: PresenceUser;
  channelId: string;
  payload: unknown;
}

/** Shared decks per voice channel (`slides:*`). Only channel members may act; decks live in SQLite, locks and presence in memory. */
export class SlidesController extends SocketController {
  readonly #io: Server;
  readonly #users: UserRegistry;
  readonly #decks: SlidesRepository;
  readonly #viewers = new Map<string, Viewer>();
  readonly #limiter = new InputRateLimiter(EVENTS_PER_SECOND, EVENT_BURST);
  readonly #openLimiter = new InputRateLimiter(OPENS_PER_SECOND, OPEN_BURST);

  constructor(io: Server, users: UserRegistry, decks: SlidesRepository, logger: Logger) {
    super(logger);
    this.#io = io;
    this.#users = users;
    this.#decks = decks;
    // One hook for every way out of a voice room: leave, switching channel, an admin's removal, disconnect.
    io.of('/').adapter.on('leave-room', (room: string, socketId: string) => {
      if (this.#viewers.get(socketId)?.channelId === room) this.#drop(socketId);
    });
  }

  register(socket: Socket): void {
    const on = (event: string, handler: (request: Request) => object): void => {
      this.listen(socket, event, (payload) => {
        if (!this.#limiter.take(socket.id)) throw new ForbiddenError(TOO_FAST);
        const channelId = new PayloadReader(payload).requireString('channelId');
        const user = this.#users.get(socket.id);
        if (!user || user.voiceChannel !== channelId || !CHANNELS.has(channelId)) {
          throw new ForbiddenError('Csak a hangcsatornában lévő tagok használhatják a diákat.');
        }
        return { ok: true, ...handler({ socket, user, channelId, payload }) };
      });
    };
    on('slides:list', ({ channelId }) => ({ decks: this.#decks.list(channelId) }));
    on('slides:create', (request) => this.#create(request));
    on('slides:delete', (request) => this.#delete(request));
    on('slides:open', (request) => this.#open(request));
    on('slides:close', (request) => this.#close(request));
    on('slides:op', (request) => this.#op(request));
    on('slides:lock', (request) => this.#lock(request));
    on('slides:presence', (request) => this.#presence(request));

    this.listen(socket, 'disconnect', () => {
      this.#limiter.forget(socket.id);
      this.#openLimiter.forget(socket.id);
    });
  }

  #create({ user, channelId, payload }: Request): object {
    const { name, fileUrl, slideIds } = parseCreate(payload);
    if (this.#decks.list(channelId).length >= MAX_DECKS) {
      throw new ValidationError(`Egy csatornában legfeljebb ${MAX_DECKS} dia lehet. Törölj egyet, mielőtt újat töltesz fel.`);
    }
    const deck: DeckSummary = { id: randomUUID(), name, fileUrl, createdBy: user.username, createdAt: Date.now() };
    this.#decks.insert(channelId, deck, initialState(slideIds));
    this.#broadcastList(channelId);
    return { deckId: deck.id };
  }

  #delete({ channelId, payload }: Request): object {
    const deckId = readDeckId(payload);
    if (!this.#decks.delete(channelId, deckId)) throw new NotFoundError(DECK_GONE);
    for (const [id, viewer] of this.#viewers) if (viewer.deckId === deckId) this.#viewers.delete(id);
    this.#io.to(channelId).emit('slides:deleted', { channelId, deckId });
    this.#broadcastList(channelId);
    return {};
  }

  #open({ socket, channelId, payload }: Request): object {
    if (!this.#openLimiter.take(socket.id)) throw new ForbiddenError(TOO_FAST);
    const deckId = readDeckId(payload);
    const stored = this.#load(channelId, deckId);
    // Reopening the same deck (after a missed op) keeps the slide and the lock.
    if (this.#viewers.get(socket.id)?.deckId !== deckId) {
      this.#drop(socket.id);
      this.#viewers.set(socket.id, { channelId, deckId, slideId: null, lock: null });
      this.#broadcastPeople(channelId, deckId);
    }
    return { ...stored, locks: this.#locks(deckId), people: this.#people(deckId) };
  }

  #close({ socket, payload }: Request): object {
    if (this.#viewers.get(socket.id)?.deckId === readDeckId(payload)) this.#drop(socket.id);
    return {};
  }

  #op({ socket, user, channelId, payload }: Request): object {
    const deckId = readDeckId(payload);
    const op = parseOp(payload);
    const { state, rev: last } = this.#load(channelId, deckId);
    if (op.type === 'removeSlide' || (op.type === 'patch' && (op.patch.text || op.patch.style || op.patch.deleted !== undefined))) {
      this.#requireFree(socket.id, deckId, op);
    }
    const next = applyOp(state, op);
    if (!next) throw new ValidationError('Ez a módosítás már nem hajtható végre.');
    const json = JSON.stringify(next);
    if (json.length > MAX_STATE_CHARS && json.length > JSON.stringify(state).length) {
      throw new ValidationError('Túl sok a módosítás ebben a diában, többet nem lehet menteni.');
    }
    const rev = last + 1;
    this.#decks.save(deckId, rev, json);
    this.#io.to(channelId).emit('slides:op', { channelId, deckId, rev, op, by: user.username });
    return { rev };
  }

  #lock({ socket, channelId, payload }: Request): object {
    const target = parseLockTarget(payload);
    const viewer = this.#requireViewer(socket.id, readDeckId(payload));
    if (target) this.#requireFree(socket.id, viewer.deckId, target);
    if (target || viewer.lock) {
      viewer.lock = target;
      this.#broadcastLocks(channelId, viewer.deckId);
    }
    return {};
  }

  #presence({ socket, channelId, payload }: Request): object {
    const slideId = parseSlideId(payload);
    const viewer = this.#requireViewer(socket.id, readDeckId(payload));
    if (viewer.slideId !== slideId) {
      viewer.slideId = slideId;
      this.#broadcastPeople(channelId, viewer.deckId);
    }
    return {};
  }

  #load(channelId: string, deckId: string): StoredDeck {
    const stored = this.#decks.load(channelId, deckId);
    if (!stored) throw new NotFoundError(DECK_GONE);
    return stored;
  }

  #requireViewer(socketId: string, deckId: string): Viewer {
    const viewer = this.#viewers.get(socketId);
    if (viewer?.deckId !== deckId) throw new ForbiddenError('Előbb nyisd meg a diát.');
    return viewer;
  }

  /** Throws when someone else is editing the text of this shape, or of any shape of the slide when no shape is given. */
  #requireFree(socketId: string, deckId: string, { slideId, shapeId }: { slideId: string; shapeId?: string }): void {
    const holder = this.#locks(deckId).find((l) => l.slideId === slideId && (shapeId === undefined || l.shapeId === shapeId) && l.id !== socketId);
    if (holder) throw new ForbiddenError(`Ezt a szöveget most ${holder.name} szerkeszti.`);
  }

  /** Viewers of the deck who are still in its voice channel. */
  #present(deckId: string): { id: string; name: string; viewer: Viewer }[] {
    return [...this.#viewers].flatMap(([id, viewer]) => {
      const user = this.#users.get(id);
      return viewer.deckId === deckId && user?.voiceChannel === viewer.channelId ? [{ id, name: user.username, viewer }] : [];
    });
  }

  #locks(deckId: string): (LockTarget & { id: string; name: string })[] {
    return this.#present(deckId).flatMap(({ id, name, viewer }) => (viewer.lock ? [{ ...viewer.lock, id, name }] : []));
  }

  #people(deckId: string): object[] {
    return this.#present(deckId).map(({ id, name, viewer }) => ({ id, name, slideId: viewer.slideId }));
  }

  /** Forgets what the socket had open and tells the room. */
  #drop(socketId: string): void {
    const viewer = this.#viewers.get(socketId);
    if (!viewer) return;
    this.#viewers.delete(socketId);
    if (viewer.lock) this.#broadcastLocks(viewer.channelId, viewer.deckId);
    this.#broadcastPeople(viewer.channelId, viewer.deckId);
  }

  #broadcastList(channelId: string): void {
    this.#io.to(channelId).emit('slides:list', { channelId, decks: this.#decks.list(channelId) });
  }

  #broadcastLocks(channelId: string, deckId: string): void {
    this.#io.to(channelId).emit('slides:locks', { channelId, deckId, locks: this.#locks(deckId) });
  }

  #broadcastPeople(channelId: string, deckId: string): void {
    this.#io.to(channelId).emit('slides:presence', { channelId, deckId, people: this.#people(deckId) });
  }
}

const readDeckId = (payload: unknown): string => new PayloadReader(payload).requireString('deckId');
