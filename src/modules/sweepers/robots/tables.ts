// MiskolcSweepers Phase G tables (plan G.1). Protocol order = index: the client hard-codes the same
// tables and the G fixture pins them. Units: metres, kg, Wh (battery) or L (diesel), ms.

/** One robot type (106–108). `energy` is Wh for a battery robot, L of diesel for Rómeó. */
export interface RobotType {
  key: string;
  name: string;
  binKg: number;
  /** Bag slots (Józsi); 0 = a loose bin. */
  bags: number;
  energy: number;
  /** Battery: minutes of active time on a full charge; diesel: null (burns per km). */
  activeMin: number | null;
  mps: number;
  r: number;
  /** Brush width and efficiency; null for Józsi. */
  brush: { widthM: number; eff: number } | null;
  cap: number;
  priceFt: number;
}

export const ROBOT_TYPES: readonly RobotType[] = Object.freeze([
  { key: 'bela', name: 'Robotseprű Béla', binKg: 15, bags: 0, energy: 500, activeMin: 45, mps: 0.4, r: 0.35, brush: { widthM: 0.6, eff: 0.8 }, cap: 2, priceFt: 45_000 },
  { key: 'jozsi', name: 'Autonóm Talicska Józsi', binKg: 160, bags: 8, energy: 1_000, activeMin: 60, mps: 5, r: 0.5, brush: null, cap: 4, priceFt: 95_000 },
  { key: 'romeo', name: 'Ipari Utcaseprő Rómeó', binKg: 400, bags: 0, energy: 20, activeMin: null, mps: 12 / 3.6, r: 0.8, brush: { widthM: 1.2, eff: 0.8 }, cap: 3, priceFt: 380_000 }
]);
export const ROBOT_TYPE_COUNT = ROBOT_TYPES.length;
export const BELA = 0;
export const JOZSI = 1;
export const ROMEO = 2;

export const robotType = (type: number): RobotType => ROBOT_TYPES[type] ?? ROBOT_TYPES[0] ?? {
  key: '', name: '', binKg: 1, bags: 0, energy: 1, activeMin: 1, mps: 0, r: 0.5, brush: null, cap: 0, priceFt: 0
};

/** FSM states (110); index = `RobotRow[5]`. */
export const ROBOT_STATES = Object.freeze([
  'IDLE', 'TRANSIT_TO_SECTOR', 'SWEEPING_PATTERN', 'BIN_FULL_RETURN', 'UNLOADING', 'RECHARGING', 'ERROR_JAMMED', 'FOLLOW_ME', 'RETURN_HOME'
] as const);
export const RS = Object.freeze({ idle: 0, transit: 1, sweeping: 2, binFull: 3, unloading: 4, recharging: 5, jammed: 6, follow: 7, home: 8 } as const);
export type RobotState = (typeof RS)[keyof typeof RS];

/** `RobotRow[8]` flag bits. */
export const RFLAG = Object.freeze({ hazard: 1, blocked: 1 << 1, brushes: 1 << 2, stuck: 1 << 3, dead: 1 << 4, noHopper: 1 << 5, tether: 1 << 6, onDock: 1 << 7 });

/** `AlertRow[1]`; the client voices them (116). */
export const ROBOT_ALERTS = Object.freeze(['binFull', 'jammed', 'lowEnergy', 'zoneClean'] as const);
export const ALERT = Object.freeze({ binFull: 0, jammed: 1, lowEnergy: 2, zoneClean: 3 } as const);

/** Room-wide hardware upgrades (117), bit = tier. */
export const ROBOT_UPGRADES: ReadonlyArray<{ key: string; name: string; ft: number }> = Object.freeze([
  { key: 'solar', name: 'Szolár Tetőpanel', ft: 60_000 },
  { key: 'blades', name: 'Acél Kábelvágó Pengék', ft: 40_000 },
  { key: 'wideBrush', name: 'Szélesített Seprőkeret', ft: 50_000 }
]);
export const UPG = Object.freeze({ solar: 1, blades: 2, wideBrush: 4 } as const);
export const SOLAR_DRAIN_DIV = 1.4;
export const WIDE_BRUSH_M = 2;

/** Rules constants (G.1). */
export const ROBOT = Object.freeze({
  maxId: 15,
  returnAt: 0.8,
  lowEnergy: 0.15,
  commandEnergy: 0.3,
  zoneMinM: 5,
  zoneMaxM: 100,
  corridorM: 6,
  denseKgM2: 8,
  floorKgM2: 0.3,
  jamChance: 0.03,
  avoidM: 1.5,
  reachExtraM: 1.5,
  noProgressM: 0.05,
  noProgressMs: 2_000,
  maxSkips: 3,
  waypointM: 0.3,
  dockM: 0.5,
  unloadMs: 3_000,
  retryMs: 1_000,
  chargeW: 2_000,
  directM: 30,
  belaAreaM: 20,
  followM: 2.5,
  tetherM: 15,
  pickupM: 3,
  dieselTransitLPerKm: 1,
  dieselSweepLPerKm: 2
});

/** Dock (109): structure type 19; the funnel point in dock-local (x, z), rotated with the dock. */
export const DOCK_FUNNEL: readonly [number, number] = Object.freeze([0, -2]);
