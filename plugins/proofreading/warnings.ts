/**
 * Places in a skeleton that are worth a look: where it turns back sharply,
 * comes back to itself, jumps, or hangs together by a thin bridge.  From
 * the skeleton alone; each may be right, and is then marked as checked.
 */
import { distance, type Node, type Skeleton } from "./skeleton.js";

export type Fault = "turn" | "loop" | "jump" | "bridge";

export interface Warning {
  kind: Fault;
  node: number;
  /** In words, with its size. */
  text: string;
}

/** The tag of a node somebody has looked at and found right. */
export const CHECKED = "checked";

/** Turning back by more than this, degrees. */
const TURN = 100;
/** A link this many times the usual one. */
const JUMP = 6;
/** Come back near itself: with this many times the usual link between, along the cable. */
const AWAY = 12;
/** A stretch this many times thinner than both sides of it. */
const THIN = 3;

const middle = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1] ?? 0;

export function warningsOf(skeleton: Skeleton): Warning[] {
  const { nodes } = skeleton;
  const links: { child: Node; parent: Node; length: number }[] = [];
  for (const child of nodes.values()) {
    const parent = nodes.get(child.parent);
    if (parent !== undefined) links.push({ child, parent, length: distance(child.xyz, parent.xyz) });
  }
  if (links.length < 4) return [];
  const usual = middle(links.map((l) => l.length));
  const out: (Warning & { size: number })[] = [];
  const say = (kind: Fault, node: Node, size: number, text: string) => {
    if (!node.tags.includes(CHECKED)) out.push({ kind, node: node.id, size, text });
  };

  for (const { child, length } of links) if (usual > 0 && length > JUMP * usual) say("jump", child, length / usual, `Jump: a link ${Math.round(length / usual)} times as long as most`);

  /** The place about two links on from a node: towards the root, or away from it as far as there is one way to go. */
  const on = (from: Node, next: Node): Node => {
    const up = next.id === from.parent;
    let at = next;
    for (let gone = distance(from.xyz, next.xyz); gone < 2 * usual; ) {
      const kids = skeleton.children(at.id);
      const then = up ? nodes.get(at.parent) : kids.length === 1 ? nodes.get(kids[0]) : undefined;
      if (then === undefined) break;
      gone += distance(at.xyz, then.xyz);
      at = then;
    }
    return at;
  };
  const turns = new Map<number, number>();
  for (const n of nodes.values()) {
    const parent = nodes.get(n.parent);
    if (parent === undefined) continue;
    const up = on(n, parent);
    for (const c of skeleton.children(n.id)) {
      const down = on(n, nodes.get(c)!);
      const [p, q] = [up, down].map((e) => e.xyz.map((v, k) => v - n.xyz[k]));
      const size = Math.hypot(...p) * Math.hypot(...q);
      if (size === 0) continue;
      const turn = 180 - (180 / Math.PI) * Math.acos(Math.min(1, Math.max(-1, (p[0] * q[0] + p[1] * q[1] + p[2] * q[2]) / size)));
      if (turn > TURN) turns.set(n.id, Math.max(turn, turns.get(n.id) ?? 0));
    }
  }
  // Of neighbours that all see the same bend, the one that sees it sharpest.
  for (const [id, turn] of turns) {
    const n = nodes.get(id)!;
    const beside = [n.parent, ...skeleton.children(id)].map((b) => [b, turns.get(b) ?? 0]);
    if (beside.every(([b, t]) => t < turn || (t === turn && b > id))) say("turn", n, turn / TURN, `Sharp turn: ${Math.round(turn)}°`);
  }

  for (const { a, b, gap, cable } of returns(skeleton, usual)) say("loop", a, cable / Math.max(gap, usual), `Comes back to itself: node ${b.id} is beside it, ${Math.round(cable / usual)} links away along the cable`);

  for (const { node, times } of bridges(skeleton)) say("bridge", node, times, `Thin bridge: ${times.toFixed(1)} times thinner than on both sides`);

  const order: Fault[] = ["jump", "bridge", "loop", "turn"];
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || b.size - a.size).map(({ kind, node, text }) => ({ kind, node, text }));
}

