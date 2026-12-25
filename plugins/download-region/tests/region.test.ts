/**
 * The file's voxels: for random boxes the same as from the whole image, every
 * chunk needed read, and once; upright ones the store's own values.  And
 * what a download is said to take, against the bytes read from stores of
 * each kind.
 */
import { gzipSync } from "node:zlib";
import { forgetExamined } from "@ngplatform/sdk/examined";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apply4, identity4, type Mat4, type Vec3 } from "@ngplatform/sdk/mat4";
import { typed } from "@ngplatform/sdk/volume_out";
import { rotationOf } from "../../registration/manual.js";
import { resample } from "../../registration/volume_io.js";
import { type ChunkLayout, VolumeReader } from "../../volume-view/volume_reader.js";
import { N5, PRECOMPUTED } from "../../volume-view/sources.js";
import { type Box, gridFor, type PlacedLevel, straighten, type Values } from "../box.js";
import { chunksMet, costly, MAX_DOWNLOAD, MAX_IN_MEMORY, predictDownload, tooLarge } from "../cost.js";
import { makeRegion, planBands, type Source } from "../region.js";

/** Repeatable random numbers (mulberry32). */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SIZE: Vec3 = [90, 70, 53];
const CHUNK: Vec3 = [16, 8, 12];
const signal = () => new AbortController().signal;

/** An image nowhere 0, in chunks stored x slowest (as the HOA stores) or z slowest. */
function source(order: Vec3, type: "uint16" | "float32" = "uint16") {
  const next = random(5);
  const data = Float32Array.from({ length: SIZE[0] * SIZE[1] * SIZE[2] }, () => 1000 + Math.floor(next() * 60000));
  const stride: Vec3 = [0, 0, 0];
  stride[order[2]] = 1;
  stride[order[1]] = CHUNK[order[2]];
  stride[order[0]] = CHUNK[order[2]] * CHUNK[order[1]];
  const layout: ChunkLayout = { chunk: CHUNK, grid: SIZE.map((n, k) => Math.ceil(n / CHUNK[k])) as Vec3, stride, order, type, fill: 0, chunkBytes: 2 * 16 * 8 * 12 };
  const read: string[] = [];
  const made: Source = {
    size: SIZE,
    layout,
    read: async (chunks, _signal, visit) => {
      for (const at of chunks) {
        read.push(at.join());
        const values = new Float32Array(CHUNK[0] * CHUNK[1] * CHUNK[2]);
        for (let z = 0; z < CHUNK[2]; ++z)
          for (let y = 0; y < CHUNK[1]; ++y)
            for (let x = 0; x < CHUNK[0]; ++x) {
              const [i, j, k] = [at[0] * CHUNK[0] + x, at[1] * CHUNK[1] + y, at[2] * CHUNK[2] + z];
              if (i < SIZE[0] && j < SIZE[1] && k < SIZE[2]) values[x * stride[0] + y * stride[1] + z * stride[2]] = data[i + SIZE[0] * (j + SIZE[1] * k)];
            }
        visit(at, values);
      }
    },
  };
  const level: PlacedLevel = { size: SIZE, voxelToShown: Float64Array.from([0.02, 0, 0, 0.01, 0, 0.02, 0, 0.01, 0, 0, 0.02, 0.01, 0, 0, 0, 1]) as Mat4 };
  return { made, data, read, level };
}

function randomBox(next: () => number): Box {
  const r = rotationOf([next() * 360 - 180, next() * 360 - 180, next() * 360 - 180]);
  return {
    centre: SIZE.map((n) => next() * n * 0.02) as Vec3,
    axes: [0, 1, 2].map((c) => [r[c], r[3 + c], r[6 + c]]) as Box["axes"],
    size: [0.02 + next() * 1.4, 0.02 + next() * 1.4, next() < 0.2 ? 0 : next() * 0.8],
  };
}

/** A grid's voxels, put together from the runs handed over, each place written once. */
async function saved(from: Source, box: Box, level: PlacedLevel, values: Values, type: "uint16" | "float32" = "uint16") {
  const grid = gridFor(box, level, values, box.size[2] === 0);
  const width = type === "uint16" ? 2 : 4;
  const bytes = new Uint8Array(grid.size[0] * grid.size[1] * grid.size[2] * width);
  let written = 0;
  await makeRegion(from, grid, values === "upright", async (at, part) => (bytes.set(part, at), void (written += part.length)), () => {}, signal());
  expect(written).toBe(bytes.length);
  return { grid, out: typed(type, bytes) };
}

