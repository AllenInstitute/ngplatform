/**
 * The pieces of an image that the chunk worker read and Neuroglancer could
 * not draw: it only writes them to the console, and shows nothing there.
 * Here each is told of to the page (src/sdk/pieces.ts), by its file and with
 * what is wrong with it.
 */
import { Chunk } from "neuroglancer/unstable/chunk_manager/backend.js";
import "neuroglancer/unstable/datasource/zarr/codec/crc32c/decode.js";
import { registerCodec } from "neuroglancer/unstable/datasource/zarr/codec/decode.js";
import { CodecKind } from "neuroglancer/unstable/datasource/zarr/codec/index.js";
import { DATA_TYPE_BYTES } from "neuroglancer/unstable/util/data_type.js";
import type { Problem } from "../../sdk/data_problems.js";
import { lookAt, lookAtN5 } from "../../sdk/examine.js";
import { withoutChecksum } from "../../sdk/piece_bytes.js";
import { madeFromFile, problemIn } from "../../sdk/file_problems.js";
import { noteDamaged, noteProblem, UnreadError } from "../../sdk/pieces.js";
import { gcsReadable } from "../../sdk/sources.js";

const product = (list: Iterable<number>) => [...list].reduce((a, b) => a * b, 1);

interface Place {
  /** The file's address, as Neuroglancer has it. */
  url: string;
  /** What is wrong with it. */
  look?(bytes: Uint8Array): Promise<Problem | undefined>;
}

/** N5's compressions, by Neuroglancer's numbers for them (VolumeChunkEncoding in its datasource/n5/base.ts). */
const N5_PACKINGS = ["none", "zlib", "gzip", "blosc", "zstd"];

