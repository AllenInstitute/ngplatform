import { describe, expect, it } from "vitest";
import { cellText, counts, find, histogram, ObjectTable, parseQuery, parseTable, quantile, sortRows, summaries, summary, tableCsv, tableOf, type NumberColumn, type TextColumn } from "../src/sdk/table.js";

const CSV = `segment id,Cell type,volume_um3,centroid_x,centroid_y,centroid_z,note
720575940379283651,basket,12.5,1,2,3,"a, ""b"""
720575940379283652,Martinotti,,4,5,6,
9,basket,3,7,8,9,Box 10
10,,-1e3,10,11,12,Box 2
`;
const cells = () => parseTable("cells", CSV);
const all = (t: ObjectTable) => Uint32Array.from({ length: t.rows }, (_, i) => i);
const ask = (t: ObjectTable, q: string) => [...find(t, { terms: parseQuery(q) })];

describe("reading a table", () => {
  it("tells ids, numbers and text apart, keeping 64-bit ids exact", () => {
    const t = cells();
    expect(t.columns.map((c) => c.kind)).toEqual(["id", "text", "number", "number", "number", "number", "text"]);
    expect([...t.ids!]).toEqual([720575940379283651n, 720575940379283652n, 9n, 10n]);
    expect(t.place).toEqual({ x: "centroid_x", y: "centroid_y", z: "centroid_z" });
    expect(cellText(t.columns[2], 1)).toBe("");
    expect(cellText(t.columns[6], 0)).toBe('a, "b"');
  });

  it("reads tabs, semicolons, Windows line ends, a missing last line end and short rows", () => {
    expect(parseTable("t", "a\tb\r\n1.5\tx\r\n2.5\ty").columns.map((c) => c.kind)).toEqual(["number", "text"]);
    const t = parseTable("t", "\ufeffa;b;c\n1.5;x\n\n2.5;y;z\n");
    expect(t.rows).toBe(2);
    expect(t.columns.map((c) => cellText(c, 0))).toEqual(["1.5", "x", ""]);
    expect(t.columns[0].title).toBe("a");
  });

  it("gives two columns of one title a key each", () => {
    expect(parseTable("t", "v,v\n1.5,2.5\n").columns.map((c) => c.key)).toEqual(["v", "v (2)"]);
  });

  it("knows the unit a position's title states", () => {
    expect(parseTable("t", "x_um,y_um,z_um\n1.5,2,3\n").place).toEqual({ x: "x_um", y: "y_um", z: "z_um", unit: "um" });
    expect(parseTable("t", "volume,mass\n1.5,2\n").place).toBeUndefined();
  });

  it("takes values of any kind, as Parquet gives them", () => {
    const t = tableOf("p", 3, [
      { title: "label", values: [1n, 2n, 3n] },
      { title: "score", values: [1.5, null, 2] },
      { title: "ok", values: [true, false, null] },
      { title: "n", values: new Int32Array([4, 5, 6]) },
    ]);
    expect(t.columns.map((c) => c.kind)).toEqual(["id", "number", "text", "number"]);
    expect(t.columns.map((c) => cellText(c, 1))).toEqual(["2", "", "false", "5"]);
  });

  it("refuses columns of another length", () => {
    expect(() => new ObjectTable("t", 2, [{ key: "a", title: "a", kind: "number", values: new Float64Array(3) }])).toThrow("3 values for 2 rows");
  });
});

describe("finding rows", () => {
  it.each([
    ["basket", [0, 2]],
    ["-basket", [1, 3]],
    ["celltype:bask", [0, 2]],
    ["celltype=BASKET", [0, 2]],
    ["celltype=", [3]],
    ["celltype!=basket", [1, 3]],
    ["volumeum3>3", [0]],
    ["volumeum3>=3", [0, 2]],
    ["volumeum3<0", [3]],
    ["volumeum3=", [1]],
    ["volumeum3!=", [0, 2, 3]],
    ["-volumeum3>3", [1, 2, 3]],
    ["segmentid=720575940379283652", [1]],
    ["segmentid>720575940379283651", [1]],
    ["72057594037928365", [0, 1]],
    ['"box 2"', [3]],
    ["basket volumeum3<5", [2]],
    ["nothing:here", []],
    ["", [0, 1, 2, 3]],
  ])("%s", (query, rows) => expect(ask(cells(), query)).toEqual(rows));

  it("keeps to ranges and names picked in plots", () => {
    const t = cells();
    expect([...find(t, { terms: [], ranges: { volume_um3: [0, 5] } })]).toEqual([2]);
    expect([...find(t, { terms: [], picks: { "Cell type": ["Martinotti", ""] } })]).toEqual([1, 3]);
  });
});