describe("a region of a known image", () => {
  it.each([["x slowest", [0, 1, 2]], ["z slowest", [2, 1, 0]]] as [string, Vec3][])("40 random boxes are as from the whole image, each chunk read once (%s)", async (_, order) => {
    const { made, data, read, level } = source(order);
    const next = random(11);
    let chunks = 0;
    let around = 0;
    for (let i = 0; i < 40; ++i) {
      read.length = 0;
      const { grid, out } = await saved(made, randomBox(next), level, "tilted");
      const whole = resample({ data, size: SIZE, type: "uint16", voxelToRas: identity4() }, { size: grid.size, voxelToRas: grid.toVoxel }, identity4(), "linear");
      expect(out).toEqual(whole);
      expect(new Set(read).size).toBe(read.length);
      // What was read is what the cost was worked out from, or a little less.
      const met = chunksMet(grid, made.layout, SIZE, 1)!;
      expect(read.length).toBeLessThanOrEqual(met.length);
      expect(planBands(grid, made, false).chunks).toBe(read.length);
      chunks += read.length;
      // The chunks of the upright box around it.
      const corners = Array.from({ length: 8 }, (_, c) => apply4(grid.toVoxel, [0, 1, 2].map((k) => ((c >> k) & 1 ? grid.size[k] - 1 : 0))));
      around += [0, 1, 2].reduce((n, k) => {
        const at = corners.map((p) => p[k]);
        const [lo, hi] = [Math.max(0, Math.floor(Math.min(...at) / CHUNK[k])), Math.min(made.layout.grid[k] - 1, Math.floor((Math.max(...at) + 1) / CHUNK[k]))];
        return n * Math.max(0, hi - lo + 1);
      }, 1);
    }
    expect(chunks).toBeLessThan(0.8 * around);
  });

  it("a real chunk left out would show", async () => {
    const { made, data, level } = source([2, 1, 0]);
    const box: Box = { ...randomBox(random(3)), centre: [0.9, 0.7, 0.5], size: [0.8, 0.8, 0.4] };
    const holed: Source = { ...made, read: (chunks, s, visit, unread) => made.read(chunks.slice(1), s, visit, unread) };
    const { grid, out } = await saved(holed, box, level, "tilted");
    expect(out).not.toEqual(resample({ data, size: SIZE, type: "uint16", voxelToRas: identity4() }, { size: grid.size, voxelToRas: grid.toVoxel }, identity4(), "linear"));
  });

  it("upright, original voxels: the store's own values, whichever way the box looked", async () => {
    const { made, data, level } = source([0, 1, 2], "float32");
    const next = random(23);
    for (let i = 0; i < 20; ++i) {
      const { grid, out } = await saved(made, straighten(randomBox(next), level), level, "upright", "float32");
      const [nx, ny, nz] = grid.size;
      let wrong = 0;
      for (let z = 0; z < nz; ++z)
        for (let y = 0; y < ny; ++y)
          for (let x = 0; x < nx; ++x) {
            const [a, b, c] = apply4(grid.toVoxel, [x, y, z]);
            const inside = a >= 0 && b >= 0 && c >= 0 && a < SIZE[0] && b < SIZE[1] && c < SIZE[2];
            if (out[x + nx * (y + ny * z)] !== (inside ? data[a + SIZE[0] * (b + SIZE[1] * c)] : 0)) ++wrong;
          }
      expect(wrong).toBe(0);
    }
  });

  it("stops when cancelled, and says so when every piece is refused", async () => {
    const { made, level } = source([2, 1, 0]);
    const grid = gridFor({ ...randomBox(random(3)), centre: [0.9, 0.7, 0.5] }, level, "tilted", false);
    const stop = new AbortController();
    const write = vi.fn(async () => {});
    await expect(makeRegion(made, grid, false, write, () => stop.abort(), stop.signal)).rejects.toThrow(/abort/i);
    expect(write).not.toHaveBeenCalled();
    const refused: Source = { ...made, read: async (chunks, _s, visit, unread) => chunks.forEach((at) => (visit(at, undefined), ++unread.count)) };
    await expect(makeRegion(refused, grid, false, write, () => {}, signal())).rejects.toThrow("refused access to every piece");
  });
});

// ------------------------------------------------------------ the download

const BASE = "http://region.test/";
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
afterEach(() => vi.unstubAllGlobals());

