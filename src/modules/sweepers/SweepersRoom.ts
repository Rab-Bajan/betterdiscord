import { cityLayout } from './city/cityLayout.ts';
import { DayClock } from './dayClock.ts';
import type { ClockSync } from './dayClock.ts';
import { JOIN_BURST_CHUNKS, LOAD_RADIUS_M, TICK_MAX_CHUNKS, TICK_MAX_LOAD_BYTES } from './debris/ChunkInterest.ts';
import { DebrisWorld } from './debris/DebrisWorld.ts';
import type { DebrisDeltas } from './debris/DebrisWorld.ts';
import { CELL_M, CHUNK_M, CHUNKS_N, GRID_ORIGIN } from './debris/grid.ts';
import { effectActive, emptyLoad, isEmptyLoad, loadKg, loadL, ownsTool, personalPayload, serialisePersonal, v1Stats } from './debris/personal.ts';
import type { PersonalData, PersonalStatePayload } from './debris/personal.ts';
import { atWorkbench, buy, isTeamItem, teamPurchase } from './debris/shop.ts';
import type { BuyRequest } from './debris/shop.ts';
import { Economy, scaleAt } from './economy/Economy.ts';
import type { InspectionPayload } from './economy/Economy.ts';
import { lmeEpoch, lmeRow } from './economy/lme.ts';
import { receipt, split } from './economy/payout.ts';
import type { Container } from './economy/payout.ts';
import { CLEARED_C10, DIESEL_CAN_L, DISTRICT_BONUS_FT, GENERATOR_REACH_M, POWER, SCALE_ANCHOR_M, SCALE_STILL_MS } from './economy/tables.ts';
import { DEBRIS_GEN, DRINK_EMPTY_MS, FOOD_EMPTY_MS, KIND, KOFOLA_SPEED, FLAG_STUCK, NEEDS_EMPTY_REGEN, NEEDS_MAX, STAMINA_MAX } from './debris/tables.ts';
import { cadenceOf, drainBuffer, kickCan, moveLoad, spill, tipBuffer, useTool } from './debris/tools.ts';
import type { UseResult } from './debris/tools.ts';
import { groundHeight, surfaceAt, sweepCircle } from './geometry.ts';
import type { ColliderIndex } from './geometry.ts';
import { addLoad, centreDistance, footprintDistance, LogisticsWorld } from './logistics/LogisticsWorld.ts';
import type { LogisticsTelemetry, LogisticsUpdate, StructRow, ThrowResult } from './logistics/LogisticsWorld.ts';
import { encodeLogistics, loadStructures, restoreLogistics, structureRecords } from './logistics/persist.ts';
import { checkPlacement, PLACE_REACH_M } from './logistics/placement.ts';
import type { PlaceSpec } from './logistics/placement.ts';
import { inRect, rotate } from './logistics/shapes.ts';
import {
  bagTier, BIG_BAG, CAP_NAMES, CAPS, CLEAR_JAM_REACH_M, CRANE, FLAG_SMOKE, GREASE_SHIFT, PICKUP_HEIGHT_M, PICKUP_REACH_M, processorOf,
  SERVICE_REACH_M, servicePoint, TELEMETRY_OFF_M, TELEMETRY_ON_M, TIE_CADENCE_MS, WATTS_PER_M
} from './logistics/tables.ts';
import { districtAt, HEX_CELLS, initialCleanliness } from './hexGrid.ts';
import { MAX_SPEED, SPEED_TOLERANCE } from './motion.ts';
import type { MoveWorld } from './motion.ts';
import type { Cheat, LogisticsAction, PlayerAction, RobotCommand, RoomSecurityRequest, SweepHit, VehicleAction, VehicleDrive } from './payloads.ts';
import { canBuild, canCommand, canDelete, canDrive, encodeSecurity, isHost, parseSecurity, SECURITY_MAX_CHARS, SECURITY_TOGGLES, securityPayload, storableKey
} from './security.ts';
import type { RoomSecurity, SecurityPayload } from './security.ts';
import { hashString, Rng } from './random.ts';
import { refusal, SWEEPERS_ERRORS, SweepersError } from './SweepersError.ts';
import { DISTRICT_IDS, unlockedFor } from './progression.ts';
import { parseRoomState, serialiseRoomState } from './roomState.ts';
import { WeatherScheduler } from './weather.ts';
import { encodeRobots, restoreRobots } from './robots/persist.ts';
import { RobotWorld } from './robots/RobotWorld.ts';
import type { RobotAck, RobotUpdate } from './robots/RobotWorld.ts';
import { encodeVehicles, restoreVehicles } from './vehicles/persist.ts';
import { vehicleType } from './vehicles/tables.ts';
import { VehicleWorld } from './vehicles/VehicleWorld.ts';
import type { VehicleAck, VehicleUpdate } from './vehicles/VehicleWorld.ts';
import type { WeatherPayload } from './weather.ts';
import { encodePose } from './quantize.ts';
import { SweepersPlayer } from './SweepersPlayer.ts';
import type { PlayerIdentity } from './SweepersPlayer.ts';
import type { PlayerStatsRecord, RoomRecord, WorldStructureRecord } from './SweepersRepository.ts';
import type {
  ChunkLoad, DebrisChunkUpdate, DistrictClearedPayload, HexSnapshot, InitStatePayload, PersonalStats, PlayerSnapshot, PlayerTickRow, Pose, ScaleWeighedPayload,
  SweepersSessionSummary, TickSyncPayload
} from './types.ts';

/** Room cap (136, Phase I): connected plus grace-window records. */
export const MAX_PLAYERS = 8;

/** Golden angle: spreads consecutive spawn points around the centre hex. */
const SPAWN_ANGLE_STEP = Math.PI * (3 - Math.sqrt(5));

/** Fresh progress of a player who never played in this room. */
export const NEW_PLAYER_STATS: Readonly<PersonalStats> = Object.freeze({ cash: 0, toolTier: 0, backpackTier: 0, totalKg: 0 });

/** Outcome of {@link SweepersRoom.attach}. */
export interface AttachResult {
  player: SweepersPlayer;
  /** True when an existing record (grace window or same account) was reused. */
  restored: boolean;
  /** Another live socket that held this player and was replaced (same account in a second tab). */
  displacedSocketId: string | null;
  /** The socket's previous player in this room, removed because another record took the socket. */
  replaced: SweepersPlayer | null;
}

const clampCleanliness = (value: number): number => Math.min(100, Math.max(0, value));

/** A `sweep_hit` origin may be this far from the authoritative pose, m. */
export const SWEEP_MAX_OFFSET_M = 1.5;
/** A use is accepted this share of its cadence after the previous one of the same kind. */
export const CADENCE_TOLERANCE = 0.8;
/** A kick needs the player this close to the can, m. */
export const KICK_REACH_M = 1.2;
export const ACID_STAMINA = 200;
export const ACID_COOLDOWN_MS = 3_000;
/** Stamina regeneration (tenths / s) by state, from 1 s after the last use. */
export const REGEN_DELAY_MS = 1_000;
export const REGEN_IDLE = 30;
export const REGEN_WALK = 20;
/** Stamina-only personal updates at most this often. */
export const STAMINA_UPDATE_MS = 500;
/** Longest tick step credited to timers (no catch-up after a stall). */
const MAX_TICK_STEP_MS = 1_000;
/** F8 cheat boosts. */
const CHEAT_CASH_FT = 100_000;
const CHEAT_FUNDS_FT = 1_000_000;

/** Sweep ack (`{ ok: true, seq, kg, items, pushed }`). */
export interface SweepAck extends UseResult {
  ok: true;
  seq: number;
}

