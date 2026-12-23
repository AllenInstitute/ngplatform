/** What a member's picture reads: how much, and of which level. */
import { describe, expect, it } from "vitest";
import { MOST_BYTES, pictureLevel, sampledBytes } from "../pictures.js";

describe("the members' pictures", () => {
  it("works out what finding a level's range reads, from its metadata", () => {
    // 8 chunks of 64³ 16-bit voxels: all looked at.
    expect(sampledBytes({ shape: [128, 128, 128], chunks: [64, 64, 64], dtype: "<u2" })).toBe(8 * 64 ** 3 * 2);
    // A shard's inner chunks are what is read.
    expect(sampledBytes({ shape: [64, 64, 64], data_type: "uint8", chunk_grid: { configuration: { chunk_shape: [64, 64, 64] } }, codecs: [{ name: "sharding_indexed", configuration: { chunk_shape: [32, 32, 32] } }] })).toBe(8 * 32 ** 3);
    // A huge level is sampled: at most 128 of its chunks.
    expect(sampledBytes({ shape: [20000, 20000, 20000], chunks: [128, 128, 128], dtype: "|u1" })).toBeLessThanOrEqual(128 * 128 ** 3);
    // One whose chunks are large is over what may be read.
    expect(sampledBytes({ shape: [4096, 4096, 4096], chunks: [1024, 1024, 1024], dtype: "<f4" })).toBeGreaterThan(MOST_BYTES);
    expect(sampledBytes(undefined)).toBeUndefined();
    expect(sampledBytes({ shape: [2, 2], chunks: [2], dtype: "|u1" })).toBeUndefined();
  });

  it("takes the coarsest level that fills the picture, else the finest", () => {
    expect(pictureLevel([[800, 800, 10], [200, 200, 10], [50, 50, 10]])).toBe(1);
    expect(pictureLevel([[60, 40, 10], [30, 20, 10]])).toBe(0);
  });
});
