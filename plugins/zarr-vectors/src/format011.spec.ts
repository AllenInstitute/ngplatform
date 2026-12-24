/**
 * Stores of format 0.11, written and edited by zarr-vectors-py
 * (`testdata/generate_011.py`), read by both of this reader's paths and
 * compared with what zarr-vectors-py's own readers give.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ZarrVectorsGeometryDescription } from "./base.js";
import { LevelPipeline } from "./chunk_pipeline.js";
import { expandPresence } from "./format011.js";
import { LevelCells } from "./level_cells.js";
import { linkCellSpans, PackedLinkArray } from "./link_cells.js";
import { CrossChunkLinks } from "./links.js";
import { ObjectReader } from "./object_reader.js";
import type { ZarrVectorsStoreAccess } from "./store.js";
import { openZarrVectorsStore } from "./store.js";
import { fixtureListDirectories, fixtureRead, format011Fixtures, format011Store } from "./test_fixtures.js";
import { allExpected, denseObjects, drawn, facesOnly, objectsAlone } from "./test_objects.js";
import { parseZarrArrayMetadata, ShardIndexCache } from "./zarr_array.js";

const signal = new AbortController().signal;
const names = Object.keys(format011Fixtures().stores);

/** The place of `tag` among a store's attributes. */
const tagOf = (description: ZarrVectorsGeometryDescription) => description.attributes.findIndex((a) => a.name === "tag");

async function dense(access: ZarrVectorsStoreAccess) {
  const { description, levels } = await openZarrVectorsStore(access, undefined);
  const chunks = levels[0].arrays.vertices.attributes.nonempty_chunks;
  return denseObjects(new LevelPipeline(access, description, levels[0]), chunks, tagOf(description));
}

async function byObject(access: ZarrVectorsStoreAccess, ids: string[]) {
  const { description, levels } = await openZarrVectorsStore(access, undefined);
  const reader = new ObjectReader(access, description, levels[0]);
  return objectsAlone(reader, ids, tagOf(description), description.geometryKind === "mesh");
}

afterEach(() => vi.restoreAllMocks());

