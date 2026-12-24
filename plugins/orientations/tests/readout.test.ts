/** One voxel in words: its directions, their sizes and its measures; and the check of how a file is read. */
import { describe, expect, it } from "vitest";
import { checkReading } from "../check.js";
import { computeGlyphs, type GlyphOptions } from "../glyphs.js";
import { checkWords } from "../panel.js";
import { drawGlyph, type Look } from "../picture.js";
import { probeOf } from "../probe.js";
import { num, readVoxel } from "../readout.js";
import type { ShBasis } from "../sh.js";
import { TENSOR_POSITIONS, type TensorOrder } from "../tensor.js";
import { directionWords, sidesOf, sideWord } from "../words.js";
import { fibreOdf } from "./synthetic.js";

const options = (patch: Partial<GlyphOptions>): GlyphOptions => ({
  kind: "sh",
  basis: "descoteaux07-legacy",
  tensorOrder: "fsl",
  toData: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  normalise: "minmax",
  tensorGlyph: "ellipsoid",
  subdivisions: 2,
  ...patch,
});
const degrees = (a: ArrayLike<number>, b: ArrayLike<number>) => (Math.acos(Math.min(1, Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) * 180) / Math.PI;

describe("directions in words", () => {
  it("names the nearest axis, and how far and where a direction leans from it", () => {
    expect(directionWords([1, 0, 0])).toBe("left–right");
    expect(directionWords([0, -1, 0.02])).toBe("front–back");
    const lean = (a: number) => [0, Math.cos((a * Math.PI) / 180), Math.sin((a * Math.PI) / 180)];
    expect(directionWords(lean(25))).toBe("front–back, 25° up at the front");
    // The same line, given from its other end; and mirrored.
    expect(directionWords(lean(25).map((v) => -v))).toBe("front–back, 25° up at the front");
    expect(directionWords(lean(-25))).toBe("front–back, 25° down at the front");
    expect(directionWords([-0.3, 0.3, 0.9])).toBe("up–down, 25° to the left and forward at the top");
    expect(directionWords([0, 0, 0])).toBe("none");
  });

  it("uses the sides an image's axes name", () => {
    const axis = (name: string, value: string) => ({ name, orientation: { type: "anatomical", value } });
    const sides = sidesOf([axis("z", "inferior-to-superior"), axis("y", "anterior-to-posterior"), axis("x", "right-to-left")])!;
    // +y is the back and +x the left here.
    expect(directionWords([0, 0.9, 0.42], sides)).toBe("front–back, 25° down at the front");
    expect(sideWord([1, 0, 0], sides)).toBe("left");
    expect(sidesOf([axis("x", "left-to-right"), { name: "y" }, { name: "z" }])).toBeUndefined();
    const mouse = sidesOf([axis("x", "left-to-right"), axis("y", "caudal-to-rostral"), axis("z", "ventral-to-dorsal")])!;
    expect(directionWords([0, 0.9, 0.42], mouse)).toBe("caudal–rostral, 25° towards dorsal at the rostral end");
  });
});

describe("one voxel", () => {
  it("gives a tensor's main direction, its other axes' sizes, FA, MD and eigenvalues", () => {
    const r = readVoxel([0.3e-3, 0, 0, 1.7e-3, 0, 0.3e-3], 6, options({ kind: "tensor" }))!;
    expect(degrees(r.directions[0].d, [0, 1, 0])).toBeLessThan(1e-3);
    expect(r.across!.map((v) => v.toFixed(3))).toEqual(["0.176", "0.176"]);
    expect(r.measures.map((m) => m.value)).toEqual(["0.799", "7.67 ×10⁻⁴", "1.70 0.30 0.30 ×10⁻³"]);
    expect(r.problem).toBeUndefined();
    expect(readVoxel([1, 0, 0, 1, 0, -0.5], 6, options({ kind: "tensor" }))!.problem).toMatch(/negative/);
  });

  it("gives an ODF's peaks to a fraction of a degree, strongest first", () => {
    const a = [0.6, 0.64, 0.48];
    const b = [0.8, -0.48, -0.36];
    const one = fibreOdf([a as [number, number, number]], "descoteaux07-legacy", 8);
    const two = fibreOdf([b as [number, number, number]], "descoteaux07-legacy", 8);
    const r = readVoxel(one.map((v, i) => 0.7 * v + two[i]), 45, options({}))!;
    expect(r.directions).toHaveLength(2);
    // At right angles, so neither pulls the other's peak far.
    expect(degrees(r.directions[0].d, b)).toBeLessThan(1);
    expect(degrees(r.directions[1].d, a)).toBeLessThan(1.5);
    expect(r.directions[1].share).toBeGreaterThan(0.6);
    expect(r.directions[1].share).toBeLessThan(0.8);
  });

  it("gives vectors and peaks with their lengths, mirrored axes applied; and nothing where there is nothing", () => {
    const r = readVoxel([0, 3, 4], 3, options({ kind: "vector", toData: [1, 0, 0, 0, -1, 0, 0, 0, 1] }))!;
    expect(r.directions).toEqual([{ d: [0, -0.6, 0.8], share: 1 }]);
    expect(r.measures).toEqual([{ name: "Length", value: "5" }]);
    const peaks = readVoxel([0, 0, 1, 2, 0, 0, NaN, NaN, NaN], 9, options({ kind: "peaks" }))!;
    expect(peaks.directions.map((d) => d.share)).toEqual([1, 0.5]);
    expect(readVoxel([0, 0, 0], 3, options({ kind: "vector" }))).toBeUndefined();
    expect(num(0.00012)).toBe("1.20 ×10⁻⁴");
    expect(num(0)).toBe("0");
  });

  it("draws the glyph as a view shows it: long along its direction, in its colour", () => {
    // From above, the front up and the right to the right.
    const look: Look = { right: [1, 0, 0], down: [0, -1, 0], into: [0, 0, -1] };
    const draw = (kind: "tensor" | "vector" | "sh", values: ArrayLike<number>) =>
      drawGlyph(computeGlyphs([0, 0, 0], Float32Array.from(values), values.length, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], options({ kind })), look, 64);
    // A direction to the front right: pixels at the top right and bottom left, none at the other corners.
    const s = Math.SQRT1_2;
    const has = (p: Uint8ClampedArray, x: number, y: number) => p[4 * (y * 64 + x) + 3] === 255;
    for (const p of [draw("vector", [s, s, 0]), draw("tensor", [1, 0.9, 0, 1, 0, 0.1]), draw("sh", fibreOdf([[s, s, 0]], "descoteaux07-legacy", 8))]) {
      expect([has(p, 48, 16), has(p, 16, 48), has(p, 16, 16), has(p, 48, 48)]).toEqual([true, true, false, false]);
    }
    const blue = draw("vector", [0, 0, 1]);
    const middle = blue.subarray(4 * (32 * 64 + 32), 4 * (32 * 64 + 32) + 3);
    expect(middle[2]).toBeGreaterThan(2 * middle[0]);
  });
});

