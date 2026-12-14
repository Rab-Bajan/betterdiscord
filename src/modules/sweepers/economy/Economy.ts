// The room economy (plan E.2/E.5/E.6): power grid, blueprints, the inspector's countdown and
// district kg, the coalesced `miskolc:economy` update and the persisted `state_json.economy` key.
// Money itself stays on the room (`teamFunds`, `lifetimeEarned`) and the players (`cash`).
import { isPlainObject } from '../../../core/validation/isPlainObject.ts';
import type { Load } from '../debris/personal.ts';
import type { CoinRow } from '../logistics/LogisticsWorld.ts';
import { lmeEpoch, lmeRow } from './lme.ts';
import type { LmeRow } from './lme.ts';
import { PowerGrid } from './PowerGrid.ts';
import type { GridRow } from './PowerGrid.ts';
import type { CityLayout } from '../city/layoutTypes.ts';
import { CRANE } from '../logistics/tables.ts';
import { effectiveQuota, FINE_FT, INSPECT_MS, PAD_M, POWER, QUOTA_BASE_KG } from './tables.ts';

/** The scale containing (x, z): 0 the weighbridge (rotated rect), 1 the crane pad (3 × 3), −1 none. */
export function scaleAt(layout: CityLayout, x: number, z: number): number {
  const wb = layout.landmarks.weighbridge;
  const dx = x - wb.x;
  const dz = z - wb.z;
  const lx = dx * Math.cos(wb.rotY) - dz * Math.sin(wb.rotY);
  const lz = dx * Math.sin(wb.rotY) + dz * Math.cos(wb.rotY);
  if (Math.abs(lx) <= wb.w / 2 && Math.abs(lz) <= wb.d / 2) return 0;
  const pad = CRANE.targets[0] ?? { x: 0, z: 0 };
  return Math.abs(x - pad.x) <= PAD_M / 2 && Math.abs(z - pad.z) <= PAD_M / 2 ? 1 : -1;
}

/** `InspRow` (E.3). */
export interface InspRow {
  /** Server ms of the next visit (valid while someone is connected). */
  at: number;
  kg: number[];
  /** Effective quotas for the current connected count. */
  quota: number[];
}

/** `init_state.economy`. */
export interface EconomyInit {
  funds: number;
  bp: number;
  grid: GridRow;
  lme: LmeRow;
  insp: InspRow;
}

/** `miskolc:economy` (room-wide, coalesced, only when non-empty). */
export interface EconomyUpdate {
  t: number;
  funds?: number;
  life?: number;
  bp?: number;
  grid?: GridRow;
  lme?: LmeRow;
  insp?: InspRow;
  coins?: CoinRow[];
}

/** `miskolc:inspection`: `[district, quotaKg, kg, fineFt]` per checked district. */
export interface InspectionPayload {
  results: Array<[number, number, number, number]>;
  fine: number;
  funds: number;
}

export const ECONOMY_VERSION = 1;
const DISTRICTS = 6;
const MAX_BP = 0b1111;
const MAX_KG = 1e9;
const MAX_SOLD = 1e15;
/** Analytics days kept (120). */
export const FLEET_DAYS = 10;
/** `[day, manualKg, robotKg]` of one game day (120). */
export type DayRow = [number, number, number];

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const clampOr = (v: unknown, min: number, max: number, fallback: number): number => (isNum(v) ? Math.min(max, Math.max(min, v)) : fallback);

export class Economy {
  readonly grid: PowerGrid;
  /** Bought blueprints, bit = machine type − 14. */
  bp: number;
  /** Loaded room time with someone connected until the next inspection, ms. */
  inspInMs: number;
  /** Kg collected per district since the last inspection. */
  readonly kg: number[];
  /** Collected kg per game day, manual vs robot (120), oldest first, last 10. */
  readonly days: DayRow[];
  /** Today's game day (the room sets it every tick). */
  day = 1;
  /** Bit d = district d celebrated (141, Phase I; never re-armed). */
  cleared = 0;
  /** Sold at the scale, team-wide (145): [dustG, seedG, cans incl. crushed, ironG, copperG]; only grows. */
  readonly sold: [number, number, number, number, number] = [0, 0, 0, 0, 0];
  #coins: CoinRow[] = [];
  #sentFunds: number | null = null;
  #sentLife: number | null = null;
  #sentBp: number | null = null;
  #sentGrid = '';
  #sentInsp = '';
  #sentInspAt = 0;
  #sentEpoch = -1;
  #rowsSentAt = -Infinity;

