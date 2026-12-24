import { HashMapUint64 } from "neuroglancer/unstable/gpu_hash/hash_table.js";
import { Uint64Set } from "neuroglancer/unstable/uint64_set.js";
import { describe, expect, it } from "vitest";
import { fillTable } from "../src/engine/large_sets.js";
import { type ColourGroup, TemporarySegmentColours } from "../src/engine/segment_colours.js";

/** Neuroglancer's colour group: its table of colours, and how it writes them in the link. */
class Group {
  segmentStatedColors = {
    hashTable: new HashMapUint64(),
    listeners: new Set<(k: bigint | null, add: boolean) => void>(),
    get size() {
      return this.hashTable.size;
    },
    [Symbol.iterator]() {
      return this.hashTable.entries();
    },
    get(k: bigint) {
      return this.hashTable.get(k);
    },
    /** As its Uint64Map does. */
    set(k: bigint, v: bigint) {
      if (this.hashTable.set(k, v)) this.changed.dispatch(k, true);
    },
    delete(k: bigint) {
      if (this.hashTable.delete(k)) this.changed.dispatch(k, false);
    },
    changed: { add: (f: (k: bigint | null, add: boolean) => void) => (this.heard.add(f), () => void this.heard.delete(f)), dispatch: (k: bigint | null, add: boolean) => this.heard.forEach((f) => f(k, add)) },
  };
  get heard(): Set<(k: bigint | null, add: boolean) => void> {
    return (this.heard_ ??= new Set());
  }
  heard_: Set<(k: bigint | null, add: boolean) => void> | undefined;
  toJSON(): Record<string, unknown> {
    const colours = [...this.segmentStatedColors];
    return { colorSeed: 1, ...(colours.length ? { segmentColors: Object.fromEntries(colours.map(([k, v]) => [String(k), Number(v)])) } : {}) };
  }
}
const setUp = () => {
  const groups = { cells: new Group() };
  const t = new TemporarySegmentColours((name) => (groups as Record<string, Group>)[name] as unknown as ColourGroup | undefined);
  return { groups, t, map: () => groups.cells.segmentStatedColors };
};
const RED = { ids: BigUint64Array.from([1n, 2n]), rgb: Uint8Array.from([255, 0, 0, 0, 0, 255]) };

describe("colours given for a while", () => {
  it("are drawn, and the link keeps the layer's own", () => {
    const { groups, t, map } = setUp();
    map().set(2n, 0x00ff00n);
    map().set(9n, 0x0000ffn);
    t.set("cells", RED);
    expect(Object.fromEntries([...map()].map(([k, v]) => [String(k), Number(v)]))).toEqual({ 1: 0x0000ff, 2: 0xff0000, 9: 0x0000ff });
    expect(groups.cells.toJSON()).toEqual({ colorSeed: 1, segmentColors: { 2: "#00ff00", 9: "#ff0000" } });
    // Writing the link leaves what is drawn alone.
    expect(map().size).toBe(3);
    t.set("cells", undefined);
    expect([...map()].sort()).toEqual([[2n, 0x00ff00n], [9n, 0x0000ffn]]);
    expect(groups.cells.toJSON()).toEqual({ colorSeed: 1, segmentColors: { 2: 0x00ff00, 9: 0x0000ff } });
  });

  it("say nothing in the link when the layer has no colours of its own", () => {
    const { groups, t } = setUp();
    t.set("cells", RED);
    expect(groups.cells.toJSON()).toEqual({ colorSeed: 1 });
  });

  it("leave a colour the user gives meanwhile to the layer", () => {
    const { groups, t, map } = setUp();
    map().set(9n, 5n);
    t.set("cells", RED);
    map().delete(1n);
    map().set(1n, 0x112233n);
    map().delete(9n);
    expect(groups.cells.toJSON().segmentColors).toEqual({ 1: "#332211" });
    t.set("cells", undefined);
    expect([...map()]).toEqual([[1n, 0x112233n]]);
  });

  it("are given again to a layer made afresh, and replaced whole by others", () => {
    const { groups, t, map } = setUp();
    t.set("cells", RED);
    groups.cells = new Group();
    t.reapply();
    expect(map().size).toBe(2);
    t.set("cells", { ids: BigUint64Array.from([7n]), rgb: Uint8Array.from([1, 2, 3]) });
    expect([...map()]).toEqual([[7n, 0x030201n]]);
    t.set("nothing", RED);
    t.set("nothing", undefined);
  });

  it("are quick for a million segments", () => {
    const { groups, t } = setUp();
    const n = 1_000_000;
    const colours = { ids: BigUint64Array.from({ length: n }, (_, i) => BigInt(i + 1)), rgb: new Uint8Array(3 * n).fill(100) };
    const from = performance.now();
    t.set("cells", colours);
    const set = performance.now() - from;
    groups.cells.toJSON();
    const saved = performance.now() - from - set;
    console.log(`set ${Math.round(set)} ms, written in the link ${saved.toFixed(2)} ms`);
    expect(set).toBeLessThan(2000);
    expect(saved).toBeLessThan(50);
  });
});

