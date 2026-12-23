import { readFileSync } from "node:fs";
import { parseLookupTable } from "@ngplatform/sdk/lookup";
import { describe, expect, it } from "vitest";
import { Atlas, freeSurferClass, isPair, nameSide, type Region } from "../hierarchy.js";

const allenText = readFileSync(new URL("./fixtures/allen_structure_graph.json", import.meta.url), "utf8");
const allen = () => Atlas.fromTable(parseLookupTable(allenText));
const table = (name: string) => readFileSync(new URL(`../../../data/lookup-tables/${name}`, import.meta.url), "utf8");

const names = (regions: Iterable<Region>) => [...regions].map((r) => r.acronym ?? r.name);

describe("an atlas's hierarchy", () => {
  it("builds the Allen ontology's tree, full names with acronyms", () => {
    const atlas = allen();
    expect(atlas.kind).toBe("hierarchy");
    expect(atlas.size).toBe(22);
    expect(names(atlas.roots)).toEqual(["root"]);
    expect(names(atlas.roots[0].children)).toEqual(["grey", "fiber tracts", "VS"]);
    const mop = atlas.regionOf(985n)!;
    expect(mop).toMatchObject({ name: "Primary motor area", acronym: "MOp", value: 985n });
    expect(names(mop.children)).toEqual(["MOp1", "MOp2/3", "MOp5", "MOp6a"]);
    expect(mop.parent?.acronym).toBe("MO");
  });

  it("names a region's path, from the root", () => {
    const atlas = allen();
    const mop1 = atlas.regionOf(320n)!;
    expect(names(atlas.path(mop1))).toEqual(["root", "grey", "CH", "CTX", "CTXpl", "Isocortex", "MO", "MOp", "MOp1"]);
    expect(atlas.pathText(atlas.regionOf(985n)!)).toBe(
      "root › Basic cell groups and regions › Cerebrum › Cerebral cortex › Cortical plate › Isocortex › Somatomotor areas › Primary motor area",
    );
  });

  it("selects a region with all its descendants", () => {
    const atlas = allen();
    const mo = atlas.regionOf(500n)!;
    expect(names(atlas.descendants(mo))).toEqual(["MO", "MOp", "MOp1", "MOp2/3", "MOp5", "MOp6a", "MOs"]);
    expect(atlas.values(mo)).toEqual([500n, 985n, 320n, 943n, 648n, 844n, 993n]);
    expect(atlas.values(atlas.regionOf(382n)!)).toEqual([382n]);
  });

  it("searches names, acronyms and values, showing the way to each match", () => {
    const atlas = allen();
    const { matches, shown } = atlas.search("primary motor");
    expect(names(matches)).toEqual(["MOp", "MOp1", "MOp2/3", "MOp5", "MOp6a"]);
    expect(shown.has(atlas.regionOf(997n)!)).toBe(true);
    expect(shown.has(atlas.regionOf(500n)!)).toBe(true);
    expect(shown.has(atlas.regionOf(993n)!)).toBe(false);
    // Case aside, words in any order; acronyms; values.
    expect(names(atlas.search("AREA primary SOMATO").matches)).toEqual(["SSp", "SSp-n"]);
    expect(names(atlas.search("ca1").matches)).toEqual(["CA1"]);
    expect(names(atlas.search("382").matches)).toEqual(["CA1"]);
    expect(atlas.search("  ").matches.size).toBe(0);
    // With descendants, everything under a match is shown too.
    const { shown: under } = atlas.search("Somatomotor", true);
    expect(under.has(atlas.regionOf(320n)!)).toBe(true);
  });

  it("totals voxels over each region's descendants, leaving out regions with none", () => {
    const atlas = allen();
    const totals = atlas.totals(
      new Map([
        [320n, 10],
        [943n, 5],
        [382n, 7],
      ]),
    );
    expect(totals.get(atlas.regionOf(985n)!)).toBe(15);
    expect(totals.get(atlas.regionOf(315n)!)).toBe(15);
    expect(totals.get(atlas.regionOf(997n)!)).toBe(22);
    expect(totals.has(atlas.regionOf(993n)!)).toBe(false);
  });

  it("groups FreeSurfer's aparc+aseg by tissue and hemisphere", () => {
    const atlas = Atlas.fromTable(parseLookupTable(table("FreeSurfer_DesikanKilliany.txt")));
    expect(atlas.kind).toBe("freesurfer");
    expect(names(atlas.roots)).toEqual(["Cerebral cortex", "Cerebral white matter", "Subcortical grey matter", "Cerebellum", "Brain stem", "Ventricles and CSF", "Other"]);
    const path = (v: bigint) => atlas.pathText(atlas.regionOf(v)!);
    // A left label and its right counterpart are under one region, named in words; their own names stay.
    expect(path(1024n)).toBe("Cerebral cortex › Precentral › ctx-lh-precentral");
    expect(path(2024n)).toBe("Cerebral cortex › Precentral › ctx-rh-precentral");
    expect(path(17n)).toBe("Subcortical grey matter › Hippocampus › Left-Hippocampus");
    expect(path(41n)).toBe("Cerebral white matter › Cerebral white matter › Right-Cerebral-White-Matter");
    expect(path(8n)).toBe("Cerebellum › Cerebellum cortex › Left-Cerebellum-Cortex");
    expect(path(4n)).toBe("Ventricles and CSF › Lateral ventricle › Left-Lateral-Ventricle");
    expect(path(1026n)).toBe("Cerebral cortex › Rostral anterior cingulate › ctx-lh-rostralanteriorcingulate");
    expect(path(28n)).toBe("Subcortical grey matter › Ventral diencephalon › Left-VentralDC");
    // On neither side: straight under the tissue.
    expect(path(16n)).toBe("Brain stem › Brain-Stem");
    expect(path(14n)).toBe("Ventricles and CSF › 3rd-Ventricle");
    expect(path(251n)).toBe("Cerebral white matter › CC_Posterior");
    // The left cortex is aseg's (3) and aparc's 1000s; a group the table does not number has no value.
    const cortex = atlas.region("group:Cerebral cortex")!;
    expect(cortex.value).toBeUndefined();
    const left = atlas.values(cortex, "left");
    expect(left).toContain(3n);
    expect(left.filter((v) => v >= 1000n)).toHaveLength(36);
    expect(left.every((v) => v < 2000n)).toBe(true);
    expect(atlas.values(cortex, "right").filter((v) => v >= 2000n)).toHaveLength(36);
  });

  it("puts every label of every table in the tree once, whatever is paired", () => {
    for (const file of ["FreeSurferColorLUT.txt", "FreeSurfer_Destrieux.txt", "HarvardOxford_Subcortical.txt", "Schaefer2018_400Parcels_17Networks.txt"]) {
      const entries = parseLookupTable(table(file)).entries;
      const regions = Atlas.fromTable({ entries }).all();
      expect(regions.filter((r) => r.value !== undefined).map((r) => r.value).sort()).toEqual(entries.map((e) => e.value).sort());
      expect(new Set(regions.map((r) => r.key)).size).toBe(regions.length);
      // A pair is one left and one right, of one name.
      for (const p of regions.filter(isPair)) expect(p.children.map((c) => c.side)).toEqual(["left", "right"]);
    }
  });

  it("tells the side from a name, and sums each region by side", () => {
    const of = (name: string) => nameSide(name) && [nameSide(name)!.side, nameSide(name)!.stem];
    expect(of("Left-Hippocampus")).toEqual(["left", "-Hippocampus"]);
    expect(of("ctx_rh_G_precentral")).toEqual(["right", "ctx__G_precentral"]);
    expect(of("Precentral_L")).toEqual(["left", "Precentral_"]);
    expect(of("R_V1_ROI")).toEqual(["right", "_V1_ROI"]);
    for (const none of ["Brain-Stem", "Limbic", "Lingual gyrus", "Bright", "Cleft", "Layer 1"]) expect(of(none), none).toBeUndefined();
    const atlas = Atlas.fromTable(parseLookupTable(table("HarvardOxford_Subcortical.txt")));
    const sums = atlas.sides(new Map([[4n, 10], [15n, 12], [8n, 5]]));
    const thalamus = atlas.regionOf(4n)!.parent!;
    expect([thalamus.name, sums.get(thalamus)]).toEqual(["Thalamus", { left: 10, right: 12 }]);
    expect(sums.has(atlas.regionOf(8n)!)).toBe(false);
  });

  it("lists the image's values without a table, and those a table does not name apart", () => {
    const plain = Atlas.fromValues([41n, 2n]);
    expect([plain.kind, ...names(plain.roots)]).toEqual(["values", "Value 41", "Value 2"]);
    const atlas = Atlas.fromTable(parseLookupTable(table("Yeo2011_7Networks.txt")));
    expect(atlas.addUnnamed([1n, 2n])).toBe(false);
    expect(atlas.addUnnamed([2n, 41n])).toBe(true);
    expect(atlas.addUnnamed([41n, 53n])).toBe(true);
    expect(atlas.pathText(atlas.regionOf(53n)!)).toBe("Values not in the table › Value 53");
    expect(atlas.roots[atlas.roots.length - 1].children).toHaveLength(2);
    expect([atlas.names(2n), atlas.names(41n), atlas.names(99n)]).toEqual([true, false, false]);
  });

  it("classifies FreeSurfer's codes beyond aseg", () => {
    expect(freeSurferClass(11121, "ctx_lh_G_and_S_paracentral")).toBe("Cerebral cortex");
    expect(freeSurferClass(3024, "wm-lh-precentral")).toBe("Cerebral white matter");
    expect(freeSurferClass(5002, "Right-UnsegmentedWhiteMatter")).toBe("Cerebral white matter");
    expect(freeSurferClass(80, "non-WM-hypointensities")).toBe("Other");
    expect(freeSurferClass(31, "Left-choroid-plexus")).toBe("Ventricles and CSF");
    expect(Atlas.fromTable(parseLookupTable(table("FreeSurferColorLUT.txt"))).kind).toBe("freesurfer");
  });

  it("groups Schaefer's parcels by network and hemisphere", () => {
    const atlas = Atlas.fromTable(parseLookupTable(table("Schaefer2018_100Parcels_7Networks.txt")));
    expect(atlas.kind).toBe("schaefer");
    expect(atlas.roots.map((r) => r.name)).toEqual(["Background", "Visual", "Somatomotor", "Dorsal attention", "Salience and ventral attention", "Limbic", "Control", "Default"]);
    expect(atlas.pathText(atlas.regionOf(1n)!)).toBe("Visual › Left hemisphere › 7Networks_LH_Vis_1");
    // The networks are compared by side; parcels of one number are not counterparts.
    expect(atlas.all().some(isPair)).toBe(false);
    expect(atlas.values(atlas.roots[1], "right").every((v) => v > 50n)).toBe(true);
  });

  it("lists other tables flat", () => {
    const atlas = Atlas.fromTable(parseLookupTable(table("HarvardOxford_Cortical.txt")));
    expect(atlas.kind).toBe("flat");
    // Background and 48 regions.
    expect(atlas.roots).toHaveLength(49);
    expect(atlas.roots.every((r) => r.children.length === 0 && r.parent === undefined)).toBe(true);
  });
});
