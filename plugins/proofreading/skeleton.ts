/**
 * One skeleton as the page holds it: a tree of nodes, changed as the
 * service's answers say, with what moving about in it needs.
 */
import type { EditResult, SkeletonData, Step, SynapseLink, Vec3 } from "./client.js";

export interface Node {
  id: number;
  /** 0 for the root. */
  parent: number;
  xyz: Vec3;
  radius: number;
  confidence: number;
  tags: string[];
}

/** Tags that say a branch really stops there (the service's list, which is CATMAID's). */
export const CLOSED = new Set(["ends", "not a branch", "uncertain end", "uncertain continuation", "soma"]);
export const ENDS = "ends";

export const distance = (a: ArrayLike<number>, b: ArrayLike<number>) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

export class Skeleton {
  readonly id: string;
  readonly nodes = new Map<number, Node>();
  /** Nodes somebody has looked at. */
  readonly reviewed: Set<number>;
  /** The project's last edit this shows. */
  lastOp: number;
  /** Its nodes' links to synapses. */
  synapses: SynapseLink[];
  private kids: Map<number, number[]> | undefined;

  constructor(data: SkeletonData) {
    this.id = data.id;
    this.lastOp = data.last_op;
    data.nodes.forEach((id, i) =>
      this.nodes.set(id, {
        id,
        parent: data.parents[i],
        xyz: data.positions.slice(3 * i, 3 * i + 3) as Vec3,
        radius: data.radii[i],
        confidence: data.confidence[i],
        tags: [],
      }),
    );
    for (const [label, at] of Object.entries(data.tags)) for (const n of at) this.nodes.get(n)?.tags.push(label);
    this.synapses = data.synapses ?? [];
    this.reviewed = new Set(Object.values(data.reviewed).flat());
  }

  get root(): number | undefined {
    for (const n of this.nodes.values()) if (n.parent === 0) return n.id;
    return undefined;
  }

  children(id: number): number[] {
    if (this.kids === undefined) {
      this.kids = new Map();
      for (const n of this.nodes.values()) {
        const at = this.kids.get(n.parent);
        if (at === undefined) this.kids.set(n.parent, [n.id]);
        else at.push(n.id);
      }
    }
    return this.kids.get(id) ?? [];
  }

  /**
   * Makes the change the service made; false when this copy cannot (the
   * edit joined or cut skeletons, or others edited in between): read it again.
   */
  apply(step: Step, result: EditResult): boolean {
    if (result.op !== this.lastOp + 1 || (result.skeleton !== undefined && result.skeleton !== this.id)) return false;
    const { nodes } = this;
    switch (step.do) {
      case "create":
      case "insert": {
        if (result.node === undefined || step.parent === "last") return false;
        nodes.set(result.node, { id: result.node, parent: step.parent ?? 0, xyz: step.xyz, radius: step.radius ?? 0, confidence: step.confidence ?? 5, tags: [] });
        if (step.do === "insert") for (const c of step.children) nodes.get(c)!.parent = result.node;
        break;
      }
      case "move":
        nodes.get(step.id)!.xyz = step.xyz;
        break;
      case "delete": {
        if (result.skeleton_removed) return false;
        const gone = nodes.get(step.id);
        // A root's removal chooses a new one: the service knows which.
        if (gone === undefined || gone.parent === 0) return false;
        for (const c of this.children(step.id)) nodes.get(c)!.parent = gone.parent;
        nodes.delete(step.id);
        this.synapses = this.synapses.filter((s) => s.node !== step.id);
        this.reviewed.delete(step.id);
        break;
      }
      case "set": {
        const n = nodes.get(step.id)!;
        if (step.radius !== undefined) n.radius = step.radius;
        if (step.confidence !== undefined) n.confidence = step.confidence;
        break;
      }
      case "tag": {
        const n = nodes.get(step.id)!;
        n.tags = n.tags.filter((t) => t !== step.label);
        if (step.on) n.tags.push(step.label);
        break;
      }
      default:
        return false;
    }
    this.kids = undefined;
    this.lastOp = result.op;
    return true;
  }

  /** The node nearest to a place. */
  nearest(at: Vec3): Node | undefined {
    let best: Node | undefined;
    let least = Infinity;
    for (const n of this.nodes.values()) {
      const d = distance(n.xyz, at);
      if (d < least) [best, least] = [n, d];
    }
    return best;
  }

  /** The link nearest to a place, as its child's id. */
  nearestLink(at: Vec3): { child: number; parent: number } | undefined {
    let best: { child: number; parent: number } | undefined;
    let least = Infinity;
    for (const n of this.nodes.values()) {
      const p = this.nodes.get(n.parent);
      if (p === undefined) continue;
      const along = n.xyz.map((v, k) => p.xyz[k] - v);
      const size = along.reduce((s, v) => s + v * v, 0);
      const t = size === 0 ? 0 : Math.min(1, Math.max(0, along.reduce((s, v, k) => s + v * (at[k] - n.xyz[k]), 0) / size));
      const d = distance(n.xyz.map((v, k) => v + t * along[k]), at);
      if (d < least) [best, least] = [{ child: n.id, parent: p.id }, d];
    }
    return best;
  }

  /** From a node to the root, itself first. */
  pathToRoot(id: number): number[] {
    const out: number[] = [];
    const seen = new Set<number>();
    for (let n = this.nodes.get(id); n !== undefined && !seen.has(n.id); n = this.nodes.get(n.parent)) {
      seen.add(n.id);
      out.push(n.id);
    }
    return out;
  }

  /** The next node, away from the root, that branches or ends (`forward`), or towards it that branches or is the root. */
  nextBranch(id: number, forward: boolean): number {
    let at = id;
    for (;;) {
      const next = forward ? this.children(at)[0] : this.nodes.get(at)?.parent;
      if (!next || !this.nodes.has(next)) return at;
      at = next;
      if (this.children(at).length !== 1) return at;
    }
  }

  /** Ends nobody has said are ends: the tips, and the root when one branch leaves it. */
  openEnds(): number[] {
    const out: number[] = [];
    for (const n of this.nodes.values()) {
      const links = this.children(n.id).length + (this.nodes.has(n.parent) ? 1 : 0);
      if (links <= 1 && !n.tags.some((t) => CLOSED.has(t.toLowerCase()))) out.push(n.id);
    }
    return out;
  }

  /** The nearest open end to a node, other than itself. */
  nextOpenEnd(id: number | undefined): number | undefined {
    const from = id === undefined ? undefined : this.nodes.get(id);
    const ends = this.openEnds().filter((n) => n !== id);
    if (from === undefined) return ends[0];
    return ends.sort((a, b) => distance(this.nodes.get(a)!.xyz, from.xyz) - distance(this.nodes.get(b)!.xyz, from.xyz))[0];
  }

  /** Its cable, in nm. */
  length(): number {
    let sum = 0;
    for (const n of this.nodes.values()) {
      const p = this.nodes.get(n.parent);
      if (p !== undefined) sum += distance(n.xyz, p.xyz);
    }
    return sum;
  }

  /** At most `most` nodes to draw: all, or those nearest to `centre`. */
  shown(most: number, centre?: Vec3): Node[] {
    const all = [...this.nodes.values()];
    if (all.length <= most) return all;
    const c = centre ?? all[0].xyz;
    return all
      .map((n) => ({ n, d: distance(n.xyz, c) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, most)
      .map((x) => x.n);
  }
}
