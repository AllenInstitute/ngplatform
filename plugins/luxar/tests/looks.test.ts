/** The looks, the colour tables the shaders and the panel's bars share, and what the axes are called. */
import { describe, expect, it } from "vitest";
import type { LayerTransform } from "@ngplatform/sdk";
import type { StoreInfo } from "../client.js";
import { axisWords, looksFor, lookOfStyle, RAS_AXES } from "../looks.js";
import { withAttributes } from "../chunk_build.js";
import { barOf, builtUp, colourTable, covers, DEFAULT_STYLE, LUT_SIZE, readStyle, strengthOf, through } from "../style.js";

const RAS = { space: "RASmm" } as StoreInfo;
const placed = (matrix: number[]): LayerTransform => {
  const space = { names: ["x", "y", "z"], scales: [1, 1, 1], units: ["m", "m", "m"] };
  return { rank: 3, input: space, output: space, matrix: Float64Array.from(matrix), defaultMatrix: Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) };
};
const AS_STORED = placed([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

describe("a layer's own opacity", () => {
  it("scales its light: in full at Neuroglancer's defaults or above, less below them", () => {
    expect(strengthOf(undefined)).toEqual({ views3d: 1, sections: 1 });
    expect(strengthOf({ objectAlpha: 1, selectedAlpha: 0.5 })).toEqual({ views3d: 1, sections: 1 });
    expect(strengthOf({ objectAlpha: 0.1, selectedAlpha: 0.05 })).toEqual({ views3d: 0.1, sections: 0.1 });
    expect(strengthOf({ objectAlpha: "x", selectedAlpha: 0.9 })).toEqual({ views3d: 1, sections: 1 });
  });

  it("builds up where lines overlap, as Neuroglancer's does", () => {
    // Ten lines of 0.1 laid over one another.
    let left = 1;
    for (let i = 0; i < 10; ++i) left *= 0.9;
    expect(builtUp(0.1, 10)).toBeCloseTo(1 - left, 12);
    expect([builtUp(1, 40), builtUp(0, 40), builtUp(0.3, 0.2)]).toEqual([1, 0, expect.closeTo(0.3, 12)]);
  });
});

describe("looks", () => {
  it("are each told apart, saved and read back whole, for every kind of layer", () => {
    for (const kind of ["lines", "points", "mesh", "splats"] as const) {
      const looks = looksFor(kind);
      expect(new Set(looks.map((l) => l.set.blending)).size).toBe(looks.length);
      for (const l of looks) {
        const style = { ...DEFAULT_STYLE, ...l.set };
        expect(readStyle(JSON.parse(JSON.stringify(style)))).toEqual(style);
        expect(lookOfStyle(style, kind)).toEqual(l);
        // Width and brightness are the person's: the look stays.
        expect(lookOfStyle({ ...style, width: 7, exposure: 2 }, kind)?.id).toBe(l.id);
      }
    }
  });

  it("start lines with the first of them", () => {
    expect(DEFAULT_STYLE).toMatchObject(looksFor("lines")[0].set);
    expect(covers(DEFAULT_STYLE.blending)).toBe(true);
    expect(through(DEFAULT_STYLE.blending)).toBe(false);
  });
});

describe("colour tables", () => {
  it("run between the maps' own end colours, and the bar shows them", () => {
    const viridis = colourTable("viridis");
    expect(viridis.length).toBe(3 * LUT_SIZE);
    // matplotlib's viridis: #440154 to #fde725.
    expect([...viridis.slice(0, 3)].map((v) => Math.round(255 * v))).toEqual([68, 1, 84]);
    expect([...viridis.slice(-3)].map((v) => Math.round(255 * v))).toEqual([253, 231, 37]);
    expect([...colourTable("grey").slice(-3)]).toEqual([1, 1, 1]);
    expect(barOf([0, 0, 0, 1, 0.5, 0])).toBe("linear-gradient(to right, rgb(0 0 0), rgb(255 128 0))");
  });
});

describe("what x, y and z are called", () => {
  it("is said when the store says RAS, or is a tractography file, and only where it puts itself", () => {
    expect(axisWords(RAS, "https://a.test/t.zarrvectors/", AS_STORED)).toEqual(RAS_AXES);
    expect(axisWords({} as StoreInfo, "https://a.test/t.trk/|zarr-vectors:", AS_STORED)).toEqual(RAS_AXES);
    expect(axisWords({} as StoreInfo, "https://a.test/cells.zarrvectors/", AS_STORED)).toBeUndefined();
    expect(axisWords({ space: "voxel" } as StoreInfo, undefined, AS_STORED)).toBeUndefined();
    // Turned by hand: the scene's x may no longer be left to right.
    expect(axisWords(RAS, undefined, placed([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]))).toBeUndefined();
    expect(axisWords(RAS, undefined, undefined)).toBeUndefined();
  });
});

describe("values stored with the lines", () => {
  it("a reader is given only the attributes its colouring names", () => {
    const store = { description: { attributes: [{ id: "FA" }, { id: "MD" }, { id: "length" }], hasObjects: true }, levels: [{ path: "0", arrays: { vertices: "v", attributes: ["fa0", "md0", "len0"] } }, { path: "1", arrays: { vertices: "w", attributes: ["fa1", undefined, "len1"] } }] };
    const one = withAttributes(store, ["length", "gone"]);
    expect(one.description).toEqual({ attributes: [{ id: "length" }], hasObjects: true });
    expect(one.levels.map((l) => l.arrays)).toEqual([{ vertices: "v", attributes: ["len0"] }, { vertices: "w", attributes: ["len1"] }]);
    expect(withAttributes(store, []).levels[0].arrays.attributes).toEqual([]);
    expect(store.levels[0].arrays.attributes).toHaveLength(3);
  });
});