describe("whether a file is read the right way", () => {
  /** Rings of fibres in turned planes, one inside the other, with nothing between them; each voxel's direction written by `write`. */
  const size: [number, number, number] = [24, 24, 24];
  const block = (components: number, write: (d: [number, number, number]) => ArrayLike<number>) => {
    const values = new Float32Array(24 ** 3 * components);
    // The ring's plane: turned, so that no mirror maps it to itself.
    const n = [0.36, 0.48, 0.8];
    let i = 0;
    for (let z = 0; z < 24; ++z)
      for (let y = 0; y < 24; ++y)
        for (let x = 0; x < 24; ++x, ++i) {
          const p = [x - 11.5, y - 11.5, z - 11.5];
          const h = p[0] * n[0] + p[1] * n[1] + p[2] * n[2];
          const q = p.map((v, k) => v - h * n[k]);
          const r = Math.hypot(q[0], q[1], q[2]);
          if (Math.abs(h) > 1.2 || (Math.abs(r - 9) > 1.2 && Math.abs(r - 5) > 1.2)) continue;
          const d = [n[1] * q[2] - n[2] * q[1], n[2] * q[0] - n[0] * q[2], n[0] * q[1] - n[1] * q[0]].map((v) => v / r) as [number, number, number];
          values.set(write(d), i * components);
        }
    return { size, values, components, voxelToRas: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1] };
  };
  const tensor = (order: TensorOrder, mirror = -1) => (d0: [number, number, number]) => {
    const d = d0.map((v, k) => (k === mirror ? -v : v));
    const six = [0.3 + 1.4 * d[0] ** 2, 1.4 * d[0] * d[1], 1.4 * d[0] * d[2], 0.3 + 1.4 * d[1] ** 2, 1.4 * d[1] * d[2], 0.3 + 1.4 * d[2] ** 2];
    const out = new Array(6);
    TENSOR_POSITIONS[order].forEach((p, k) => (out[p] = six[k] * 1e-3));
    return out;
  };

  it("finds a tensor order that gives negative axes, and a mirrored axis", () => {
    const right = checkReading(block(6, tensor("dipy")), options({ kind: "tensor", tensorOrder: "dipy" }));
    expect(right.better).toBeUndefined();
    expect(right.mirror).toBeUndefined();
    expect(right.runsOn.none).toBeGreaterThan(1.04 * Math.max(right.runsOn.x, right.runsOn.y, right.runsOn.z));
    expect(checkWords(right, 2)).toMatchObject({ fine: true, text: expect.stringMatching(/^Nothing looks wrong/) });

    const wrong = checkReading(block(6, tensor("dipy", 1)), options({ kind: "tensor", tensorOrder: "fsl" }));
    expect(wrong).toMatchObject({ reading: "fsl", better: "dipy", mirror: "y" });
    expect(checkWords(wrong, 2)).toMatchObject({ fine: false, mend: "Read in DIPY's order and mirror y" });
    // Mirrored already, as set in the panel: right again.
    expect(checkReading(block(6, tensor("dipy", 1)), options({ kind: "tensor", tensorOrder: "dipy", toData: [1, 0, 0, 0, -1, 0, 0, 0, 1] })).mirror).toBeUndefined();
  });

  it("finds the basis harmonics were written in, by what is negative", () => {
    for (const basis of ["descoteaux07-legacy", "tournier07"] as ShBasis[]) {
      const b = block(45, (d) => fibreOdf([d], basis, 8));
      expect(checkReading(b, options({ basis })).better).toBeUndefined();
      expect(checkReading(b, options({ basis: basis === "tournier07" ? "descoteaux07-legacy" : "tournier07" })).better).toBe(basis);
    }
  });

  it("says when it cannot tell: straight fibres, or hardly any", () => {
    const straight = checkReading({ size: [12, 12, 12], components: 3, values: Float32Array.from({ length: 12 ** 3 * 3 }, (_, i) => +(i % 3 === 0)), voxelToRas: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }, options({ kind: "vector" }));
    expect(checkWords(straight, 1)).toMatchObject({ fine: true, text: expect.stringMatching(/^Cannot tell/) });
    const empty = checkReading({ size: [4, 4, 4], components: 3, values: new Float32Array(192), voxelToRas: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }, options({ kind: "vector" }));
    expect(checkWords(empty, 1).text).toMatch(/^Too few/);
  });
});

