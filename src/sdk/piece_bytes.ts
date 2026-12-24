/**
 * What the bytes of one file of an image are, whatever its description says:
 * its compression by its first bytes, a web page sent in its place, its
 * checksum; and unpacking it without Neuroglancer's workers.
 */

/** Compressions told by their first bytes, `none` for what is not packed. */
export type Packing = "none" | "gzip" | "zlib" | "zstd" | "blosc" | "bz2" | "lzma" | "jpeg" | "png";

/** Those unpacked here. */
export const UNPACKED: readonly Packing[] = ["none", "gzip", "zlib", "zstd", "blosc"];

const starts = (bytes: Uint8Array, ...magic: number[]) => magic.every((b, i) => bytes[i] === b);
const word = (bytes: Uint8Array, at: number) => (bytes.length < at + 4 ? -1 : new DataView(bytes.buffer, bytes.byteOffset).getUint32(at, true));

/** Whether a file is a web page (or a server's XML answer): what is sent for a sign-in, or for a file not found. */
export function isWebPage(bytes: Uint8Array): boolean {
  const text = new TextDecoder().decode(bytes.subarray(0, 256)).replace(/^\ufeff/, "").trimStart();
  return /^<(!doctype|html|head|body|\?xml|error)/i.test(text);
}

/** A file's compression from its first bytes and its `size`; undefined when they are no compression's. */
export function packingOf(bytes: Uint8Array, size: number): Packing | undefined {
  if (starts(bytes, 0x1f, 0x8b, 8)) return "gzip";
  if (starts(bytes, 0x28, 0xb5, 0x2f, 0xfd)) return "zstd";
  if (starts(bytes, 0xff, 0xd8, 0xff)) return "jpeg";
  if (starts(bytes, 0x89, 0x50, 0x4e, 0x47)) return "png";
  if (starts(bytes, 0x42, 0x5a, 0x68) && bytes[3] >= 0x31 && bytes[3] <= 0x39) return "bz2";
  if (starts(bytes, 0xfd, 0x37, 0x7a, 0x58, 0x5a)) return "lzma";
  // Blosc has no mark of its own: its version, and its own length in its header.
  if (bytes[0] >= 1 && bytes[0] <= 5 && word(bytes, 12) === size) return "blosc";
  // zlib's two bytes are met by chance once in some thousands: to be tried.
  if (bytes[0] === 0x78 && ((bytes[0] << 8) | bytes[1]) % 31 === 0) return "zlib";
  return undefined;
}

async function inflate(bytes: Uint8Array, format: "gzip" | "deflate"): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A file's bytes unpacked; an error when they cannot be. */
export async function unpack(bytes: Uint8Array, packing: Packing): Promise<Uint8Array> {
  switch (packing) {
    case "none":
      return bytes;
    case "gzip":
      return inflate(bytes, "gzip");
    case "zlib":
      return inflate(bytes, "deflate");
    case "zstd": {
      // (Plain JavaScript: a broken file does not harm the WebAssembly decoder the readers use.)
      const { decompress } = await import("fzstd");
      return decompress(bytes);
    }
    case "blosc": {
      // Its decoder takes the lengths in the header as they are.
      if (word(bytes, 12) !== bytes.length) throw new Error("the file's length is not the one its header gives");
      const { default: Blosc } = await import("numcodecs/blosc");
      return (await Blosc.fromConfig({ id: "blosc" } as never).decode(bytes)) as Uint8Array;
    }
    default:
      throw new Error(`${packing} is not unpacked here`);
  }
}

let table: Uint32Array | undefined;

/** The CRC-32C of some bytes. */
export function crc32c(bytes: Uint8Array): number {
  if (table === undefined) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; ++n) {
      let c = n;
      for (let k = 0; k < 8; ++k) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; ++i) c = table[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Bytes that end with their CRC-32C, without it; undefined when it is not theirs. */
export function withoutChecksum(bytes: Uint8Array): Uint8Array | undefined {
  if (bytes.length < 4) return undefined;
  const body = bytes.subarray(0, bytes.length - 4);
  return crc32c(body) === word(bytes, bytes.length - 4) >>> 0 ? body : undefined;
}

/** JSON as programs write it: with a byte-order mark before it, or with NaN and Infinity, which JSON has not (read as null). */
export function lenientJson(text: string): unknown {
  return JSON.parse(text.replace(/^\ufeff/, "").replace(/"(?:[^"\\]|\\.)*"|-?\bInfinity\b|\bNaN\b/g, (m) => (m[0] === '"' ? m : "null")));
}
