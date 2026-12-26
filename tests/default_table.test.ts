/** The table a label image is given when it has none: SynthSeg's or the Allen Institute's where they fit, and none where it is a guess. */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { defaultsFirst, defaultTable, mayBeAllen } from "../src/core/default_table.js";
import { type LookupTable, parseLookupTable } from "../src/core/lookup_table.js";
import { giveDefaultTable } from "../src/ui/default_tables.js";
import { LABEL_NAME } from "../src/virtual/images/store.js";

const folder = new URL("../data/lookup-tables/", import.meta.url);
const catalogue = JSON.parse(readFileSync(new URL("tables.json", folder), "utf8")) as { id: string; group: string; title: string; file?: string }[];
const tables = catalogue.map((t) => ({ url: `lut://${t.id}`, title: t.title, fetched: t.file === undefined }));
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const asked: string[] = [];
/** The Allen table as fetched, cut to what a coarse level holds. */
const ALLEN = [672, 382, 463, 726, 423, 56, 776, 795, 128, 4, 302, 961, 507, 159, 362, 718, 733, 1089, 313, 1065, 512, 343, 623, 688, 315, 997];
const allen: LookupTable = { entries: ALLEN.map((v) => ({ value: BigInt(v), name: `area ${v}`, colour: [1, 2, 3] })) } as unknown as LookupTable;
const load = (url: string): Promise<LookupTable> => {
  asked.push(url);
  if (url === "lut://AllenCCF2017") return Promise.resolve(allen);
  return Promise.resolve(parseLookupTable(readFileSync(new URL(catalogue.find((t) => url === `lut://${t.id}`)!.file!, folder), "utf8")));
};

// What SynthSeg wrote for eleven brains here (values only), and without --parc.
const BRAIN = [2, 4, 5, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 24, 26, 28, 41, 43, 44, 46, 47, 49, 50, 51, 52, 53, 54, 58, 60];
const PARC = [...BRAIN, ...range(1, 35).filter((k) => k !== 4).flatMap((k) => [1000 + k, 2000 + k])];
const WHOLE = [...BRAIN, 3, 42];

/** Left at one side, right at the other, as the names of FreeSurfer's table say. */
async function brain(values: number[]) {
  const names = new Map((await load("lut://FreeSurferColorLUT")).entries.map((e) => [Number(e.value), e.name]));
  asked.length = 0;
  return new Map(values.map((v) => {
    const n = names.get(v) ?? "";
    const x = /^(Left|ctx-lh)/.test(n) ? 25 : /^(Right|ctx-rh)/.test(n) ? 75 : 50;
    return [BigInt(v), { count: 100, sum: [100 * x, 100 * ((v * 37) % 100), 100 * ((v * 61) % 100)] as [number, number, number] }];
  }));
}

function scene(values: Awaited<ReturnType<typeof brain>>, plain = true) {
  let table: string | undefined;
  const steps: string[] = [];
  const say = vi.fn();
  const engine = {
    plainLabels: () => plain && table === undefined,
    layerSpec: () => ({ type: "segmentation", source: "zarr://https://example.org/labels.zarr/" }),
    lookupTable: () => table,
    setLookupTable: async (_l: string, url: string | undefined) => void (table = url),
  };
  const give = () => giveDefaultTable("labels", { engine: engine as never, tables, load, say: say as never, look: async () => values, step: async (label, change) => { steps.push(label); await change(); } });
  return { give, steps, say, table: () => table };
}

describe("the table a label image is given", () => {
  it("is SynthSeg's for SynthSeg's output, with and without --parc, and the Allen Institute is not asked", async () => {
    for (const values of [PARC, WHOLE]) {
      const s = scene(await brain(values));
      expect(await s.give()).toBe("lut://SynthSeg");
      expect(s.steps).toEqual(["Names and colours from SynthSeg"]);
      expect(asked).not.toContain("lut://AllenCCF2017");
    }
  });

  it("is said, and can be taken off again", async () => {
    const s = scene(await brain(PARC));
    await s.give();
    const [message, , action] = s.say.mock.calls[0] as [string, string, { label: string; run(): void }];
    expect(message).toContain("SynthSeg");
    action.run();
    await Promise.resolve();
    expect(s.table()).toBeUndefined();
    expect(s.steps[1]).toBe("Names and colours taken off");
  });

  it("is FreeSurfer's for an aparc+aseg, which has regions SynthSeg does not write", async () => {
    const s = scene(await brain([...PARC, 30, 31, 62, 63, 77, 80, 85, 251, 252, 253, 254, 255, 1000, 2000]));
    expect(await s.give()).toBe("lut://FreeSurfer_DesikanKilliany");
  });

  it("is the Allen Institute's for its mouse annotation", async () => {
    const s = scene(await brain(ALLEN.filter((v) => v !== 997)));
    expect(await s.give()).toBe("lut://AllenCCF2017");
  });

  it("is none for objects numbered from 1, for a mask, and for labels that have their own", async () => {
    for (const values of [range(1, 90), range(1, 1200), [1]]) {
      const s = scene(await brain(values));
      expect(await s.give()).toBeUndefined();
      expect(s.say).not.toHaveBeenCalled();
      expect(asked).not.toContain("lut://AllenCCF2017");
    }
    expect(await scene(await brain(PARC), false).give()).toBeUndefined();
  });
});

describe("the rules", () => {
  it("fetches the Allen table only for images with its numbers", () => {
    const set = (v: number[]) => new Set(v.map(BigInt));
    expect(mayBeAllen(set(ALLEN))).toBe(true);
    expect(mayBeAllen(set(range(1, 1000)))).toBe(false);
    expect(mayBeAllen(set(PARC))).toBe(false);
  });

  it("gives none when two sure tables name a value differently", () => {
    const fit = (url: string, name: string) => ({ url, title: url, names: new Map([[1n, name]]), clear: true });
    expect(defaultTable([fit("a", "x"), fit("b", "y")])).toBeUndefined();
    expect(defaultTable([fit("a", "x"), fit("b", "x")])?.url).toBe("a");
    expect(defaultTable([{ ...fit("a", "x"), clear: false }])).toBeUndefined();
  });

  it("puts SynthSeg and Allen first, in the catalogue and when tables are tried", () => {
    expect(catalogue.slice(0, 2).map((t) => [t.id, t.group])).toEqual([["SynthSeg", "Default"], ["AllenCCF2017", "Default"]]);
    expect(defaultsFirst([{ url: "lut://x" }, { url: "lut://AllenCCF2017" }, { url: "lut://SynthSeg" }]).map((t) => t.url)).toEqual(["lut://SynthSeg", "lut://AllenCCF2017", "lut://x"]);
  });
});

describe("files that open as labels", () => {
  it("are those named as SynthSeg, the Allen Institute and brainreg name them, not scans of a brain atlas", () => {
    for (const name of ["synthseg.nii.gz", "AUMC_116_24_synthseg_parc.nii.gz", "annotation_25.nrrd", "registered_atlas.tiff", "aparc+aseg.mgz"]) expect(LABEL_NAME.test(name), name).toBe(true);
    for (const name of ["brain_atlas_20um_masked.nii.gz", "synthetic.nii.gz", "average_template_25.nrrd"]) expect(LABEL_NAME.test(name), name).toBe(false);
  });
});
