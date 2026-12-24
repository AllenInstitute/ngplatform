/**
 * A store edited while it is open: what is read before it is reloaded, and
 * after. The stores are `testdata/generate_011.py`'s, each with an edited
 * copy whose files take the place of its own.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { LevelPipeline } from "./chunk_pipeline.js";
import { ObjectReader } from "./object_reader.js";
import { readObjectTable } from "./objects.js";
import { MadeFromStore, OpenStores } from "./open_stores.js";
import { noteEditable, openedStoreAccess, openStoreAccess, reloadCount, reloadStore, storeReloaded } from "./reload.js";
import { openZarrVectorsStore } from "./store.js";
import { fixtureListDirectories, fixtureRead, format011Store } from "./test_fixtures.js";
import { allExpected, denseObjects, drawn, facesOnly, objectsAlone } from "./test_objects.js";
import { ShardIndexCache } from "./zarr_array.js";

afterEach(() => vi.restoreAllMocks());

/** Store `before` opened as the worker's sources open it, and its files changed to `after`'s by `edit`. */
async function opened(before: string, after: string) {
  const store = format011Store(before);
  const edited = format011Store(after);
  const known = await openZarrVectorsStore(store.access, undefined);
  const { description } = known;
  const levels = [known.levels[0]];
  const stores = new OpenStores();
  const openAccess = () => ({ ...store.access, shardIndexes: new ShardIndexCache() });
  const open = () => stores.open("memory:", openAccess);
  const first = open();
  const pipeline = new MadeFromStore(first, { description, levels }, (access, now) =>
    new LevelPipeline(access, now.description, now.levels[0]));
  const reader = new MadeFromStore(first, { description, levels }, (access, now) =>
    new ObjectReader(access, now.description, now.levels[0]));
  const mesh = description.geometryKind === "mesh";
  const tag = description.attributes.findIndex((a) => a.name === "tag");
  const chunks = new Set<string>();
  for (const s of [store, edited]) {
    const { levels: [level] } = await openZarrVectorsStore(s.access, undefined);
    for (const key of level.arrays.vertices.attributes.nonempty_chunks) chunks.add(key);
  }
  const wanted = (objects: typeof store.objects) => {
    const all = allExpected(objects);
    return { dense: drawn(all), alone: mesh ? facesOnly(all) : all };
  };
  const alone = async (ids: string[]) => objectsAlone(await reader.get(), ids, tag, mesh);
  return {
    stores, open, first, reads: store.reads, files: store.files,
    before: wanted(store.objects),
    after: wanted(edited.objects),
    edit() {
      store.files.clear();
      for (const [path, data] of edited.files) store.files.set(path, data);
    },
    alone,
    async look(ids: string[]) {
      return { dense: await denseObjects(await pipeline.get(), [...chunks], tag), alone: await alone(ids) };
    },
  };
}

