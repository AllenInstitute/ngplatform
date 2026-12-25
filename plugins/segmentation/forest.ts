/**
 * A random forest: many decision trees, each grown on its own draw of the
 * examples and looking at a few features at each step, that vote.  The
 * learner of ilastik and of Weka's trainable segmentation, here for the
 * voxels of an image (./classifier.ts) and for whole objects (the object
 * table).  Pure; the same examples and seed give the same forest.
 */

export interface Forest {
  features: number;
  classes: number;
  /** Each tree's first node. */
  roots: number[];
  /** A node's feature, or -1 for a leaf. */
  feature: Int16Array;
  /** Above this, the second of the node's two children. */
  threshold: Float32Array;
  /** A node's first child (the second comes after it), or a leaf's place in `votes`. */
  next: Int32Array;
  /** Each leaf's share of each class. */
  votes: Float32Array;
}

export interface Grown extends Forest {
  /** Each example's votes from the trees that did not see it, class by class. */
  held: Float32Array;
}

/** Numbers from 0 to 1, the same for the same seed (mulberry32). */
export function randomFrom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BINS = 256;

/** The places a feature may be cut at: between its values, at most 255 of them, as many examples from one to the next. */
function cutsOf(values: Float32Array): Float32Array {
  const s = values.slice().sort();
  const out: number[] = [];
  const put = (a: number, b: number) => {
    // The first single-precision number that parts them: the lower one itself when nothing lies between.
    let cut = Math.fround(a + (b - a) / 2);
    if (!(cut < b)) cut = a;
    if (out[out.length - 1] !== cut) out.push(cut);
  };
  let distinct = 1;
  for (let i = 1; i < s.length; ++i) if (s[i] !== s[i - 1]) ++distinct;
  if (distinct <= BINS) {
    for (let i = 1; i < s.length; ++i) if (s[i] !== s[i - 1]) put(s[i - 1], s[i]);
  } else {
    for (let q = 1; q < BINS; ++q) {
      let i = Math.floor((q * s.length) / BINS);
      while (i < s.length && s[i] === s[i - 1]) ++i;
      if (i < s.length) put(s[i - 1], s[i]);
    }
  }
  return Float32Array.from(out);
}

/**
 * Grows a forest from examples: `rows` holds each one's features one after
 * the other, `classes` its class (0 to `count` - 1).  A feature that is not a
 * number counts as below every other.  `from`: the first tree's number,
 * when several workers grow a share each.
 */