describe("sorting", () => {
  const by = (t: ObjectTable, key: string, down = false) => [...sortRows(all(t), t.column(key)!, down)];
  it("puts numbers in order both ways, rows without one last", () => {
    expect(by(cells(), "volume_um3")).toEqual([3, 2, 0, 1]);
    expect(by(cells(), "volume_um3", true)).toEqual([0, 2, 3, 1]);
  });
  it("puts text in natural order, empty ones last", () => {
    expect(by(cells(), "note")).toEqual([0, 3, 2, 1]);
    expect(by(cells(), "note", true)).toEqual([2, 3, 0, 1]);
  });
  it("puts 64-bit ids in order", () => {
    expect(by(cells(), "segment id")).toEqual([2, 3, 0, 1]);
    expect(by(cells(), "segment id", true)).toEqual([1, 0, 3, 2]);
  });
  it("agrees with a plain sort on numbers of every size and sign, equal ones as they were", () => {
    let s = 7;
    const next = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const v = Float64Array.from({ length: 5000 }, (_, i) => (i % 50 === 0 ? NaN : i % 7 === 0 ? 0 : i % 11 === 0 ? -0 : (next() - 0.5) * 10 ** Math.floor(next() * 40 - 20)));
    v[1] = Infinity;
    v[2] = -Infinity;
    const c: NumberColumn = { key: "v", title: "v", kind: "number", values: v };
    const rows = Uint32Array.from(v, (_, i) => i);
    for (const down of [false, true]) {
      const plain = Array.from(rows).sort((a, b) => (Number.isNaN(v[a]) || Number.isNaN(v[b]) ? Number(Number.isNaN(v[a])) - Number(Number.isNaN(v[b])) || a - b : v[a] === v[b] ? a - b : v[a] < v[b] === !down ? -1 : 1));
      expect([...sortRows(rows, c, down)]).toEqual(plain);
    }
  });
});

describe("numbers", () => {
  // Values from numpy 2: np.percentile(a, [25, 50, 75]), a.mean(), a.std(ddof=1), np.histogram(a, 4).
  const c: NumberColumn = { key: "a", title: "a", kind: "number", values: Float64Array.from([3, NaN, 1, 4, 1, 5, 9, 2, 6]) };
  const g: TextColumn = { key: "g", title: "g", kind: "text", codes: Int32Array.from([0, 0, 1, 1, 1, -1, 0, 1, 0]), names: ["p", "q"] };
  const rows = Uint32Array.from({ length: 9 }, (_, i) => i);
  it("sums a column up as NumPy does", () => {
    const s = summary(c, rows);
    expect([s.count, s.min, s.q1, s.median, s.q3, s.max]).toEqual([8, 1, 1.75, 3.5, 5.25, 9]);
    expect(s.mean).toBeCloseTo(3.875, 12);
    expect(s.sd).toBeCloseTo(2.7483761439387144, 12);
    expect(quantile([], 0.5)).toBeNaN();
  });
  it("counts in equal parts, the last holding its end", () => {
    expect(histogram(c, rows, 4)).toEqual({ lo: 1, hi: 9, counts: Uint32Array.from([3, 2, 2, 1]) });
    expect(histogram(c, rows, 2, [0, 4]).counts).toEqual(Uint32Array.from([2, 3]));
    expect([...histogram({ ...c, values: Float64Array.from({ length: 9 }, () => 5) }, rows, 3).counts]).toEqual([9, 0, 0]);
  });
  it("counts names and sums numbers up by name", () => {
    expect(counts(g, rows)).toEqual([{ name: "p", count: 4 }, { name: "q", count: 4 }, { name: "", count: 1 }]);
    expect(summaries(c, g, rows).map((s) => [s.name, s.count, s.median])).toEqual([["p", 3, 6], ["q", 4, 1.5], ["", 1, 5]]);
  });
});

describe("CSV", () => {
  it("comes back as it was", () => {
    const t = cells();
    const text = tableCsv(t, all(t)).join("");
    const back = parseTable("cells", text);
    expect(back.columns.map((c) => [c.title, c.kind])).toEqual(t.columns.map((c) => [c.title, c.kind]));
    for (const [k, c] of t.columns.entries()) for (let i = 0; i < t.rows; ++i) expect(cellText(back.columns[k], i)).toBe(cellText(c, i));
  });
});

it("finds, sorts and counts in a million rows in well under a second each", () => {
  const n = 1_000_000;
  const names = Array.from({ length: 5000 }, (_, i) => `type ${i}`);
  const t = new ObjectTable("big", n, [
    { key: "id", title: "id", kind: "id", values: BigUint64Array.from({ length: n }, (_, i) => BigInt(i) * 720575940379n) },
    { key: "v", title: "v", kind: "number", values: Float64Array.from({ length: n }, (_, i) => Math.sin(i * 12.9898) * 43758.5453) },
    { key: "t", title: "t", kind: "text", codes: Int32Array.from({ length: n }, (_, i) => (i * 7919) % 5000), names },
  ], "id");
  const took: Record<string, number> = {};
  const time = <T>(what: string, f: () => T): T => {
    const from = performance.now();
    const out = f();
    took[what] = Math.round(performance.now() - from);
    return out;
  };
  const found = time("find", () => find(t, { terms: parseQuery("v>0 t:12") }));
  time("sort numbers", () => sortRows(all(t), t.columns[1]));
  time("sort text", () => sortRows(all(t), t.columns[2]));
  time("sort ids", () => sortRows(all(t), t.columns[0], true));
  time("summary", () => summary(t.columns[1] as NumberColumn, all(t)));
  time("boxes", () => summaries(t.columns[1] as NumberColumn, t.columns[2] as TextColumn, all(t), 20));
  time("histogram", () => histogram(t.columns[1] as NumberColumn, all(t), 60));
  console.log(JSON.stringify(took));
  expect(found.length).toBeGreaterThan(0);
  // Generous, so that a busy computer does not fail it: a sort that calls a function for each pair takes longer.
  for (const [what, ms] of Object.entries(took)) expect(ms, what).toBeLessThan(1500);
});
