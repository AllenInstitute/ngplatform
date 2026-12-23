/** Which table fits an image's values: the bundled tables against images made as each atlas would, and against ones no table made. */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseLookupTable } from "@ngplatform/sdk/lookup";
import { nameSide } from "../hierarchy.js";
import { type Candidate, matchTables, type ValueStats } from "../match.js";

const folder = new URL("../../../data/lookup-tables/", import.meta.url);
const tables: Candidate[] = readdirSync(folder)
  .filter((f) => f.endsWith(".txt") && !f.startsWith("LICENSE"))
  .map((f) => ({ url: `lut://${f.slice(0, -4)}`, title: f.slice(0, -4), table: parseLookupTable(readFileSync(new URL(f, folder), "utf8")) }));
const of = (title: string) => tables.find((t) => t.title === title)!.table;

/** Repeatable numbers from 0 to 1. */
function random(seed: number) {
  let s = seed;
  return () => ((s = (s * 48271) % 2147483647) / 2147483647);
}

/** An image with these values, each where `at` puts its centre along x (0 to 100). */
function image(values: number[], at: (v: number) => number, seed = 7): Map<bigint, ValueStats> {
  const r = random(seed);
  return new Map(values.map((v) => [BigInt(v), { count: 100, sum: [100 * at(v), 100 * 100 * r(), 100 * 100 * r()] as [number, number, number] }]));
}
/** As the atlas `title` would lie: its left at one side, its right at the other, the rest between. */
const asAtlas = (title: string, values: number[]) => {
  const names = new Map(of(title).entries.map((e) => [Number(e.value), e.name]));
  return image(values, (v) => ({ left: 25, right: 75, none: 50 })[nameSide(names.get(v) ?? "")?.side ?? "none"]);
};
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const titles = (m: ReturnType<typeof matchTables>) => m.fits.map((f) => f.title);

const ASEG = [2, 4, 5, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 24, 26, 28, 30, 31, 41, 43, 44, 46, 47, 49, 50, 51, 52, 53, 54, 58, 60, 62, 63, 77, 80, 85, 251, 252, 253, 254, 255];
const CORTEX = range(0, 35).filter((k) => k !== 4);

describe("matching a table to an image's values", () => {
  it("tells aparc+aseg, and that FreeSurfer's whole table gives the same names", () => {
    const m = matchTables(asAtlas("FreeSurferColorLUT", [0, ...ASEG, ...CORTEX.flatMap((k) => [1000 + k, 2000 + k])]), tables);
    expect(titles(m)).toEqual(["FreeSurfer_DesikanKilliany"]);
    expect(m.fits[0]).toMatchObject({ clear: true, matched: 112, values: 112, same: ["FreeSurferColorLUT"] });
    expect(m.fits[0].sides!.apart).toBe(m.fits[0].sides!.of);
  });

  it("tells aseg alone from Schaefer's tables of 300 parcels and more, which have all its values too", () => {
    for (const n of [300, 1000]) expect(ASEG.every((v) => of(`Schaefer2018_${n}Parcels_7Networks`).entries.some((e) => Number(e.value) === v))).toBe(true);
    const m = matchTables(asAtlas("FreeSurferColorLUT", ASEG), tables);
    expect(m.fits).toHaveLength(1);
    expect(m.fits[0].clear).toBe(true);
    expect([m.fits[0].title, ...m.fits[0].same].sort()).toEqual(["FreeSurferColorLUT", "FreeSurfer_DesikanKilliany", "FreeSurfer_Destrieux"]);
  });

  it("tells Destrieux from Desikan-Killiany", () => {
    const cortex = range(1, 75).filter((k) => k !== 42).flatMap((k) => [11100 + k, 12100 + k]);
    expect(titles(matchTables(asAtlas("FreeSurferColorLUT", [...ASEG, ...cortex]), tables))[0]).toBe("FreeSurfer_Destrieux");
  });

  it("gives Schaefer's 7 and 17 networks as an equal choice, the one the layer's name says first", () => {
    const parcels = asAtlas("Schaefer2018_100Parcels_7Networks", range(1, 100));
    const m = matchTables(parcels, tables);
    expect(titles(m).sort()).toEqual(["Schaefer2018_100Parcels_17Networks", "Schaefer2018_100Parcels_7Networks"]);
    expect(m.fits.every((f) => f.clear && f.matched === 100)).toBe(true);
    for (const n of [7, 17]) expect(titles(matchTables(parcels, tables, `atlas https://x.org/Schaefer2018_100Parcels_${n}Networks_order.nii.gz`))[0]).toBe(`Schaefer2018_100Parcels_${n}Networks`);
  });

  it("offers Harvard-Oxford's 48 cortical regions as possible, not clear: any list of 48 has the same values", () => {
    const m = matchTables(asAtlas("HarvardOxford_Cortical", range(1, 48)), tables);
    expect(titles(m)).toEqual(["HarvardOxford_Cortical"]);
    expect(m.fits[0].clear).toBe(false);
    expect(m.run).toBe(true);
  });

  it("tells Harvard-Oxford's subcortical regions by their sides, and offers Yeo's networks as possible", () => {
    const sub = matchTables(asAtlas("HarvardOxford_Subcortical", range(1, 21)), tables);
    expect([titles(sub), sub.fits[0].clear]).toEqual([["HarvardOxford_Subcortical"], true]);
    const yeo = matchTables(asAtlas("Yeo2011_7Networks", range(1, 7)), tables);
    expect([titles(yeo), yeo.fits[0].clear]).toEqual([["Yeo2011_7Networks"], false]);
  });

  it("never calls a table clear for cells numbered from 1, whatever their number", () => {
    for (const n of [5, 7, 17, 21, 48, 60, 100, 200, 255, 400, 1000]) {
      for (let seed = 1; seed <= 20; ++seed) {
        const r = random(seed * 977);
        const m = matchTables(image(range(1, n), () => 100 * r(), seed), tables);
        expect(m.fits.filter((f) => f.clear), `${n} cells, seed ${seed}`).toEqual([]);
      }
    }
  });

  it("never calls a table clear for numbers scattered up to 255 or 1,000", () => {
    for (const top of [100, 255, 1000]) {
      for (let seed = 1; seed <= 40; ++seed) {
        const r = random(seed * 7919);
        const values = [...new Set(Array.from({ length: 30 }, () => 1 + Math.floor(top * r())))];
        expect(matchTables(image(values, () => 100 * r(), seed), tables).fits.filter((f) => f.clear), `to ${top}, seed ${seed}`).toEqual([]);
      }
    }
  });

  it("offers nothing for a mask, or for a connectome's ids", () => {
    expect(matchTables(image([0, 1], () => 50), tables)).toMatchObject({ fits: [], values: 1 });
    expect(matchTables(image([864691135, 864692001, 864700113, 864710007], () => 50), tables).fits).toEqual([]);
    expect(matchTables(new Map(), tables).fits).toEqual([]);
  });

  it("offers a table that names most of the voxels when borders were averaged into other values, saying how many it has", () => {
    const m = asAtlas("FreeSurferColorLUT", [...ASEG, ...CORTEX.flatMap((k) => [1000 + k, 2000 + k])]);
    for (const v of range(300, 360)) m.set(BigInt(v), { count: 2, sum: [100, 100, 100] });
    const [fit] = matchTables(m, tables).fits;
    expect(fit).toMatchObject({ title: "FreeSurfer_DesikanKilliany", clear: false, matched: 112, values: 173 });
    expect(fit.voxels).toBeGreaterThan(0.98);
  });
});
