/**
 * Pieces of an image that cannot be read are never taken for empty ones by
 * the shared image reader: a lost connection or a server's fault is tried
 * again, then an error; a piece that is not there (404) is the fill value; one
 * the server refuses (403) is the fill value and counted, and an error when
 * it refuses them all. In OME-Zarr (sharded or not), precomputed and N5
 * images, read here and through the image chunk worker.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TRIES } from "@ngplatform/sdk/pieces";
import { cache as workerCache, serve as serveChunks } from "../image_chunk_worker.js";
import { chunkSource, type LocalChunks, useChunkPort } from "../shared_chunks.js";
import { N5, PRECOMPUTED } from "../sources.js";
import { type Region, VolumeReader } from "../volume_reader.js";

const wait = TRIES.waitMs;
beforeAll(() => void (TRIES.waitMs = 1));
afterAll(() => void (TRIES.waitMs = wait));
afterEach(() => {
  useChunkPort(undefined);
  vi.unstubAllGlobals();
  (chunkSource() as LocalChunks).cache.forget("");
  workerCache.forget("");
});

const BASE = "http://pieces.test/";
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const signal = () => new AbortController().signal;
const ALL: Region = { lo: [0, 0, 0], hi: [8, 8, 8] };
const AXES = ["z", "y", "x"].map((name) => ({ name, type: "space", unit: "micrometer" }));
const multiscales = [{ version: "0.4", axes: AXES, datasets: [{ path: "0", coordinateTransformations: [{ type: "scale", scale: [1, 1, 1] }] }] }];
const hundred = () => new Uint8Array(64).fill(100);

/** 8³ voxels of 100 in 4³ chunks: 8 pieces, `bad` the half of them with z from 4. */
interface Made {
  store: string;
  files: Map<string, Uint8Array>;
  bad: (key: string) => boolean;
}

function zarr(): Made {
  const files = new Map([
    [".zgroup", json({ zarr_format: 2 })],
    [".zattrs", json({ multiscales })],
    ["0/.zarray", json({ zarr_format: 2, shape: [8, 8, 8], chunks: [4, 4, 4], dtype: "|u1", compressor: null, fill_value: 0, order: "C", filters: null })],
  ]);
  for (let c = 0; c < 8; ++c) files.set(`0/${c >> 2}.${(c >> 1) & 1}.${c & 1}`, hundred());
  return { store: BASE, files, bad: (key) => key.startsWith("0/1.") };
}

/** The same in two shards, one a half. */
function sharded(): Made {
  const inner = { chunk_shape: [4, 4, 4], codecs: [{ name: "bytes" }], index_codecs: [{ name: "bytes", configuration: { endian: "little" } }], index_location: "end" };
  const files = new Map([
    ["zarr.json", json({ zarr_format: 3, node_type: "group", attributes: { ome: { version: "0.5", multiscales } } })],
    [
      "0/zarr.json",
      json({
        zarr_format: 3,
        node_type: "array",
        shape: [8, 8, 8],
        data_type: "uint8",
        chunk_grid: { name: "regular", configuration: { chunk_shape: [4, 8, 8] } },
        chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
        fill_value: 0,
        codecs: [{ name: "sharding_indexed", configuration: inner }],
        dimension_names: ["z", "y", "x"],
      }),
    ],
  ]);
  const shard = new Uint8Array(4 * 64 + 4 * 16).fill(100, 0, 256);
  const index = new DataView(shard.buffer, 256);
  for (let c = 0; c < 4; ++c) {
    index.setBigUint64(16 * c, BigInt(64 * c), true);
    index.setBigUint64(16 * c + 8, 64n, true);
  }
  files.set("0/c/0/0/0", shard);
  files.set("0/c/1/0/0", shard);
  return { store: BASE, files, bad: (key) => key.startsWith("0/c/1/") };
}

function precomputed(): Made {
  const files = new Map([["info", json({ type: "image", data_type: "uint8", num_channels: 1, scales: [{ key: "s0", size: [8, 8, 8], resolution: [1, 1, 1], chunk_sizes: [[4, 4, 4]], encoding: "raw" }] })]]);
  const span = (i: number) => `${4 * i}-${4 * i + 4}`;
  for (let c = 0; c < 8; ++c) files.set(`s0/${span(c & 1)}_${span((c >> 1) & 1)}_${span(c >> 2)}`, hundred());
  return { store: PRECOMPUTED + BASE, files, bad: (key) => key.endsWith("_4-8") };
}