  constructor(battWh: number, dieselL: number, genOn: boolean, bp: number, inspInMs: number, kg: number[], days: DayRow[] = []) {
    this.grid = new PowerGrid(battWh, dieselL, genOn);
    this.bp = bp;
    this.inspInMs = inspInMs;
    this.kg = kg;
    this.days = days;
  }

  /** The stored `economy` key, each field parsed on its own (defaults: full battery, 20 L, off, none, 30 min, zeros). */
  static restore(value: unknown): Economy {
    const v = isPlainObject(value) ? value : {};
    const kgRaw = Array.isArray(v['kg']) ? v['kg'] : [];
    const bp = v['bp'];
    const economy = new Economy(
      clampOr(v['battWh'], 0, POWER.batteryWh, POWER.batteryWh),
      clampOr(v['dieselL'], 0, POWER.tankL, POWER.startDieselL),
      v['genOn'] === true,
      typeof bp === 'number' && Number.isInteger(bp) && bp >= 0 && bp <= MAX_BP ? bp : 0,
      clampOr(v['inspInMs'], 0, INSPECT_MS, INSPECT_MS),
      Array.from({ length: DISTRICTS }, (_, d) => clampOr(kgRaw[d], 0, MAX_KG, 0)),
      parseDays(v['days'])
    );
    const cleared = v['cleared'];
    economy.cleared = typeof cleared === 'number' && Number.isInteger(cleared) && cleared >= 0 && cleared < 1 << DISTRICTS ? cleared : 0;
    const sold = v['sold'];
    if (Array.isArray(sold) && sold.length === economy.sold.length && sold.every((n) => isNum(n) && n >= 0 && n <= MAX_SOLD)) {
      sold.forEach((n: number, i) => { economy.sold[i] = n; });
    }
    return economy;
  }

  record(): Record<string, unknown> {
    const g = this.grid;
    return { v: ECONOMY_VERSION, battWh: g.battWh, dieselL: g.dieselL, genOn: g.genOn, bp: this.bp, inspInMs: this.inspInMs, kg: [...this.kg], days: this.days.map((d): DayRow => [...d]), cleared: this.cleared, sold: [...this.sold] };
  }

  /** Credits kg collected in `district` towards its quota (86) and today's manual / robot analytics (120). */
  credit(district: number, kg: number, robot = false): void {
    if (!(kg > 0)) return;
    if (district >= 0 && district < DISTRICTS) this.kg[district] = (this.kg[district] ?? 0) + kg;
    let today = this.days.at(-1);
    // A reset clock (day going back) starts a fresh history, so the chart never runs backwards.
    if (today && this.day < today[0]) this.days.length = 0;
    today = this.days.at(-1);
    if (today?.[0] !== this.day) {
      today = [this.day, 0, 0];
      this.days.push(today);
      if (this.days.length > FLEET_DAYS) this.days.splice(0, this.days.length - FLEET_DAYS);
    }
    today[robot ? 2 : 1] += kg;
  }

  /** `fleet_stats` rows, kg to 0.01. */
  fleetDays(): DayRow[] {
    return this.days.map(([day, manual, robot]): DayRow => [day, Math.round(manual * 100) / 100, Math.round(robot * 100) / 100]);
  }

  /** Counts a weighed load into `sold` (jackpots are not a class). */
  addSold(load: Load): void {
    const add = [load.dustG, load.seedG, load.cans + load.crushed, load.ironG, load.copperG];
    add.forEach((n, i) => { this.sold[i] = (this.sold[i] ?? 0) + n; });
  }

  /** `fleet_stats.sold`: [dustKg, seedKg, cans, ironKg, copperKg], kg to 0.01. */
  soldRow(): [number, number, number, number, number] {
    const kg = (g: number): number => Math.round(g / 10) / 100;
    const [dust, seed, cans, iron, copper] = this.sold;
    return [kg(dust), kg(seed), cans, kg(iron), kg(copper)];
  }

