/**
 * Measures of a network, by the Brain Connectivity Toolbox's rules (Rubinov
 * and Sporns, 2010), for weighted links without direction.  Weights are
 * taken against the largest; a strong link is a short way (1 / weight).
 * Pure: ./connect_worker.ts runs it.
 */

/** Which links count: the strongest `share` of those there could be, or those of at least `least`. */
export interface Kept {
  share?: number;
  least?: number;
}

/** The links kept, both halves the same, none from a region to itself, none negative or missing. */
export function links(matrix: ArrayLike<number>, n: number, kept: Kept): Float64Array {
  const out = new Float64Array(n * n);
  const all: [weight: number, i: number, j: number][] = [];
  for (let i = 0; i < n; ++i) {
    for (let j = i + 1; j < n; ++j) {
      const w = matrix[i * n + j];
      if (w > 0 && (kept.least === undefined || w >= kept.least)) all.push([w, i, j]);
    }
  }
  if (kept.share !== undefined) {
    all.sort((a, b) => b[0] - a[0]);
    all.length = Math.min(all.length, Math.round((kept.share * n * (n - 1)) / 2));
  }
  for (const [w, i, j] of all) out[i * n + j] = out[j * n + i] = w;
  return out;
}

export interface Measures {
  /** One a region. */
  regions: {
    /** Links, and their weights added up. */
    degree: Float64Array;
    strength: Float64Array;
    /** How strongly a region's neighbours are linked to one another (Onnela's), 0 to 1. */
    clustering: Float64Array;
    /** The share of the shortest ways between two others that pass through it. */
    betweenness: Float64Array;
    /** Which group it is in, from 1, the largest group first. */
    group: Float64Array;
    /** How evenly its links are spread over the groups: 0, all in one. */
    participation: Float64Array;
  };
  whole: {
    links: number;
    /** Of the links there could be. */
    density: number;
    transitivity: number;
    /** The mean of 1 / the way between every two; 0 for two not joined. */
    efficiency: number;
    /** The mean way between two that are joined. */
    path: number;
    /** How much more weight lies within the groups than chance would put there. */
    modularity: number;
    groups: number;
    /** Regions with no link. */
    alone: number;
  };
}

/** The regions each is linked to. */
const neighbours = (w: Float64Array, n: number): Int32Array[] =>
  Array.from({ length: n }, (_, i) => {
    const out: number[] = [];
    for (let j = 0; j < n; ++j) if (w[i * n + j] > 0) out.push(j);
    return Int32Array.from(out);
  });

/** The shortest ways from every region, and how many of them pass through each (both directions). */
function ways(w: Float64Array, n: number): { sum: number; inverse: number; joined: number; through: Float64Array } {
  const next = neighbours(w, n);
  const through = new Float64Array(n);
  let [sum, inverse, joined] = [0, 0, 0];
  const far = new Float64Array(n);
  const ways = new Float64Array(n);
  const owed = new Float64Array(n);
  const done = new Uint8Array(n);
  for (let s = 0; s < n; ++s) {
    far.fill(Infinity);
    ways.fill(0);
    owed.fill(0);
    done.fill(0);
    far[s] = 0;
    ways[s] = 1;
    const order: number[] = [];
    const before: number[][] = Array.from({ length: n }, () => []);
    for (;;) {
      let v = -1;
      for (let i = 0; i < n; ++i) if (done[i] === 0 && far[i] < Infinity && (v < 0 || far[i] < far[v])) v = i;
      if (v < 0) break;
      done[v] = 1;
      order.push(v);
      for (const u of next[v]) {
        if (done[u] === 1) continue;
        const d = far[v] + 1 / w[v * n + u];
        if (d < far[u]) {
          far[u] = d;
          ways[u] = ways[v];
          before[u] = [v];
        } else if (d === far[u]) {
          ways[u] += ways[v];
          before[u].push(v);
        }
      }
    }
    for (let k = order.length - 1; k > 0; --k) {
      const v = order[k];
      sum += far[v];
      inverse += 1 / far[v];
      ++joined;
      for (const u of before[v]) owed[u] += (ways[u] / ways[v]) * (1 + owed[v]);
      through[v] += owed[v];
    }
  }
  return { sum, inverse, joined, through };
}

/** How much more weight lies within the groups than chance would put there. */
export function modularity(w: Float64Array, n: number, group: ArrayLike<number>): number {
  const strength = new Float64Array(n);
  let total = 0;
  for (let i = 0; i < n * n; ++i) {
    strength[Math.floor(i / n)] += w[i];
    total += w[i];
  }
  if (total === 0) return 0;
  const inside = new Map<number, number>();
  const all = new Map<number, number>();
  for (let i = 0; i < n; ++i) {
    all.set(group[i], (all.get(group[i]) ?? 0) + strength[i]);
    for (let j = 0; j < n; ++j) if (group[i] === group[j]) inside.set(group[i], (inside.get(group[i]) ?? 0) + w[i * n + j]);
  }
  return [...all].reduce((q, [g, s]) => q + (inside.get(g) ?? 0) / total - (s / total) ** 2, 0);
}