export function grow(rows: Float32Array, classes: Uint8Array, count: number, { trees = 100, seed = 1, from = 0 } = {}): Grown {
  const n = classes.length;
  const C = n === 0 ? 0 : rows.length / n;
  const held = new Float32Array(n * count);
  const codes = new Uint8Array(n * C);
  const cuts: Float32Array[] = [];
  for (let c = 0; c < C; ++c) {
    const column = new Float32Array(n);
    for (let i = 0; i < n; ++i) column[i] = rows[i * C + c] === rows[i * C + c] ? rows[i * C + c] : -Infinity;
    const at = cutsOf(column);
    cuts.push(at);
    for (let i = 0; i < n; ++i) {
      let [lo, hi] = [0, at.length];
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (column[i] > at[mid]) lo = mid + 1;
        else hi = mid;
      }
      codes[c * n + i] = lo;
    }
  }
  const tried = Math.max(1, Math.floor(Math.sqrt(C)));
  const roots: number[] = [];
  const feature: number[] = [];
  const threshold: number[] = [];
  const next: number[] = [];
  const votes: number[] = [];
  const weight = new Uint16Array(n);
  const order = new Uint16Array(C);
  const bins = new Float64Array(BINS * count);
  const left = new Float64Array(count);
  const keys = new Uint32Array(64);
  for (let tree = from; tree < from + trees; ++tree) {
    const random = randomFrom(Math.imul(seed, 0x9e3779b1) + Math.imul(tree + 1, 0x85ebca6b));
    weight.fill(0);
    for (let c = 0; c < C; ++c) order[c] = c;
    for (let i = 0; i < n; ++i) ++weight[Math.floor(random() * n)];
    const own = new Uint32Array(n);
    let m = 0;
    for (let i = 0; i < n; ++i) if (weight[i] > 0) own[m++] = i;
    const root = feature.length;
    roots.push(root);
    const node = () => {
      feature.push(-1);
      threshold.push(0);
      next.push(0);
      return feature.length - 1;
    };
    node();
    const todo: [number, number, number][] = [[root, 0, m]];
    while (todo.length > 0) {
      const [at, lo, hi] = todo.pop()!;
      const total = new Float64Array(count);
      let sum = 0;
      for (let i = lo; i < hi; ++i) {
        total[classes[own[i]]] += weight[own[i]];
        sum += weight[own[i]];
      }
      let best = { gain: 0, feature: -1, code: 0 };
      if (total.every((v) => v < sum)) {
        const before = total.reduce((s, v) => s + v * v, 0) / sum;
        /** `right` and `left` hold their classes' weights. */
        const judge = (c: number, code: number, w: number) => {
          let [a, b] = [0, 0];
          for (let k = 0; k < count; ++k) {
            a += left[k] * left[k];
            b += (total[k] - left[k]) ** 2;
          }
          const gain = a / w + b / (sum - w) - before;
          if (gain > best.gain + 1e-12) best = { gain, feature: c, code };
        };
        // A few features, and more only while none of them parts anything.
        for (let t = 0; t < C && (t < tried || best.feature < 0); ++t) {
          const pick = t + Math.floor(random() * (C - t));
          const c = order[pick];
          order[pick] = order[t];
          order[t] = c;
          left.fill(0);
          let w = 0;
          if (hi - lo <= keys.length) {
            const some = keys.subarray(0, hi - lo);
            for (let i = lo; i < hi; ++i) some[i - lo] = (codes[c * n + own[i]] << 16) | (i - lo);
            some.sort();
            for (let i = 0; i < some.length; ++i) {
              const code = some[i] >>> 16;
              if (i > 0 && code !== some[i - 1] >>> 16) judge(c, some[i - 1] >>> 16, w);
              const e = own[lo + (some[i] & 0xffff)];
              left[classes[e]] += weight[e];
              w += weight[e];
            }
          } else {
            const used = cuts[c].length + 1;
            bins.fill(0, 0, used * count);
            for (let i = lo; i < hi; ++i) bins[codes[c * n + own[i]] * count + classes[own[i]]] += weight[own[i]];
            for (let code = 0; code < used - 1; ++code) {
              let here = 0;
              for (let k = 0; k < count; ++k) {
                left[k] += bins[code * count + k];
                here += bins[code * count + k];
              }
              w += here;
              if (here > 0 && w < sum) judge(c, code, w);
            }
          }
        }
      }
      if (best.feature < 0) {
        next[at] = votes.length / count;
        for (let k = 0; k < count; ++k) votes.push(total[k] / sum);
        continue;
      }
      let [i, j] = [lo, hi - 1];
      while (i <= j) {
        if (codes[best.feature * n + own[i]] <= best.code) ++i;
        else {
          [own[i], own[j]] = [own[j], own[i]];
          --j;
        }
      }
      feature[at] = best.feature;
      threshold[at] = cuts[best.feature][best.code];
      const child = node();
      node();
      next[at] = child;
      todo.push([child, lo, i], [child + 1, i, hi]);
    }
    // The examples this tree has not seen.
    for (let e = 0; e < n; ++e) {
      if (weight[e] > 0) continue;
      let at = root;
      while (feature[at] >= 0) at = next[at] + (rows[e * C + feature[at]] > threshold[at] ? 1 : 0);
      for (let k = 0; k < count; ++k) held[e * count + k] += votes[next[at] * count + k];
    }
  }
  return { features: C, classes: count, roots, feature: Int16Array.from(feature), threshold: Float32Array.from(threshold), next: Int32Array.from(next), votes: Float32Array.from(votes), held };
}