/** An address a page can fetch; undefined for one that needs a sign-in of its own. */
function fetchable(url: string): string | undefined {
  const plain = url.replace(/^gs:\/\/([^/]+)\//, "https://storage.googleapis.com/$1/").replace(/^s3:\/\/([^/]+)\//, "https://$1.s3.amazonaws.com/");
  return /^https?:/.test(plain) ? gcsReadable(plain) : undefined;
}

/** Where a volume's chunk is kept, as its source works it out itself; undefined for other kinds of chunk. */
function placeOf(chunk: any): Place | undefined {
  const { source, chunkGridPosition } = chunk;
  const parameters = source?.parameters;
  const at: number[] | undefined = chunkGridPosition && Array.from(chunkGridPosition as ArrayLike<number>);
  const base: unknown = parameters?.url;
  if (at === undefined || typeof base !== "string") return undefined;
  const folder = base.replace(/\/+$/, "");
  const problemIn = (seen: Awaited<ReturnType<typeof lookAt>>) => (seen.state === "bad" || seen.state === "other" ? seen.problem : undefined);
  const { metadata, encoding } = parameters;
  if (metadata?.codecs?.layoutInfo !== undefined) {
    // Zarr: the chunk's place in the array's own order of axes (as in Neuroglancer's datasource/zarr/backend.ts).
    const { physicalToLogicalDimension, readChunkShape } = metadata.codecs.layoutInfo[0];
    const rank = at.length;
    const index = new Array<number>(rank);
    for (let k = 0; k < rank; ++k) {
      const d = physicalToLogicalDimension[rank - 1 - k];
      index[d] = Math.floor((at[k] * readChunkShape[d]) / metadata.chunkShape[d]);
    }
    const separator = metadata.dimensionSeparator;
    // (ChunkKeyEncoding.DEFAULT is 0.)
    const name = metadata.chunkKeyEncoding === 0 ? `c${index.map((i) => separator + i).join("")}` : index.join(separator);
    const where = `${folder.split("/").pop()}/${name}`;
    const sharded = metadata.codecs.shardingInfo !== undefined;
    const packings = metadata.codecs[2]?.map((c: { name: string }) => c.name) ?? [];
    return {
      url: `${folder}/${name}`,
      ...(sharded ? {} : { look: async (bytes: Uint8Array) => problemIn(await lookAt(bytes, bytes.length, { packings, width: DATA_TYPE_BYTES[metadata.dataType as keyof typeof DATA_TYPE_BYTES] }, product(metadata.chunkShape as number[]), where)) }),
    };
  }
  const { spec } = source;
  if (typeof encoding !== "number" || spec === undefined) return undefined;
  const width = DATA_TYPE_BYTES[spec.dataType as keyof typeof DATA_TYPE_BYTES];
  if (source.gridShape === undefined) {
    const where = `${folder.split("/").pop()}/${at.join("/")}`;
    const packing = N5_PACKINGS[encoding];
    return { url: `${folder}/${at.join("/")}`, look: async (bytes) => problemIn(await lookAtN5(bytes, { packings: packing === "none" ? [] : [packing], width }, where)) };
  }
  // Precomputed: named by the voxels it holds.
  const lo = at.slice(0, 3).map((k, d) => k * spec.chunkDataSize[d]);
  const hi = lo.map((v, d) => Math.min(v + spec.chunkDataSize[d], spec.upperVoxelBound[d]));
  const name = lo.map((v, d) => `${v + spec.baseVoxelOffset[d]}-${hi[d] + spec.baseVoxelOffset[d]}`).join("_");
  if (parameters.sharding !== undefined) return { url: `${folder}/` };
  // (Encoding 0 is raw: the others are told of as broken.)
  const elements = product(hi.map((v, d) => v - lo[d])) * (spec.chunkDataSize[3] ?? 1);
  return { url: `${folder}/${name}`, ...(encoding === 0 ? { look: async (bytes: Uint8Array) => problemIn(await lookAt(bytes, bytes.length, { packings: [], width }, elements, `${folder.split("/").pop()}/${name}`)) } : {}) };
}

class ChecksumError extends Error {
  override name = "ChecksumError";
}

/** Zarr's checksums, which Neuroglancer's own codec takes off without looking: a piece that fails its own is not drawn. */
function verifyChecksums(): void {
  registerCodec({
    name: "crc32c",
    kind: CodecKind.bytesToBytes,
    async decode(_: unknown, encoded: Uint8Array<ArrayBuffer>) {
      const body = withoutChecksum(encoded);
      if (body === undefined) throw new ChecksumError("the bytes are not those the checksum was made for");
      return body as Uint8Array<ArrayBuffer>;
    },
  });
}

const told = new Set<string>();

/** From now on, tells of every volume chunk that fails once it was read. `read`: the worker's fetch. */
export function tellOfDamaged(read: typeof fetch): void {
  verifyChecksums();
  const failed = Chunk.prototype.downloadFailed;
  Chunk.prototype.downloadFailed = function (this: Chunk, error: any) {
    failed.call(this, error);
    // A store made from a file on this computer that cannot be read: what is wrong with the file.
    const base = (this as any).source?.parameters?.url;
    const file = typeof base === "string" ? madeFromFile(base) : undefined;
    if (file !== undefined && error?.status === 422) {
      const at = placeOf(this)?.url;
      if (at !== undefined && !told.has(file)) {
        told.add(file);
        void read(at).then((response) => {
          const problem = problemIn(at, response);
          if (problem !== undefined) noteProblem(file, problem);
        }, () => told.delete(file));
      }
      return;
    }
    // (What was not read at all is told of where it was asked for.)
    if (error instanceof UnreadError || error?.name === "AbortError" || /^(HTTP|Fetch|NotFound)/i.test(String(error?.name)) || error?.status !== undefined) return;
    const place = placeOf(this);
    if (place === undefined) return;
    const where = place.url.split("/").slice(-4).join("/");
    void (async () => {
      let problem: Problem | undefined;
      const url = fetchable(place.url);
      if (url !== undefined) {
        const response = await read(url).catch(() => undefined);
        if (response?.ok) problem = await place.look?.(new Uint8Array(await response.arrayBuffer()));
      }
      noteDamaged(place.url, problem ?? { code: error instanceof ChecksumError ? "piece-checksum" : "piece-broken", where });
    })();
  };
}
