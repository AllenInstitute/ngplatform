import { constants, zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { decodeZstdBytes, resetZstdDecoder } from "./zstd_bytes.js";

const data = new Uint8Array(200_000).map((_, i) => (i * 7) % 251);
const frame = new Uint8Array(zstdCompressSync(data));

describe("zstd decoding", () => {
  afterEach(() => resetZstdDecoder());

  it("uses the WebAssembly decoder while it works", async () => {
    let calls = 0;
    const out = await decodeZstdBytes(frame, async () => (++calls, data));
    expect(calls).toBe(1);
    expect(out).toBe(data);
  });

  it("decodes in JavaScript where the WebAssembly decoder fails, and from then on", async () => {
    let calls = 0;
    const broken = async () => {
      ++calls;
      throw new TypeError("A.getArg is not a function");
    };
    expect(Array.from(await decodeZstdBytes(frame, broken))).toEqual(Array.from(data));
    expect(Array.from(await decodeZstdBytes(frame, broken))).toEqual(Array.from(data));
    expect(calls).toBe(1);
  });

  it("reads a frame that ends in a checksum, and refuses one that does not match it", async () => {
    const summed = new Uint8Array(
      zstdCompressSync(data, { params: { [constants.ZSTD_c_checksumFlag]: 1 } }),
    );
    expect(summed[4] & 4).toBe(4);
    expect(await decodeZstdBytes(summed)).toEqual(data);
    const damaged = summed.slice();
    damaged[40] ^= 1;
    await expect(decodeZstdBytes(damaged)).rejects.toThrow(/does not match its checksum/);
    // The decoder is not taken for broken: the next frame is read, and a damaged one still refused.
    expect(await decodeZstdBytes(summed)).toEqual(data);
    await expect(decodeZstdBytes(damaged)).rejects.toThrow(/does not match its checksum/);
  });

  it("says plainly when the data is not zstd", async () => {
    const broken = async () => {
      throw new Error("x");
    };
    await expect(decodeZstdBytes(new Uint8Array([1, 2, 3, 4, 5]), broken)).rejects.toThrow(/zstd: the data could not be decoded/);
  });
});