function n5(): Made {
  const array = { dimensions: [8, 8, 8], blockSize: [4, 4, 4], dataType: "uint8", compression: { type: "raw" } };
  const files = new Map([
    ["attributes.json", json({ n5: "2.0.0" })],
    ["s0/attributes.json", json(array)],
  ]);
  const block = new Uint8Array(16 + 64).fill(100, 16);
  const head = new DataView(block.buffer);
  head.setUint16(2, 3);
  for (let k = 0; k < 3; ++k) head.setUint32(4 + 4 * k, 4);
  for (let c = 0; c < 8; ++c) files.set(`s0/${c & 1}/${(c >> 1) & 1}/${c >> 2}`, block);
  return { store: N5 + BASE, files, bad: (key) => /^s0\/\d\/\d\/1$/.test(key) };
}

/** Serves `files`; `fault` may answer a request (or throw, as a lost connection does) in their place. `asked`: every key asked for, in order. */
function serve(files: Map<string, Uint8Array>, fault: (key: string, times: number) => Response | undefined = () => undefined): string[] {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const key = String(input).slice(BASE.length);
    if (init?.method !== "HEAD") asked.push(key);
    const answer = fault(key, asked.filter((k) => k === key).length);
    if (answer !== undefined) return answer;
    const bytes = files.get(key);
    if (bytes === undefined) return new Response(null, { status: 404 });
    const range = /^bytes=(\d*)-(\d*)$/.exec((init?.headers as Record<string, string> | undefined)?.Range ?? "");
    if (range === null) return new Response(bytes.slice() as BlobPart);
    const start = range[1] === "" ? bytes.length - Number(range[2]) : Number(range[1]);
    const end = range[1] === "" ? bytes.length : Math.min(bytes.length, Number(range[2]) + 1);
    return new Response(bytes.slice(start, end) as BlobPart, { status: 206, headers: { "Content-Range": `bytes ${start}-${end - 1}/${bytes.length}` } });
  });
  return asked;
}

const lost = (): never => {
  throw new TypeError("Failed to fetch");
};
const status = (code: number) => new Response(null, { status: code, statusText: `Status ${code}` });
const mean = (data: ArrayLike<number>) => Array.from(data).reduce((a, b) => a + b, 0) / data.length;

async function opened(made: Made): Promise<VolumeReader> {
  const reader = new VolumeReader();
  await reader.open([made.store], undefined);
  return reader;
}

const KINDS: [string, () => Made][] = [
  ["OME-Zarr", zarr],
  ["sharded OME-Zarr", sharded],
  ["precomputed", precomputed],
  ["N5", n5],
];

describe.each(KINDS)("half the pieces of an image (%s)", (_kind, make) => {
  it("lost on the network every time: an error that says so, not a mean of 50", async () => {
    const made = make();
    serve(made.files, (key) => (made.bad(key) ? lost() : undefined));
    const reader = await opened(made);
    await expect(reader.rawRegion(0, ALL, signal())).rejects.toThrow(/could not be read.*connection was lost.*asked 4 times/);
  });

  it("lost, or answered by a server in trouble, once or twice: read whole", async () => {
    const made = make();
    const codes = [429, 500, 502, 503, 504];
    let n = 0;
    serve(made.files, (key, times) => (!made.bad(key) || times > 2 ? undefined : times === 1 ? lost() : status(codes[n++ % 5])));
    const unread = { count: 0 };
    const { data } = await (await opened(made)).rawRegion(0, ALL, signal(), undefined, unread);
    expect(mean(data)).toBe(100);
    expect(unread.count).toBe(0);
  });

  it("not there (404): the fill value, and nothing to say", async () => {
    const made = make();
    const asked = serve(made.files, (key) => (made.bad(key) ? status(404) : undefined));
    const unread = { count: 0 };
    const { data } = await (await opened(made)).rawRegion(0, ALL, signal(), undefined, unread);
    expect(mean(data)).toBe(50);
    expect(unread.count).toBe(0);
    // Not asked for again.
    expect(asked.filter((k, i) => made.bad(k) && asked.indexOf(k) !== i && make !== sharded)).toEqual([]);
  });

  it("refused (403): the fill value, counted, also when what is kept is read again; each asked for once", async () => {
    const made = make();
    const asked = serve(made.files, (key) => (made.bad(key) ? status(403) : undefined));
    const reader = await opened(made);
    for (let i = 0; i < 2; ++i) {
      const unread = { count: 0 };
      const { data } = await reader.rawRegion(0, ALL, signal(), undefined, unread);
      expect(mean(data)).toBe(50);
      expect(unread.count).toBe(4);
    }
    const refused = asked.filter(made.bad);
    expect(refused.length).toBe(new Set(refused).size);
  });

  it("all refused: an error that says access was refused", async () => {
    const made = make();
    serve(made.files, (key) => (made.bad(key) || /^s?0\/(c\/)?\d/.test(key) ? status(403) : undefined));
    const reader = await opened(made);
    await expect(reader.rawRegion(0, ALL, signal())).rejects.toThrow(/refused access.*403/);
  });
});