/** One socket's outgoing debris, personal and telemetry messages of a tick. */
export interface PlayerTickOutput {
  socketId: string;
  debris: DebrisChunkUpdate | null;
  personal: PersonalStatePayload | null;
  /** 1 Hz to subscribed sockets (Phase D). */
  telemetry: LogisticsTelemetry | null;
}

/** `tie_bag` ack. */
export interface TieAck {
  ok: true;
  id: number;
  tier: number;
  kg: number;
}

/** `player_action` result: a dump into a hopper or a vehicle bed reports the kg, otherwise null. */
export type ActionResult = { hopperKg: number } | { bedKg: number } | null;

/** Telemetry is sent this often to subscribers, ms. */
export const TELEMETRY_MS = 1_000;

/** `buy_upgrade` ack fields (Phase E: the team balance too). */
export interface BuyAck {
  cash: number;
  teamFunds: number;
}

/** `logistics_action` acks. */
export type LogisticsAck =
  | { ok: true }
  | ({ ok: true } & ThrowResult)
  | { ok: true; durMs: number }
  | { ok: true; mask: number; done: boolean }
  | { ok: true; on: boolean };

const r3 = (v: number): number => Math.round(v * 1000) / 1000 + 0;
const tooFast = (): SweepersError => new SweepersError(SWEEPERS_ERRORS.tooManyRequests, undefined, SweepersError.TOO_FAST_CODE);
const refuse = refusal;

/** The movement rules of the city with the given open districts and colliders (both read live). */
function cityMoveWorld(unlocked: ReadonlySet<number>, colliders: () => ColliderIndex): MoveWorld {
  const layout = cityLayout();
  return {
    ground: (x, z) => groundHeight(layout.heightfield, x, z),
    isOpen: (x, z) => unlocked.has(districtAt(x, z)),
    sweep: (fromX, fromZ, toX, toZ, radius) => sweepCircle(colliders(), fromX, fromZ, toX, toZ, radius)
  };
}

/** Spawn pose in the centre district for short id `id`. */
export function spawnPose(id: number): Pose {
  const angle = id * SPAWN_ANGLE_STEP;
  const radius = 3 + (id % 4);
  return { x: Math.cos(angle) * radius, y: 0, z: Math.sin(angle) * radius, rotY: 0, state: 'IDLE' };
}

/** The world of one voice channel: players, hexes and the team purse. */
export class SweepersRoom {
  readonly channelId: string;
  readonly startedBy: string | null;
  teamFunds: number;
  /** Server time since when nobody is connected, null while someone is. */
  /** A new room has no players yet, so it counts as empty from its creation. */
  emptySince: number | null;
  lastSavedAt: number;
  /** Server time of the last `miskolc:clock` broadcast. */
  lastClockSyncAt: number;
  /** Team lifetime revenue, Ft. */
  lifetimeEarned: number;
  /** Movement rules for this room's open districts. */
  readonly moveWorld: MoveWorld;
  readonly #unlocked: Set<number>;
  readonly #clock: DayClock;
  readonly #weather: WeatherScheduler;
  /** The room's debris (Phase C); hex cleanliness derives from it. */
  readonly debris: DebrisWorld;
  /** The logistics network (Phase D). */
  readonly logistics: LogisticsWorld;
  /** Power grid, blueprints, inspector (Phase E). */
  readonly economy: Economy;
  /** The vehicles (Phase F). */
  readonly vehicles: VehicleWorld;
  /** Rupture draw (64); tests replace it. */
  logisticsChance: (p: number) => boolean;
  /** Puncture draw (103); tests replace it. */
  vehicleChance: (p: number) => boolean;
  /** The robots (Phase G). */
  readonly robots: RobotWorld;
  /** Robot jam draw (114) and Béla's turns (106); tests replace them. */
  robotChance: (p: number) => boolean;
  robotRandom: () => number;
  /** Rows dropped while loading the network (the service logs them). */
  readonly loadWarnings: string[];
  /** The stored structure rows could not be read: structure saves are skipped so they are never overwritten (and the robots blob is kept as loaded). */
  structuresUnreadable = false;
  /** The stored `robots` blob as loaded: written back unchanged while the structures (their docks) are unreadable. */
  readonly #robotsBlob: unknown;
  readonly #telemetry = new Set<number>();
  #telemetryAt = -Infinity;
  #logisticsBlob: Record<string, unknown> | null = null;
  readonly #rng: Rng;
  #lastDebrisTickAt: number;
  /** Chunk payloads built while sizing a tick's loads, reused when they are sent. */
  readonly #chunkCache = new Map<number, ChunkLoad>();
  readonly #players = new Map<number, SweepersPlayer>();
  readonly #byKey = new Map<string, SweepersPlayer>();
  readonly #bySocket = new Map<string, SweepersPlayer>();
  #gone: number[] = [];
  #nextId = 1;
  /** Districts opened inside the room (weighing, coins, licence) not yet announced by the service. */
  #opened: number[] = [];
  #weighings: ScaleWeighedPayload[] = [];
  #inspection: InspectionPayload | null = null;
  /** Host and guest permissions (Phase I). */
  readonly security: RoomSecurity;
  /** JSON of the last announced payload / the last persisted encoding (change detection). */
  #securitySent: string;
  #securitySaved: string;
  #cleared: DistrictClearedPayload[] = [];

