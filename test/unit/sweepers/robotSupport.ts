// Helpers for the Phase G robot tests: a joined world with team money, docks, buying at the workbench,
// commands / free through the service, a cleared debris world and the room's robot update.
import assert from 'node:assert/strict';
import { cityLayout } from '../../../src/modules/sweepers/city/cityLayout.ts';
import { TYPE } from '../../../src/modules/sweepers/logistics/tables.ts';
import type { RobotCommand } from '../../../src/modules/sweepers/payloads.ts';
import type { Robot } from '../../../src/modules/sweepers/robots/RobotWorld.ts';
import { ROOM, world } from './logisticsSupport.ts';
import { paint } from './debrisSupport.ts';

export const OFFICE = cityLayout().landmarks.office;
/** A dock beside the landmark hopper (its funnel point (14, 14) is in the intake). */
export const HOPPER_DOCK = { x: 14, z: 16 };
/** Open ground east of the yard, by the road to Avas (z = 0). */
export const LAB_DOCK = { x: 50, z: -10 };

export function rworld(open = true) {
  const w = world(open);
  w.room.teamFunds = 10_000_000;
  w.room.robotChance = () => false;
  w.room.robotRandom = () => 0.5;
  const robots = w.room.robots;
  /** Places a dock (rot 0) standing 3 m south of it; returns the structure id. */
  const dock = (x: number, z: number, rot = 0): number => {
    w.at(x, z + 3);
    return w.place(TYPE.dock, x, z, rot);
  };
  /** Buys `type` at the workbench (the player walks back to where it was). */
  const buy = (type: number, socket = 's1'): Robot => {
    const p = w.room.bySocket(socket);
    assert.ok(p);
    const pose = p.pose;
    p.pose = { ...pose, x: OFFICE.x, z: OFFICE.z + 3 };
    const before = new Set(robots.robots.keys());
    w.service.buyUpgrade(socket, { channelId: ROOM, item: 'robot', tier: type });
    p.pose = pose;
    const id = [...robots.robots.keys()].find((k) => !before.has(k));
    const r = id === undefined ? undefined : robots.robots.get(id);
    assert.ok(r, `robot type ${type}`);
    return r;
  };
  const upgrade = (tier: number): void => {
    const p = w.player;
    const pose = p.pose;
    p.pose = { ...pose, x: OFFICE.x, z: OFFICE.z + 3 };
    w.service.buyUpgrade('s1', { channelId: ROOM, item: 'robotUpg', tier });
    p.pose = pose;
  };
  const cmd = (id: number, command: RobotCommand['cmd'], zone?: RobotCommand['zone'], socket = 's1') =>
    w.service.robotCommand(socket, zone ? { channelId: ROOM, id, cmd: command, zone } : { channelId: ROOM, id, cmd: command });
  const free = (id: number, socket = 's1') => w.service.robotAction(socket, { channelId: ROOM, id, kind: 'free' });
  /** Removes every item and empties every cell within `radius` of (x, z). */
  const clear = (x: number, z: number, radius: number): void => {
    for (const { item } of w.room.debris.itemsNear(x, z, radius)) w.room.debris.remove(item.id);
    paint(w.room.debris, x, z, radius, 0);
  };
  /** Moves the player far away (no avoidance, no reach). */
  const away = (): void => w.at(-200, -200);
  return { ...w, robots, dock, buy, upgrade, cmd, free, clear, away };
}
