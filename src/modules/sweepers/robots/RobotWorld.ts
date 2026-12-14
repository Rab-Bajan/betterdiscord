// The robots of a room (plan G.2): buying onto docks, commands, the server-only FSM and movement
// (no client prediction), Rómeó's chunk targeting, brushes, the 80 % rule, Józsi's follow and bag pickup,
// avoidance, jams, unloading into a hopper, charging and the coalesced `miskolc:robot_update`.
import { ValidationError } from '../../../core/errors/ValidationError.ts';
import { INVALID_PAYLOAD_MESSAGE } from '../../../core/validation/PayloadReader.ts';
import type { DebrisWorld } from '../debris/DebrisWorld.ts';
import { CELLS_PER_CHUNK, CHUNK_M, CHUNKS_N, cellKg, chunkAt, chunkCentre, chunkIdOf, GRID_ORIGIN } from '../debris/grid.ts';
import { emptyLoad, isEmptyLoad, loadKg } from '../debris/personal.ts';
import type { Load } from '../debris/personal.ts';
import { angleOf, dirOf, rectRegion } from '../debris/regions.ts';
import { CAN_KG, KIND } from '../debris/tables.ts';
import { brushSweep } from '../debris/tools.ts';
import { districtAt, HEX_CELLS } from '../hexGrid.ts';
import type { LogisticsWorld } from '../logistics/LogisticsWorld.ts';
import { rotate } from '../logistics/shapes.ts';
import { BIG_BAG, rotYOf, TYPE } from '../logistics/tables.ts';
import { normaliseAngle, pathOpen } from '../motion.ts';
import type { MoveWorld } from '../motion.ts';
import { toCm, toRot16 } from '../quantize.ts';
import { notEnoughTeamFunds, refusal } from '../SweepersError.ts';
import type { SweepersPlayer } from '../SweepersPlayer.ts';
import { GARAGE } from '../vehicles/tables.ts';
import type { BedBag } from '../vehicles/VehicleWorld.ts';
import { roadDistance, route } from './roadGraph.ts';
import {
  ALERT, BELA, DOCK_FUNNEL, JOZSI, RFLAG, ROBOT, ROBOT_UPGRADES, ROMEO, robotType, RS, SOLAR_DRAIN_DIV, UPG, WIDE_BRUSH_M
} from './tables.ts';
import type { RobotState } from './tables.ts';

/** `[id, type, xCm, zCm, rot16, state, energyPm, binKgDg, flags, dock, follow, zxM, zzM, zrM]` (G.3). */
export type RobotRow = [number, number, number, number, number, number, number, number, number, number, number, number, number, number];
/** `[robotId, alert, cmdBy]`. */
export type AlertRow = [number, number, number];

/** `miskolc:robot_update` (room-wide, coalesced, only when non-empty). */
export interface RobotUpdate {
  t: number;
  r?: RobotRow[];
  upg?: number;
  alert?: AlertRow[];
}

/** `init_state.robots`. */
export interface RobotsInit {
  rows: RobotRow[];
  upg: number;
}

export interface Zone {
  x: number;
  z: number;
  r: number;
}

export interface Robot {
  id: number;
  type: number;
  x: number;
  z: number;
  rotY: number;
  state: RobotState;
  /** Wh (battery) or L (Rómeó). */
  energy: number;
  bin: Load;
  bags: BedBag[];
  dock: number;
  follow: number;
  cmdBy: number;
  zone: Zone | null;
  route: Array<[number, number]>;
  /** Breadcrumbs since it left the dock (1 m apart, loops cut; [0] = the dock), null when lost (too long). */
  trail: Array<[number, number]> | null;
  pattern: Array<[number, number]>;
  skips: number;
  /** No-progress anchor and its time. */
  progX: number;
  progZ: number;
  progAt: number;
  /** Where the last brush pass ended. */
  brushX: number;
  brushZ: number;
  /** State before a brush jam (null: stuck / dead / unknown → `free` teleports home). */
  jamFrom: RobotState | null;
  stuck: boolean;
  blocked: boolean;
  noHopper: boolean;
  tether: boolean;
  unloadAt: number;
  refuelMs: number;
}

/** `robot_command` / `robot_action` acks. */
export interface RobotAck {
  ok: true;
  state: number;
}