/** One round of Louvain's method: regions join the group that gains most until none gains, then groups are taken as regions. */
function louvain(w: Float64Array, n: number, random: () => number): Int32Array {
  let of = Int32Array.from({ length: n }, (_, i) => i);
  let m = w;
  let size = n;
  for (;;) {
    const group = Int32Array.from({ length: size }, (_, i) => i);
    const strength = new Float64Array(size);
    let total = 0;
    for (let i = 0; i < size; ++i) for (let j = 0; j < size; ++j) strength[i] += m[i * size + j];
    for (const s of strength) total += s;
    if (total === 0) return of;
    const held = strength.slice();
    const next = neighbours(m, size);
    const to = new Float64Array(size);
    const order = Array.from({ length: size }, (_, i) => i);
    for (let i = size - 1; i > 0; --i) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    let any = false;
    for (let moved = true, pass = 0; moved && pass < 100; ++pass) {
      moved = false;
      for (const i of order) {
        for (const j of next[i]) if (j !== i) to[group[j]] += m[i * size + j];
        const own = group[i];
        held[own] -= strength[i];
        const gain = (g: number) => to[g] - (held[g] * strength[i]) / total;
        let best = own;
        let most = gain(own);
        for (const j of next[i]) {
          const v = gain(group[j]);
          if (v > most + 1e-12 * total) [best, most] = [group[j], v];
        }
        for (const j of next[i]) to[group[j]] = 0;
        held[best] += strength[i];
        if (best !== own) {
          group[i] = best;
          moved = any = true;
        }
      }
    }
    const place = new Map<number, number>();
    for (const g of group) if (!place.has(g)) place.set(g, place.size);
    of = of.map((g) => place.get(group[g])!);
    if (!any) return of;
    const joined = new Float64Array(place.size ** 2);
    for (let i = 0; i < size; ++i) for (let j = 0; j < size; ++j) joined[place.get(group[i])! * place.size + place.get(group[j])!] += m[i * size + j];
    m = joined;
    size = place.size;
  }
}

/** Groups more linked within than between (Louvain's method, the best of 20 tries, the same every time), numbered from 1, the largest first. */
export function groupsOf(w: Float64Array, n: number): Int32Array {
  let seed = 1;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let best: Int32Array = new Int32Array(n);
  let most = -Infinity;
  for (let k = 0; k < 20; ++k) {
    const g = louvain(w, n, random);
    const q = modularity(w, n, g);
    if (q > most + 1e-12) [best, most] = [g, q];
  }
  const sizes = new Map<number, number>();
  for (const g of best) sizes.set(g, (sizes.get(g) ?? 0) + 1);
  const rank = new Map([...sizes].sort((a, b) => b[1] - a[1]).map(([g], i) => [g, i + 1]));
  return best.map((g) => rank.get(g)!);
}

/** `w` from `links`. `group`: the regions' groups, where they are known; else they are found. */
export function measures(w: Float64Array, n: number, group: ArrayLike<number> = groupsOf(w, n)): Measures {
  const most = w.reduce((a, b) => Math.max(a, b), 0);
  const m = most > 0 ? w.map((v) => v / most) : w;
  const root = m.map(Math.cbrt);
  const [degree, strength, clustering, participation] = Array.from({ length: 4 }, () => new Float64Array(n));
  let [round, open, count] = [0, 0, 0];
  for (let i = 0; i < n; ++i) {
    const near: number[] = [];
    const to = new Map<number, number>();
    for (let j = 0; j < n; ++j) {
      const v = w[i * n + j];
      if (v === 0) continue;
      near.push(j);
      strength[i] += v;
      to.set(group[j], (to.get(group[j]) ?? 0) + v);
    }
    degree[i] = near.length;
    count += near.length;
    let triangles = 0;
    for (const a of near) for (const b of near) triangles += root[i * n + a] * root[a * n + b] * root[b * n + i];
    const pairs = near.length * (near.length - 1);
    clustering[i] = pairs === 0 ? 0 : triangles / pairs;
    round += triangles;
    open += pairs;
    participation[i] = strength[i] === 0 ? 0 : 1 - [...to.values()].reduce((s, v) => s + (v / strength[i]) ** 2, 0);
  }
  const { sum, inverse, joined, through } = ways(m, n);
  return {
    regions: { degree, strength, clustering, betweenness: through.map((v) => (n > 2 ? v / ((n - 1) * (n - 2)) : 0)), group: Float64Array.from(group), participation },
    whole: {
      links: count / 2,
      density: n > 1 ? count / (n * (n - 1)) : 0,
      transitivity: open === 0 ? 0 : round / open,
      efficiency: n > 1 ? inverse / (n * (n - 1)) : 0,
      path: joined === 0 ? NaN : sum / joined,
      modularity: modularity(w, n, group),
      groups: new Set(Array.from(group)).size,
      alone: degree.filter((d) => d === 0).length,
    },
  };
}
