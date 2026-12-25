/**
 * Several people's labels of one image made into one (pure), by the most
 * votes, or by STAPLE: Warfield, Zou and Wells, "Simultaneous truth and
 * performance level estimation", 2004, for many labels as Rohlfing, Russakoff
 * and Maurer wrote it, 2004, which is ITK's `MultiLabelSTAPLE`.
 *
 * STAPLE takes each person to give label j where the truth is k with a chance
 * of their own, θ(j, k), and finds the chances and the truth that explain the
 * labels best: from the chances, how likely each label is at each voxel; from
 * those, the chances again, until they settle.  How common a label is to begin
 * with is its share of everybody's voxels.
 *
 * Voxels where everybody gave the same labels have the same answer, so it is
 * worked out for each such pattern once.
 */

export interface Votes {
  /** Each pattern's labels, one for each person. */
  patterns: Uint16Array[];
  /** How many voxels have it. */
  count: Float64Array;
  /** Each voxel's pattern. */
  at: Uint32Array;
}

export function votesOf(raters: readonly Uint16Array[]): Votes {
  const n = raters[0].length;
  // One person after another: a pattern so far and the next label make a pattern.
  let at = Uint32Array.from(raters[0]);
  let patterns: number[][] = Array.from({ length: 65536 }, (_, l) => [l]);
  for (const rater of raters.slice(1)) {
    const known = new Map<number, number>();
    const more: number[][] = [];
    const next = new Uint32Array(n);
    let [last, lastIs] = [-1, 0];
    for (let i = 0; i < n; ++i) {
      const key = at[i] * 65536 + rater[i];
      if (key !== last) {
        let p = known.get(key);
        if (p === undefined) {
          known.set(key, (p = more.length));
          more.push([...patterns[at[i]], rater[i]]);
        }
        [last, lastIs] = [key, p];
      }
      next[i] = lastIs;
    }
    [at, patterns] = [next, more];
  }
  const count = new Float64Array(patterns.length);
  for (let i = 0; i < n; ++i) ++count[at[i]];
  return { patterns: patterns.map((p) => Uint16Array.from(p)), count, at };
}

export interface Combined {
  /** Each pattern's label. */
  label: Uint16Array;
  /** How likely (STAPLE), or by what share of the votes, each pattern is label k: `[pattern * labels + k]`. */
  chance: Float64Array;
  labels: number;
  /** For each person, how often they gave each label where the truth is it (sensitivity), and how often it is it where they gave it (precision): `[label]`. */
  raters: { sensitivity: Float64Array; precision: Float64Array }[];
  /** Rounds until it settled (0: votes). */
  rounds: number;
  /** Voxels where labels tied, left empty. */
  tied: number;
}

/** How each person's labels lie against a truth given as chances. */
function ratersOf({ patterns, count }: Votes, chance: Float64Array, labels: number, people: number): Combined["raters"] {
  return Array.from({ length: people }, (_, r) => {
    const [hit, truth, given] = [0, 1, 2].map(() => new Float64Array(labels));
    patterns.forEach((p, i) => {
      given[p[r]] += count[i];
      hit[p[r]] += count[i] * chance[i * labels + p[r]];
      for (let k = 0; k < labels; ++k) truth[k] += count[i] * chance[i * labels + k];
    });
    return { sensitivity: hit.map((h, k) => h / truth[k]), precision: hit.map((h, k) => h / given[k]) };
  });
}

/** Each pattern's label of the largest chance; none (0) where two share it. */
function largest({ patterns, count }: Votes, chance: Float64Array, labels: number): { label: Uint16Array; tied: number } {
  const label = new Uint16Array(patterns.length);
  let tied = 0;
  for (let i = 0; i < label.length; ++i) {
    let [best, value, twice] = [0, -1, false];
    for (let k = 0; k < labels; ++k) {
      const c = chance[i * labels + k];
      if (c > value + 1e-12) [best, value, twice] = [k, c, false];
      else if (c > value - 1e-12) twice = true;
    }
    label[i] = twice ? 0 : best;
    if (twice) tied += count[i];
  }
  return { label, tied };
}