/** What the robots need from their room. */
export interface RobotDeps {
  debris: DebrisWorld;
  logistics: LogisticsWorld;
  moveWorld: MoveWorld;
  unlocked: ReadonlySet<number>;
  purse: { teamFunds: number };
  drizzle(): boolean;
  /** Jam draw, injectable. */
  chance(p: number): boolean;
  /** Uniform [0, 1) for Béla's turns, injectable. */
  random(): number;
  /** Robot kg credit (86 quota + 120 analytics). */
  credit(district: number, kg: number): void;
  /** Network speed factor of the grid (charging). */
  pf(): number;
  player(id: number): SweepersPlayer | undefined;
  players(): Iterable<SweepersPlayer>;
}

const ACTIVE: ReadonlySet<number> = new Set([RS.transit, RS.sweeping, RS.binFull, RS.follow, RS.home]);
const AVOIDING: ReadonlySet<number> = new Set([RS.transit, RS.sweeping, RS.binFull, RS.home]);
const HOME_STATES: ReadonlySet<number> = new Set([RS.idle, RS.unloading, RS.recharging]);
const EPS = 1e-6;
/** Trail spacing, loop-cut distance (< a fence plus two robot radii) and length cap. */
const TRAIL_STEP_M = 1;
const TRAIL_LOOP_M = 0.8;
const TRAIL_MAX = 2_000;
/** Candidate chunks tried for a route before a dispatch is refused / a retarget gives up. */
const TARGET_TRIES = 3;

/** Bin mass: loose load plus every bag, kg. */
export const binKg = (r: Robot): number => loadKg(r.bin) + r.bags.reduce((s, b) => s + loadKg(b.load), 0);

/** A fresh robot of `type` on dock `dock` at (x, z). */
export function newRobot(id: number, type: number, dock: number, x: number, z: number, rotY: number, now: number): Robot {
  return {
    id, type, x, z, rotY: normaliseAngle(rotY), state: RS.idle, energy: robotType(type).energy, bin: emptyLoad(), bags: [], dock, follow: 0, cmdBy: 0,
    zone: null, route: [], trail: [[x, z]], pattern: [], skips: 0, progX: x, progZ: z, progAt: now, brushX: x, brushZ: z, jamFrom: null, stuck: false, blocked: false,
    noHopper: false, tether: false, unloadAt: 0, refuelMs: 0
  };
}

type Step = { moved: number; hit: boolean; refused: boolean } | null;

export class RobotWorld {
  readonly robots = new Map<number, Robot>();
  /** Bought hardware upgrades, bit = tier (117). */
  upg = 0;
  readonly #deps: RobotDeps;
  readonly #sent = new Map<number, string>();
  #sentUpg = 0;
  #alerts: AlertRow[] = [];

  constructor(deps: RobotDeps) {
    this.#deps = deps;
  }

  // ---- lookups ----

  get(id: number): Robot {
    const r = this.robots.get(id);
    if (!r) throw refusal('unknownRobot');
    return r;
  }

  /** Dock centre of the robot (its own position when the dock is gone). */
  dockPoint(r: Robot): { x: number; z: number } {
    const st = this.#deps.logistics.structures.get(r.dock);
    return st ? { x: st.x, z: st.z } : { x: r.x, z: r.z };
  }

  /** World funnel point of a dock structure. */
  funnel(dock: number): { x: number; z: number } | null {
    const st = this.#deps.logistics.structures.get(dock);
    if (!st) return null;
    const [ox, oz] = rotate(st.rot, DOCK_FUNNEL[0], DOCK_FUNNEL[1]);
    return { x: st.x + ox, z: st.z + oz };
  }