describe("filling Neuroglancer's table at once", () => {
  const rgbOf = (n: number) => Uint8Array.from({ length: 3 * n }, (_, i) => (i * 37) % 256);
  const packed = (rgb: Uint8Array, i: number) => BigInt(rgb[3 * i] | (rgb[3 * i + 1] << 8) | (rgb[3 * i + 2] << 16));
  it.each([
    ["none", 0, (i: number) => BigInt(i)],
    ["small ids", 5000, (i: number) => BigInt(i)],
    ["64-bit ids", 200000, (i: number) => 720575940379283651n + BigInt(i) * 4294967297n],
  ])("holds what its own set would: %s", (_what, n, idOf) => {
    const ids = BigUint64Array.from({ length: n }, (_, i) => idOf(i));
    const rgb = rgbOf(n);
    const table = new HashMapUint64();
    table.set(12345678901n, 1n);
    const { generation } = table;
    fillTable(table as never, ids, rgb);
    expect(table.size).toBe(n);
    expect(table.generation).toBeGreaterThan(generation);
    expect(table.has(12345678901n)).toBe(false);
    let wrong = 0;
    for (let i = 0; i < n; ++i) if (table.get(ids[i]) !== packed(rgb, i)) ++wrong;
    expect(wrong).toBe(0);
    expect(Array.from(table.keys()).length).toBe(n);
  });
  it("keeps the first of two colours for an id, and takes the id that marks a free place", () => {
    const table = new HashMapUint64();
    const ids = BigUint64Array.from([7n, table.empty, 7n, 8n]);
    fillTable(table as never, ids, rgbOf(4));
    expect(table.size).toBe(3);
    expect(table.get(7n)).toBe(packed(rgbOf(4), 0));
    expect(table.get(ids[1])).toBe(packed(rgbOf(4), 1));
    expect(table.get(8n)).toBe(packed(rgbOf(4), 3));
  });
  it("makes a table too small for them larger", () => {
    for (let n = 1; n < 60; ++n) {
      const table = new HashMapUint64();
      const reserve = table.reserve.bind(table);
      let asked = 0;
      table.reserve = (x: number) => (asked++ === 0 ? false : reserve(x));
      const ids = BigUint64Array.from({ length: n }, (_, i) => BigInt(i * i + 1));
      fillTable(table as never, ids, rgbOf(n));
      expect(table.size).toBe(n);
      expect(Array.from(ids).every((id, i) => table.get(id) === packed(rgbOf(n), i))).toBe(true);
    }
  });
});

describe("large sets of segments", () => {
  it("hold what Neuroglancer's own would, and are quick for a million", () => {
    const n = 1_000_000;
    const ids = BigUint64Array.from({ length: n }, (_, i) => 720575940379283001n + BigInt(i) * 3n);
    const set = new Uint64Set();
    let heard = 0;
    set.changed.add(() => ++heard);
    const from = performance.now();
    set.reserve(Math.ceil(n / 0.8));
    set.add(ids);
    const took = performance.now() - from;
    console.log(`a set of a million in ${Math.round(took)} ms`);
    expect([set.size, heard]).toEqual([n, 1]);
    let wrong = 0;
    for (let i = 0; i < n; i += 97) if (!set.has(ids[i]) || set.has(ids[i] + 1n)) ++wrong;
    expect(wrong).toBe(0);
    // More, one by one, and fewer again.
    set.add(5n);
    set.delete(ids[3]);
    expect([set.has(5n), set.has(ids[3]), set.has(ids[4]), set.size]).toEqual([true, false, true, n]);
    set.clear();
    expect([set.size, set.has(ids[4])]).toEqual([0, false]);
    expect(took).toBeLessThan(2000);
  });
});
