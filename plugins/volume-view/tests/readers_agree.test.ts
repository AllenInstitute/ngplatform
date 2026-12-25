/**
 * The page's image readers against the shared test images (runner/tests/data/reader_vectors.json, written by
 * runner/tests/make_reader_vectors.py; the runner's readers are checked against the same file by
 * runner/tests/test_readers_agree.py): each point's place in mm and value, or a refusal in words, and the table of
 * units.  The file itself is checked against Neuroglancer, whose placement is the reference.
 */
import { readFileSync } from "node:fs";
import { forgetExamined } from "@ngplatform/sdk/examined";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseOmeMetadata } from "neuroglancer/unstable/datasource/zarr/ome.js";
import { OME_LENGTHS, UNIT_MM, unitMm } from "@ngplatform/sdk/units";
import { normalizeUnitScale } from "../../zarr-vectors/src/store.js";
import { apply } from "../ome.js";
import { storeOf } from "../sources.js";
import { VolumeReader } from "../volume_reader.js";

interface Point {
  level: string;
  /** x, y, z. */
  voxel: [number, number, number];
  mm: [number, number, number];
  value: number;
}
interface Case {
  scheme: string;
  files: Record<string, string>;
  points?: Point[];
  refused?: string;
  /** The unit taken for one the store does not name. */
  assumed?: string;
}
const { units, cases } = JSON.parse(readFileSync(new URL("../../../runner/tests/data/reader_vectors.json", import.meta.url), "utf8")) as { units: Record<string, number>; cases: Record<string, Case> };

const BASE = "https://readers.test/image/";
const bytesOf = (c: Case, key: string): Uint8Array | undefined => (key in c.files ? new Uint8Array(Buffer.from(c.files[key], "base64")) : undefined);
const jsonOf = (c: Case, key: string) => JSON.parse(new TextDecoder().decode(bytesOf(c, key)));

function serve(c: Case): void {
  // (Another image at the same address.)
  forgetExamined(BASE);
  vi.stubGlobal("fetch", async (url: string | URL) => {
    const bytes = bytesOf(c, String(url).slice(BASE.length));
    return bytes === undefined ? new Response(null, { status: 404 }) : new Response(bytes as BlobPart);
  });
}
afterEach(() => vi.unstubAllGlobals());

/** To a billionth of the larger of a millimetre and the place itself. */
function near(got: ArrayLike<number>, want: ArrayLike<number>): void {
  const size = Math.max(...Array.from(want, Math.abs));
  for (let k = 0; k < 3; ++k) expect(Math.abs(got[k] - want[k]), `${Array.from(got)} is not ${Array.from(want)}`).toBeLessThanOrEqual(1e-9 * size);
}

const signal = () => new AbortController().signal;
const named = (keep: (c: Case) => boolean) => Object.entries(cases).filter(([, c]) => keep(c));

describe("the page's readers on the shared images", () => {
  it.each(named((c) => c.points !== undefined))("%s: every point's place and value", async (_, c) => {
    serve(c);
    const reader = new VolumeReader();
    const { levels } = await reader.open([storeOf(`${c.scheme}://${BASE}`)!], undefined);
    expect(new Set(levels.map((l) => l.path))).toEqual(new Set(c.points!.map((p) => p.level)));
    for (const p of c.points!) {
      const i = levels.findIndex((l) => l.path === p.level);
      near(apply(levels[i].voxelToRas, p.voxel), p.mm);
      const [x, y, z] = p.voxel;
      const { data } = await reader.rawRegion(i, { lo: p.voxel, hi: [x + 1, y + 1, z + 1] }, signal());
      expect(Array.from(data)).toEqual([p.value]);
    }
    // A store that names no unit is read as it always was, and says so.
    expect(levels.map((l) => l.unitAssumed)).toEqual(levels.map(() => c.assumed));
  });

  it.each(named((c) => c.refused === "furlong"))("%s: read as one that gives no unit, which the page says and asks for", async (_, c) => {
    serve(c);
    const { levels } = await new VolumeReader().open([storeOf(`${c.scheme}://${BASE}`)!], undefined);
    expect(levels.map((l) => l.unitAssumed)).toEqual(levels.map(() => (c.scheme === "n5" ? "micrometer" : "millimeter")));
  });

  it.each(named((c) => c.refused !== undefined && c.refused !== "furlong"))("%s: refused in words", async (_, c) => {
    serve(c);
    await expect(new VolumeReader().open([storeOf(`${c.scheme}://${BASE}`)!], undefined)).rejects.toThrow(c.refused);
  });
});

describe("units", () => {
  it("has the shared table, and no other names", () => {
    expect(UNIT_MM).toEqual(units);
  });

  it("is what Zarr Vectors stores are read with", () => {
    for (const [unit, mm] of Object.entries(units)) {
      const read = normalizeUnitScale(1, unit);
      expect(read.unit, unit).toBe("m");
      expect(Math.abs((read.scale * 1e3) / mm - 1), unit).toBeLessThan(1e-12);
    }
  });

  it("knows a spelled-out name in any case, and an SI symbol only as written", () => {
    expect(unitMm("Micrometer", "x")).toBe(1e-3);
    expect(unitMm("mm", "x")).toBe(1);
    expect(unitMm("Mm", "x")).toBe(1e9);
    expect(() => unitMm("MM", "x")).toThrow('"MM"');
    expect(() => unitMm("second", "https://a.org/b.zarr: the x axis")).toThrow('https://a.org/b.zarr: the x axis is in "second"');
  });
});