/** 64³ voxels of uint8 in 8³ chunks of uneven sizes, as each kind of store keeps them. */
type Made = { store: string; files: Map<string, Uint8Array> };
const N = 8;
const sizes = (() => {
  const next = random(41);
  return Array.from({ length: N ** 3 }, () => 512 + Math.floor(next() ** 3 * 4000));
})();
const values = (x: number) => new Uint8Array(512).fill(1 + x);
/** A chunk's values with gzip, as long as its size says: the file name gzip may give in its head makes up the length. */
const chunkAt = (x: number, y: number, z: number) => {
  const zipped = gzipSync(values(x));
  const name = new Uint8Array(sizes[x + N * (y + N * z)] - zipped.length).fill(97);
  name[name.length - 1] = 0;
  const out = new Uint8Array([...zipped.subarray(0, 10), ...name, ...zipped.subarray(10)]);
  out[3] = 8;
  return out;
};
const each = (visit: (x: number, y: number, z: number) => void) => {
  for (let z = 0; z < N; ++z) for (let y = 0; y < N; ++y) for (let x = 0; x < N; ++x) visit(x, y, z);
};
const AXES = ["z", "y", "x"].map((name) => ({ name, type: "space", unit: "millimeter" }));
const multiscales = [{ version: "0.4", axes: AXES, datasets: [{ path: "0", coordinateTransformations: [{ type: "scale", scale: [1, 1, 1] }] }] }];

function zarr2(): Made {
  const files = new Map([
    [".zattrs", json({ multiscales })],
    ["0/.zarray", json({ zarr_format: 2, shape: [64, 64, 64], chunks: [8, 8, 8], dtype: "|u1", compressor: { id: "gzip", level: 5 }, fill_value: 0, order: "C", filters: null })],
  ]);
  each((x, y, z) => files.set(`0/${z}.${y}.${x}`, chunkAt(x, y, z)));
  return { store: BASE, files };
}

/** Shards of 4 x 4 x 4 chunks. */
function sharded(): Made {
  const inner = { chunk_shape: [8, 8, 8], codecs: [{ name: "bytes" }, { name: "gzip", configuration: { level: 5 } }], index_codecs: [{ name: "bytes", configuration: { endian: "little" } }], index_location: "end" };
  const array = {
    zarr_format: 3,
    node_type: "array",
    shape: [64, 64, 64],
    data_type: "uint8",
    chunk_grid: { name: "regular", configuration: { chunk_shape: [32, 32, 32] } },
    chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
    fill_value: 0,
    codecs: [{ name: "sharding_indexed", configuration: inner }],
    dimension_names: ["z", "y", "x"],
  };
  const files = new Map([["zarr.json", json({ zarr_format: 3, node_type: "group", attributes: { ome: { version: "0.5", multiscales } } })], ["0/zarr.json", json(array)]]);
  for (let s = 0; s < 8; ++s) {
    const parts: Uint8Array[] = [];
    const index = new DataView(new ArrayBuffer(64 * 16));
    let at = 0;
    for (let c = 0; c < 64; ++c) {
      const part = chunkAt(4 * (s & 1) + (c & 3), 4 * ((s >> 1) & 1) + ((c >> 2) & 3), 4 * (s >> 2) + (c >> 4));
      index.setBigUint64(16 * c, BigInt(at), true);
      index.setBigUint64(16 * c + 8, BigInt(part.length), true);
      parts.push(part);
      at += part.length;
    }
    const shard = new Uint8Array(at + 1024);
    parts.reduce((o, p) => (shard.set(p, o), o + p.length), 0);
    shard.set(new Uint8Array(index.buffer), at);
    files.set(`0/c/${s >> 2}/${(s >> 1) & 1}/${s & 1}`, shard);
  }
  return { store: BASE, files };
}

function n5(): Made {
  const files = new Map([["attributes.json", json({ n5: "2.0.0", units: ["mm", "mm", "mm"], resolution: [1, 1, 1] })], ["s0/attributes.json", json({ dimensions: [64, 64, 64], blockSize: [8, 8, 8], dataType: "uint8", compression: { type: "gzip", level: 5 } })]]);
  each((x, y, z) => {
    const block = new Uint8Array([...new Uint8Array(16), ...chunkAt(x, y, z)]);
    const head = new DataView(block.buffer);
    head.setUint16(2, 3);
    for (let k = 0; k < 3; ++k) head.setUint32(4 + 4 * k, 8);
    files.set(`s0/${x}/${y}/${z}`, block);
  });
  return { store: N5 + BASE, files };
}

function precomputed(): Made {
  const files = new Map([["info", json({ type: "image", data_type: "uint8", num_channels: 1, scales: [{ key: "s0", size: [64, 64, 64], resolution: [1e6, 1e6, 1e6], chunk_sizes: [[8, 8, 8]], encoding: "raw" }] })]]);
  each((x, y, z) => files.set(`s0/${[x, y, z].map((c) => `${8 * c}-${8 * c + 8}`).join("_")}`, values(x)));
  return { store: PRECOMPUTED + BASE, files };
}

