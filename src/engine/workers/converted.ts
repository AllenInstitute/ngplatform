/**
 * Pieces of images whose numbers Neuroglancer's views cannot draw, converted
 * in the chunk worker as they are read (src/sdk/drawn.ts).  A Zarr array says
 * how its numbers are stored in an attribute that the page puts in the
 * description it gives; an N5 level has no place for one, so its own
 * description is read when the first of its blocks is not as long as the
 * type drawn would make it.
 */
import "neuroglancer/unstable/datasource/zarr/codec/bytes/decode.js";
import { registerCodec } from "neuroglancer/unstable/datasource/zarr/codec/decode.js";
import { CodecKind } from "neuroglancer/unstable/datasource/zarr/codec/index.js";
import { PrecomputedVolumeChunkSource as N5VolumeChunkSource } from "neuroglancer/unstable/datasource/n5/backend.js";
import { ZarrVolumeChunkSource } from "neuroglancer/unstable/datasource/zarr/backend.js";
import { postProcessRawData } from "neuroglancer/unstable/sliceview/backend_chunk_decoders/postprocess.js";
import { DATA_TYPE_BYTES, DataType, makeDataTypeArrayView } from "neuroglancer/unstable/util/data_type.js";
import { convertEndian, Endianness } from "neuroglancer/unstable/util/endian.js";
import { BadData } from "../../sdk/data_problems.js";
import { drawnAs, STORED_AS, toDrawn } from "../../sdk/drawn.js";
import { lookAtN5 } from "../../sdk/examine.js";
import { noteDamaged } from "../../sdk/pieces.js";

const WIDTHS: Readonly<Record<string, number>> = { float64: 8, int64: 8, float16: 2, bool: 1 };
/** N5's compressions, by Neuroglancer's numbers for them (VolumeChunkEncoding in its datasource/n5/base.ts). */
export const N5_PACKINGS = ["none", "zlib", "gzip", "blosc", "zstd"];

/** How the numbers of an N5 level are stored, once that is known to be otherwise than drawn. */
const n5Stored = new WeakMap<object, string>();

/** The type a volume's numbers are stored as when they are converted; undefined when they are drawn as they are. */
export function storedAs(source: any): string | undefined {
  const said: unknown = source?.parameters?.metadata?.userAttributes?.[STORED_AS] ?? n5Stored.get(source);
  return typeof said === "string" && drawnAs(said) !== undefined ? said : undefined;
}

/** How many bytes each number takes in a volume's files. */
export function storedWidth(source: any, drawn: DataType): number {
  const stored = storedAs(source);
  return stored === undefined ? DATA_TYPE_BYTES[drawn] : WIDTHS[stored];
}

function converted(raw: Uint8Array, stored: string, big: boolean, drawn: DataType, url: string) {
  const { data, clipped } = toDrawn(raw, stored, big, drawn === DataType.UINT64);
  if (clipped) noteDamaged(url, { code: "type-clipped", said: stored, found: DataType[drawn].toLowerCase() });
  return data;
}

/** From now on, converts what is stored otherwise than it is drawn. */
export function convertStored(): void {
  // Neuroglancer's own, but for the arrays marked below.
  registerCodec({
    name: "bytes",
    kind: CodecKind.arrayToBytes,
    async decode(configuration: { endian: Endianness; stored?: string; url?: string }, { dataType, chunkShape }, encoded: Uint8Array<ArrayBuffer>) {
      const { endian, stored } = configuration;
      const elements = chunkShape.reduce((a, b) => a * b, 1);
      const width = stored === undefined ? DATA_TYPE_BYTES[dataType] : WIDTHS[stored];
      if (encoded.byteLength !== elements * width) throw new Error(`Raw-format chunk is ${encoded.byteLength} bytes, but ${elements} * ${width} = ${elements * width} bytes are expected.`);
      if (stored !== undefined) return converted(encoded, stored, endian === Endianness.BIG, dataType, configuration.url!);
      const data = makeDataTypeArrayView(dataType, encoded.buffer, encoded.byteOffset, encoded.byteLength);
      convertEndian(data, endian, width);
      return data;
    },
  });

  const zarr = ZarrVolumeChunkSource.prototype;
  const zarrDownload = zarr.download;
  zarr.download = function (this: any, chunk, signal) {
    const stored = storedAs(this);
    if (stored !== undefined) {
      const codec = this.chunkKvStore.decodeCodecs[CodecKind.arrayToBytes];
      codec.configuration.stored ??= stored;
      codec.configuration.url ??= this.parameters.url;
    }
    return zarrDownload.call(this, chunk, signal);
  };

  const n5 = N5VolumeChunkSource.prototype;
  const n5Download = n5.download;
  n5.download = async function (this: any, chunk, signal) {
    const drawn: DataType = this.spec.dataType;
    if (!n5Stored.has(this)) {
      try {
        return await n5Download.call(this, chunk, signal);
      } catch (error) {
        if (signal.aborted || (drawn !== DataType.FLOAT32 && drawn !== DataType.INT32) || !/^Raw-format chunk is/.test(String((error as Error)?.message))) throw error;
        const own = await this.chunkKvStore.store.read(`${this.chunkKvStore.path}attributes.json`, { signal });
        const type = own === undefined ? undefined : (await own.response.json())?.dataType;
        if (typeof type !== "string" || drawnAs(type) !== DataType[drawn].toLowerCase()) throw error;
        n5Stored.set(this, type);
      }
    }
    const stored = n5Stored.get(this)!;
    const path = `${this.chunkKvStore.path}${Array.from(chunk.chunkGridPosition as ArrayLike<number>).join("/")}`;
    const response = await this.chunkKvStore.store.read(path, { signal });
    if (response === undefined) return;
    const bytes = new Uint8Array(await response.response.arrayBuffer());
    const packing = N5_PACKINGS[this.parameters.encoding];
    const seen = await lookAtN5(bytes, { packings: packing === "none" ? [] : [packing], width: WIDTHS[stored] }, path);
    if (seen.state !== "good" || seen.raw === undefined) throw seen.state === "bad" || seen.state === "other" ? new BadData(seen.problem) : new Error(`${path} was not read`);
    const head = new DataView(bytes.buffer);
    chunk.chunkDataSize = Uint32Array.from({ length: head.getUint16(2) }, (_, d) => head.getUint32(4 + 4 * d));
    await postProcessRawData(chunk, signal, converted(seen.raw, stored, true, drawn, this.parameters.url));
  };
}