/** Neuroglancer's spaces are in metres; a test image that names no unit has none there. */
describe("the shared images in Neuroglancer", () => {
  it.each(named((c) => c.scheme === "zarr" && c.points !== undefined && !c.assumed))("%s: every point's place", (_, c) => {
    const v3 = "zarr.json" in c.files;
    const { coordinateSpace, scales, baseInfo } = parseOmeMetadata(BASE, v3 ? jsonOf(c, "zarr.json").attributes : jsonOf(c, ".zattrs"), v3 ? 3 : 2)!.multiscale;
    const rank = coordinateSpace.rank;
    const all = Array.from({ length: rank }, (_, r) => r);
    const at = (m: ArrayLike<number>, r: number, col: number) => m[col * (rank + 1) + r];
    const attributes = v3 ? jsonOf(c, "zarr.json").attributes.ome : jsonOf(c, ".zattrs");
    const systems = attributes.multiscales[0].coordinateSystems;
    const axes: string[] = (systems?.find((s: { name: string }) => s.name === "array") ?? attributes.multiscales[0]).axes.map((a: { name: string }) => a.name);
    for (const p of c.points!) {
      const level = scales.find((s) => s.url === `${BASE}${p.level}/`)!.transform;
      // Voxel v spans [v, v + 1): its centre through the level's transform, then the model's (tests/virtual_zarr.test.ts).
      const centre = axes.map((a) => ("xyz".includes(a) ? p.voxel["xyz".indexOf(a)] : 0) + 0.5);
      const model = all.map((r) => at(level, r, rank) + all.reduce((sum, k) => sum + at(level, r, k) * centre[k], 0));
      const metres = all.map((r) => at(baseInfo.baseTransform, r, rank) * coordinateSpace.scales[r] + all.reduce((sum, k) => sum + at(baseInfo.baseTransform, r, k) * model[k] * coordinateSpace.scales[k], 0));
      near([..."xyz"].map((a) => metres[coordinateSpace.names.indexOf(a)] * 1e3), p.mm);
    }
  });

  it.each(named((c) => c.scheme === "n5" && c.points !== undefined && !c.assumed))("%s: every point's place", async (_, c) => {
    // Its N5 source, given only the files.
    const progressListener = { addSpan() {}, removeSpan() {} };
    const chunkManager = { memoize: { getAsync: (_key: unknown, _options: unknown, get: (o: object) => unknown) => get({ progressListener }) } };
    const kvStoreContext = {
      getKvStore: (url: string) => ({ store: { getUrl: (path: string) => `https://readers.test/${path}` }, path: url.slice("https://readers.test/".length) }),
      read: async (url: string) => {
        const bytes = url.startsWith(BASE) ? bytesOf(c, url.slice(BASE.length)) : undefined;
        return bytes && { response: new Response(bytes as BlobPart) };
      },
    };
    const registry = { chunkManager, sharedKvStoreContext: { chunkManager, kvStoreContext } };
    // (Its frontend names WebGL's classes as it loads; nothing is drawn.)
    vi.stubGlobal("WebGL2RenderingContext", class {});
    const { N5DataSource } = await import("neuroglancer/unstable/datasource/n5/frontend.js");
    const source = await new N5DataSource().get({ registry, kvStoreUrl: BASE, url: { scheme: "n5", url: "n5:" } } as never);
    const { modelSpace, scales } = (source.subsources[0].subsource as unknown as { volume: { modelSpace: { names: string[]; scales: Float64Array; units: string[] }; scales: { url: string; downsamplingFactors: Float64Array }[] } }).volume;
    for (const p of c.points!) {
      const { downsamplingFactors } = scales.find((s) => s.url === `${BASE}${p.level}/`)!;
      near(
        [..."xyz"].map((a, k) => {
          const d = modelSpace.names.indexOf(a);
          return (p.voxel[k] + 0.5) * downsamplingFactors[d] * modelSpace.scales[d] * 1e3;
        }),
        p.mm,
      );
    }
  });

  it("knows every spelled-out unit as this app does", () => {
    // (Its N5 units are SI symbols, checked by the N5 images.)
    for (const unit of OME_LENGTHS) {
      const multiscales = [{ axes: [{ name: "x", type: "space", unit }], datasets: [{ path: "0", coordinateTransformations: [{ type: "scale", scale: [1] }] }] }];
      const { scales } = parseOmeMetadata(BASE, { ome: { version: "0.5", multiscales } }, 3)!.multiscale.coordinateSpace;
      // (Its mile is 1609.34 m, 4 mm short.)
      expect(Math.abs((scales[0] * 1e3) / units[unit] - 1), unit).toBeLessThan(unit === "mile" ? 1e-5 : 1e-9);
    }
  });
});
