// Room host and guest permissions (plan I.2 / I.3 / I.6, spec 148). Pure: the room owns one RoomSecurity,
// persisted as the optional `state_json.security` key (state_json stays v4). Owner keys never leave the server.
import { isPlainObject } from '../../core/validation/isPlainObject.ts';
import { isBeltLike } from './logistics/tables.ts';

export const SECURITY_VERSION = 1;
/** Stored names and keys are cut to this length. */
export const SECURITY_MAX_CHARS = 80;
/** Player keys are stored whole (never cut, or they would stop matching); a longer key is not stored at all. */
export const SECURITY_MAX_KEY_CHARS = 200;
/** I.1 defaults (open = the behaviour before Phase I). */
export const SECURITY_DEFAULTS = Object.freeze({ guestBuild: true, ignitionLock: false, protectBelts: false, guestRobots: true });
export const SECURITY_TOGGLES = Object.freeze(['guestBuild', 'ignitionLock', 'protectBelts', 'guestRobots'] as const);
export type SecurityToggle = (typeof SECURITY_TOGGLES)[number];

export interface Owner {
  key: string;
  name: string;
}

export interface RoomSecurity extends Record<SecurityToggle, boolean> {
  /** `acc:<accountId>` of the host, null until the first authenticated player joins. */
  hostKey: string | null;
  hostName: string | null;
  /** Vehicle id → buyer (the "ignition key", 146). */
  owners: Map<number, Owner>;
}

/** `init_state.security` / `miskolc:security_update`. `hostId` 0: host offline or none. */
export interface SecurityPayload extends Record<SecurityToggle, boolean> {
  hostId: number;
  hostName: string | null;
  owners: Array<[number, string]>;
}

/** What the rules need of a player. */
export interface SecurityActor {
  key: string;
}

/** The key rights are recorded under: an account's `acc:` key only (a guest name can be claimed by anyone), null otherwise. */
export const storableKey = (player: { key: string; accountId: string | null }): string | null =>
  isStorableKey(player.key) && player.accountId !== null ? player.key : null;
export const isStorableKey = (key: unknown): key is string =>
  typeof key === 'string' && key.startsWith('acc:') && key.length > 4 && key.length <= SECURITY_MAX_KEY_CHARS;

export const freshSecurity = (): RoomSecurity => ({ hostKey: null, hostName: null, ...SECURITY_DEFAULTS, owners: new Map() });

export const isHost = (sec: RoomSecurity, player: SecurityActor): boolean => sec.hostKey !== null && sec.hostKey === player.key;
export const canBuild = (sec: RoomSecurity, player: SecurityActor): boolean => sec.guestBuild || isHost(sec, player);
/** Belt protection: a belt-like structure goes only by its builder or the host (`by` null: host only). */
export const canDelete = (sec: RoomSecurity, player: SecurityActor, st: { type: number; by: string | null }): boolean =>
  !sec.protectBelts || !isBeltLike(st.type) || isHost(sec, player) || (st.by !== null && st.by === player.key);
/** Ignition lock: the driver seat only for the owner or the host (no owner: host only). */
export const canDrive = (sec: RoomSecurity, player: SecurityActor, vehicleId: number): boolean =>
  !sec.ignitionLock || isHost(sec, player) || sec.owners.get(vehicleId)?.key === player.key;
export const canCommand = (sec: RoomSecurity, player: SecurityActor): boolean => sec.guestRobots || isHost(sec, player);

export function securityPayload(sec: RoomSecurity, hostId: number): SecurityPayload {
  return {
    hostId, hostName: sec.hostName, guestBuild: sec.guestBuild, ignitionLock: sec.ignitionLock, protectBelts: sec.protectBelts, guestRobots: sec.guestRobots,
    owners: [...sec.owners].sort((a, b) => a[0] - b[0]).map(([id, o]): [number, string] => [id, o.name])
  };
}

export function encodeSecurity(sec: RoomSecurity): Record<string, unknown> {
  return {
    v: SECURITY_VERSION, hostKey: sec.hostKey, hostName: sec.hostName, guestBuild: sec.guestBuild, ignitionLock: sec.ignitionLock,
    protectBelts: sec.protectBelts, guestRobots: sec.guestRobots,
    owners: [...sec.owners].sort((a, b) => a[0] - b[0]).map(([id, o]) => [id, o.key, o.name])
  };
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v.slice(0, SECURITY_MAX_CHARS) : null);

/**
 * The stored `security` key, each field on its own (absent → default silently, bad → default with a warning).
 * Owners of a vehicle id not in `vehicleIds` (it did not restore) are dropped.
 */
export function parseSecurity(value: unknown, vehicleIds: ReadonlySet<number>): { security: RoomSecurity; warnings: string[] } {
  const security = freshSecurity();
  const warnings: string[] = [];
  if (value === null || value === undefined) return { security, warnings };
  if (!isPlainObject(value)) return { security, warnings: ['security is not an object'] };
  const field = (key: string, ok: boolean): boolean => {
    if (!ok && value[key] !== undefined && value[key] !== null) warnings.push(`security.${key} invalid`);
    return ok;
  };
  const hostKey = value['hostKey'];
  if (field('hostKey', isStorableKey(hostKey)) && isStorableKey(hostKey)) {
    security.hostKey = hostKey;
    security.hostName = text(value['hostName']);
  }
  for (const toggle of SECURITY_TOGGLES) {
    const v = value[toggle];
    if (field(toggle, typeof v === 'boolean') && typeof v === 'boolean') security[toggle] = v;
  }
  const owners = value['owners'];
  if (field('owners', Array.isArray(owners)) && Array.isArray(owners)) {
    for (const row of owners) {
      const [id, key, name] = Array.isArray(row) ? row : [];
      if (typeof id !== 'number' || !Number.isInteger(id) || !isStorableKey(key) || security.owners.has(id)) {
        warnings.push('security owner row invalid');
        continue;
      }
      if (vehicleIds.has(id)) security.owners.set(id, { key, name: text(name) ?? '?' });
    }
  }
  return { security, warnings };
}