/** Serves a store; what it sent (bodies, not the answers to HEAD) is counted. */
function serve(files: Map<string, Uint8Array>, headless = false) {
  forgetExamined(BASE);
  const sent = { bytes: 0, heads: 0 };
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const bytes = files.get(String(input).slice(BASE.length));
    if (bytes === undefined) return new Response(null, { status: 404 });
    if (init?.method === "HEAD") {
      ++sent.heads;
      return new Response(null, { status: headless ? 405 : 200, headers: { "Content-Length": String(bytes.length) } });
    }
    const range = /^bytes=(\d*)-(\d*)$/.exec((init?.headers as Record<string, string> | undefined)?.Range ?? "");
    if (range === null) {
      sent.bytes += bytes.length;
      return new Response(bytes.slice() as BlobPart);
    }
    const start = range[1] === "" ? bytes.length - Number(range[2]) : Number(range[1]);
    const part = bytes.slice(start, range[1] === "" ? undefined : Number(range[2]) + 1);
    sent.bytes += part.length;
    return new Response(part as BlobPart, { status: 206, headers: { "Content-Range": `bytes ${start}-${start + part.length - 1}/${bytes.length}` } });
  });
  return sent;
}

describe.each([["Zarr v2", zarr2], ["sharded Zarr", sharded], ["N5", n5], ["precomputed", precomputed]] as [string, () => Made][])("a download from %s", (_, make) => {
  it("takes what it was said to, within 10 %, and gives the right values", async () => {
    const { store, files } = make();
    const sent = serve(files);
    const reader = new VolumeReader(undefined, undefined, 0);
    const { levels } = await reader.open([store], undefined);
    const layout = reader.layout(0);
    const level: PlacedLevel = { size: levels[0].size, voxelToShown: levels[0].voxelToRas };
    const r = rotationOf([20, -35, 50]);
    const box: Box = { centre: [30, 34, 31], axes: [0, 1, 2].map((c) => [r[c], r[3 + c], r[6 + c]]) as Box["axes"], size: [44, 40, 21] };
    const grid = gridFor(box, level, "tilted", false);
    const chunks = chunksMet(grid, layout, level.size, 1)!;
    expect(chunks.length).toBeGreaterThan(100);
    const said = (await predictDownload(chunks, layout, (at) => reader.storedBytes(0, at)))!;
    // Asked for without reading any of the image (a shard's index is read, once).
    const before = layout.shards === undefined ? sent.bytes : 0;
    const out = new Uint8Array(grid.size[0] * grid.size[1] * grid.size[2]);
    await makeRegion({ size: level.size, layout, read: (...a) => reader.rawChunks(0, ...a) }, grid, false, async (at, part) => out.set(part, at), () => {}, signal());
    const took = sent.bytes - before;
    expect(Math.abs(said / took - 1)).toBeLessThan(0.1);
    // Each chunk is the number of its place across, plus one.
    const [x, y, z] = [10, 12, 8];
    const at = apply4(grid.toVoxel, [x, y, z]);
    const across = 1 + Math.floor(at[0] / 8);
    expect([across, across + 1]).toContain(out[x + grid.size[0] * (y + grid.size[1] * z)]);
  });
});

it("says nothing of a download whose server does not say", async () => {
  const { store, files } = zarr2();
  serve(files, true);
  const reader = new VolumeReader();
  await reader.open([store], undefined);
  expect(await predictDownload([[1, 1, 1], [2, 1, 1]], reader.layout(0), (at) => reader.storedBytes(0, at))).toBeUndefined();
});

it("names what is too large, and a small file that takes a large download", () => {
  const text = (b: number) => `${b} bytes`;
  const cost = { file: 1000, download: 1000, held: 0 };
  expect(tooLarge(cost, [10, 10, 10], MAX_IN_MEMORY, text)).toBeUndefined();
  expect(tooLarge({ ...cost, download: MAX_DOWNLOAD + 1 }, [10, 10, 10], MAX_IN_MEMORY, text)).toMatch(/a download of/);
  expect(tooLarge({ ...cost, file: MAX_IN_MEMORY + 1 }, [10, 10, 10], MAX_IN_MEMORY, text)).toMatch(/this browser can save/);
  expect(tooLarge(cost, [40000, 10, 10], MAX_IN_MEMORY, text)).toMatch(/32,767 voxels/);
  expect(costly({ file: 2 ** 20, download: 2 ** 30, held: 0 })).toBe(true);
  expect(costly({ file: 2 ** 29, download: 2 ** 30, held: 0 })).toBe(false);
});
