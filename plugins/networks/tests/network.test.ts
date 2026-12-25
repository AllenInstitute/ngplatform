/** Networks from tables and files, what is counted of them, and what a link keeps of the look. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseTable, tableOf } from "@ngplatform/sdk/table";
import { graphmlFile } from "@ngplatform/sdk/graph_out";
import { camera, closer, fitted, project, sight, under } from "../camera.js";
import { guess, readTables, together } from "../files.js";
import { asked, colours, linkLengths, LOOK, pointLook, readLook, savedLook, sizes, states } from "../look.js";
import { Neighbours, network, startPlaces } from "../network.js";
import { exampleFile } from "../save.js";
import { levelFor, storeNetwork } from "../store_client.js";

const file = (name: string, text: string | Uint8Array) => new File([text as BlobPart], name);
const names = (d: ReturnType<typeof guess>) => {
  const c = d.points.column(d.nameKey)!;
  return Array.from({ length: d.points.rows }, (_, i) => (c.kind === "text" ? c.names[c.codes[i]] : String(c.values[i])));
};

describe("a network from tables", () => {
  it("takes its points from the links when there is no table of them", async () => {
    const d = guess(await readTables(file("a.csv", "source,target,weight\na,b,1\nb,c,2\nd,e,5\n")));
    expect(names(d)).toEqual(["a", "b", "c", "d", "e"]);
    expect([...d.links]).toEqual([0, 1, 1, 2, 3, 4]);
    const n = (k: string) => [...(d.points.column(k) as { values: Int32Array }).values];
    expect(n("count:links")).toEqual([1, 2, 1, 1, 1]);
    expect(n("count:in")).toEqual([0, 1, 1, 0, 1]);
    expect(n("count:out")).toEqual([1, 1, 0, 1, 0]);
    expect(n("count:part")).toEqual([0, 0, 0, 1, 1]);
  });

  it("matches links to a table of points by name, whole numbers too, and says what it left out", () => {
    const links = parseTable("l", "from,to,w\n10,30,1\n10,99,2\n20,10,3\n");
    const points = parseTable("p", "id,kind\n10,x\n20,y\n30,x\n");
    const d = network("n", links, { source: "from", target: "to", id: "id" }, points);
    expect([...d.links]).toEqual([0, 2, 1, 0]);
    expect(d.dropped).toBe(1);
    expect(d.linkTable.rows).toBe(2);
    expect([...(d.linkTable.column("w") as { values: ArrayLike<number> & Iterable<number> }).values].map(Number)).toEqual([1, 3]);
  });

  it("refuses a table where two points have one name", () => {
    const links = parseTable("l", "source,target\na,b\n");
    expect(() => network("n", links, { source: "source", target: "target", id: "id" }, parseTable("p", "id,v\na,1\na,2\n"))).toThrow(/two points are both called a/);
  });

  it("reads JSON of nodes and links, with ends as names or as places in the list", async () => {
    const byName = guess(await readTables(file("g.json", JSON.stringify({ nodes: [{ id: "x" }, { id: "y" }], links: [{ source: "y", target: "x" }] }))));
    expect([...byName.links]).toEqual([1, 0]);
    const byPlace = guess(await readTables(file("g.json", JSON.stringify({ nodes: [{ name: "x" }, { name: "y" }], links: [{ source: 1, target: 0 }] }))));
    expect([...byPlace.links]).toEqual([1, 0]);
    const cytoscape = guess(await readTables(file("g.json", JSON.stringify({ elements: { nodes: [{ data: { id: "x" } }, { data: { id: "y" } }], edges: [{ data: { source: "x", target: "y" } }] } }))));
    expect([...cytoscape.links]).toEqual([0, 1]);
  });

  it("reads JSON lines and GraphML, with places or without", async () => {
    expect(guess(await readTables(file("l.ndjson", '{"source":"a","target":"b"}\n{"source":"b","target":"a"}\n'))).links.length).toBe(4);
    const xml = '<graphml><key id="d0" for="node" attr.name="kind"/><graph edgedefault="directed"><node id="n1"><data key="d0">A &amp; B</data></node><node id="n2"/><edge source="n2" target="n1"/></graph></graphml>';
    const d = guess(await readTables(file("g.graphml", xml)));
    expect([...d.links]).toEqual([1, 0]);
    expect(d.points.column("kind")).toMatchObject({ names: ["A & B"] });
    const back = guess(await readTables(file("g.graphml", graphmlFile([1, 2, 3, 4, 5, 6], [0, 1]))));
    expect(back.points.place).toMatchObject({ x: "x", y: "y", z: "z" });
  });

  it("puts a table of links and one of points together, and refuses two of a kind", async () => {
    const links = await readTables(file("l.csv", "source,target\na,b\n"));
    const points = await readTables(file("p.csv", "id,x,y\na,0,0\nb,10,0\nc,0,5\n"));
    expect(guess(together([links, points])).points.rows).toBe(3);
    expect(() => together([links, links])).toThrow(/two of the files are tables of links/);
    expect(guess(points).links.length).toBe(0);
  });

  it("takes a table without ends for the points when there is one with them", async () => {
    const links = await readTables(file("l.csv", "source,target\na,b\n"));
    const points = await readTables(file("p.csv", "id,kind,score\na,x,1\nb,y,2\n"));
    for (const both of [[links, points], [points, links]]) {
      const d = guess(together(both));
      expect([d.points.rows, d.links.length]).toEqual([2, 2]);
      expect(d.points.column("kind")).toBeDefined();
    }
  });

  it("reads the text of an Arrow table as text", async () => {
    const dir = new URL("../../../tests/testdata/feather/", import.meta.url);
    const want = JSON.parse(readFileSync(new URL("names.json", dir), "utf8")) as Record<string, unknown[]>;
    const t = await readTables(file("n.feather", new Uint8Array(readFileSync(new URL("names_lz4.feather", dir)))));
    const table = (t.links ?? t.points)!;
    const texts = Object.keys(want).filter((k) => want[k].some((v) => typeof v === "string"));
    expect(texts.length).toBeGreaterThan(0);
    for (const k of texts) {
      const c = table.columns.find((x) => x.title === k)!;
      if (c.kind !== "text") throw new Error(`${k} is not text`);
      expect(Array.from(c.codes, (i) => c.names[i] ?? null)).toEqual(want[k].map((v) => (v === "" ? null : v)));
    }
  });

  it("reads a store's points, links and values as a network", () => {
    const d = storeNetwork("s", { positions: Float32Array.of(0, 0, 0, 3, 4, 0, 9, 9, 9), edges: Uint32Array.of(0, 1), objects: BigUint64Array.of(5n, 5n, 7n), values: [{ name: "w", values: Float32Array.of(1, 2, 3) }, { name: "type", names: ["a", "b"], values: Float32Array.of(1, 0, 9) }] });
    expect(d.linkTable.column("length")).toMatchObject({ values: Float32Array.of(5) });
    expect(d.points.column("value:type")).toMatchObject({ codes: Int32Array.of(1, 0, -1) });
    expect(d.points.place).toEqual({ x: "x", y: "y", z: "z" });
    expect(levelFor({ kind: "graph", objects: true, levels: [{ index: 0, points: 9e6 }, { index: 1, points: 1e6 }] })).toBe(1);
  });

  it("finds a point's neighbours, each once", () => {
    const n = new Neighbours(4, Uint32Array.of(0, 1, 1, 0, 2, 1, 3, 3));
    expect([...n.of(1)].sort()).toEqual([0, 2]);
    expect([...n.of(3)]).toEqual([]);
  });
});

describe("where points start", () => {
  const d = network("n", parseTable("l", "source,target\na,b\n"), { source: "source", target: "target", id: "id" }, parseTable("p", "id,x,y,z\na,0,0,0\nb,100,50,0\n"));
  it("keeps the shape of the table's own places", () => {
    const at = startPlaces(d, 2, 1000, { x: "x", y: "y" });
    expect(at[3] - at[0]).toBeCloseTo(900);
    expect(at[4] - at[1]).toBeCloseTo(450);
  });
  it("is the same every time and never two points in one place", () => {
    const many = network("m", tableOf("l", 500, [{ title: "source", values: Array.from({ length: 500 }, (_, i) => `a${i}`) }, { title: "target", values: Array.from({ length: 500 }, (_, i) => `b${i}`) }]), { source: "source", target: "target" });
    for (const dims of [2, 3] as const) {
      const at = startPlaces(many, dims, 8192);
      expect(at).toEqual(startPlaces(many, dims, 8192));
      expect(new Set(Array.from({ length: 1000 }, (_, i) => at.slice(3 * i, 3 * i + 3).join())).size).toBe(1000);
      expect(Math.max(...at.map(Math.abs))).toBeLessThan(4096);
    }
  });
});

describe("the look", () => {
  const d = network("n", parseTable("l", "source,target,w\na,b,1\nb,c,3\n"), { source: "source", target: "target", id: "id" }, parseTable("p", "id,v,hue,shape\na,0,#ff0000,star\nb,5,#00ff00,square\nc,10,#0000ff,star\n"));
  it("takes colours that a column gives, sizes by area, and shapes by name", () => {
    expect([...colours(d.points, 3, { by: "hue", one: "#000000", map: "viridis" })]).toEqual([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255]);
    const s = sizes(d.points, 3, { by: "v", one: 1, least: 4, most: 20 }, true);
    expect([s[0], s[2]]).toEqual([4, 20]);
    expect(s[1] ** 2).toBeCloseTo((16 + 400) / 2, 3);
    expect([...pointLook(d, { ...LOOK, shape: { by: "shape", all: "circle" } }, new Uint8Array(3), () => -1).shapes]).toEqual([6, 1, 6]);
  });
  it("scales links' lengths to their mean", () => expect([...linkLengths(d, "w")!]).toEqual([0.5, 1.5]));
  it("fades or hides what is not in every set", () => {
    const found = asked(d.points, { query: "v>2" });
    expect([...found!]).toEqual([1, 2]);
    expect([...states(3, false, found, Uint32Array.of(0, 1))]).toEqual([1, 0, 1]);
    expect([...states(3, true, found)]).toEqual([2, 0, 0]);
    expect([...states(3, true, undefined)]).toEqual([0, 0, 0]);
  });
  it("keeps in the link only what was changed, and reads it back", () => {
    expect(savedLook(LOOK)).toEqual({});
    const look = { ...LOOK, dimensions: 3 as const, forces: { ...LOOK.forces, repulsion: 3 }, size: { ...LOOK.size, by: undefined }, group: "kind" };
    expect(JSON.stringify(savedLook(look)).length).toBeLessThan(120);
    expect(readLook(JSON.parse(JSON.stringify(savedLook(look))))).toEqual(JSON.parse(JSON.stringify(look)));
  });
  it("is not broken by a link with nonsense in it", () => {
    expect(readLook({ dimensions: 7, forces: "x", steps: "many", shape: { all: "blob" }, charts: 4 })).toEqual(LOOK);
    expect(readLook(5)).toEqual(LOOK);
  });
});

describe("the camera", () => {
  it.each([2, 3] as const)("fits every point in the view, and keeps what is under the mouse there (%i-D)", (dims) => {
    const at = startPlaces(guess({ points: parseTable("p", `id,x,y,z\n${Array.from({ length: 60 }, (_, i) => `p${i},${(i * 37) % 101},${(i * 17) % 53},${(i * 71) % 89}`).join("\n")}`) }), dims, 5000, { x: "x", y: "y", z: "z" });
    const c = fitted(camera(dims), at, 800, 500);
    const s = sight(c, 800, 500);
    for (let i = 0; i < 60; ++i) {
      const [x, y, w] = project(s, at[3 * i], at[3 * i + 1], at[3 * i + 2]);
      expect(w).toBeGreaterThan(0);
      expect(x > 0 && x < 800 && y > 0 && y < 500).toBe(true);
    }
    const there = under(s, 600, 100, c.middle);
    const near = sight(closer(c, 2, 600, 100, s), 800, 500);
    const [x, y] = project(near, ...there);
    expect(x).toBeCloseTo(600, 0);
    expect(y).toBeCloseTo(100, 0);
  });
});

it("makes an example that is a network", async () => {
  const d = guess(await readTables(exampleFile(300, 6)));
  expect(d.points.rows).toBe(300);
  expect(d.dropped).toBe(0);
  expect(d.links.length / 2).toBeGreaterThan(400);
});