/** Several workers' shares as one forest. */
export function together(parts: readonly Grown[]): Grown {
  const total = (f: (p: Grown) => number) => parts.reduce((s, p) => s + f(p), 0);
  const { features, classes } = parts[0];
  const out: Grown = { features, classes, roots: [], feature: new Int16Array(total((p) => p.feature.length)), threshold: new Float32Array(total((p) => p.feature.length)), next: new Int32Array(total((p) => p.feature.length)), votes: new Float32Array(total((p) => p.votes.length)), held: new Float32Array(parts[0].held.length) };
  let [nodes, leaves] = [0, 0];
  for (const p of parts) {
    out.roots.push(...p.roots.map((r) => r + nodes));
    out.feature.set(p.feature, nodes);
    out.threshold.set(p.threshold, nodes);
    for (let i = 0; i < p.next.length; ++i) out.next[nodes + i] = p.next[i] + (p.feature[i] < 0 ? leaves : nodes);
    out.votes.set(p.votes, leaves * classes);
    for (let i = 0; i < p.held.length; ++i) out.held[i] += p.held[i];
    nodes += p.feature.length;
    leaves += p.votes.length / classes;
  }
  return out;
}

/**
 * How likely each of `n` things is to be of each class, class after class
 * for the first, then for the second.  `at(c, i)` in `values`: feature by
 * feature (`byFeature`), as ./features.ts gives them, or thing by thing.
 */
export function chances(forest: Forest, values: Float32Array, n: number, byFeature = false): Float32Array {
  const { classes: K, features: C, roots, feature, threshold, next, votes } = forest;
  const out = new Float32Array(n * K);
  const row = new Float32Array(C);
  const share = 1 / roots.length;
  for (let i = 0; i < n; ++i) {
    if (byFeature) for (let c = 0, p = i; c < C; ++c, p += n) row[c] = values[p];
    else for (let c = 0; c < C; ++c) row[c] = values[i * C + c];
    for (let r = 0; r < roots.length; ++r) {
      let at = roots[r];
      let f = feature[at];
      while (f >= 0) {
        at = next[at] + (row[f] > threshold[at] ? 1 : 0);
        f = feature[at];
      }
      for (let k = 0, v = next[at] * K; k < K; ++k) out[i * K + k] += votes[v + k];
    }
    for (let k = 0; k < K; ++k) out[i * K + k] *= share;
  }
  return out;
}

/** The likeliest class of each. */
export function likeliest(p: Float32Array, classes: number): Uint8Array {
  const out = new Uint8Array(p.length / classes);
  for (let i = 0; i < out.length; ++i) {
    let best = 0;
    for (let k = 1; k < classes; ++k) if (p[i * classes + k] > p[i * classes + best]) best = k;
    out[i] = best;
  }
  return out;
}

export interface Held {
  /** Examples that some tree had not seen. */
  judged: number;
  right: number;
  /** For each class: how many of its examples were judged, and how many of them rightly. */
  classes: { judged: number; right: number }[];
}

/** How the forest does on examples kept from it: each is judged by the trees that never saw it. */
export function heldBack(grown: Grown, classes: Uint8Array): Held {
  const K = grown.classes;
  const out: Held = { judged: 0, right: 0, classes: Array.from({ length: K }, () => ({ judged: 0, right: 0 })) };
  const said = likeliest(grown.held, K);
  for (let i = 0; i < classes.length; ++i) {
    let seen = 0;
    for (let k = 0; k < K; ++k) seen += grown.held[i * K + k];
    if (seen === 0) continue;
    ++out.judged;
    ++out.classes[classes[i]].judged;
    if (said[i] !== classes[i]) continue;
    ++out.right;
    ++out.classes[classes[i]].right;
  }
  return out;
}
