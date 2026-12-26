/**
 * Cells whose files are damaged or gone: the cell is not drawn, the others
 * are, and the application is told which it is.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LevelPipeline } from "./chunk_pipeline.js";
import { openZarrVectorsStore } from "./store.js";
import type { ZarrVectorsStoreAccess } from "./store.js";
import { FIXTURE_DIR, fixtureListDirectories } from "./test_fixtures.js";
import { type DamagedCell, setDamageSink } from "./util.js";
import { ReadFailedError } from "./store.js";
import { ShardIndexCache } from "./zarr_array.js";

const signal = new AbortController().signal;
const told: DamagedCell[] = [];
afterEach(() => {
  setDamageSink(undefined);
  told.length = 0;
});

/** The fixture's level 0, one file of it changed. */
async function level(store: string, file: string, change: (bytes: Uint8Array) => Uint8Array | undefined) {
  const root = path.join(FIXTURE_DIR, `${store}.zarrvectors`);
  const access: ZarrVectorsStoreAccess = {
    url: "http://example/store/",
    shardIndexes: new ShardIndexCache(),
    listDirectories: fixtureListDirectories(store),
    read: async (key, { byteRange }) => {
      const at = path.join(root, key);
      if (!fs.existsSync(at) || fs.statSync(at).isDirectory()) return undefined;
      let bytes: Uint8Array | undefined = new Uint8Array(fs.readFileSync(at));
      if (key === file) bytes = change(bytes);
      if (bytes === undefined || byteRange === undefined) return bytes;
      if ("suffixLength" in byteRange) return bytes.slice(-byteRange.suffixLength);
      return bytes.slice(byteRange.offset, byteRange.offset + byteRange.length);
    },
  };
  const { description, levels } = await openZarrVectorsStore(access, undefined);
  setDamageSink((cell) => told.push(cell));
  return new LevelPipeline(access, description, levels[0]);
}

const CELL = [1, 1, 1];
const OTHER = [1, 1, 2];
const html = () => new TextEncoder().encode("<!DOCTYPE html><html>Sign in</html>");
const junk = (b: Uint8Array) => b.map((_, i) => (37 * i + 91) & 255);

describe("a cell of the store", () => {
  it.each([
    ["cut short", "poly_multichunk", "0/vertices/c/1/0/1", (b: Uint8Array) => b.slice(0, b.length / 2 - 1)],
    ["answered by a web page", "poly_multichunk", "0/vertices/c/1/0/1", html],
    ["of other bytes", "poly_zstd", "0/vertices/c/1/0/1", junk],
    ["of other bytes, gzip", "poly_gzip", "0/vertices/c/1/0/1", junk],
    ["with a broken index", "poly_multichunk", "0/vertex_fragments/c/1/0/1", junk],
  ])("%s is told of, and the others are drawn", async (_, store, file, change) => {
    const pipeline = await level(store, file, change);
    await expect(pipeline.downloadForDrawing(CELL, signal)).rejects.toThrow();
    expect(told[0]).toEqual({ store: "http://example/store/", level: "0", cell: "1.1.1", gone: false });
    const other = await pipeline.downloadForDrawing(OTHER, signal);
    expect(other!.numOwnVertices).toBeGreaterThan(0);
    expect(told.every((t) => t.cell === "1.1.1")).toBe(true);
  });

  it("listed but not there is told of", async () => {
    const pipeline = await level("poly_multichunk", "0/vertices/c/1/0/1", () => undefined);
    expect(await pipeline.downloadForDrawing(CELL, signal)).toBeUndefined();
    expect(told).toEqual([{ store: "http://example/store/", level: "0", cell: "1.1.1", gone: true }]);
  });

  it("that is empty, or could not be read for want of a connection, is not", async () => {
    const good = await level("poly_multichunk", "none", (b) => b);
    expect(await good.downloadForDrawing([0, 1, 0], signal)).toBeUndefined();
    expect((await good.downloadForDrawing(CELL, signal))!.numOwnVertices).toBeGreaterThan(0);
    const lost = await level("poly_multichunk", "0/vertices/c/1/0/1", () => {
      throw new ReadFailedError("network error");
    });
    await expect(lost.downloadForDrawing(CELL, signal)).rejects.toThrow("network");
    expect(told).toEqual([]);
  });
});
