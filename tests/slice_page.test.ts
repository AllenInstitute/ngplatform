import { describe, expect, it } from "vitest";
import { evenPlaces, pageLayout, placeText, pngAtDpi } from "../src/core/slice_page.js";
import { roundLength } from "../src/sdk/format.js";

describe("a page of slices", () => {
  it("spaces slices evenly, the first and last where asked", () => {
    expect(evenPlaces(10, 20, 3)).toEqual([10, 15, 20]);
    expect(evenPlaces(20, 10, 2)).toEqual([20, 10]);
    expect(evenPlaces(10, 20, 1)).toEqual([15]);
    expect(evenPlaces(NaN, 20, 4)).toEqual([]);
  });

  it("is as wide as asked at its dots an inch, its pictures in rows with their proportions", () => {
    const l = pageLayout({ count: 24, columns: 6, width: 180, dpi: 300, dark: false }, 1.25);
    expect(l.width).toBe(Math.round((180 / 25.4) * 300));
    expect(l.cells.length).toBe(24);
    expect(new Set(l.cells.map((c) => c.x)).size).toBe(6);
    expect(new Set(l.cells.map((c) => c.y)).size).toBe(4);
    expect(l.cell.width / l.cell.height).toBeCloseTo(1.25, 1);
    const last = l.cells[23];
    expect(last.x + l.cell.width).toBeLessThanOrEqual(l.width);
    expect(last.y + l.cell.height + l.line).toBeLessThanOrEqual(l.height);
    // Fewer slices than columns fill the width.
    expect(pageLayout({ count: 2, columns: 6, width: 100, dpi: 100, dark: false }, 1).cell.width).toBeGreaterThan(180);
  });

  it("has a round scale bar", () => {
    expect([7, 12, 0.3, 2, 99].map(roundLength)).toEqual([5, 10, 0.2, 2, 50]);
  });

  it("says its dots an inch in the PNG", async () => {
    const png = new Blob([new Uint8Array(33), new Uint8Array([1, 2, 3])], { type: "image/png" });
    const out = new Uint8Array(await (await pngAtDpi(png, 300)).arrayBuffer());
    expect(out.length).toBe(33 + 21 + 3);
    const view = new DataView(out.buffer, 33);
    expect(new TextDecoder().decode(out.subarray(37, 41))).toBe("pHYs");
    expect([view.getUint32(0), view.getUint32(8), view.getUint32(12), out[33 + 16]]).toEqual([9, 11811, 11811, 1]);
    // The checksum any PNG reader checks: libpng's for these bytes.
    expect(view.getUint32(17).toString(16)).toBe("78a53f76");
    expect(Array.from(out.subarray(54))).toEqual([1, 2, 3]);
  });
});

describe("a slice's place", () => {
  it("is in the unit its spacing suits", () => {
    expect(placeText("z", 12, 0.0012, "m", 2)).toBe("z 14.4 mm");
    expect(placeText("z", 1000, 4e-8, "m", 50)).toBe("z 40 µm");
    expect(placeText("t", 3, 2, "s", 1)).toBe("t 6 s");
    expect(placeText("c", 3, 1, "", 1)).toBe("c 3");
  });
});