describe("a store edited while it is open", () => {
  it.each([
    // The first edit of a skeleton may store the links its row order implied.
    ["skel", "skel_explicit_edited"],
    ["skel", "skel_edited"],
    ["skel_explicit", "skel_explicit_edited"],
    ["graph", "graph_edited"],
    ["graph_ids", "graph_ids_edited"],
    ["lines", "lines_edited"],
    ["mesh", "mesh_edited"],
    ["points", "points_edited"],
  ])("%s, then %s: is read as it is now once reloaded", async (a, b) => {
    const s = await opened(a, b);
    expect(await s.look(Object.keys(s.before.alone))).toEqual(s.before);
    s.edit();
    s.stores.reload("memory:");
    expect(await s.look(Object.keys(s.after.alone))).toEqual(s.after);
  });

  it("gives an object the edit made, which was not there before", async () => {
    const s = await opened("skel_explicit", "skel_explicit_edited");
    const made = Object.keys(s.after.alone).filter((id) => !(id in s.before.alone));
    expect(made).toEqual(["4"]);
    expect((await s.look(made)).alone["4"].vertices).toEqual([]);
    s.edit();
    // What was kept of the object table still answers.
    expect((await s.alone(made))["4"].vertices).toEqual([]);
    s.stores.reload("memory:");
    const { alone } = await s.look(made);
    expect(alone["4"]).toEqual(s.after.alone["4"]);
    expect(alone["4"].vertices.length).toBeGreaterThan(1);
  });

  it("is opened again once for all its sources, and by sources made later", async () => {
    const s = await opened("skel", "skel_edited");
    s.edit();
    s.stores.reload("memory:");
    const known = await openZarrVectorsStore(format011Store("skel").access, undefined);
    // The main thread's description also lists object values for shaders.
    const description = {
      ...known.description,
      attributes: [
        ...known.description.attributes,
        { name: "length", id: "obj_length", dtype: "float32" as const, components: 1, objectValue: { column: "length" } },
      ],
    };
    const metadata = { description, levels: [known.levels[0]] };
    s.reads.length = 0;
    const [one, two] = await Promise.all([s.first.metadata(metadata), s.first.metadata(metadata)]);
    expect(s.reads.filter((r) => r.path === "zarr.json")).toHaveLength(1);
    expect(two).toEqual(one);
    expect(one.description.attributes).toEqual(description.attributes);
    expect(one.levels[0].arrays.attributes).toHaveLength(1);
    // Every layer of it taken away, and one added with what the page knew.
    s.stores.close("memory:", s.first);
    const later = s.open();
    expect(later).not.toBe(s.first);
    const now = await later.metadata(metadata);
    expect(now.levels[0].arrays.vertices).toEqual(one.levels[0].arrays.vertices);
    expect(now.levels[0].arrays.vertices).not.toEqual(known.levels[0].arrays.vertices);
  });

  it("does not use an object table the main thread read before the edit", async () => {
    const s = await opened("skel_explicit", "skel_explicit_edited");
    const table = (await readObjectTable(s.first.access, "0"))!;
    s.stores.seed("memory:", "0", table);
    s.edit();
    s.stores.reload("memory:");
    const now = (await readObjectTable(s.first.access, "0"))!;
    expect([...now.segmentIds]).toEqual([...table.segmentIds, 4n]);
  });

  it("is tried again after it could not be opened", async () => {
    const s = await opened("points", "points_edited");
    s.edit();
    const root = s.files.get("zarr.json")!;
    s.files.delete("zarr.json");
    s.stores.reload("memory:");
    await expect(s.look(["0"])).rejects.toThrow(/no zarr.json found/);
    s.files.set("zarr.json", root);
    expect(await s.look(Object.keys(s.after.alone))).toEqual(s.after);
  });
});

describe("reloading on the main thread", () => {
  it("tells the worker once for all of a store's sources, and opens the store afresh", async () => {
    const context = { kvStoreContext: {} } as any;
    const first = openStoreAccess(context, "memory://a/");
    const other = openStoreAccess(context, "memory://b/");
    noteEditable("memory://a/", true);
    const invoke = vi.fn();
    const heard: string[] = [];
    const off = storeReloaded.add((url) => void heard.push(url));
    for (let i = 0; i < 3; ++i) reloadStore({ invoke } as any, "memory://a/");
    expect(invoke.mock.calls).toEqual([["zarr-vectors/reloadStore", { storeUrl: "memory://a/" }]]);
    expect(heard).toEqual(["memory://a/"]);
    expect(reloadCount("memory://a/")).toBe(1);
    expect(openedStoreAccess("memory://a/")).not.toBe(first);
    expect(openedStoreAccess("memory://b/")).toBe(other);
    await Promise.resolve();
    reloadStore({ invoke } as any, "memory://a/");
    expect(reloadCount("memory://a/")).toBe(2);
    off();
  });

  it("leaves what is kept of a store of an older format, whose chunks alone are read again", async () => {
    const { editable } = await openZarrVectorsStore(format011Store("points").access, undefined);
    expect(editable).toBe(true);
    const older = { read: fixtureRead("skel_raw"), listDirectories: fixtureListDirectories("skel_raw"), shardIndexes: new ShardIndexCache() };
    expect((await openZarrVectorsStore(older, undefined)).editable).toBe(false);
    const access = openStoreAccess({ kvStoreContext: {} } as any, "memory://old/");
    noteEditable("memory://old/", false);
    const invoke = vi.fn();
    reloadStore({ invoke } as any, "memory://old/");
    expect(invoke).not.toHaveBeenCalled();
    expect(openedStoreAccess("memory://old/")).toBe(access);
  });
});
