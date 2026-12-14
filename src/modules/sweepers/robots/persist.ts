// Robot persistence (plan G.6): the optional `state_json.robots` key (state_json stays v4). Follow, cmdBy,
// routes, patterns and timers are not saved; moving states load as RETURN_HOME.
import { isPlainObject } from '../../../core/validation/isPlainObject.ts';
import { isEmptyLoad } from '../debris/personal.ts';
import { encodeLoad, parseLoadC } from '../logistics/persist.ts';
import type { LoadC } from '../logistics/persist.ts';
import { BAG_TIERS, TINTS, TYPE } from '../logistics/tables.ts';
import { fromRot16, toCm, toRot16 } from '../quantize.ts';
import { BED_ROUNDING_KG } from '../vehicles/persist.ts';
import { binKg, newRobot } from './RobotWorld.ts';
import type { Robot, RobotWorld } from './RobotWorld.ts';
import { ROBOT, ROBOT_STATES, ROBOT_TYPE_COUNT, ROBOT_UPGRADES, robotType, RS } from './tables.ts';
import type { RobotState } from './tables.ts';

export const ROBOTS_VERSION = 1;

/** `[id, type, xCm, zCm, rot16, state, energy, LoadC, [tier, tint, LoadC][], dock, [xM, zM, rM] | null]`. */
export type RobotRecord = [number, number, number, number, number, number, number, LoadC, Array<[number, number, LoadC]>, number, [number, number, number] | null];

const isUint = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;
const isCm = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && Math.abs(v) <= 30_000;
const isNum = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= max;
/** Loaded state: moving states head home, the rest are kept (G.6). */
const LOADED_STATE: readonly RobotState[] = [RS.idle, RS.home, RS.home, RS.binFull, RS.unloading, RS.recharging, RS.jammed, RS.home, RS.home];

export function encodeRobots(world: RobotWorld): Record<string, unknown> {
  const list: RobotRecord[] = [...world.robots.values()].sort((a, b) => a.id - b.id).map((r) => [
    r.id, r.type, toCm(r.x), toCm(r.z), toRot16(r.rotY), r.state, Math.round(r.energy * 1000) / 1000, encodeLoad(r.bin),
    r.bags.map((b): [number, number, LoadC] => [b.tier, b.tint, encodeLoad(b.load)]), r.dock, r.zone ? [r.zone.x, r.zone.z, r.zone.r] : null
  ]);
  return { v: ROBOTS_VERSION, upg: world.upg, list };
}

/**
 * Restores the stored robots into `world` (empty; the docks are already loaded). Invalid rows (unknown type,
 * over the type cap, duplicate id or dock, a dock that is not a loaded type-19 structure, non-finite fields,
 * a bad LoadC, a bin over its cap) are dropped. Returns the warnings.
 */
export function restoreRobots(world: RobotWorld, value: unknown, docks: ReadonlyMap<number, { type: number }>, now: number): string[] {
  if (value === null || value === undefined) return [];
  if (!isPlainObject(value) || value['v'] !== ROBOTS_VERSION || !Array.isArray(value['list'])) return ['invalid robots blob'];
  const upg = value['upg'];
  world.upg = isUint(upg, (1 << ROBOT_UPGRADES.length) - 1) ? upg : 0;
  const warnings: string[] = [];
  for (const row of value['list'].slice(0, ROBOT.maxId * 2)) {
    const r = parseRow(row, now);
    const used = r ? [...world.robots.values()] : [];
    if (!r || world.robots.has(r.id) || used.some((o) => o.dock === r.dock) || docks.get(r.dock)?.type !== TYPE.dock
      || used.filter((o) => o.type === r.type).length >= robotType(r.type).cap || binKg(r) > robotType(r.type).binKg + BED_ROUNDING_KG) {
      warnings.push('robot row dropped');
      continue;
    }
    world.robots.set(r.id, r);
  }
  return warnings;
}

function parseRow(row: unknown, now: number): Robot | null {
  if (!Array.isArray(row) || row.length !== 11) return null;
  const [id, type, xCm, zCm, rot16, state, energy, loadC, bagsRaw, dock, zoneRaw] = row;
  if (!isUint(id, ROBOT.maxId) || id === 0 || !isUint(type, ROBOT_TYPE_COUNT - 1) || !isCm(xCm) || !isCm(zCm) || !isUint(rot16, 0xffff)) return null;
  if (!isUint(state, ROBOT_STATES.length - 1) || !isNum(energy, robotType(type).energy) || energy < 0 || !isUint(dock, 0xffff)) return null;
  const bin = parseLoadC(loadC);
  if (!bin || !Array.isArray(bagsRaw) || bagsRaw.length > robotType(type).bags) return null;
  const bags = [];
  for (const b of bagsRaw) {
    const bagLoad = Array.isArray(b) && b.length === 3 && isUint(b[0], BAG_TIERS.length - 1) && isUint(b[1], TINTS.length - 1) ? parseLoadC(b[2]) : null;
    if (!Array.isArray(b) || !bagLoad) return null;
    bags.push({ tier: Number(b[0]), tint: Number(b[1]), load: bagLoad });
  }
  let zone = null;
  if (zoneRaw !== null) {
    if (!Array.isArray(zoneRaw) || zoneRaw.length !== 3 || !zoneRaw.every((v) => isNum(v, 1e5))) return null;
    zone = { x: Number(zoneRaw[0]), z: Number(zoneRaw[1]), r: Number(zoneRaw[2]) };
  }
  const r = newRobot(id, type, dock, xCm / 100, zCm / 100, fromRot16(rot16), now);
  // IDLE never unloads or charges: with a load it loads as UNLOADING, below full energy as RECHARGING.
  const stored = LOADED_STATE[state] ?? RS.home;
  const idleTo = !isEmptyLoad(bin) || bags.length > 0 ? RS.unloading : energy < robotType(type).energy ? RS.recharging : RS.idle;
  const loaded = stored === RS.idle ? idleTo : stored;
  Object.assign(r, { state: loaded, energy, bin, bags, zone });
  if (loaded === RS.unloading) r.unloadAt = now + ROBOT.unloadMs;
  return r;
}