/** Nodes beside each other in space and far apart along the cable: the nearest pair of each meeting. */
function returns(skeleton: Skeleton, usual: number): { a: Node; b: Node; gap: number; cable: number }[] {
  if (!(usual > 0)) return [];
  const { nodes } = skeleton;
  // Each node's distance to the root, and how deep it is, parents first.
  const depth = new Map<number, number>();
  const cable = new Map<number, number>();
  const root = skeleton.root;
  if (root === undefined) return [];
  depth.set(root, 0);
  cable.set(root, 0);
  const queue = [root];
  for (let i = 0; i < queue.length; ++i) {
    const n = nodes.get(queue[i])!;
    for (const c of skeleton.children(n.id)) {
      depth.set(c, depth.get(n.id)! + 1);
      cable.set(c, cable.get(n.id)! + distance(n.xyz, nodes.get(c)!.xyz));
      queue.push(c);
    }
  }
  const between = (a: Node, b: Node, most: number): number => {
    // Up from the deeper one until they meet; no further than needed.
    let [p, q] = [a.id, b.id];
    const far = cable.get(p)! + cable.get(q)!;
    while (p !== q) {
      if (depth.get(p)! < depth.get(q)!) [p, q] = [q, p];
      if (far - cable.get(p)! - cable.get(q)! > most) return Infinity;
      p = nodes.get(p)!.parent;
      if (!depth.has(p)) return Infinity;
    }
    return far - 2 * cable.get(p)!;
  };
  const cell = 1.5 * usual;
  const grid = new Map<string, Node[]>();
  const of = (n: Node) => n.xyz.map((v) => Math.floor(v / cell));
  for (const id of queue) {
    const n = nodes.get(id)!;
    const key = of(n).join();
    const held = grid.get(key);
    if (held === undefined) grid.set(key, [n]);
    else held.push(n);
  }
  const found: { a: Node; b: Node; gap: number; cable: number }[] = [];
  for (const id of queue) {
    const a = nodes.get(id)!;
    const [x, y, z] = of(a);
    for (let dz = -1; dz <= 1; ++dz)
      for (let dy = -1; dy <= 1; ++dy)
        for (let dx = -1; dx <= 1; ++dx)
          for (const b of grid.get([x + dx, y + dy, z + dz].join()) ?? []) {
            if (b.id <= a.id) continue;
            const gap = distance(a.xyz, b.xyz);
            // Side by side: nearer than two nodes in a row are.
            if (gap > Math.max(0.75 * usual, Math.min(a.radius + b.radius, 1.5 * usual))) continue;
            // (Measured only as far as it takes to know: the way itself is told whole.)
            const reach = between(a, b, Infinity);
            if (reach > AWAY * usual) found.push({ a, b, gap, cable: reach });
          }
  }
  found.sort((p, q) => p.gap - q.gap);
  const kept: typeof found = [];
  for (const f of found) if (!kept.some((k) => distance(k.a.xyz, f.a.xyz) < AWAY * usual)) kept.push(f);
  return kept;
}

/** Stretches much thinner than the cable on both sides of them, at their thinnest. */
function bridges(skeleton: Skeleton): { node: Node; times: number }[] {
  const { nodes } = skeleton;
  const known = [...nodes.values()].filter((n) => n.radius > 0);
  if (known.length < 0.8 * nodes.size || new Set(known.map((n) => n.radius)).size < 3) return [];
  const out: { node: Node; times: number }[] = [];
  // Stretches between branchings and ends, each from its far end up.
  for (const n of nodes.values()) {
    const kids = skeleton.children(n.id).length;
    if (kids === 1 && nodes.has(n.parent)) continue;
    const way: Node[] = [n];
    for (let p = nodes.get(n.parent); p !== undefined; p = nodes.get(p.parent)) {
      way.push(p);
      if (skeleton.children(p.id).length !== 1) break;
    }
    if (way.length < 5) continue;
    // The thickest on each side so far, taken over three nodes, so that one bad measure is no thick side.
    const steady = way.map((_, i) => middle(way.slice(Math.max(0, i - 1), i + 2).map((w) => w.radius)));
    const before: number[] = [];
    const after: number[] = [];
    steady.forEach((r, i) => (before[i] = Math.max(r, before[i - 1] ?? 0)));
    for (let i = way.length - 1; i >= 0; --i) after[i] = Math.max(steady[i], after[i + 1] ?? 0);
    const times = steady.map((r, i) => (r > 0 ? Math.min(before[i], after[i]) / r : 0));
    const most = Math.max(...times);
    if (most < THIN) continue;
    // The middle of the stretch that is as thin.
    const from = times.indexOf(most);
    let to = from;
    while (times[to + 1] === most) ++to;
    out.push({ node: way[(from + to) >> 1], times: most });
  }
  return out;
}