describe("format 0.11 stores", () => {
  it("were written by format 0.11", () => {
    expect(format011Fixtures().format_version).toBe("0.11.0");
    expect(names).toContain("skel_explicit_edited");
  });

  it.each(names)("%s: opens without a word about its version", async (name) => {
    const { warnings, levels, description } = await openZarrVectorsStore(format011Store(name).access, undefined);
    expect(warnings).toEqual(["store declares no axis units; it is shown unitless"]);
    expect(levels[0].arrays.packedLinks !== undefined).toBe(description.geometryKind !== "point_cloud");
  });

  it.each(names)("%s: the dense view shows every object as zarr-vectors-py reads it", async (name) => {
    const { access, objects } = format011Store(name);
    expect(await dense(access)).toEqual(drawn(allExpected(objects)));
  });

  it.each(names)("%s: each object alone is as zarr-vectors-py reads it", async (name) => {
    const { access, objects } = format011Store(name);
    const want = allExpected(objects);
    expect(await byObject(access, Object.keys(objects))).toEqual(name.startsWith("mesh") ? facesOnly(want) : want);
  });

  it("need no directory listing to find the links between chunks", async () => {
    const { access, objects } = format011Store("mesh");
    const listing = vi.fn(async () => {
      throw new Error("no listing");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = await openZarrVectorsStore(access, ["tag"]);
    const cells = LevelCells.forLevel(access, store.levels[0], store.description);
    const links = new CrossChunkLinks({ cells, listDirectories: listing });
    expect((await links.discover())!.arrays.length).toBeGreaterThan(3);
    expect(listing).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(Object.keys(objects)).toHaveLength(2);
  });

  it("read an object's own faces by byte range where the mesh writer grouped them", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { access, reads, files } = format011Store("mesh");
    const store = await openZarrVectorsStore(access, undefined);
    expect(store.levels[0].fragmentLinkGroups).toBe(true);
    const reader = new ObjectReader(access, store.description, store.levels[0]);
    const [chunk] = await reader.chunksOf(0n);
    reads.length = 0;
    const { indices } = await reader.readMeshNode(0n, chunk, signal);
    // Its own rows of the chunk's vertices and faces, not the other object's.
    const read = (array: string) =>
      reads.filter((r) => r.path === `0/${array}/c/${chunk.join("/")}`).reduce((n, r) => n + r.bytes, 0);
    const size = (array: string) => files.get(`0/${array}/c/${chunk.join("/")}`)!.length;
    expect(indices.length).toBeGreaterThan(0);
    expect(read("vertices")).toBeGreaterThan(0);
    expect(read("vertices")).toBeLessThan(size("vertices") / 2);
    expect(warn).not.toHaveBeenCalled();
    // An edit files faces where it likes, and takes the claim back.
    const edited = await openZarrVectorsStore(format011Store("mesh_edited").access, undefined);
    expect(edited.levels[0].fragmentLinkGroups).toBe(false);
  });

  it("take a fragment's object from the column edits keep right, not from the stale one", async () => {
    const { access } = format011Store("graph_edited");
    const store = await openZarrVectorsStore(access, undefined);
    expect(store.levels[0].arrays.fragmentSegmentIds).toBeDefined();
    expect(Object.keys(await dense(access)).sort()).toEqual(["0", "1", "2"]);
  });
});

describe("links cells", () => {
  it.each(Object.entries(format011Fixtures().cells))("%s: gives each offset's bytes", (_name, { segments, packed }) => {
    const cell = new Uint8Array(Buffer.from(packed, "hex"));
    const spans = linkCellSpans(cell);
    const got = Object.fromEntries([...spans].map(([s, [a, b]]) => [s, [...cell.subarray(a, b)]]));
    expect(got).toEqual(segments);
  });

  it("are refused when damaged or of a later version", () => {
    const cell = () => new Uint8Array(Buffer.from(format011Fixtures().cells.narrow.packed, "hex"));
    const later = cell();
    later[later.length - 1] = 2;
    expect(() => linkCellSpans(later)).toThrow(/version 2 is not supported/);
    const long = cell();
    long[long.length - 8] = 200;
    expect(() => linkCellSpans(long)).toThrow(/cannot hold its directory/);
    expect(() => linkCellSpans(cell().subarray(1))).toThrow(/payloads end at byte/);
    expect(() => linkCellSpans(cell().subarray(0, 4))).toThrow(/too short/);
  });

  it.each(["mesh", "graph", "skel_explicit"])("%s: read the same from their ends as whole", async (name) => {
    const { access, reads } = format011Store(name);
    const store = await openZarrVectorsStore(access, undefined);
    const array = parseZarrArrayMetadata("0/links/0", store.levels[0].arrays.packedLinks);
    const whole = new PackedLinkArray(array, access.read, access.shardIndexes);
    // Every cell counts as long, and its end holds less than its directory.
    const parts = new PackedLinkArray(array, access.read, access.shardIndexes, 16, 9);
    const cells = [...array.nonemptyCells!].map((key) => key.split(".").map(Number));
    let compared = 0;
    for (const segment of whole.segmentNames) {
      for (const cell of cells) {
        const want = await whole.segment(segment)!.readCell(cell);
        expect(await parts.segment(segment)!.readCell(cell)).toEqual(want);
        const intra = parts.segment(segment)!;
        if (intra.rangeAddressable) {
          expect(await intra.cellPayloadLength(cell)).toBe(want?.length ?? 0);
          if (want !== undefined) expect(await intra.readCellRange(cell, 8, 8)).toEqual(want.slice(8, 16));
        }
        if (want !== undefined) ++compared;
      }
    }
    expect(compared).toBeGreaterThan(5);
    expect(reads.length).toBeGreaterThan(0);
  });

  it("are fetched once for every offset of a chunk", async () => {
    const { access, reads } = format011Store("skel_explicit");
    const store = await openZarrVectorsStore(access, undefined);
    const array = parseZarrArrayMetadata("0/links/0", store.levels[0].arrays.packedLinks);
    const links = new PackedLinkArray(array, access.read, access.shardIndexes);
    const cell = [...array.nonemptyCells!][0].split(".").map(Number);
    reads.length = 0;
    await Promise.all(links.segmentNames.map((s) => links.segment(s)!.readCell(cell)));
    expect(reads.filter((r) => r.path.includes("/c/")).length).toBe(1);
  });
});

describe("compressed presence lists", () => {
  it.each(Object.entries(format011Fixtures().presence))("%s: gives the chunks", async (_name, { keys, stored }) => {
    expect(stored.encoding).toBe("ravel_delta_zlib");
    const got = await expandPresence(stored);
    expect([...got].sort()).toEqual([...keys].sort());
    expect(new Set(got).size).toBe(keys.length);
  });

  it("are refused when damaged or of an unknown encoding", async () => {
    const { stored } = format011Fixtures().presence.filled;
    await expect(expandPresence({ ...stored, encoding: "other" })).rejects.toThrow(/"other" is not supported/);
    await expect(expandPresence({ ...stored, count: stored.count + 1 })).rejects.toThrow(/damaged/);
    await expect(expandPresence({ ...stored, data: "AAAA" })).rejects.toThrow(/damaged/);
  });

  it("are read as the plain list in a store", async () => {
    const { access, files, objects } = format011Store("points");
    const path = "0/vertices/zarr.json";
    const json = JSON.parse(new TextDecoder().decode(files.get(path)));
    const keys: string[] = json.attributes.zarr_vectors.nonempty_chunks;
    // The same few chunks, stored as a long list is.
    const { deflateSync } = await import("node:zlib");
    const index = keys.map((k) => k.split(".").map(Number)).map(([x, y, z]) => 9 * x + 3 * y + z).sort((a, b) => a - b);
    const steps = Uint8Array.from(index, (v, i) => v - (i === 0 ? 0 : index[i - 1]));
    json.attributes.zarr_vectors.nonempty_chunks = {
      encoding: "ravel_delta_zlib", count: keys.length, origin: [0, 0, 0], shape: [3, 3, 3], dtype: "uint8",
      data: deflateSync(steps).toString("base64"),
    };
    files.set(path, new TextEncoder().encode(JSON.stringify(json)));
    const store = await openZarrVectorsStore(access, undefined);
    expect([...store.levels[0].arrays.vertices.attributes.nonempty_chunks].sort()).toEqual([...keys].sort());
    expect(await dense(access)).toEqual(allExpected(objects));
  });
});

describe("work left unfinished in a store", () => {
  /** `skel` with its root's or level's attributes changed. */
  function changed(path: string, change: (attributes: any) => void) {
    const store = format011Store("skel");
    const json = JSON.parse(new TextDecoder().decode(store.files.get(path)));
    change(json.attributes);
    store.files.set(path, new TextEncoder().encode(JSON.stringify(json)));
    return store;
  }

  it.each([
    ["zarr_vectors_edit_pending", /an edit of this store was not finished/],
    ["zarr_vectors_vacuum_pending", /a vacuum of this store was not finished/],
  ])("%s: is said, and the store still read", async (key, message) => {
    const { access, objects } = changed("zarr.json", (a) => (a[key] = true));
    const { warnings } = await openZarrVectorsStore(access, undefined);
    expect(warnings.filter((w) => message.test(w))).toHaveLength(1);
    expect(await dense(access)).toEqual(allExpected(objects));
  });

  it("shows a finest level that was not finished, and says so", async () => {
    const { access } = changed("0/zarr.json", (a) => (a.zarr_vectors.incomplete = "write_graph"));
    const { warnings, levels } = await openZarrVectorsStore(access, undefined);
    expect(levels).toHaveLength(1);
    expect(warnings.join()).toMatch(/0 was not finished \(write_graph\); some of it may be missing/);
  });

  it("refuses a finest level whose arrays are part way through being replaced", async () => {
    const { access } = changed("0/zarr.json", (a) => (a.zarr_vectors.swapping = ["vertices", "links/0"]));
    await expect(openZarrVectorsStore(access, undefined)).rejects.toThrow(/interrupted while replacing vertices, links\/0/);
  });

  it.each(["incomplete", "swapping"])("leaves out a coarser level marked %s", async (mark) => {
    const store = format011Store("skel");
    for (const [path, data] of [...store.files]) {
      if (path.startsWith("0/")) store.files.set(`1/${path.slice(2)}`, data);
    }
    const edit = (path: string, change: (attributes: any) => void) => {
      const json = JSON.parse(new TextDecoder().decode(store.files.get(path)));
      change(json.attributes);
      store.files.set(path, new TextEncoder().encode(JSON.stringify(json)));
    };
    edit("zarr.json", (a) => a.multiscales.layout.push({ asset: "1" }));
    expect((await openZarrVectorsStore(store.access, undefined)).levels.map((l) => l.path)).toEqual(["0", "1"]);
    edit("1/zarr.json", (a) => (a.zarr_vectors[mark] = ["vertices"]));
    const { levels, warnings } = await openZarrVectorsStore(store.access, undefined);
    expect(levels.map((l) => l.path)).toEqual(["0"]);
    expect(warnings.join()).toMatch(/1 was not finished .*the level is left out/);
  });
});

describe("older stores", () => {
  it("are read with the requests they were before", async () => {
    // `links/0` is a group there: nothing asks whether it is packed.
    const read = fixtureRead("skel_raw");
    const paths: string[] = [];
    const access: ZarrVectorsStoreAccess = {
      read: (path, options) => (paths.push(path), read(path, options)),
      listDirectories: fixtureListDirectories("skel_raw"),
      shardIndexes: new ShardIndexCache(),
    };
    const store = await openZarrVectorsStore(access, undefined);
    expect(store.levels[0].arrays.packedLinks).toBeUndefined();
    expect(store.levels[0].arrays.intraLinks).toBeDefined();
    expect(paths.filter((p) => p === "0/links/0/zarr.json")).toHaveLength(1);
    const pipeline = new LevelPipeline(access, store.description, store.levels[0]);
    await pipeline.download([0, 0, 0], signal);
    // Once more to find the links between chunks, as before.
    expect(paths.filter((p) => p === "0/links/0/zarr.json")).toHaveLength(2);
  });
});
