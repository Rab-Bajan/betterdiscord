// Robot pathfinding (113): A* over the junction graph of `mainRoadSegments()` (hex centres + yard gates),
// built once per process, with straight legs on and off the network. No navmesh.
import { mainRoadSegments } from '../city/roads.ts';
import { ROBOT } from './tables.ts';

export interface RoadGraph {
  nodes: Array<[number, number]>;
  /** Neighbour node indices per node. */
  adj: number[][];
  edges: number;
}

export interface RouteWorld {
  /** False inside a locked district. */
  isOpen(x: number, z: number): boolean;
  /** The robot body walks straight from a to b unhindered (open path, no collider). */
  clear(ax: number, az: number, bx: number, bz: number): boolean;
}

let graph: RoadGraph | null = null;
/** Junction waypoints sit this far right of the node (every hex centre has a beacon pole); also the stand-off of the entry legs, m. */
export const NODE_OFFSET_M = 1.5;
/** Entry / exit legs: only the 4 nearest open nodes within 60 m are tried (bounds a route to a few short sweeps). */
const ENTRY_NODES = 4;
const ENTRY_MAX_M = 60;
/** Side offsets of the one-bend detour of a short route, m. */
const DETOUR_M: readonly number[] = [4, -4, 8, -8, 12, -12];

export function roadGraph(): RoadGraph {
  if (graph) return graph;
  const nodes: Array<[number, number]> = [];
  const adj: number[][] = [];
  const nodeOf = ([x, z]: [number, number]): number => {
    const found = nodes.findIndex(([nx, nz]) => Math.hypot(nx - x, nz - z) < 1e-6);
    if (found >= 0) return found;
    nodes.push([x, z]);
    adj.push([]);
    return nodes.length - 1;
  };
  const segments = mainRoadSegments();
  for (const s of segments) {
    const a = nodeOf(s.a);
    const b = nodeOf(s.b);
    adj[a]?.push(b);
    adj[b]?.push(a);
  }
  graph = { nodes, adj, edges: segments.length };
  return graph;
}

/** Distance from (x, z) to the nearest road segment, m. */
export function roadDistance(x: number, z: number): number {
  const g = roadGraph();
  let best = Infinity;
  g.adj.forEach((ns, a) => {
    for (const b of ns) {
      if (b < a) continue;
      const [ax, az] = g.nodes[a] ?? [0, 0];
      const [bx, bz] = g.nodes[b] ?? [0, 0];
      const dx = bx - ax;
      const dz = bz - az;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
      best = Math.min(best, Math.hypot(x - ax - t * dx, z - az - t * dz));
    }
  });
  return best;
}

/** Of the 4 nearest open nodes within 60 m, the first that a straight clear leg (to its 1.5 m stand-off) joins, or −1. */
function entryNode(g: RoadGraph, world: RouteWorld, x: number, z: number, toNode: boolean): number {
  const order = g.nodes.map((n, i) => ({ i, d: Math.hypot(n[0] - x, n[1] - z) }))
    .filter(({ i, d }) => d <= ENTRY_MAX_M && world.isOpen(g.nodes[i]?.[0] ?? 0, g.nodes[i]?.[1] ?? 0))
    .sort((a, b) => a.d - b.d).slice(0, ENTRY_NODES);
  for (const { i, d } of order) {
    const [nx, nz] = g.nodes[i] ?? [0, 0];
    const k = d > NODE_OFFSET_M ? (d - NODE_OFFSET_M) / d : 0;
    const sx = x + (nx - x) * k;
    const sz = z + (nz - z) * k;
    if (toNode ? world.clear(x, z, sx, sz) : world.clear(sx, sz, x, z)) return i;
  }
  return -1;
}