  #onDock(r: Robot): boolean {
    const d = this.dockPoint(r);
    return Math.hypot(r.x - d.x, r.z - d.z) <= ROBOT.dockM;
  }

  dockInUse(structId: number): boolean {
    for (const r of this.robots.values()) if (r.dock === structId) return true;
    return false;
  }

  /** Extra grid demand: 2 kW per charging battery robot (110), W. */
  demandW(): number {
    let w = 0;
    for (const r of this.robots.values()) if (r.state === RS.recharging && robotType(r.type).activeMin !== null) w += ROBOT.chargeW;
    return w;
  }

  #brushWidth(r: Robot): number {
    const brush = robotType(r.type).brush;
    if (!brush) return 0;
    return r.type === ROMEO && (this.upg & UPG.wideBrush) !== 0 ? WIDE_BRUSH_M : brush.widthM;
  }

  // ---- shop ----

  /** Buys a robot of `type` onto the lowest-id free dock (G.4 order after the workbench check). */
  buy(type: number, now: number): Robot {
    const t = robotType(type);
    if ([...this.robots.values()].filter((r) => r.type === type).length >= t.cap) throw refusal('fleetFull');
    const dock = [...this.#deps.logistics.structures.values()].filter((s) => s.type === TYPE.dock && !this.dockInUse(s.id)).sort((a, b) => a.id - b.id)[0];
    if (!dock) throw refusal('noFreeDock');
    if (this.#deps.purse.teamFunds < t.priceFt) throw notEnoughTeamFunds(t.priceFt);
    let id = 1;
    while (this.robots.has(id)) id++;
    if (id > ROBOT.maxId) throw refusal('fleetFull');
    this.#deps.purse.teamFunds -= t.priceFt;
    const r = newRobot(id, type, dock.id, dock.x, dock.z, rotYOf(dock.rot), now);
    this.robots.set(id, r);
    return r;
  }

  /** Buys hardware upgrade `tier` (once each, team funds). */
  buyUpgrade(tier: number): void {
    if ((this.upg & (1 << tier)) !== 0) throw refusal('alreadyOwned');
    const price = ROBOT_UPGRADES[tier]?.ft ?? Infinity;
    if (this.#deps.purse.teamFunds < price) throw notEnoughTeamFunds(price);
    this.#deps.purse.teamFunds -= price;
    this.upg |= 1 << tier;
  }

  // ---- commands ----

  /** `miskolc:robot_command` checks after the guard (G.4 order); returns the new state. */
  command(player: SweepersPlayer, id: number, cmd: 'dispatch' | 'follow' | 'recall', zone: Zone | undefined, now: number): number {
    const r = this.get(id);
    if ((cmd === 'dispatch' && r.type === JOZSI) || (cmd === 'follow' && r.type !== JOZSI)) throw refusal('wrongCommand');
    if (r.state === RS.jammed) throw refusal('robotJammed');
    if (cmd !== 'recall' && r.energy < ROBOT.commandEnergy * robotType(r.type).energy) throw refusal('robotLowEnergy');
    if (cmd === 'recall') {
      r.cmdBy = player.id;
      if (!HOME_STATES.has(r.state)) this.#goHome(r);
      return r.state;
    }
    if (cmd === 'follow') {
      if (player.vehicle !== 0) throw refusal('alreadySeated');
      if (Math.hypot(player.pose.x - r.x, player.pose.z - r.z) > ROBOT.tetherM) throw refusal('tooFar');
      r.cmdBy = player.id;
      r.follow = player.id;
      this.#enter(r, RS.follow, now);
      return r.state;
    }
    if (r.type === BELA) {
      r.cmdBy = player.id;
      this.#enter(r, RS.sweeping, now);
      return r.state;
    }
    if (!zone || !(zone.r >= ROBOT.zoneMinM && zone.r <= ROBOT.zoneMaxM)) {
      throw new ValidationError(INVALID_PAYLOAD_MESSAGE, { field: 'zone', reason: 'range', message: `"zone.r" must be within ${ROBOT.zoneMinM}..${ROBOT.zoneMaxM}.` });
    }
    if (!this.#deps.unlocked.has(districtAt(zone.x, zone.z))) throw refusal('lockedDistrict');
    const plan = this.#plan(r, zone);
    if (plan === 'unreachable') throw refusal('noRoute');
    if (plan !== 'clean') {
      r.cmdBy = player.id;
      r.zone = { ...zone };
      r.pattern = plan.pattern;
      r.route = plan.route;
      this.#enter(r, RS.transit, now);
    } else {
      r.cmdBy = player.id;
      r.zone = { ...zone };
      this.#alert(r, ALERT.zoneClean);
      this.#goHome(r);
    }
    return r.state;
  }

  /** `miskolc:robot_action free` checks (G.4 order); returns the new state. */
  free(player: SweepersPlayer, id: number, now: number): number {
    const r = this.get(id);
    if (player.vehicle !== 0) throw refusal('alreadySeated');
    if (Math.hypot(player.pose.x - r.x, player.pose.z - r.z) > robotType(r.type).r + ROBOT.reachExtraM) throw refusal('tooFar');
    if (r.state !== RS.jammed) throw refusal('nothingToFree');
    if (r.jamFrom !== null && !r.stuck && r.energy > 0) {
      this.#enter(r, r.jamFrom, now);
    } else {
      const d = this.dockPoint(r);
      Object.assign(r, { x: d.x, z: d.z, route: [], pattern: [], follow: 0 });
      this.#enter(r, binKg(r) > EPS ? RS.unloading : RS.recharging, now);
    }
    r.jamFrom = null;
    r.stuck = false;
    return r.state;
  }

  #enter(r: Robot, state: RobotState, now: number): void {
    r.state = state;
    r.skips = 0;
    r.progX = r.brushX = r.x;
    r.progZ = r.brushZ = r.z;
    r.progAt = now;
    r.noHopper = false;
    r.tether = false;
    if (state !== RS.follow) r.follow = 0;
    if (state === RS.unloading) r.unloadAt = now + ROBOT.unloadMs;
    if (state === RS.unloading || state === RS.recharging || state === RS.idle) r.trail = [[r.x, r.z]];
  }

  /** State 8 (or 3 when full): the route home is planned on the next step. */
  #goHome(r: Robot, state: RobotState = RS.home): void {
    r.state = state;
    r.route = [];
    r.pattern = [];
    r.follow = 0;
    r.tether = false;
    r.skips = 0;
  }

  #jam(r: Robot, stuck: boolean): void {
    r.jamFrom = stuck ? null : r.state;
    r.stuck = stuck;
    r.state = RS.jammed;
    r.blocked = false;
    if (!stuck && r.energy > 0) this.#alert(r, ALERT.jammed);
  }

  #alert(r: Robot, alert: number): void {
    this.#alerts.push([r.id, alert, r.cmdBy]);
  }

  #route(r: Robot, to: [number, number] | undefined, graph = true): Array<[number, number]> | null {
    if (!to) return null;
    const world = this.#deps.moveWorld;
    const radius = robotType(r.type).r;
    return route({ x: r.x, z: r.z }, { x: to[0], z: to[1] }, {
      isOpen: (x, z) => world.isOpen(x, z),
      clear: (ax, az, bx, bz) => pathOpen(world, ax, az, bx, bz) && !world.sweep(ax, az, bx, bz, radius).hit
    }, graph);
  }

  /** Home: a short straight / one-bend leg, else back along its own trail, else the road graph (Rómeó: graph before its lawnmower trail). */
  #homeRoute(r: Robot): Array<[number, number]> | null {
    const d = this.dockPoint(r);
    const trail = r.trail && r.trail.length > 1 ? [...r.trail].reverse() : null;
    const short = this.#route(r, [d.x, d.z], false);
    if (short) return short;
    return r.type === ROMEO ? this.#route(r, [d.x, d.z]) ?? trail : trail ?? this.#route(r, [d.x, d.z]);
  }

  /** Drops a breadcrumb 1 m after the last one; coming back within 0.8 m of an older one cuts the loop. */
  #mark(r: Robot): void {
    const trail = r.trail;
    const last = trail?.at(-1);
    if (!trail || !last || Math.hypot(r.x - last[0], r.z - last[1]) < TRAIL_STEP_M) return;
    const loop = trail.findIndex(([x, z]) => Math.hypot(r.x - x, r.z - z) < TRAIL_LOOP_M);
    if (loop >= 0) trail.length = loop + 1;
    else if (trail.length >= TRAIL_MAX) r.trail = null;
    else trail.push([r.x, r.z]);
  }

  // ---- Rómeó targeting (111) ----

  /** Kg per m² of a debris chunk: cells plus items (jackpots excluded); 0 for a dead chunk. */
  chunkDensity(chunkId: number): number {
    const debris = this.#deps.debris;
    const slot = debris.grid.slotOf[chunkId] ?? -1;
    if (slot < 0) return 0;
    let kg = 0;
    for (let i = slot * CELLS_PER_CHUNK; i < (slot + 1) * CELLS_PER_CHUNK; i++) {
      const hex = debris.grid.cellHex[i] ?? -1;
      if (hex >= 0) kg += cellKg(debris.cells[i] ?? 0, HEX_CELLS[hex]?.district ?? 0);
    }
    const c = chunkCentre(chunkId);
    for (const { item } of debris.itemsNear(c.x, c.z, CHUNK_M)) {
      if (item.kind >= KIND.cauldron || chunkAt(item.x, item.z) !== chunkId) continue;
      kg += item.kind === KIND.can ? CAN_KG : item.massDg / 100;
    }
    return kg / (CHUNK_M * CHUNK_M);
  }

  /**
   * The zone's target (G.2): the > 8 kg/m² chunks nearest first, then the rest ≥ 0.3 kg/m² densest first; the first
   * of the best 3 whose pattern start is reachable. 'clean' when no chunk qualifies, 'unreachable' when none is reachable.
   */
  #plan(r: Robot, zone: Zone): { pattern: Array<[number, number]>; route: Array<[number, number]> } | 'clean' | 'unreachable' {
    const ids = this.#targets(r, zone);
    if (ids.length === 0) return 'clean';
    for (const id of ids.slice(0, TARGET_TRIES)) {
      const pattern = this.pattern(id, this.#brushWidth(r));
      const path = this.#route(r, pattern[0]);
      if (path) return { pattern, route: path };
    }
    return 'unreachable';
  }

  /** Candidate chunk ids of `zone` in preference order. */
  #targets(r: Robot, zone: Zone): number[] {
    const lo = (v: number): number => Math.max(0, Math.floor((v - zone.r - GRID_ORIGIN) / CHUNK_M));
    const hi = (v: number): number => Math.min(CHUNKS_N - 1, Math.floor((v + zone.r - GRID_ORIGIN) / CHUNK_M));
    const candidates: Array<{ id: number; d: number; score: number }> = [];
    for (let cz = lo(zone.z); cz <= hi(zone.z); cz++) {
      for (let cx = lo(zone.x); cx <= hi(zone.x); cx++) {
        const id = chunkIdOf(cx, cz);
        const c = chunkCentre(id);
        if (Math.hypot(c.x - zone.x, c.z - zone.z) > zone.r || !this.#deps.unlocked.has(districtAt(c.x, c.z)) || roadDistance(c.x, c.z) > ROBOT.corridorM) continue;
        candidates.push({ id, d: Math.hypot(c.x - r.x, c.z - r.z), score: this.chunkDensity(id) });
      }
    }
    const dense = candidates.filter((c) => c.score > ROBOT.denseKgM2).sort((a, b) => a.d - b.d);
    const rest = candidates.filter((c) => c.score >= ROBOT.floorKgM2 && c.score <= ROBOT.denseKgM2).sort((a, b) => b.score - a.score || a.d - b.d);
    return [...dense, ...rest].map((c) => c.id);
  }

  /** Lanes along x across the chunk, `width` apart, alternating ends. */
  pattern(chunkId: number, width: number): Array<[number, number]> {
    const x0 = GRID_ORIGIN + (chunkId % CHUNKS_N) * CHUNK_M;
    const z0 = GRID_ORIGIN + Math.floor(chunkId / CHUNKS_N) * CHUNK_M;
    const out: Array<[number, number]> = [];
    const lanes = Math.ceil(CHUNK_M / width - EPS);
    for (let i = 0; i < lanes; i++) {
      const z = Math.min(z0 + width / 2 + i * width, z0 + CHUNK_M - width / 2);
      const [a, b] = i % 2 === 0 ? [x0, x0 + CHUNK_M] : [x0 + CHUNK_M, x0];
      out.push([a, z], [b, z]);
    }
    return out;
  }

  // ---- step ----

  /** One step of every robot (after `vehicles.tick`, room time). */
  tick(dtMs: number, now: number): void {
    const dt = dtMs / 1000;
    for (const r of this.robots.values()) {
      r.blocked = false;
      if (ACTIVE.has(r.state)) this.#active(r, dt, now);
      else if (r.state === RS.unloading) this.#unload(r, now);
      else if (r.state === RS.recharging) this.#charge(r, dtMs);
    }
  }

  #active(r: Robot, dt: number, now: number): void {
    const t = robotType(r.type);
    let moved = 0;
    if (r.state === RS.follow) moved = this.#follow(r, dt, now);
    else if (r.state === RS.sweeping && r.type === BELA) moved = this.#bela(r, dt, now);
    else if (r.state === RS.sweeping) moved = this.#mow(r, dt, now);
    else moved = this.#travel(r, dt, now);
    if (r.state === RS.jammed) return;
    const solar = (this.upg & UPG.solar) !== 0 ? SOLAR_DRAIN_DIV : 1;
    const drain = t.activeMin !== null
      ? (t.energy * dt) / (t.activeMin * 60)
      : (moved * (r.state === RS.sweeping ? ROBOT.dieselSweepLPerKm : ROBOT.dieselTransitLPerKm)) / 1000;
    r.energy = Math.max(0, r.energy - drain / solar);
    if (r.energy <= 0) {
      this.#jam(r, false);
      return;
    }
    if (r.energy <= ROBOT.lowEnergy * t.energy && r.state !== RS.binFull && r.state !== RS.home) {
      this.#alert(r, ALERT.lowEnergy);
      this.#goHome(r);
    }
  }

  /** True (and `blocked`) when a Béla / Rómeó travelling or sweeping has a player on foot within 1.5 m (119). */
  #avoid(r: Robot, now: number): boolean {
    if (r.type === JOZSI || !AVOIDING.has(r.state)) return false;
    for (const p of this.#deps.players()) {
      if (!p.connected || p.vehicle !== 0 || Math.hypot(p.pose.x - r.x, p.pose.z - r.z) > ROBOT.avoidM) continue;
      r.blocked = true;
      r.progAt = now;
      return true;
    }
    return false;
  }

  /** Moves up to speed × dt toward (tx, tz) through the room's sweep (robot radius) and locked districts; null while blocked. */
  #step(r: Robot, tx: number, tz: number, dt: number, now: number, maxM = Infinity): Step {
    if (this.#avoid(r, now)) return null;
    const d = Math.hypot(tx - r.x, tz - r.z);
    if (d < EPS) return { moved: 0, hit: false, refused: false };
    const step = Math.min(d, maxM, robotType(r.type).mps * dt);
    const nx = r.x + ((tx - r.x) / d) * step;
    const nz = r.z + ((tz - r.z) / d) * step;
    const world = this.#deps.moveWorld;
    r.rotY = normaliseAngle(angleOf(tx - r.x, tz - r.z));
    if (!pathOpen(world, r.x, r.z, nx, nz)) return { moved: 0, hit: false, refused: true };
    const s = world.sweep(r.x, r.z, nx, nz, robotType(r.type).r);
    if (s.hit && !pathOpen(world, r.x, r.z, s.x, s.z)) return { moved: 0, hit: true, refused: true };
    const moved = Math.hypot(s.x - r.x, s.z - r.z);
    r.x = s.x;
    r.z = s.z;
    this.#mark(r);
    return { moved, hit: s.hit, refused: false };
  }

  /** Follows the first waypoint of `list` with the no-progress / skip / stuck rule; returns metres moved. */
  #waypoints(r: Robot, list: Array<[number, number]>, dt: number, now: number): number {
    const wp = list[0];
    if (!wp) return 0;
    const step = this.#step(r, wp[0], wp[1], dt, now);
    if (!step) return 0;
    if (Math.hypot(wp[0] - r.x, wp[1] - r.z) <= ROBOT.waypointM) {
      list.shift();
      r.skips = 0;
      r.progX = r.x;
      r.progZ = r.z;
      r.progAt = now;
    } else if (Math.hypot(r.x - r.progX, r.z - r.progZ) >= ROBOT.noProgressM) {
      r.progX = r.x;
      r.progZ = r.z;
      r.progAt = now;
    } else if (now - r.progAt >= ROBOT.noProgressMs) {
      list.shift();
      r.skips++;
      r.progAt = now;
      if (r.skips >= ROBOT.maxSkips) this.#jam(r, true);
    }
    return step.moved;
  }

  /** States 1, 3, 8: plan the route home when empty, follow it, arrive. */
  #travel(r: Robot, dt: number, now: number): number {
    if (r.state !== RS.transit && r.route.length === 0) {
      if (this.#onDock(r)) return this.#arrive(r, now);
      const path = this.#homeRoute(r);
      if (!path) {
        this.#jam(r, true);
        return 0;
      }
      r.route = path;
    }
    const moved = this.#waypoints(r, r.route, dt, now);
    if (r.state === RS.jammed || r.route.length > 0) return moved;
    if (r.state === RS.transit) this.#enter(r, RS.sweeping, now);
    else if (this.#onDock(r)) this.#arrive(r, now);
    return moved;
  }

  #arrive(r: Robot, now: number): number {
    const full = r.energy >= robotType(r.type).energy - EPS;
    this.#enter(r, binKg(r) > EPS ? RS.unloading : full ? RS.idle : RS.recharging, now);
    return 0;
  }

  /** Rómeó in state 2: the pattern with the brush on; a finished pattern retargets (111). */
  #mow(r: Robot, dt: number, now: number): number {
    if (r.pattern.length === 0) {
      const plan = r.zone ? this.#plan(r, r.zone) : 'clean';
      if (typeof plan === 'string') {
        // Only a really clean zone is announced; an unreachable rest just ends the job.
        if (plan === 'clean') this.#alert(r, ALERT.zoneClean);
        this.#goHome(r);
        return 0;
      }
      r.pattern = plan.pattern;
      r.route = plan.route;
      this.#enter(r, RS.transit, now);
      return 0;
    }
    const moved = this.#waypoints(r, r.pattern, dt, now);
    if (r.state === RS.sweeping) this.#brush(r);
    return moved;
  }

  /** Béla in state 2 (106): straight ahead; a hit, a refused step or the 20 m circle edge turns it 90..180°. */
  #bela(r: Robot, dt: number, now: number): number {
    const dir = dirOf(r.rotY);
    const t = robotType(r.type);
    const tx = r.x + dir.x * t.mps * dt;
    const tz = r.z + dir.z * t.mps * dt;
    const dock = this.dockPoint(r);
    if (Math.hypot(tx - dock.x, tz - dock.z) > ROBOT.belaAreaM && Math.hypot(tx - dock.x, tz - dock.z) > Math.hypot(r.x - dock.x, r.z - dock.z)) {
      this.#turn(r);
      return 0;
    }
    const rotY = r.rotY;
    const step = this.#step(r, tx, tz, dt, now);
    r.rotY = rotY;
    if (!step) return 0;
    this.#brush(r);
    if ((step.hit || step.refused) && r.state === RS.sweeping) this.#turn(r);
    return step.moved;
  }

  #turn(r: Robot): void {
    const random = this.#deps.random;
    const angle = ((90 + random() * 90) * Math.PI) / 180;
    r.rotY = normaliseAngle(r.rotY + (random() < 0.5 ? -angle : angle));
    r.brushX = r.x;
    r.brushZ = r.z;
  }

  /** A brush pass (state 2): from the last pass's front to the current front once 0.05 m apart; iron may jam; 80 % → state 3. */
  #brush(r: Robot): void {
    const dx = r.x - r.brushX;
    const dz = r.z - r.brushZ;
    const len = Math.hypot(dx, dz);
    if (len <= ROBOT.noProgressM || r.state !== RS.sweeping) return;
    const t = robotType(r.type);
    const brush = t.brush;
    const free = t.binKg - binKg(r);
    const rotY = angleOf(dx, dz);
    const dir = dirOf(rotY);
    const region = rectRegion(r.brushX + dir.x * t.r, r.brushZ + dir.z * t.r, rotY, len, this.#brushWidth(r));
    r.brushX = r.x;
    r.brushZ = r.z;
    if (!brush || free <= EPS) return;
    const deps = this.#deps;
    const { kg, iron } = brushSweep({ world: deps.debris, unlocked: deps.unlocked, drizzle: deps.drizzle() }, region, brush.eff, free, r.bin);
    if (kg > 0) deps.credit(districtAt(r.x, r.z), kg);
    if ((this.upg & UPG.blades) === 0) {
      for (let i = 0; i < iron; i++) {
        if (!deps.chance(ROBOT.jamChance)) continue;
        this.#jam(r, false);
        return;
      }
    }
    if (binKg(r) >= ROBOT.returnAt * t.binKg - EPS) {
      this.#alert(r, ALERT.binFull);
      this.#goHome(r, RS.binFull);
    }
  }

  /** Józsi in state 7 (107): 2.5 m behind its commander, tether at 15 m, picks up the commander's bags within 3 m. */
  #follow(r: Robot, dt: number, now: number): number {
    const p = this.#deps.player(r.follow);
    if (!p) {
      this.#goHome(r);
      return 0;
    }
    const d = Math.hypot(p.pose.x - r.x, p.pose.z - r.z);
    r.tether = !p.connected || p.vehicle !== 0 || d > ROBOT.tetherM;
    if (r.tether) return 0;
    const step = d > ROBOT.followM ? this.#step(r, p.pose.x, p.pose.z, dt, now, d - ROBOT.followM) : null;
    const t = robotType(r.type);
    const logistics = this.#deps.logistics;
    for (const bag of [...logistics.bags.values()]) {
      if (bag.st !== 0 || bag.tier >= BIG_BAG || Math.hypot(bag.x - p.pose.x, bag.z - p.pose.z) > ROBOT.pickupM) continue;
      if (r.bags.length >= t.bags || loadKg(bag.load) > t.binKg - binKg(r) + EPS) continue;
      logistics.takeBag(bag);
      r.bags.push({ tier: bag.tier, tint: bag.tint, load: bag.load });
    }
    if (binKg(r) >= ROBOT.returnAt * t.binKg - EPS) {
      this.#alert(r, ALERT.binFull);
      this.#goHome(r, RS.binFull);
    }
    return step?.moved ?? 0;
  }

  /** State 4 (109): after 3 s, into the hopper at the funnel point; without one it waits (retries each second). */
  #unload(r: Robot, now: number): void {
    if (now < r.unloadAt) return;
    const at = this.funnel(r.dock);
    const logistics = this.#deps.logistics;
    const hop = at ? logistics.hopperAt(at.x, at.z) : null;
    r.noHopper = hop === null;
    if (hop !== null) {
      logistics.fillHopper(hop, r.bin);
      r.bags = r.bags.filter((b) => !logistics.queueIntoHopper(hop, b.tier, b.tint, b.load));
    }
    if (isEmptyLoad(r.bin) && r.bags.length === 0) {
      r.bin = emptyLoad();
      this.#enter(r, r.energy >= robotType(r.type).energy - EPS ? RS.idle : RS.recharging, now);
    } else {
      r.unloadAt = now + ROBOT.retryMs;
    }
  }

  /** State 5 (110): battery 2 kW × pf; Rómeó refuels by the garage rule while the team funds last. Full → 0. */
  #charge(r: Robot, dtMs: number): void {
    const t = robotType(r.type);
    if (t.activeMin !== null) {
      r.energy = Math.min(t.energy, r.energy + (ROBOT.chargeW * this.#deps.pf() * dtMs) / 3_600_000);
    } else {
      r.refuelMs += dtMs;
      const purse = this.#deps.purse;
      while (r.refuelMs >= GARAGE.stepMs && r.energy < t.energy) {
        const litres = Math.min((GARAGE.lPerS * GARAGE.stepMs) / 1000, t.energy - r.energy);
        const cost = Math.round(litres * GARAGE.ftPerL);
        if (purse.teamFunds < cost) break;
        r.refuelMs -= GARAGE.stepMs;
        purse.teamFunds -= cost;
        r.energy = Math.min(t.energy, r.energy + litres);
      }
      r.refuelMs = Math.min(r.refuelMs, GARAGE.stepMs);
    }
    if (r.energy >= t.energy - EPS) {
      r.energy = t.energy;
      r.refuelMs = 0;
      r.state = RS.idle;
    }
  }

  // ---- rows ----

  row(r: Robot): RobotRow {
    const t = robotType(r.type);
    const flags = (r.state === RS.jammed ? RFLAG.hazard : 0) | (r.blocked ? RFLAG.blocked : 0) | (r.state === RS.sweeping && t.brush ? RFLAG.brushes : 0)
      | (r.state === RS.jammed && r.stuck ? RFLAG.stuck : 0) | (r.energy <= 0 ? RFLAG.dead : 0) | (r.noHopper ? RFLAG.noHopper : 0)
      | (r.tether ? RFLAG.tether : 0) | (this.#onDock(r) ? RFLAG.onDock : 0);
    const z = r.zone;
    return [
      r.id, r.type, toCm(r.x), toCm(r.z), toRot16(r.rotY), r.state, Math.round((r.energy / t.energy) * 1000), Math.round(binKg(r) * 100), flags, r.dock,
      r.follow, z ? Math.round(z.x) : 0, z ? Math.round(z.z) : 0, z ? Math.round(z.r) : 0
    ];
  }

  rows(): RobotRow[] {
    return [...this.robots.values()].sort((a, b) => a.id - b.id).map((r) => this.row(r));
  }

  initPayload(): RobotsInit {
    return { rows: this.rows(), upg: this.upg };
  }

  /** The coalesced update of this tick (changed rows, upg, alerts), or null. */
  takeUpdate(now: number): RobotUpdate | null {
    const update: RobotUpdate = { t: now };
    const changed: RobotRow[] = [];
    for (const r of [...this.robots.values()].sort((a, b) => a.id - b.id)) {
      const row = this.row(r);
      const key = JSON.stringify(row);
      if (this.#sent.get(r.id) === key) continue;
      changed.push(row);
      this.#sent.set(r.id, key);
    }
    if (changed.length > 0) update.r = changed;
    if (this.upg !== this.#sentUpg) update.upg = this.#sentUpg = this.upg;
    if (this.#alerts.length > 0) update.alert = this.#alerts;
    this.#alerts = [];
    return Object.keys(update).length > 1 ? update : null;
  }
}