describe("pieces that cannot be read", () => {
  it("are counted by every kind of read", async () => {
    const made = zarr();
    serve(made.files, (key) => (made.bad(key) ? status(403) : undefined));
    const reader = await opened(made);
    const points = Float64Array.from([1, 1, 1, 1, 1, 5]);
    const reads: [string, (unread: { count: number }) => Promise<unknown>][] = [
      ["volume", (u) => reader.volume(0, signal(), undefined, undefined, u)],
      ["rawVolume", (u) => reader.rawVolume(0, signal(), undefined, u)],
      ["exactRegion", (u) => reader.exactRegion(0, ALL, signal(), undefined, u)],
      ["eachRawChunk", (u) => reader.eachRawChunk(0, signal(), () => {}, undefined, undefined, u)],
    ];
    for (const [name, read] of reads) {
      const unread = { count: 0 };
      await read(unread);
      expect([name, unread.count]).toEqual([name, 4]);
    }
    const unread = { count: 0 };
    expect(Array.from(await reader.rawPoints(0, points, "nearest", signal(), unread))).toEqual([100, 0]);
    expect(unread.count).toBe(1);
  });

  it("are an error when the server is in trouble for good, naming what it said", async () => {
    const made = zarr();
    const asked = serve(made.files, (key) => (key === "0/1.0.0" ? status(503) : undefined));
    const reader = await opened(made);
    await expect(reader.rawVolume(0, signal())).rejects.toThrow(/chunk 1\.0\.0 could not be read: .*503 Status 503/);
    expect(asked.filter((k) => k === "0/1.0.0").length).toBe(TRIES.again + 1);
  });

  it("are the same through the image chunk worker, and a refused one is asked for again once the user asks", async () => {
    const made = zarr();
    let refusing = true;
    serve(made.files, (key) => (refusing && made.bad(key) ? status(403) : undefined));
    const { port1, port2 } = new MessageChannel();
    serveChunks(port1);
    useChunkPort(port2);
    const reader = await opened(made);
    const read = async () => {
      const unread = { count: 0 };
      // A box smaller than its chunks, so parts of them are handed over.
      const { data } = await reader.rawRegion(0, { lo: [1, 1, 1], hi: [7, 7, 7] }, signal(), undefined, unread);
      return [mean(data), unread.count];
    };
    expect(await read()).toEqual([50, 4]);
    expect(await read()).toEqual([50, 4]);
    refusing = false;
    workerCache.forgetRefused();
    expect(await read()).toEqual([100, 0]);
    port1.close();
  });

  it("stop being asked for when the read is cancelled", async () => {
    const made = zarr();
    TRIES.waitMs = 60_000;
    try {
      serve(made.files, (key) => (made.bad(key) ? lost() : undefined));
      const reader = await opened(made);
      const stop = new AbortController();
      const read = reader.rawRegion(0, ALL, stop.signal);
      setTimeout(() => stop.abort(), 20);
      await expect(read).rejects.toThrow(/abort/i);
    } finally {
      TRIES.waitMs = 1;
    }
  });

  it("of the level an image's brightness is taken from: an error when none of it can be read", async () => {
    const made = zarr();
    made.files.set("0/.zarray", json({ zarr_format: 2, shape: [8, 8, 8], chunks: [4, 4, 4], dtype: "<u2", compressor: null, fill_value: 0, order: "C", filters: null }));
    serve(made.files, (key) => (/^0\/\d/.test(key) ? lost() : undefined));
    await expect(opened(made)).rejects.toThrow(/connection was lost/);
    const { port1, port2 } = new MessageChannel();
    serveChunks(port1);
    useChunkPort(port2);
    await expect(opened(made)).rejects.toThrow(/connection was lost/);
    port1.close();
  });
});