/** The label most people gave each voxel. */
export function byVotes(votes: Votes, labels: number): Combined {
  const people = votes.patterns[0].length;
  const chance = new Float64Array(votes.patterns.length * labels);
  votes.patterns.forEach((p, i) => p.forEach((l) => (chance[i * labels + l] += 1 / people)));
  const { label, tied } = largest(votes, chance, labels);
  // People are measured against the label given, not the share of votes, their own among them.
  const given = new Float64Array(chance.length);
  label.forEach((l, i) => (given[i * labels + l] = 1));
  return { label, chance, labels, raters: ratersOf(votes, given, labels, people), rounds: 0, tied };
}

/** STAPLE: until no chance changes by more than `settled`, ITK's own 1e-5. */
export function staple(votes: Votes, labels: number, { settled = 1e-5, most = 1000 } = {}): Combined {
  const { patterns, count } = votes;
  const people = patterns[0].length;
  const total = count.reduce((a, b) => a + b, 0);
  const prior = new Float64Array(labels);
  patterns.forEach((p, i) => p.forEach((l) => (prior[l] += count[i] / (total * people))));
  // From the votes: θ[r][j * labels + k], person r gives j where it is k.
  let chance = byVotes(votes, labels).chance;
  let theta: Float64Array[] = [];
  let rounds = 0;
  for (; rounds < most; ++rounds) {
    const next = Array.from({ length: people }, () => new Float64Array(labels * labels));
    const truth = new Float64Array(labels);
    patterns.forEach((p, i) => {
      for (let k = 0; k < labels; ++k) {
        const w = count[i] * chance[i * labels + k];
        if (w === 0) continue;
        truth[k] += w;
        for (let r = 0; r < people; ++r) next[r][p[r] * labels + k] += w;
      }
    });
    let change = 0;
    next.forEach((t, r) => {
      for (let j = 0; j < t.length; ++j) {
        const k = j % labels;
        t[j] = truth[k] > 0 ? t[j] / truth[k] : 0;
        change = Math.max(change, theta[r] === undefined ? 1 : Math.abs(t[j] - theta[r][j]));
      }
    });
    theta = next;
    const now = new Float64Array(chance.length);
    patterns.forEach((p, i) => {
      let sum = 0;
      for (let k = 0; k < labels; ++k) {
        let w = prior[k];
        for (let r = 0; r < people && w > 0; ++r) w *= theta[r][p[r] * labels + k];
        now[i * labels + k] = w;
        sum += w;
      }
      if (sum > 0) for (let k = 0; k < labels; ++k) now[i * labels + k] /= sum;
    });
    chance = now;
    if (change < settled) break;
  }
  const { label, tied } = largest(votes, chance, labels);
  return { label, chance, labels, raters: ratersOf(votes, chance, labels, people), rounds, tied };
}

/** One label's chance at each voxel. */
export function chanceMap({ at }: Votes, { chance, labels }: Combined, label: number): Float32Array {
  const out = new Float32Array(at.length);
  for (let i = 0; i < out.length; ++i) out[i] = chance[at[i] * labels + label];
  return out;
}

/** The label at each voxel. */
export function labelMap({ at }: Votes, { label }: Combined): Uint16Array {
  const out = new Uint16Array(at.length);
  for (let i = 0; i < out.length; ++i) out[i] = label[at[i]];
  return out;
}

/** Each two people's Dice, over every label but 0, their voxels added up; 1 with themselves. */
export function pairDice({ patterns, count }: Votes): number[][] {
  const people = patterns[0].length;
  const own = new Float64Array(people);
  const both = Array.from({ length: people }, () => new Float64Array(people));
  patterns.forEach((p, i) => {
    for (let r = 0; r < people; ++r) {
      if (p[r] === 0) continue;
      own[r] += count[i];
      for (let s = 0; s < people; ++s) if (p[s] === p[r]) both[r][s] += count[i];
    }
  });
  return both.map((row, r) => Array.from(row, (b, s) => (2 * b) / (own[r] + own[s])));
}
