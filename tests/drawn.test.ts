/** Numbers the views cannot draw, converted as they are read (src/sdk/drawn.ts). */
import { describe, expect, it } from "vitest";
import { drawnAs, drawnDescription, isLabels, STORED_AS, toDrawn } from "../src/sdk/drawn.js";

const bytes = (a: ArrayBufferView) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
const turned = (a: ArrayBufferView, width: number) => {
  const out = bytes(a).slice();
  for (let i = 0; i < out.length; i += width) out.subarray(i, i + width).reverse();
  return out;
};

describe("numbers the views cannot draw", () => {
  it("float64 as float32, in either order of bytes, from anywhere in a buffer", () => {
    const from = Float64Array.of(0, -1.5, 322, 1e-3, Infinity, NaN);
    const want = Float32Array.from(from);
    expect(toDrawn(bytes(from), "float64", false)).toEqual({ data: want, clipped: false });
    expect(toDrawn(turned(from, 8), "float64", true).data).toEqual(want);
    const shifted = new Uint8Array(from.byteLength + 3);
    shifted.set(bytes(from), 3);
    expect(toDrawn(shifted.subarray(3), "float64", false).data).toEqual(want);
  });

  it("says when a number is beyond what is drawn, and gives the nearest", () => {
    const far = toDrawn(bytes(Float64Array.of(1e300, -1e300, 1)), "float64", false);
    expect(far.clipped).toBe(true);
    expect([...far.data]).toEqual([3.4028234663852886e38, -3.4028234663852886e38, 1]);
    const whole = toDrawn(bytes(BigInt64Array.of(2n ** 31n, -(2n ** 31n) - 1n, 5n)), "int64", false);
    expect(whole).toEqual({ data: Int32Array.of(2147483647, -2147483648, 5), clipped: true });
  });

  it("int64 as int32, to the ends of what it holds; labels with all their digits", () => {
    const from = BigInt64Array.of(0n, -1n, 2147483647n, -2147483648n);
    expect(toDrawn(bytes(from), "int64", false)).toEqual({ data: Int32Array.of(0, -1, 2147483647, -2147483648), clipped: false });
    expect(toDrawn(turned(from, 8), "int64", true).data).toEqual(Int32Array.of(0, -1, 2147483647, -2147483648));
    expect(toDrawn(bytes(BigInt64Array.of(2n ** 40n + 7n)), "int64", false, true)).toEqual({ data: BigUint64Array.of(2n ** 40n + 7n), clipped: false });
  });

  it("float16 and bool", () => {
    expect(toDrawn(bytes(Uint16Array.of(0x3c00, 0xc000, 0x7c00, 0x0001)), "float16", false).data).toEqual(Float32Array.of(1, -2, Infinity, 2 ** -24));
    expect(toDrawn(turned(Uint16Array.of(0x3c00), 2), "float16", true).data).toEqual(Float32Array.of(1));
    expect(toDrawn(Uint8Array.of(0, 1, 255), "bool", false).data).toEqual(Uint8Array.of(0, 1, 1));
  });
});

describe("the description the views are given", () => {
  const v3 = (data_type: string, fill_value: unknown) => ({ node_type: "array", data_type, fill_value, attributes: { mine: 1 } });

  it("Zarr: a type that is drawn, how the numbers are stored, and the fill value as that type", () => {
    expect(drawnDescription(v3("float64", "0x7ff8000000000000"))).toEqual({ node_type: "array", data_type: "float32", fill_value: "NaN", attributes: { mine: 1, [STORED_AS]: "float64" } });
    expect(drawnDescription(v3("float64", 1e300)).fill_value).toBe(3.4028234663852886e38);
    expect(drawnDescription(v3("float16", "0x3c00")).fill_value).toBe(1);
    expect(drawnDescription(v3("bool", false))).toMatchObject({ data_type: "uint8", fill_value: 0 });
    expect(drawnDescription(v3("int64", -5))).toMatchObject({ data_type: "int32", fill_value: -5 });
    expect(drawnDescription(v3("int64", 5), true)).toMatchObject({ data_type: "uint64", fill_value: 5 });
  });

  it("Zarr v2 keeps its order of bytes; N5", () => {
    expect(drawnDescription({ dtype: ">f8", fill_value: null })).toEqual({ dtype: ">f4", fill_value: null });
    expect(drawnDescription({ dtype: "|b1", fill_value: false })).toEqual({ dtype: "|u1", fill_value: 0 });
    expect(drawnDescription({ dataType: "float64", dimensions: [3] })).toEqual({ dataType: "float32", dimensions: [3] });
  });

  it("leaves what is drawn as it is", () => {
    for (const same of [v3("uint16", 0), { dtype: "<u2" }, { dataType: "uint8", dimensions: [3] }, { node_type: "group" }]) expect(drawnDescription(same)).toBe(same);
    expect([drawnAs("uint16"), drawnAs("toString"), drawnAs("int64"), drawnAs("int64", true)]).toEqual([undefined, undefined, "int32", "uint64"]);
    expect([isLabels({ attributes: { ome: { "image-label": {} } } }), isLabels({ "image-label": {} }), isLabels({ attributes: {} }), isLabels(undefined)]).toEqual([true, true, false, false]);
  });
});