/** Node waypoints shifted 1.5 m to the right of the travel direction (in → out bisector), clear of the beacon poles. */
function offsetPath(points: Array<[number, number]>, nodes: number): Array<[number, number]> {
  return points.map((p, i) => {
    if (i < 1 || i > nodes) return p;
    const a = points[i - 1] ?? p;
    const b = points[i + 1] ?? p;
    const unit = (dx: number, dz: number): [number, number] => {
      const l = Math.hypot(dx, dz) || 1;
      return [dx / l, dz / l];
    };
    const [ix, iz] = unit(p[0] - a[0], p[1] - a[1]);
    const [ox, oz] = unit(b[0] - p[0], b[1] - p[1]);
    let [dx, dz] = unit(ix + ox, iz + oz);
    if (Math.hypot(ix + ox, iz + oz) < 1e-6) [dx, dz] = [ix, iz];
    // Right of heading (dx, dz) in x/z (y up): (−dz, dx).
    return [p[0] - dz * NODE_OFFSET_M, p[1] + dx * NODE_OFFSET_M];
  });
}

/**
 * Waypoints from `from` to `to` (the last one is `to`), or null when no route exists: a short (< 30 m)
 * clear straight line is `[to]` (blocked: one bend 4..12 m to the side, if that is clear); otherwise the nearest reachable node → A* (euclidean, locked nodes
 * skipped) → the nearest node that reaches `to` → `to`, each node waypoint 1.5 m right of the junction (`graph` false: no A*).
 */
export function route(from: { x: number; z: number }, to: { x: number; z: number }, world: RouteWorld, graph = true): Array<[number, number]> | null {
  // An end inside a collider (a pattern corner in a building) has no route: refuse before any long sweep.
  if (!world.clear(from.x, from.z, from.x, from.z) || !world.clear(to.x, to.z, to.x, to.z)) return null;
  const d = Math.hypot(to.x - from.x, to.z - from.z);
  if (d < ROBOT.directM) {
    if (world.clear(from.x, from.z, to.x, to.z)) return [[to.x, to.z]];
    // A short leg blocked by a building (Béla behind a hopper): one bend at the midpoint, 4..12 m to either side.
    const mx = (from.x + to.x) / 2;
    const mz = (from.z + to.z) / 2;
    for (const k of DETOUR_M) {
      const bx = mx - ((to.z - from.z) / (d || 1)) * k;
      const bz = mz + ((to.x - from.x) / (d || 1)) * k;
      if (world.isOpen(bx, bz) && world.clear(from.x, from.z, bx, bz) && world.clear(bx, bz, to.x, to.z)) return [[bx, bz], [to.x, to.z]];
    }
  }
  if (!graph) return null;
  const g = roadGraph();
  const start = entryNode(g, world, from.x, from.z, true);
  const goal = entryNode(g, world, to.x, to.z, false);
  if (start < 0 || goal < 0) return null;
  const node = (i: number): [number, number] => g.nodes[i] ?? [0, 0];
  const h = (i: number): number => Math.hypot(node(i)[0] - node(goal)[0], node(i)[1] - node(goal)[1]);
  const gScore = new Map<number, number>([[start, 0]]);
  const prev = new Map<number, number>();
  const open = new Set<number>([start]);
  const closed = new Set<number>();
  while (open.size > 0) {
    let cur = -1;
    let best = Infinity;
    for (const i of open) {
      const f = (gScore.get(i) ?? Infinity) + h(i);
      if (f < best) {
        best = f;
        cur = i;
      }
    }
    if (cur === goal) break;
    open.delete(cur);
    closed.add(cur);
    for (const n of g.adj[cur] ?? []) {
      if (closed.has(n) || !world.isOpen(node(n)[0], node(n)[1])) continue;
      const tentative = (gScore.get(cur) ?? Infinity) + Math.hypot(node(n)[0] - node(cur)[0], node(n)[1] - node(cur)[1]);
      if (tentative >= (gScore.get(n) ?? Infinity)) continue;
      gScore.set(n, tentative);
      prev.set(n, cur);
      open.add(n);
    }
  }
  if (!gScore.has(goal)) return null;
  const path: Array<[number, number]> = [];
  for (let i: number | undefined = goal; i !== undefined; i = prev.get(i)) path.unshift(node(i));
  const nodes = path.length;
  return offsetPath([[from.x, from.z], ...path, [to.x, to.z]], nodes).slice(1);
}
