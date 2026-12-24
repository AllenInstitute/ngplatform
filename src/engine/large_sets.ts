/**
 * Large sets of segments, filled at once.  Neuroglancer adds ids to its
 * tables one by one, each a BigInt: showing a million objects held the page
 * for five seconds, and its worker as long again.  Loaded in the page and in
 * the chunk worker (./workers/chunk_worker.ts), both of which keep the sets.
 */
import { Uint64Set } from "neuroglancer/unstable/uint64_set.js";

/** Neuroglancer's tables of 64-bit ids (gpu_hash/hash_table.ts): a slot holds an id (HashSetUint64), then its value in a HashMapUint64; a free one holds `empty`. */
export interface HashTable {
  set?(key: bigint, value: bigint): boolean;
  add?(key: bigint): boolean;
  /** 64-bit words a slot: 1 or 2. */
  readonly entryStride: number;
  clear(): boolean;
  reserve(n: number): boolean;
  readonly loadFactor: number;
  table: BigUint64Array;
  tableSize: number;
  hashSeeds: Uint32Array;
  mungedEmptyKey: bigint | undefined;
  empty: bigint;
  size: number;
  generation: number;
}
/** One step of Neuroglancer's hash (src/gpu_hash/hash_function.ts), which its shaders compute too. */
function combine(state: number, value: number): number {
  value = Math.imul(value, 0xcc9e2d51);
  value = (value << 15) | (value >>> 17);
  state ^= Math.imul(value, 0x1b873593);
  state = (state << 13) | (state >>> 19);
  return (Math.imul(state, 5) + 0xe6546b64) | 0;
}

/**
 * Empties a table and fills it with these ids (and a map's with their
 * colours, red, green and blue of 0 to 255), as its own `add` or `set` would
 * one by one, but without a BigInt for each step: a million take a fraction
 * of a second, not five or ten.  An id given twice keeps its first colour.
 */
export function fillTable(table: HashTable, ids: BigUint64Array, rgb?: Uint8Array): void {
  table.clear();
  table.reserve(Math.ceil((ids.length + 1) / table.loadFactor));
  // Signed 32-bit halves, which JavaScript compares without making a number object of each.
  const words = new Int32Array(ids.buffer, ids.byteOffset, ids.length * 2);
  // Seeds that suit these ids badly are changed, as the table itself does; ids counted up (1, 2, 3 …) can need a larger table too.
  for (let attempt = 1; !fill(table, ids, words, rgb); ++attempt) {
    table.size = 1;
    table.clear();
    if (attempt % 2 === 0) table.reserve(table.tableSize * 2);
    table.hashSeeds = crypto.getRandomValues(new Uint32Array(table.hashSeeds.length));
    table.mungedEmptyKey = undefined;
  }
  ++table.generation;
}

/** One try at it: false when an id finds no place. */
function fill(table: HashTable, ids: BigUint64Array, words: Int32Array, rgb: Uint8Array | undefined): boolean {
  const slots = new Int32Array(table.table.buffer, table.table.byteOffset, table.table.length * 2);
  const seeds = Int32Array.from(table.hashSeeds, (s) => s | 0);
  const n = seeds.length;
  const mask = table.tableSize - 1;
  const emptyLow = Number(BigInt.asIntN(32, table.empty));
  const emptyHigh = Number(BigInt.asIntN(32, table.empty >> 32n));
  const at = new Int32Array(n);
  // 32-bit words a slot.
  const wide = 2 * table.entryStride;
  const colour = (i: number) => (rgb === undefined ? 0 : rgb[3 * i] | (rgb[3 * i + 1] << 8) | (rgb[3 * i + 2] << 16));
  let added = 0;
  let marker = -1;
  for (let i = 0; i < ids.length; ++i) {
    let low = words[2 * i];
    let high = words[2 * i + 1];
    let value = colour(i);
    if (low === emptyLow && high === emptyHigh) {
      // The key that marks a free place: last, by the table's own way, which chooses another.
      if (marker < 0) marker = i;
      continue;
    }
    let free = -1;
    let known = false;
    for (let k = 0; k < n; ++k) {
      const h = wide * (combine(combine(seeds[k], low), high) & mask);
      at[k] = h;
      if (slots[h] === low && slots[h + 1] === high) known = true;
      else if (free < 0 && slots[h] === emptyLow && slots[h + 1] === emptyHigh) free = h;
    }
    if (known) continue;
    ++added;
    // No free place: takes another's, which looks for one in its turn.
    for (let turn = 0, last = -1; free < 0 && turn < 500; ++turn) {
      // Not the place it was just turned out of.
      let k = (i + turn) % n;
      if (at[k] === last) k = (k + 1) % n;
      const h = (last = at[k]);
      const l = slots[h];
      const g = slots[h + 1];
      slots[h] = low;
      slots[h + 1] = high;
      if (wide === 4) {
        const v = slots[h + 2];
        slots[h + 2] = value;
        value = v;
      }
      low = l;
      high = g;
      for (let k = 0; k < n; ++k) {
        const other = wide * (combine(combine(seeds[k], low), high) & mask);
        at[k] = other;
        if (slots[other] === emptyLow && slots[other + 1] === emptyHigh) free = other;
      }
    }
    if (free < 0) return false;
    slots[free] = low;
    slots[free + 1] = high;
    if (wide === 4) {
      slots[free + 2] = value;
      slots[free + 3] = 0;
    }
  }
  table.size = added;
  if (marker >= 0) {
    if (wide === 4) table.set!(ids[marker], BigInt(colour(marker)));
    else table.add!(ids[marker]);
  }
  return true;
}

/** As few as this and Neuroglancer's own way is as quick. */
const MANY = 5000;

const { add_ } = Uint64Set.prototype;
Uint64Set.prototype.add_ = function (this: Uint64Set, x: bigint[] | BigUint64Array): boolean {
  if (this.hashTable.size > 0 || !(x instanceof BigUint64Array) || x.length < MANY) return add_.call(this, x);
  fillTable(this.hashTable as unknown as HashTable, x);
  return true;
};