  addCoins(coins: readonly CoinRow[]): void {
    this.#coins.push(...coins);
  }

  /**
   * Counts the inspector down while someone is connected; at 0 fines every unlocked district (with a
   * quota) below its effective quota. Returns the visit's results and total fine, or null.
   */
  tickInspector(dtMs: number, connected: number, unlocked: ReadonlySet<number>): { results: Array<[number, number, number, number]>; fine: number } | null {
    if (connected < 1) return null;
    this.inspInMs -= dtMs;
    if (this.inspInMs > 0) return null;
    const results: Array<[number, number, number, number]> = [];
    let fine = 0;
    for (let d = 0; d < DISTRICTS; d++) {
      const quota = effectiveQuota(d, connected);
      if (!unlocked.has(d) || (QUOTA_BASE_KG[d] ?? 0) <= 0) continue;
      const kg = Math.round(this.kg[d] ?? 0);
      const f = (this.kg[d] ?? 0) < quota ? FINE_FT : 0;
      fine += f;
      results.push([d, quota, kg, f]);
    }
    this.kg.fill(0);
    this.inspInMs = INSPECT_MS;
    return { results, fine };
  }

  inspRow(now: number, connected: number): InspRow {
    return {
      at: now + Math.max(0, Math.round(this.inspInMs)),
      kg: this.kg.map((k) => Math.round(k)),
      quota: QUOTA_BASE_KG.map((_, d) => effectiveQuota(d, connected))
    };
  }

  initPayload(funds: number, now: number, connected: number): EconomyInit {
    return { funds, bp: this.bp, grid: this.grid.row(), lme: lmeRow(lmeEpoch(now)), insp: this.inspRow(now, connected) };
  }

  /**
   * The coalesced update of this tick, or null: `funds` / `life` / `bp` on change, `grid` and `insp`
   * at most once a second and only on change (`insp.at` drifting > 1 s counts), `lme` on a new epoch, coins.
   */
  takeUpdate(now: number, funds: number, life: number, connected: number): EconomyUpdate | null {
    const update: EconomyUpdate = { t: now };
    if (funds !== this.#sentFunds) update.funds = this.#sentFunds = funds;
    if (life !== this.#sentLife) update.life = this.#sentLife = life;
    if (this.bp !== this.#sentBp) update.bp = this.#sentBp = this.bp;
    const epoch = lmeEpoch(now);
    if (epoch !== this.#sentEpoch) {
      this.#sentEpoch = epoch;
      update.lme = lmeRow(epoch);
    }
    if (now - this.#rowsSentAt >= POWER.stepMs) {
      const grid = this.grid.row();
      const gridKey = JSON.stringify(grid);
      const insp = this.inspRow(now, connected);
      const inspKey = JSON.stringify([insp.kg, insp.quota]);
      if (gridKey !== this.#sentGrid) {
        update.grid = grid;
        this.#sentGrid = gridKey;
        this.#rowsSentAt = now;
      }
      if (inspKey !== this.#sentInsp || Math.abs(insp.at - this.#sentInspAt) > POWER.stepMs) {
        update.insp = insp;
        this.#sentInsp = inspKey;
        this.#sentInspAt = insp.at;
        this.#rowsSentAt = now;
      }
    }
    if (this.#coins.length > 0) {
      update.coins = this.#coins;
      this.#coins = [];
    }
    return Object.keys(update).length > 1 ? update : null;
  }
}

/** The stored `days`; anything malformed → no history. */
function parseDays(value: unknown): DayRow[] {
  if (!Array.isArray(value) || value.length > FLEET_DAYS) return [];
  const rows: DayRow[] = [];
  for (const row of value) {
    if (!Array.isArray(row) || row.length !== 3 || !Number.isInteger(row[0]) || !isNum(row[0]) || row[0] < 1 || !isNum(row[1]) || !isNum(row[2])) return [];
    if (row[1] < 0 || row[2] < 0 || row[1] > MAX_KG || row[2] > MAX_KG) return [];
    if (rows.length > 0 && row[0] <= (rows.at(-1)?.[0] ?? 0)) return [];
    rows.push([row[0], row[1], row[2]]);
  }
  return rows;
}