  constructor(channelId: string, startedBy: string | null, saved: RoomRecord | null, now: number, structures: readonly WorldStructureRecord[] = []) {
    this.channelId = channelId;
    this.startedBy = startedBy;
    this.teamFunds = saved?.teamFunds ?? 0;
    this.lastSavedAt = now;
    this.lastClockSyncAt = now;
    this.emptySince = now;
    const world = parseRoomState(saved?.state ?? {}, channelId);
    this.lifetimeEarned = world.lifetimeEarned;
    this.#unlocked = new Set(world.unlockedDistricts);
    this.#clock = new DayClock(world.clock, now);
    this.#weather = new WeatherScheduler(world.weather);
    this.moveWorld = cityMoveWorld(this.#unlocked, () => this.logistics.colliders);
    const c0 = HEX_CELLS.map((cell) => {
      const stored = saved?.cleanliness[String(cell.id)];
      return stored === undefined ? initialCleanliness(cell) : clampCleanliness(stored);
    });
    const seed = (hashString(`${channelId}:debris:live`) ^ (now >>> 0)) >>> 0;
    // A v2 row, or a v3 row with any invalid part, regenerates from the stored cleanliness (C.6).
    this.debris = DebrisWorld.restore(world.debris, seed) ?? DebrisWorld.generate(channelId, c0, seed);
    this.#rng = new Rng(seed ^ 0x5bd1e995);
    this.#lastDebrisTickAt = now;
    const logisticsRng = new Rng(hashString(`${channelId}:logistics:${now}`));
    this.logisticsChance = (p) => logisticsRng.chance(p);
    const layout = cityLayout();
    this.economy = Economy.restore(world.economy);
    this.logistics = new LogisticsWorld({ debris: this.debris, layout, unlocked: this.#unlocked, chance: (p) => this.logisticsChance(p) });
    const placement = {
      layout, ground: (x: number, z: number) => groundHeight(layout.heightfield, x, z), unlocked: this.#unlocked, layoutColliders: this.debris.grid.colliders,
      blueprints: this.economy.bp
    };
    const vehicleRng = new Rng(hashString(`${channelId}:vehicles:${now}`));
    this.vehicleChance = (p) => vehicleRng.chance(p);
    this.vehicles = new VehicleWorld({
      debris: this.debris, logistics: this.logistics, layout, moveWorld: this.moveWorld, unlocked: this.#unlocked, purse: this,
      drizzle: () => this.#weather.kind === 'drizzle', chance: (p) => this.vehicleChance(p), credit: (d, kg) => this.economy.credit(d, kg),
      player: (id) => this.#players.get(id)
    });
    const robotRng = new Rng(hashString(`${channelId}:robots:${now}`));
    this.robotChance = (p) => robotRng.chance(p);
    this.robotRandom = () => robotRng.next();
    this.robots = new RobotWorld({
      debris: this.debris, logistics: this.logistics, moveWorld: this.moveWorld, unlocked: this.#unlocked, purse: this,
      drizzle: () => this.#weather.kind === 'drizzle', chance: (p) => this.robotChance(p), random: () => this.robotRandom(),
      credit: (d, kg) => this.economy.credit(d, kg, true), pf: () => this.economy.grid.pf, player: (id) => this.#players.get(id),
      players: () => this.#players.values()
    });
    this.economy.day = this.#clock.read(now).day;
    this.#robotsBlob = world.robots;
    this.loadWarnings = [
      ...loadStructures(this.logistics, placement, structures, channelId),
      ...restoreLogistics(this.logistics, world.logistics),
      ...restoreVehicles(this.vehicles, world.vehicles, now),
      ...restoreRobots(this.robots, world.robots, this.logistics.structures, now)
    ];
    this.debris.respawnFactor = (hex) => this.logistics.fenceFactor(hex);
    const parsed = parseSecurity(world.security, new Set(this.vehicles.vehicles.keys()));
    this.security = parsed.security;
    this.loadWarnings.push(...parsed.warnings);
    this.#securitySent = JSON.stringify(securityPayload(this.security, 0));
    this.#securitySaved = JSON.stringify(encodeSecurity(this.security));
  }

  get connectedCount(): number {
    return this.#bySocket.size;
  }

  get playerCount(): number {
    return this.#players.size;
  }

  players(): IterableIterator<SweepersPlayer> {
    return this.#players.values();
  }

  bySocket(socketId: string): SweepersPlayer | undefined {
    return this.#bySocket.get(socketId);
  }

  /**
   * Binds `socketId` to the player of `identity`: the existing record when there is one (reconnect
   * within the grace window, the same socket joining again, or the same account from another socket),
   * otherwise a new player with the next short id. A guest name already held by another live socket
   * gets a separate record (two guests may share a name; both keep the name's stored stats).
   */
  attach(identity: PlayerIdentity, socketId: string, now: number, loadStats: (key: string) => PersonalData): AttachResult {
    const { key, existing } = this.#recordFor(identity, socketId);
    // The socket can play only one player: a different previous one (identity change, or a guest
    // name taking over a disconnected record) is removed, never left behind as a ghost.
    // Loaded before any mutation: a throwing load (failed DB read) must leave the room unchanged.
    const own = this.#bySocket.get(socketId);
    if (!this.admits(identity, socketId)) throw refuse('roomFull');
    const stats = existing ? null : loadStats(identity.key);
    const replaced = own !== undefined && own !== existing ? own : null;
    if (replaced) this.remove(replaced, now);
    this.emptySince = null;
    if (existing) {
      const displaced = existing.socketId !== null && existing.socketId !== socketId ? existing.socketId : null;
      if (existing.socketId !== null) this.#bySocket.delete(existing.socketId);
      existing.reattach(identity, socketId, now);
      this.vehicles.reattached(existing);
      this.#bySocket.set(socketId, existing);
      this.#claimHost(existing);
      return { player: existing, restored: true, displacedSocketId: displaced, replaced };
    }
    if (stats === null) throw new Error('unreachable: stats are loaded for every new player');
    const id = this.#nextId++;
    const player = new SweepersPlayer(id, key, identity, socketId, spawnPose(id), stats, now);
    this.#players.set(id, player);
    this.#byKey.set(player.key, player);
    this.#bySocket.set(socketId, player);
    this.#claimHost(player);
    return { player, restored: false, displacedSocketId: null, replaced };
  }

  /** The record key of `identity` on `socketId` and its existing record (a guest name held by another live socket gets its own key). */
  #recordFor(identity: PlayerIdentity, socketId: string): { key: string; existing: SweepersPlayer | undefined } {
    const existing = this.#byKey.get(identity.key);
    if (existing?.connected && existing.socketId !== socketId && identity.accountId === null) {
      const key = `${identity.key}#${socketId}`;
      return { key, existing: this.#byKey.get(key) };
    }
    return { key: identity.key, existing };
  }

  /**
   * Cap (136): a graced or same-account record always gets its slot back; the socket's own previous player frees one;
   * the host is always admitted (graced records must never lock the host out). Pure.
   */
  admits(identity: PlayerIdentity, socketId: string): boolean {
    if (this.#recordFor(identity, socketId).existing) return true;
    if (identity.accountId !== null && identity.key === this.security.hostKey) return true;
    return this.#players.size - (this.#bySocket.has(socketId) ? 1 : 0) < MAX_PLAYERS;
  }

  /**
   * The first authenticated player of a host-less room becomes its host (148); the host's and the vehicle owners'
   * names follow their account (a rename shows on the next join; the change goes out in `security_update`).
   */
  #claimHost(player: SweepersPlayer): void {
    const key = storableKey(player);
    if (key === null) return;
    const name = player.username.slice(0, SECURITY_MAX_CHARS);
    if (this.security.hostKey === null) this.security.hostKey = key;
    if (isHost(this.security, player)) this.security.hostName = name;
    for (const owner of this.security.owners.values()) if (owner.key === key) owner.name = name;
  }

  /** Short id of the connected host, 0 when offline or none. */
  #hostId(): number {
    const host = this.security.hostKey === null ? undefined : this.#byKey.get(this.security.hostKey);
    return host?.connected === true ? host.id : 0;
  }

  securityPayload(): SecurityPayload {
    return securityPayload(this.security, this.#hostId());
  }

  /** The payload when it changed since the last call (`security_update`), and whether the persisted part changed (save at once). */
  takeSecurity(): { payload: SecurityPayload | null; persist: boolean } {
    const payload = this.securityPayload();
    const sent = JSON.stringify(payload);
    const saved = JSON.stringify(encodeSecurity(this.security));
    const changed = sent !== this.#securitySent;
    const persist = saved !== this.#securitySaved;
    this.#securitySent = sent;
    this.#securitySaved = saved;
    return { payload: changed ? payload : null, persist };
  }

  /** Applies `miskolc:room_security` (I.4 order after the guard: host, then the transfer target); returns the new payload. */
  setSecurity(player: SweepersPlayer, request: RoomSecurityRequest): SecurityPayload {
    const sec = this.security;
    if (!isHost(sec, player)) throw refuse('notHost');
    if (request.transfer !== undefined) {
      const target = this.#players.get(request.transfer);
      if (!target?.connected) throw refuse('unknownPlayer');
      if (storableKey(target) === null) throw refuse('hostNeedsAccount');
    }
    for (const toggle of SECURITY_TOGGLES) {
      const value = request[toggle];
      if (value !== undefined) sec[toggle] = value;
    }
    const target = request.transfer === undefined ? undefined : this.#players.get(request.transfer);
    if (target) {
      sec.hostKey = storableKey(target);
      sec.hostName = target.username.slice(0, SECURITY_MAX_CHARS);
    }
    return this.securityPayload();
  }

  /** Marks the socket's player disconnected (kept for the grace window). */
  detach(socketId: string, now: number): SweepersPlayer | undefined {
    const player = this.#bySocket.get(socketId);
    if (!player) return undefined;
    this.#bySocket.delete(socketId);
    this.#telemetry.delete(player.id);
    this.vehicles.detached(player);
    player.detach(now);
    if (this.#bySocket.size === 0) this.emptySince = now;
    return player;
  }

  /** Removes a player for good (a carried bag drops at the last pose); its id is reported in the next tick's `gone`. */
  remove(player: SweepersPlayer, now: number): void {
    if (this.#players.get(player.id) !== player) return;
    const carried = this.logistics.bags.get(player.carry);
    if (carried?.st === 1) this.logistics.dropCarried(carried, player.pose);
    player.carry = 0;
    this.vehicles.unseat(player);
    this.#telemetry.delete(player.id);
    this.#players.delete(player.id);
    this.#byKey.delete(player.key);
    if (player.socketId !== null) this.#bySocket.delete(player.socketId);
    this.#gone.push(player.id);
    if (this.#bySocket.size === 0) this.emptySince ??= now;
  }

  /** Removes and returns the disconnected players whose grace window (ms) has passed. */
  expire(now: number, graceMs: number): SweepersPlayer[] {
    const expired = [...this.#players.values()].filter((p) => p.disconnectedAt !== null && now - p.disconnectedAt >= graceMs);
    for (const player of expired) this.remove(player, now);
    return expired;
  }

  /** The changes since the previous call, or null when nothing changed. Resets the change tracking. */
  takeTick(now: number): TickSyncPayload | null {
    const p: PlayerTickRow[] = [];
    const acks: Record<string, number> = {};
    for (const player of this.#players.values()) {
      if (player.dirty) p.push(encodePose(player.id, player.pose, player.corrected, player.personal.toolTier, player.carry));
      if (player.lastSeq > player.ackedSeq) acks[String(player.id)] = player.lastSeq;
      player.dirty = false;
      player.corrected = false;
      player.ackedSeq = player.lastSeq;
    }
    const gone = this.#gone;
    this.#gone = [];
    if (p.length === 0 && gone.length === 0 && Object.keys(acks).length === 0) return null;
    return { t: now, acks, p, gone };
  }

  /** Open district ids, ascending. */
  unlockedDistricts(): number[] {
    return DISTRICT_IDS.filter((d) => this.#unlocked.has(d));
  }

  /**
   * Adds team revenue (Ft) to the lifetime total and opens every district whose threshold it now
   * reaches. Returns the newly opened district ids, ascending.
   */
  addRevenue(amount: number): number[] {
    if (!Number.isFinite(amount) || amount <= 0) throw new RangeError(`Revenue must be a positive finite amount, got ${amount}`);
    this.lifetimeEarned += amount;
    const opened = unlockedFor(this.lifetimeEarned).filter((d) => !this.#unlocked.has(d));
    for (const d of opened) this.#unlocked.add(d);
    return opened;
  }

  clockSync(now: number): ClockSync {
    return this.#clock.sync(now);
  }

  /** Advances the weather to `now`; true when it changed. */
  advanceWeather(now: number): boolean {
    return this.#weather.advance(this.#clock.elapsed(now));
  }

  weather(now: number): WeatherPayload {
    return this.#weather.payload(this.#clock.elapsed(now), now);
  }

  hexSnapshots(): HexSnapshot[] {
    return HEX_CELLS.map((cell) => ({
      id: cell.id, q: cell.q, r: cell.r, district: cell.district, cleanliness: this.debris.c10(cell.id) / 10
    }));
  }

  playerSnapshots(): PlayerSnapshot[] {
    return [...this.#players.values()].map((p) => p.snapshot());
  }

  initState(self: SweepersPlayer, tickRate: number, now: number): InitStatePayload {
    // init_state carries the full personal state: nothing is pending for the next tick.
    self.personalDirty = false;
    self.staminaSent = Math.round(self.personal.stamina);
    self.staminaSentAt = now;
    return {
      roomId: this.channelId,
      selfId: self.id,
      tickRate,
      serverTime: now,
      players: this.playerSnapshots(),
      hexes: this.hexSnapshots(),
      teamFunds: this.teamFunds,
      personal: personalPayload(self.personal, now),
      layout: cityLayout(),
      unlockedDistricts: this.unlockedDistricts(),
      lifetimeEarned: this.lifetimeEarned,
      clock: this.#clock.state(now),
      weather: this.weather(now),
      debris: { gen: DEBRIS_GEN, origin: GRID_ORIGIN, chunkM: CHUNK_M, cellM: CELL_M, n: CHUNKS_N, loadM: LOAD_RADIUS_M },
      logistics: this.logistics.initPayload(),
      economy: this.economy.initPayload(this.teamFunds, now, this.connectedCount),
      vehicles: this.vehicles.rows(now),
      robots: this.robots.initPayload(),
      security: this.securityPayload(),
      cleared: this.economy.cleared
    };
  }

  /** Session summary, or null when nobody is connected. */
  summary(): SweepersSessionSummary | null {
    if (this.connectedCount === 0) return null;
    return { active: true, startedBy: this.startedBy, playerCount: this.connectedCount };
  }

  record(now: number): RoomRecord {
    const cleanliness: Record<string, number> = {};
    for (const cell of HEX_CELLS) cleanliness[String(cell.id)] = this.debris.c10(cell.id) / 10;
    const state = serialiseRoomState({
      lifetimeEarned: this.lifetimeEarned,
      unlockedDistricts: this.unlockedDistricts(),
      clock: this.#clock.read(now),
      weather: this.#weather.record(),
      debris: this.debris.record(),
      logistics: this.#logisticsRecord(),
      economy: this.economy.record(),
      vehicles: encodeVehicles(this.vehicles),
      // Without the docks every robot row was dropped on load: never overwrite the stored fleet with that.
      robots: this.structuresUnreadable ? this.#robotsBlob : encodeRobots(this.robots),
      security: encodeSecurity(this.security)
    });
    return { roomId: this.channelId, state, cleanliness, teamFunds: this.teamFunds, lastSaved: now };
  }

  statsRecord(player: SweepersPlayer, now: number): PlayerStatsRecord {
    return { userId: player.userId, roomId: this.channelId, stats: v1Stats(player.personal), extra: serialisePersonal(player.personal, now) };
  }

  // ---- Phase C: tools, actions, shop, debris ticks ----

  /** Applies `miskolc:sweep_hit` (C.4 checks 3–7; the room and rate checks are the caller's). */
  sweepHit(player: SweepersPlayer, hit: SweepHit, now: number): SweepAck {
    if (player.vehicle !== 0 && player.seat === 0) throw refuse('driving');
    if (player.carry !== 0 || player.personal.jerry !== 0) throw refuse('handsFull');
    const data = player.personal;
    if (hit.tool !== data.toolTier) throw refuse('notEquipped');
    if (hit.seq <= player.sweepSeq) throw tooFast();
    const slot = hit.alt ? 1 : 0;
    if (now - player.lastUseAt[slot] < CADENCE_TOLERANCE * cadenceOf(hit.tool, hit.alt) * 1000) throw tooFast();
    player.sweepSeq = hit.seq;
    if (Math.hypot(hit.x - player.pose.x, hit.z - player.pose.z) > SWEEP_MAX_OFFSET_M) throw refuse('tooFar');
    if (!this.#unlocked.has(districtAt(hit.x, hit.z))) throw refuse('lockedDistrict');
    const before = this.#signature(data, now);
    const result = useTool({
      world: this.debris, data, now, unlocked: this.#unlocked, drizzle: this.#weather.kind === 'drizzle', chance: (p) => this.#rng.chance(p)
    }, hit.tool, hit.alt, hit.x, hit.z, hit.rotY);
    player.lastUseAt[slot] = now;
    this.economy.credit(districtAt(player.pose.x, player.pose.z), result.kg);
    if (this.#signature(data, now) !== before) player.personalDirty = true;
    return { ok: true, seq: hit.seq, kg: r3(result.kg), items: result.items, pushed: result.pushed };
  }

  /** Applies `miskolc:player_action` (select, kick, dump); a dump into a hopper returns the kg moved, into a vehicle bed its kg, else null. */
  action(player: SweepersPlayer, action: PlayerAction, now: number): ActionResult {
    const data = player.personal;
    if (action.kind === 'select') {
      if (!ownsTool(data, action.tool)) throw refuse('notOwned');
      if (action.tool === data.toolTier) return null;
      this.#tipOrSpill(player);
      data.toolTier = action.tool;
      player.dirty = true;
      player.personalDirty = true;
      return null;
    }
    if (action.kind === 'dump') {
      if (isEmptyLoad(data.buf) && isEmptyLoad(data.pack)) throw refuse('emptyPack');
      const hopper = this.logistics.hopperAt(player.pose.x, player.pose.z);
      if (hopper !== null) {
        const moved = this.logistics.fillHopper(hopper, data.buf) + this.logistics.fillHopper(hopper, data.pack);
        if (moved <= 1e-6) throw refuse('hopperFull');
        player.personalDirty = true;
        return { hopperKg: r3(moved) };
      }
      const bed = this.vehicles.bedAt(player.pose.x, player.pose.z);
      if (bed) {
        const kg = this.vehicles.dumpInto(bed, data);
        player.personalDirty = true;
        return { bedKg: kg };
      }
      spill(this.debris, data.buf, player.pose.x, player.pose.z, player.pose.rotY);
      spill(this.debris, data.pack, player.pose.x, player.pose.z, player.pose.rotY);
      player.personalDirty = true;
      return null;
    }
    const item = this.debris.items.get(action.id);
    if (!item || item.kind !== KIND.can || (item.flags & FLAG_STUCK) !== 0) throw refuse('unknownItem');
    if (Math.hypot(item.x - player.pose.x, item.z - player.pose.z) > KICK_REACH_M) throw refuse('tooFar');
    if (!this.#unlocked.has(districtAt(item.x, item.z))) throw refuse('lockedDistrict');
    const maxV = MAX_SPEED * SPEED_TOLERANCE * (effectActive(data, 'kofola', now) ? KOFOLA_SPEED : 1);
    if (Math.hypot(action.vx, action.vz) > maxV) throw tooFast();
    this.debris.kick(kickCan(this.debris, item, action.vx, action.vz, this.#unlocked));
    return null;
  }

  /** Applies `miskolc:buy_upgrade` (personal items from cash, Phase E team items from the team funds); returns the balances. */
  buyUpgrade(player: SweepersPlayer, request: BuyRequest, now: number): BuyAck {
    const layout = cityLayout();
    if (request.item === 'vehicle' || request.item === 'jerrycan') {
      if (!atWorkbench(layout, player.pose.x, player.pose.z)) throw refuse('notAtWorkbench');
      if (request.item === 'vehicle') {
        const v = this.vehicles.buy(request.tier ?? 0, now);
        // Only an account holds an ignition key: a guest name can be claimed by anyone (bought by a guest = owner-less).
        const key = storableKey(player);
        if (key !== null) this.security.owners.set(v.id, { key, name: player.username.slice(0, SECURITY_MAX_CHARS) });
      } else this.vehicles.buyJerryCan(player, request.tier ?? 0);
    } else if (request.item === 'robot' || request.item === 'robotUpg') {
      if (!atWorkbench(layout, player.pose.x, player.pose.z)) throw refuse('notAtWorkbench');
      if (request.item === 'robot') this.robots.buy(request.tier ?? 0, now);
      else this.robots.buyUpgrade(request.tier ?? 0);
    } else if (isTeamItem(request.item)) {
      const grid = this.economy.grid;
      const purchase = teamPurchase(request, layout, player.pose.x, player.pose.z, {
        funds: this.teamFunds, bp: this.economy.bp, dieselL: grid.dieselL, unlocked: this.#unlocked
      });
      this.teamFunds -= purchase.price;
      if (purchase.item === 'blueprint') this.economy.bp |= 1 << purchase.bit;
      else if (purchase.item === 'diesel') grid.dieselL = Math.min(POWER.tankL, grid.dieselL + DIESEL_CAN_L);
      else {
        // A licence opens the district at once without touching the lifetime revenue.
        this.#unlocked.add(purchase.district);
        this.#opened.push(purchase.district);
      }
    } else {
      buy(player.personal, request, layout, player.pose.x, player.pose.z, now);
      player.personalDirty = true;
    }
    return { cash: player.personal.cash, teamFunds: this.teamFunds };
  }

  /** Applies an F8 cheat; updates follow with the next tick like a purchase. */
  cheat(player: SweepersPlayer, cheat: Cheat): BuyAck {
    if (cheat === 'cash') {
      player.personal.cash += CHEAT_CASH_FT;
      player.personalDirty = true;
    } else if (cheat === 'funds') this.teamFunds += CHEAT_FUNDS_FT;
    else {
      for (const d of DISTRICT_IDS) {
        if (this.#unlocked.has(d)) continue;
        this.#unlocked.add(d);
        this.#opened.push(d);
      }
    }
    return { cash: player.personal.cash, teamFunds: this.teamFunds };
  }

  /** Speed factor of the movement budget (Kofola). */
  speedFactor(player: SweepersPlayer, now: number): number {
    return effectActive(player.personal, 'kofola', now) ? KOFOLA_SPEED : 1;
  }

  /** After an accepted input: acid costs 20 stamina, at most once per 3 s (C.3 hazards). */
  afterInput(player: SweepersPlayer, now: number): void {
    this.#anchorScale(player, now);
    if (now - player.lastAcidAt < ACID_COOLDOWN_MS) return;
    if (surfaceAt(cityLayout().surfaces, player.pose.x, player.pose.z) !== 'acid') return;
    player.lastAcidAt = now;
    player.personal.stamina = Math.max(0, player.personal.stamina - ACID_STAMINA);
    player.personalDirty = true;
  }

  /** The first burst for a joining socket: the 32 nearest chunks of its interest. */
  joinBurst(player: SweepersPlayer, now: number): DebrisChunkUpdate {
    player.interest.update(player.pose.x, player.pose.z);
    const load = this.#loads(player.interest.take(JOIN_BURST_CHUNKS, Infinity, () => 0));
    return { t: now, load };
  }

  /**
   * One debris tick: respawn step, buffer drains, stamina regeneration, then per connected socket the
   * interest loads / drops (≤ 16 chunks, ≤ 8 kB) with the room-wide deltas (≤ 8 kB), and the personal
   * updates (every change once per tick, stamina-only every 500 ms).
   */
  tickDebris(now: number): PlayerTickOutput[] {
    const dt = Math.min(MAX_TICK_STEP_MS, Math.max(0, now - this.#lastDebrisTickAt));
    this.#lastDebrisTickAt = now;
    this.economy.day = this.#clock.read(now).day;
    this.logistics.rebuildColliders();
    this.economy.grid.tick(dt, this.#clock.read(now).timeMs, () => this.#demandW());
    this.logistics.tick(dt, now, this.economy.grid.pf);
    this.vehicles.tick(dt, now);
    this.robots.tick(dt, now);
    const coins = this.logistics.takeCoins();
    for (const [, ft] of coins) {
      this.teamFunds += ft;
      this.#revenue(ft);
    }
    this.economy.addCoins(coins);
    this.debris.tickRespawn(dt);
    const telemetry = this.#telemetryDue(now) ? { ...this.logistics.telemetry(), kW: Math.round(this.#demandW()) / 1000 } : null;
    for (const player of this.#players.values()) this.#tickPlayer(player, now, dt);
    this.#weighScales(now);
    const visit = this.economy.tickInspector(dt, this.connectedCount, this.#unlocked);
    if (visit) {
      this.teamFunds -= visit.fine;
      this.#inspection = { ...visit, funds: this.teamFunds };
    }
    const deltas = this.debris.takeDeltas();
    this.#celebrate();
    const out: PlayerTickOutput[] = [];
    for (const player of this.#players.values()) {
      if (player.socketId === null) continue;
      for (const chunkId of deltas.reload) player.interest.reload(chunkId);
      out.push({
        socketId: player.socketId, debris: this.#debrisFor(player, deltas, now), personal: this.#personalFor(player, now),
        telemetry: telemetry && this.#telemetry.has(player.id) ? telemetry : null
      });
    }
    return out;
  }

  // ---- Phase D: bags, building, logistics ----

  /** Applies `miskolc:tie_bag` (D.4 checks 3–9; the room and rate checks are the caller's). */
  tieBag(player: SweepersPlayer, tier: number, now: number): TieAck {
    if (player.carry !== 0) throw refuse('handsFull');
    if (now - player.lastTieAt < CADENCE_TOLERANCE * TIE_CADENCE_MS) throw tooFast();
    const pose = player.pose;
    if (!this.#unlocked.has(districtAt(pose.x, pose.z))) throw refuse('lockedDistrict');
    const data = player.personal;
    if (isEmptyLoad(data.buf) && isEmptyLoad(data.pack)) throw refuse('emptyPack');
    const fill = tier === BIG_BAG ? this.logistics.bigBagNear(pose.x, pose.z) : null;
    if (!fill && (data.bags[tier] ?? 0) < 1) throw refuse('noBags');
    if (!fill && this.logistics.bagCount >= CAPS.bags) throw refuse('tooManyBags');
    const spec = bagTier(tier);
    // Dry run on copies: refused requests change nothing.
    const copy = { ...data, buf: { ...data.buf, jackpots: [...data.buf.jackpots] }, pack: { ...data.pack, jackpots: [...data.pack.jackpots] } };
    tipBuffer(copy);
    const probe = fill ? { ...fill.load, jackpots: [...fill.load.jackpots] } : emptyLoad();
    if (moveLoad(copy.pack, probe, spec.kg - loadKg(probe), spec.l - loadL(probe)) <= 1e-6) throw refuse('bagTooSmall');
    tipBuffer(data);
    const load = fill ? fill.load : emptyLoad();
    const kg = moveLoad(data.pack, load, spec.kg - loadKg(load), spec.l - loadL(load));
    let id: number;
    if (fill) {
      this.logistics.touchBag(fill);
      id = fill.id;
    } else {
      const dir = { x: -Math.sin(pose.rotY), z: -Math.cos(pose.rotY) };
      const at = this.debris.openToward(pose.x + dir.x * 0.6, pose.z + dir.z * 0.6, pose.x, pose.z, this.#unlocked) ?? { x: pose.x, z: pose.z };
      const bag = this.logistics.newBag(tier, load, at.x, at.z, pose.rotY, dir.x, dir.z);
      if (!bag) throw refuse('tooManyBags');
      data.bags[tier] = (data.bags[tier] ?? 0) - 1;
      id = bag.id;
    }
    player.lastTieAt = now;
    player.personalDirty = true;
    return { ok: true, id, tier, kg: Math.round(kg * 100) / 100 + 0 };
  }

  /** Applies `miskolc:place_structure` (D.3 rules 2–7); returns the new row for `structure_spawned`. */
  placeStructure(player: SweepersPlayer, spec: PlaceSpec): StructRow {
    if (!canBuild(this.security, player)) throw refuse('noBuildAccess');
    const layout = cityLayout();
    const base = checkPlacement({
      layout,
      ground: (x, z) => groundHeight(layout.heightfield, x, z),
      unlocked: this.#unlocked,
      layoutColliders: this.debris.grid.colliders,
      structures: [...this.logistics.structures.values()],
      blueprints: this.economy.bp,
      groundBags: [...this.logistics.bags.values()].filter((b) => b.st === 0).map((b) => ({ x: b.x, z: b.z, r: bagTier(b.tier).r })),
      vehicles: this.vehicles.bodyCircles(),
      players: [...this.#players.values()].map((p) => p.pose)
    }, spec, player.pose);
    const st = this.logistics.add(spec, base);
    if (!st) throw new SweepersError(SWEEPERS_ERRORS.buildLimit.replace('{what}', CAP_NAMES.structures), { reason: 'buildLimit' });
    st.by = storableKey(player);
    return this.logistics.structRow(st);
  }

  /** Applies `miskolc:delete_structure` (D.3 rule 8); the removal goes out in the next `logistics_update`. */
  deleteStructure(player: SweepersPlayer, id: number): void {
    if (!canBuild(this.security, player)) throw refuse('noBuildAccess');
    const st = this.logistics.structures.get(id);
    if (!st) throw refuse('unknownStructure');
    if (!canDelete(this.security, player, st)) throw refuse('beltProtected');
    if (centreDistance(st, player.pose.x, player.pose.z) > PLACE_REACH_M) throw refuse('tooFar');
    if (this.logistics.supportsStructures(st)) throw refuse('supportsStructures');
    if (this.robots.dockInUse(id)) throw refuse('dockInUse');
    this.logistics.remove(id);
  }

  /** Applies `miskolc:logistics_action`; returns the ack. */
  logisticsAction(player: SweepersPlayer, action: LogisticsAction, now: number): LogisticsAck {
    const pose = player.pose;
    const world = this.logistics;
    switch (action.kind) {
      case 'pickup': {
        if (player.carry !== 0 || player.personal.jerry !== 0) throw refuse('handsFull');
        const bag = world.bags.get(action.id);
        if (bag && !bagTier(bag.tier).carry) throw refuse('bigBagCrane');
        const at = bag && ((bag.st === 0 && world.onTop(bag)) || bag.st === 3) ? world.bagPosition(bag) : null;
        if (!bag || !at || Math.hypot(at.x - pose.x, at.z - pose.z) > PICKUP_REACH_M
          || Math.abs(at.y - groundHeight(cityLayout().heightfield, pose.x, pose.z)) > PICKUP_HEIGHT_M) throw refuse('noBagNear');
        world.pickUp(bag, player.id);
        player.carry = bag.id;
        player.dirty = true;
        return { ok: true };
      }
      case 'throw': {
        const bag = world.bags.get(player.carry);
        if (player.carry === 0 || bag?.st !== 1) throw refuse('notCarrying');
        const result = world.throwBag(bag, pose, action.power, action.pitch, action.rotY);
        player.carry = 0;
        player.dirty = true;
        return { ok: true, ...result };
      }
      case 'clearJam': {
        const st = world.structures.get(action.id);
        if (!st || !world.isJammed(st.id)) throw refuse('notJammed');
        if (player.personal.toolTier > 3) throw refuse('needBroom');
        if (footprintDistance(st, pose.x, pose.z) > CLEAR_JAM_REACH_M) throw refuse('tooFar');
        world.clearJam(st.id);
        return { ok: true };
      }
      case 'crane': {
        if (Math.hypot(pose.x - CRANE.console.x, pose.z - CRANE.console.z) > CRANE.consoleReachM) throw refuse('notAtCrane');
        if (world.craneJob) throw refuse('craneBusy');
        const bag = world.bags.get(action.bag);
        if (!bag || bag.st !== 0 || !world.onTop(bag) || !inRect(CRANE.area, bag.x, bag.z)) throw refuse('notInCraneArea');
        const target = CRANE.targets[action.to] ?? { x: 0, z: 0 };
        for (const other of world.bags.values()) {
          if (other.st === 0 && Math.hypot(other.x - target.x, other.z - target.z) <= CRANE.targetClearM) throw refuse('craneTargetBusy');
        }
        return { ok: true, durMs: world.startCrane(bag, action.to, now) };
      }
      case 'telemetry': {
        if (!action.on) {
          this.#telemetry.delete(player.id);
          return { ok: true };
        }
        const office = cityLayout().landmarks.office;
        if (Math.hypot(pose.x - office.x, pose.z - office.z) > TELEMETRY_ON_M) throw refuse('notAtTerminal');
        this.#telemetry.add(player.id);
        this.#telemetryAt = -Infinity;
        return { ok: true };
      }
      case 'grease': {
        const st = world.structures.get(action.id);
        if (!st || processorOf(st.type)?.wears !== true) throw refuse('unknownStructure');
        if (!player.personal.greaseGun) throw refuse('noGreaseGun');
        if ((st.flags & FLAG_SMOKE) === 0) throw refuse('noGreaseNeeded');
        const [lx, lz] = servicePoint(st.type, action.point);
        const [ox, oz] = rotate(st.rot, lx, lz);
        if (Math.hypot(pose.x - (st.x + ox), pose.z - (st.z + oz)) > SERVICE_REACH_M) throw refuse('notAtServicePoint');
        if (((st.flags >> GREASE_SHIFT) & (1 << action.point)) !== 0) throw refuse('alreadyGreased');
        return { ok: true, ...world.grease(st, action.point) };
      }
      case 'generator': {
        const gen = cityLayout().landmarks.generator;
        if (Math.hypot(pose.x - gen.x, pose.z - gen.z) > GENERATOR_REACH_M) throw refuse('notAtGenerator');
        const grid = this.economy.grid;
        if (action.on && grid.dieselL <= 0) throw refuse('noDiesel');
        grid.genOn = action.on;
        return { ok: true, on: action.on };
      }
    }
  }

  // ---- Phase F: vehicles ----

  /** `miskolc:vehicle_enter` (F.4 checks after the guard); returns the seat. */
  vehicleEnter(player: SweepersPlayer, id: number, seat: number, now: number): number {
    this.vehicles.get(id);
    if (seat === 0 && !canDrive(this.security, player, id)) throw refuse('ignitionLocked');
    return this.vehicles.enter(player, id, seat, now);
  }

  /** `miskolc:vehicle_drive` from the driver; the result goes out with the next tick. */
  vehicleDrive(player: SweepersPlayer, drive: VehicleDrive, now: number): void {
    this.vehicles.drive(player, drive.seq, drive, now);
  }

  /** `miskolc:vehicle_action`; returns the ack. */
  vehicleAction(player: SweepersPlayer, action: VehicleAction, now: number): VehicleAck {
    return this.vehicles.action(player, action, now);
  }

  /** The coalesced `vehicle_update` of this tick, or null. */
  takeVehicleUpdate(now: number): VehicleUpdate | null {
    return this.vehicles.takeUpdate(now);
  }

  // ---- Phase G: robots ----

  /** `miskolc:robot_command` (G.4 checks after the guard); returns the ack. */
  robotCommand(player: SweepersPlayer, command: RobotCommand, now: number): RobotAck {
    this.robots.get(command.id);
    if (!canCommand(this.security, player)) throw refuse('robotsLocked');
    return { ok: true, state: this.robots.command(player, command.id, command.cmd, command.zone, now) };
  }

  /** `miskolc:robot_action free`; returns the ack. */
  robotFree(player: SweepersPlayer, id: number, now: number): RobotAck {
    return { ok: true, state: this.robots.free(player, id, now) };
  }

  /** The coalesced `robot_update` of this tick, or null. */
  takeRobotUpdate(now: number): RobotUpdate | null {
    return this.robots.takeUpdate(now);
  }

  // ---- Phase E: scales, payout, power, inspector ----

  /** Districts opened inside the room since the last call (the service announces and saves them). */
  takeOpened(): number[] {
    const opened = this.#opened;
    this.#opened = [];
    return opened;
  }

  /** The districts celebrated since the last call (`miskolc:district_cleared`; the service saves at once). */
  takeCleared(): DistrictClearedPayload[] {
    const out = this.#cleared;
    this.#cleared = [];
    return out;
  }

  /** 141: an open district whose mean hex c10 reached 950 pays its bonus once per room (the bit is never re-armed). */
  #celebrate(): void {
    for (const district of this.unlockedDistricts()) {
      if ((this.economy.cleared & (1 << district)) !== 0) continue;
      const hexes = HEX_CELLS.filter((c) => c.district === district);
      const mean = hexes.reduce((sum, c) => sum + this.debris.c10(c.id), 0) / hexes.length;
      if (mean < CLEARED_C10) continue;
      const bonus = DISTRICT_BONUS_FT[district] ?? 0;
      this.economy.cleared |= 1 << district;
      this.teamFunds += bonus;
      if (bonus > 0) this.#revenue(bonus);
      this.#cleared.push({ district, bonus, teamFunds: this.teamFunds, lifetimeEarned: this.lifetimeEarned, cleared: this.economy.cleared });
    }
  }

  /** The weighings since the last call (`miskolc:scale_weighed`). */
  takeWeighings(): ScaleWeighedPayload[] {
    const out = this.#weighings;
    this.#weighings = [];
    return out;
  }

  /** The inspection of this tick (`miskolc:inspection`), or null. */
  takeInspection(): InspectionPayload | null {
    const out = this.#inspection;
    this.#inspection = null;
    return out;
  }

  /** The coalesced `miskolc:economy` of this tick, or null. */
  takeEconomyUpdate(now: number): ReturnType<Economy['takeUpdate']> {
    return this.economy.takeUpdate(now, this.teamFunds, this.lifetimeEarned, this.connectedCount);
  }

  /** Room-internal revenue: lifetime total and unlocks (announced by the service). */
  #revenue(amount: number): void {
    this.#opened.push(...this.addRevenue(amount));
  }

  /** Belt (12 W/m) plus active machine demand plus charging robots, W. */
  #demandW(): number {
    return WATTS_PER_M * this.logistics.beltM() + this.logistics.machineDemandW() + this.robots.demandW();
  }

  /** E.2: off both scales, or more than 0.15 m from the anchor, re-anchors and re-arms the weighing. */
  #anchorScale(player: SweepersPlayer, now: number): void {
    const { x, z } = player.pose;
    const scale = scaleAt(cityLayout(), x, z);
    if (scale >= 0 && scale === player.scale && Math.hypot(x - player.scaleAnchor.x, z - player.scaleAnchor.z) <= SCALE_ANCHOR_M) return;
    player.scale = scale;
    player.scaleAnchor = { x, z };
    player.scaleSince = now;
    player.scaleDone = false;
  }

  /**
   * Weighs every connected player who stood still 2 s on a scale and has goods: the pack (buffer + pack),
   * the carried bag and the ground bags on that scale. Pays the receipt (80/20 split) and empties them.
   */
  #weighScales(now: number): void {
    const layout = cityLayout();
    for (const player of this.#players.values()) {
      if (player.socketId === null || player.vehicle !== 0 || player.scale < 0 || player.scaleDone || now - player.scaleSince < SCALE_STILL_MS) continue;
      const scale = player.scale === 0 ? 0 : 1;
      const data = player.personal;
      const containers: Container[] = [];
      const pack = emptyLoad();
      addLoad(pack, data.buf);
      addLoad(pack, data.pack);
      if (!isEmptyLoad(pack)) containers.push({ load: pack, proc: 0 });
      const carried = this.logistics.bags.get(player.carry);
      const held = carried?.st === 1 ? carried : null;
      if (held) containers.push({ load: held.load, proc: bagTier(held.tier).proc });
      // Top first, so nothing settles onto a bag that is about to go.
      const ground = [...this.logistics.bags.values()].filter((b) => b.st === 0 && scaleAt(layout, b.x, b.z) === scale).sort((a, b) => b.y - a.y);
      for (const bag of ground) containers.push({ load: bag.load, proc: bagTier(bag.tier).proc });
      if (containers.length === 0) continue;
      player.scaleDone = true;
      data.buf = emptyLoad();
      data.pack = emptyLoad();
      player.personalDirty = true;
      if (held) {
        this.logistics.takeBag(held);
        player.carry = 0;
        if (player.pose.state === 'HOLDING_BAG') player.pose = { ...player.pose, state: 'IDLE' };
        player.dirty = true;
      }
      for (const bag of ground) this.logistics.takeBag(bag);
      this.#payReceipt(scale, player.id, containers, now);
    }
    // Vehicles (F.2): a connected driver, the centre on the weighbridge, still 2 s, a loaded bed.
    for (const v of this.vehicles.vehicles.values()) {
      const driver = this.#players.get(v.seats[0] ?? 0);
      if (!driver?.connected || v.scale !== 0 || v.scaleDone || now - v.scaleSince < SCALE_STILL_MS) continue;
      const containers: Container[] = [];
      if (!isEmptyLoad(v.load)) containers.push({ load: v.load, proc: 0 });
      for (const bag of v.bags) containers.push({ load: bag.load, proc: bagTier(bag.tier).proc });
      if (containers.length === 0) continue;
      v.scaleDone = true;
      this.vehicles.emptyBed(v);
      this.#payReceipt(0, driver.id, containers, now, { id: v.id, type: v.type, tareKg: vehicleType(v.type).tareKg });
    }
  }

  /** Pays a weighing's receipt (E.2): 80/20 split over the connected players, revenue, the `scale_weighed` record. */
  #payReceipt(scale: 0 | 1, by: number, containers: Container[], now: number, veh?: ScaleWeighedPayload['veh']): void {
    const epoch = lmeEpoch(now);
    const bill = receipt(containers, lmeRow(epoch).pct);
    for (const c of containers) this.economy.addSold(c.load);
    const paid = [...this.#players.values()].filter((p) => p.socketId !== null);
    const { each, team } = split(bill.total, paid.length);
    for (const p of paid) {
      if (each <= 0) continue;
      p.personal.cash += each;
      p.personalDirty = true;
    }
    this.teamFunds += team;
    if (bill.total > 0) this.#revenue(bill.total);
    const weighed: ScaleWeighedPayload = {
      scale, by, kgDg: bill.kgDg, lines: bill.lines, dirtyFt: bill.dirtyFt, total: bill.total, team, each, to: paid.map((p) => p.id), epoch
    };
    if (veh) weighed.veh = veh;
    this.#weighings.push(weighed);
  }

  /** The coalesced `logistics_update` of this tick, or null. */
  takeLogisticsUpdate(now: number): LogisticsUpdate | null {
    return this.logistics.takeUpdate(now);
  }

  /** The structure rows when they changed since the last call (persistence), else null. */
  structureRecords(): WorldStructureRecord[] | null {
    if (this.structuresUnreadable) return null;
    return this.logistics.takeStructuresDirty() ? structureRecords(this.logistics, this.channelId) : null;
  }

  /** True once a second while anyone subscribes; subscribers further than 12 m from the office are dropped first. */
  #telemetryDue(now: number): boolean {
    const office = cityLayout().landmarks.office;
    for (const id of [...this.#telemetry]) {
      const p = this.#players.get(id);
      if (!p || p.socketId === null || Math.hypot(p.pose.x - office.x, p.pose.z - office.z) > TELEMETRY_OFF_M) this.#telemetry.delete(id);
    }
    if (this.#telemetry.size === 0 || now - this.#telemetryAt < TELEMETRY_MS) return false;
    this.#telemetryAt = now;
    return true;
  }

  /** The v4 `logistics` blob, re-encoded only when the network changed or a bag is carried. */
  #logisticsRecord(): Record<string, unknown> {
    const carrying = [...this.#players.values()].some((p) => p.carry !== 0);
    if (this.#logisticsBlob && !this.logistics.takeChanged() && !carrying) return this.#logisticsBlob;
    const layout = cityLayout();
    this.#logisticsBlob = encodeLogistics(this.logistics, (id) => {
      const p = this.#players.get(id);
      return p ? { x: p.pose.x, y: groundHeight(layout.heightfield, p.pose.x, p.pose.z), z: p.pose.z } : null;
    });
    return this.#logisticsBlob;
  }

  #tickPlayer(player: SweepersPlayer, now: number, dt: number): void {
    const data = player.personal;
    if (drainBuffer(data, dt)) player.personalDirty = true;
    if (player.socketId !== null) {
      // personal_update carries them on each 1 % step.
      const steps = Math.floor(data.food / 10) + Math.floor(data.drink / 10) * 1000;
      data.food = Math.max(0, data.food - (NEEDS_MAX * dt) / FOOD_EMPTY_MS);
      data.drink = Math.max(0, data.drink - (NEEDS_MAX * dt) / DRINK_EMPTY_MS);
      if (Math.floor(data.food / 10) + Math.floor(data.drink / 10) * 1000 !== steps) player.personalDirty = true;
    }
    if (now - player.lastAnyUseAt < REGEN_DELAY_MS || data.stamina >= STAMINA_MAX) return;
    const needs = data.food <= 0 || data.drink <= 0 ? NEEDS_EMPTY_REGEN : 1;
    const rate = (player.pose.state === 'IDLE' ? REGEN_IDLE : player.pose.state === 'WALK' ? REGEN_WALK : 0) * needs;
    if (rate > 0) data.stamina = Math.min(STAMINA_MAX, data.stamina + (rate * dt) / 1000);
  }

  #debrisFor(player: SweepersPlayer, deltas: DebrisDeltas, now: number): DebrisChunkUpdate | null {
    const drop = player.interest.update(player.pose.x, player.pose.z);
    const load = this.#loads(player.interest.take(TICK_MAX_CHUNKS, TICK_MAX_LOAD_BYTES, (id) => this.#chunkBytes(id)));
    const update: DebrisChunkUpdate = { t: now };
    if (load.length > 0) update.load = load;
    if (drop.length > 0) update.drop = drop;
    if (deltas.cells.length > 0) update.cells = deltas.cells;
    if (deltas.add.length > 0) update.add = deltas.add;
    if (deltas.del.length > 0) update.del = deltas.del;
    if (deltas.kicks.length > 0) update.kicks = deltas.kicks;
    if (deltas.hx.length > 0) update.hx = deltas.hx;
    return Object.keys(update).length > 1 ? update : null;
  }

  #personalFor(player: SweepersPlayer, now: number): PersonalStatePayload | null {
    const stamina = Math.round(player.personal.stamina);
    const staminaDue = stamina !== player.staminaSent && now - player.staminaSentAt >= STAMINA_UPDATE_MS;
    if (!player.personalDirty && !staminaDue) return null;
    player.personalDirty = false;
    player.staminaSent = stamina;
    player.staminaSentAt = now;
    return personalPayload(player.personal, now);
  }

  #loads(chunkIds: readonly number[]): ChunkLoad[] {
    const loads = chunkIds.map((id) => this.#chunkCache.get(id) ?? this.debris.chunkPayload(id));
    this.#chunkCache.clear();
    return loads;
  }

  /** JSON size of a chunk's load entry (cached until the next `#loads`). */
  #chunkBytes(chunkId: number): number {
    let load = this.#chunkCache.get(chunkId);
    if (!load) {
      load = this.debris.chunkPayload(chunkId);
      this.#chunkCache.set(chunkId, load);
    }
    return JSON.stringify(load).length + 1;
  }

  /** Switching tool tips the buffer into the pack; what does not fit is dropped at the player's feet. */
  #tipOrSpill(player: SweepersPlayer): void {
    const data = player.personal;
    tipBuffer(data);
    if (!isEmptyLoad(data.buf)) spill(this.debris, data.buf, player.pose.x, player.pose.z, player.pose.rotY);
  }

  /** The personal payload without stamina: a use that changed only stamina waits for the 500 ms stamina update. */
  #signature(data: PersonalData, now: number): string {
    const { stamina: _stamina, ...rest } = personalPayload(data, now);
    return JSON.stringify(rest);
  }
}
