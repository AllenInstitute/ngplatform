/** The files: a TIFF stack read back tag by tag (and by the app's own TIFF reader), and a NIfTI placed where the box was. */
import { describe, expect, it } from "vitest";
import { niftiHeader, type VoxelType } from "@ngplatform/sdk/volume_out";
import type { Vec3 } from "@ngplatform/sdk/mat4";
import { tiffStart } from "@ngplatform/sdk/tiff_out";

/** A TIFF's pages: each tag's values (the text and fractions followed). */
function pages(bytes: Uint8Array): Map<number, number | string | [number, number]>[] {
  const v = new DataView(bytes.buffer);
  expect([v.getUint16(0, true), v.getUint16(2, true)]).toEqual([0x4949, 42]);
  const out = [];
  for (let at = v.getUint32(4, true); at !== 0; ) {
    const tags = new Map<number, number | string | [number, number]>();
    const n = v.getUint16(at, true);
    let before = 0;
    for (let i = 0; i < n; ++i) {
      const e = at + 2 + 12 * i;
      const [tag, kind, count] = [v.getUint16(e, true), v.getUint16(e + 2, true), v.getUint32(e + 4, true)];
      // In order, as the format asks.
      expect(tag).toBeGreaterThan(before);
      before = tag;
      const value = kind === 3 ? v.getUint16(e + 8, true) : v.getUint32(e + 8, true);
      tags.set(tag, kind === 2 ? new TextDecoder().decode(bytes.subarray(value, value + count)) : kind === 5 ? [v.getUint32(value, true), v.getUint32(value + 4, true)] : value);
    }
    out.push(tags);
    at = v.getUint32(at + 2 + 12 * n, true);
  }
  return out;
}

const size: Vec3 = [5, 4, 3];
const stack = (type: VoxelType, more = {}) => tiffStart({ size, voxel: [0.00801, 0.00801, 0.016], type, window: [100, 9000], description: "Made by ngplatform", ...more });

describe("a TIFF stack", () => {
  it("has a page a slice, the voxels after them all, slice by slice", () => {
    const start = stack("uint16");
    const all = pages(start);
    expect(all).toHaveLength(3);
    all.forEach((page, k) => {
      expect([256, 257, 258, 259, 277, 278, 279].map((t) => page.get(t))).toEqual([5, 4, 16, 1, 1, 4, 40]);
      expect(page.get(273)).toBe(start.length + 40 * k);
    });
  });

  it("states the voxel size as ImageJ does: pixels a micrometre, and the slices' spacing", () => {
    const [first] = pages(stack("uint16"));
    const [a, b] = first.get(282) as [number, number];
    expect(b / a).toBeCloseTo(8.01, 6);
    expect(first.get(283)).toEqual(first.get(282));
    const text = first.get(270) as string;
    expect(text).toMatch(/^ImageJ=/);
    for (const line of ["images=3", "slices=3", "unit=micron", "spacing=16", "min=100", "max=9000", "Made by ngplatform"]) expect(text.split("\n")).toContain(line);
    expect(text.endsWith("\0")).toBe(true);
    // Signed 16-bit values are counted from the lowest one there, as Fiji reads them.
    expect((pages(stack("int16"))[0].get(270) as string).split("\n")).toEqual(expect.arrayContaining(["min=32868", "max=41768"]));
  });

  it("as OME-TIFF, says its size, number type and voxel size in OME's XML, whole however long the text", () => {
    for (const description of ["Made by ngplatform", "A & B <x> ".repeat(500)]) {
      const start = stack("float32", { ome: { name: 'a "brain"' }, description });
      expect(start.length).toBe(stack("float32").length);
      const text = pages(start)[0].get(270) as string;
      expect(text).toMatch(/^<\?xml/);
      expect(text.trimEnd().replace(/\s*\0$/, "")).toMatch(/<\/OME>$/);
      for (const part of ['Name="a &quot;brain&quot;"', 'Type="float"', 'SizeX="5" SizeY="4" SizeZ="3"', 'PhysicalSizeX="8.01"', 'PhysicalSizeZ="16"']) expect(text).toContain(part);
      expect(text).not.toMatch(/&(?!amp;|lt;|gt;|quot;)/);
    }
  });

  it("states each number type, and is as long whatever the text", () => {
    const formats: [VoxelType, number, number][] = [["uint8", 8, 1], ["int16", 16, 2], ["uint32", 32, 1], ["float32", 32, 3]];
    for (const [type, bits, format] of formats) {
      const [first] = pages(stack(type));
      expect([first.get(258), first.get(339)]).toEqual([bits, format]);
    }
    const long = stack("uint16", { description: "INCOMPLETE: µ ".repeat(400) });
    expect(long.length).toBe(stack("uint16").length);
    expect(pages(long)).toHaveLength(3);
  });

  it("refuses what its 32-bit places cannot hold", () => {
    expect(() => tiffStart({ size: [2000, 2000, 600], voxel: [1, 1, 1], type: "uint16", description: "" })).toThrow(/4 GB/);
  });
});

it("a NIfTI is placed by the box: right-handed, its rows and columns the box's", () => {
  const m = Float64Array.from([0, 0, 0.02, 5, 0.02, 0, 0, 6, 0, 0.02, 0, 7, 0, 0, 0, 1]);
  const v = new DataView(niftiHeader({ size, type: "uint16", voxelToRas: m }, { description: "x" }).buffer);
  expect([1, 2, 3].map((k) => v.getInt16(40 + 2 * k, true))).toEqual(size);
  const sform = Array.from({ length: 12 }, (_, i) => v.getFloat32(280 + 4 * i, true));
  sform.forEach((s, i) => expect(s).toBeCloseTo(m[i], 6));
  expect(v.getFloat32(76, true)).toBe(1);
});