describe("whether an image plausibly holds directions", () => {
  const group = (type: string, more: object = {}, attributes: object = {}) => ({
    attributes: { ...attributes, ome: { multiscales: [{ axes: [{ name: type === "time" ? "t" : "c", type }, { name: "z" }, { name: "y" }, { name: "x" }], datasets: [{ path: "0" }] }], ...more } },
  });
  const array = (n: number, data_type: string) => ({ shape: [n, 9, 9, 9], data_type });

  it("goes by what the file says, else the number and type of its values", () => {
    expect(probeOf(group("channel"), array(6, "float32"))).toEqual({ components: 6, directions: true, said: false });
    expect(probeOf(group("channel"), { shape: [45, 9, 9, 9], dtype: "<f4" })).toEqual({ components: 45, directions: true, said: false });
    // A colour picture, a film of 45 frames, dyes with names, one value a voxel.
    expect(probeOf(group("channel"), array(3, "uint8"))?.directions).toBe(false);
    expect(probeOf(group("channel"), array(6, "uint16"))?.directions).toBe(false);
    expect(probeOf(group("time"), array(45, "float32"))?.directions).toBe(false);
    const dyes = { omero: { channels: ["DAPI", "GFP", "RFP", "CY5", "a", "b"].map((label) => ({ label })) } };
    expect(probeOf(group("channel", dyes), array(6, "float32"))?.directions).toBe(false);
    expect(probeOf({ attributes: { ome: { multiscales: [{ axes: [{ name: "z" }, { name: "y" }, { name: "x" }], datasets: [] }] } } }, undefined)).toBeUndefined();
    // Three unit vectors' components, as the store itself says.
    expect(probeOf(group("channel", {}, { orientations: { type: "vector" } }), array(3, "float32"))?.directions).toBe(true);
  });
});
