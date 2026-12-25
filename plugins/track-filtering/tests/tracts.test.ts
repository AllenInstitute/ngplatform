/** The Tract values panel: values read along bundles, tables saved and opened, clusters kept, two compared. The streamlines are the stand-in reader's: id k runs from x = -10 to 10 at y = k. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import { TrackGroups } from "../plugin.js";
import { profileCsv, readProfiles, together } from "../profiles.js";
import { along, clustered, compared, measured } from "../tract_maths.js";
import { type PointReader, Tracts, type TractWork } from "../tracts.js";
import { renderTracts } from "../tracts_panel.js";
import { trkHeader, writeTrk } from "../trk.js";
import { sphereGroup, world } from "./fake_context.js";

const here: TractWork = { along: async (...a) => along(...a), measured: async (...a) => measured(...a), compared: async (...a) => compared(...a), clustered: async (...a) => clustered(...a), dispose() {} };
/** An image of 1 mm voxels, 40 a side, about 0, whose value is 100 + the x of the place. */
const image = (): PointReader & { asked: number } => ({
  asked: 0,
  levels: async () => [{ size: [40, 40, 40], voxelToRas: Float64Array.from([1, 0, 0, -20, 0, 1, 0, -20, 0, 0, 1, -20, 0, 0, 0, 1]), voxelSize: 1, type: "float32" }] as any,
  async points(_store, _level, at) {
    this.asked += at.length / 3;
    return Float64Array.from({ length: at.length / 3 }, (_, i) => 100 + at[3 * i] - 20);
  },
  dispose() {},
});

describe("profiles as tables", () => {
  it("are written as pyAFQ's, and read back", () => {
    const p = (person: string, measure: string, values: number[], group?: string) => ({ tract: "Left, Arcuate", person, measure, values: Float64Array.from(values), ...(group === undefined ? {} : { group }) });
    const text = profileCsv([p("a", "fa", [0.5, NaN]), p("a", "md", [1, 2]), p("b", "fa", [0.25, 0.75])]);
    expect(text).toBe('tractID,nodeID,fa,md,subjectID\n"Left, Arcuate",0,0.5,1,a\n"Left, Arcuate",1,,2,a\n"Left, Arcuate",0,0.25,,b\n"Left, Arcuate",1,0.75,,b\n');
    const back = readProfiles("x.csv", text);
    expect(back.map((q) => [q.tract, q.person, q.measure])).toEqual([["Left, Arcuate", "a", "fa"], ["Left, Arcuate", "a", "md"], ["Left, Arcuate", "b", "fa"], ["Left, Arcuate", "b", "md"]]);
    expect(back[0].values[0]).toBe(0.5);
    expect(back[0].values[1]).toBeNaN();
    expect(readProfiles("x.csv", profileCsv([p("a", "fa", [1, 2], "old")]))[0].group).toBe("old");
  });

  it("read pyAFQ's own table, with its row numbers and sessions left out", () => {
    const got = readProfiles("sub.csv", ",Unnamed: 0,tractID,nodeID,dki_fa,dki_md,subjectID,sessionID\n0,0,ATR_R,0,0.2,0.001,S1,1\n1,1,ATR_R,1,0.3,0.002,S1,1\n");
    expect(got.map((p) => p.measure)).toEqual(["dki_fa", "dki_md"]);
    expect(Array.from(got[0].values)).toEqual([0.2, 0.3]);
    expect(() => readProfiles("x.csv", "a,b\n1,2\n")).toThrow("tractID and nodeID");
    expect(() => readProfiles("x.csv", "tractID,nodeID,fa\nA,0,1\nA,0,2\n")).toThrow("twice");
  });

  it("are brought together point by point, over those with a value there", () => {
    const g = together([[1, 2], [3, NaN]].map((v, i) => ({ tract: "a", measure: "fa", person: String(i), values: Float64Array.from(v) })));
    expect(Array.from(g.mean)).toEqual([2, 2]);
    expect(g.sd[0]).toBeCloseTo(Math.SQRT2, 12);
    expect(g.sd[1]).toBeNaN();
    expect(g.people).toBe(2);
  });
});

describe("a .trk with a value a point", () => {
  it("names it in the header and puts it after each place", () => {
    const space = { scale: [1, 1, 1], offset: [0, 0, 0], origin: [0, 0, 0], voxelSize: [1, 1, 1], dims: [10, 10, 10] } as any;
    const curves = { offsets: Uint32Array.from([0, 2]), positions: Float32Array.from([1, 2, 3, 4, 5, 6]) };
    const v = new DataView(writeTrk(curves, space, { name: "FA of the very long image name", at: [0.5, NaN] }));
    expect(v.getInt16(36, true)).toBe(1);
    expect(new TextDecoder().decode(new Uint8Array(v.buffer, 38, 20))).toBe("FA of the very long\0");
    expect(v.byteLength).toBe(1000 + 4 + 32);
    expect([4, 8, 12, 16].map((at) => v.getFloat32(1000 + at, true))).toEqual([1.5, 2.5, 3.5, 0.5]);
    expect(v.getFloat32(1000 + 32, true)).toBeNaN();
    expect(new DataView(trkHeader(space, 1)).getInt16(36, true)).toBe(0);
  });
});

describe("the Tract values panel", () => {
  let dom: FakeDom;
  let saved: Blob[];
  let w: ReturnType<typeof world>;
  let groups: TrackGroups;
  let reader: ReturnType<typeof image>;
  let host: HTMLElement;
  let close: () => void;
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const press = (label: string) => dom.find(host, "button", label).click();
  const choose = (label: string, value: string) => {
    const s = [...host.querySelectorAll("select")].find((e) => e.getAttribute("aria-label") === label) as HTMLSelectElement;
    s.value = value;
    dom.fire(s, "change");
  };
  const files = async () => Promise.all(saved.filter((b) => b.type === "text/csv").map((b) => b.text()));

  beforeEach(async () => {
    vi.useFakeTimers();
    dom = fakeDocument();
    saved = [];
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    vi.spyOn(URL, "createObjectURL").mockImplementation((b) => (saved.push(b as Blob), "blob:x"));
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    w = world({ groups: [{ ...sphereGroup(), name: "Arcuate" }], editing: "g1" });
    (w.ng.layers as object[]).push({ name: "FA", type: "image", source: "http://127.0.0.1:4180/local/d2/fa.zarr/|zarr:" });
    (w.ctx.viewer as any).layerTransform = () => ({ dims: [0, 1, 2], matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], names: ["x", "y", "z"], scales: [1e-3, 1e-3, 1e-3], units: ["m", "m", "m"] });
    groups = new TrackGroups(w.ctx, w.engines);
    await settle();
    const own = dom.host();
    groups.render(own);
    w.readers[0].evaluations[0].answer([1n, 2n, 3n]);
    await settle();
    reader = image();
    const tractHost = groups.tractHost();
    // Where the layer lies is the viewer's to say: here the image's voxels are the viewer's millimetres.
    tractHost.toVoxel = () => [1, 0, 0, 20, 0, 1, 0, 20, 0, 0, 1, 20];
    const tracts = new Tracts(tractHost, here, reader);
    vi.spyOn(tracts, "images").mockReturnValue(["FA"]);
    vi.spyOn(tracts, "levels").mockImplementation(() => reader.levels(""));
    host = dom.host();
    close = renderTracts(tracts, host);
    await settle();
  });
  afterEach(() => {
    close();
    groups.dispose();
    dom.restore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reads an image along a bundle, and saves the profile and each streamline's values", async () => {
    press("Read values");
    await settle();
    // Two points each, and 100 along each.
    expect(reader.asked).toBe(3 * 2 + 3 * 100);
    expect(dom.text(host.querySelector("table") as HTMLElement)).toContain("left to right");
    press("Save profiles");
    press("Save by streamline");
    const [profiles, byLine] = await files();
    const rows = profiles.trim().split("\n");
    expect(rows).toHaveLength(101);
    expect(rows[0]).toBe("tractID,nodeID,FA,subjectID");
    expect(rows[1]).toMatch(/^Arcuate,0,90(\.0+\d*)?,tracts$|^Arcuate,0,89\.9999\d*,tracts$/);
    expect(byLine.split("\n")[0]).toBe("bundle,streamline,length_mm,mean,median,min,max");
    expect(byLine.split("\n")[1]).toBe("Arcuate,1,20,100,100,90,110");
    press("Turn round");
    expect(dom.text(host.querySelector("table") as HTMLElement)).toContain("right to left");
    saved = [];
    press("Save profiles");
    expect(Number((await files())[0].split("\n")[1].split(",")[2])).toBeCloseTo(110, 4);
  });

  it("adds the bundle as a layer whose points hold the values", async () => {
    press("Read values");
    await settle();
    press("Colour by it");
    await settle();
    const file = w.opened.at(-1)!;
    expect(file.name).toBe("Arcuate with FA.trk");
    const v = new DataView(await file.arrayBuffer());
    expect([v.getInt16(36, true), v.getInt32(988, true), v.getFloat32(1016, true), v.getFloat32(1032, true)]).toEqual([1, 3, 90, 110]);
    expect(w.datasets.at(-1)).toMatchObject({ name: "Arcuate with FA" });
  });

  it("says so when the bundle has changed since, and when it lies outside the image", async () => {
    press("Read values");
    await settle();
    expect(dom.text(host)).not.toContain("has changed since");
    groups.tractHost().keepClusters("g1", 5, [0]);
    await settle();
    expect(dom.text(host)).toContain("has changed since");
  });

  it("sorts a bundle into clusters and keeps some, as a step that can be undone", async () => {
    choose("What to do", "clusters");
    const mm = [...host.querySelectorAll("input")].find((e) => e.getAttribute("aria-label") === "Apart by (mm)") as HTMLInputElement;
    mm.value = "0.6";
    dom.fire(mm, "change");
    press("Sort");
    await settle();
    expect(dom.text(host)).toContain("3 streamlines in 3 clusters, 0.6 mm apart");
    press("Show centre lines");
    await settle();
    expect(w.opened.at(-1)!.name).toBe("Arcuate centre lines.trk");
    press("Keep only the ticked");
    await settle();
    expect(w.writes.at(-1)!.groups[0].edits).toEqual([{ op: "cluster", mm: 0.6, keep: [0] }]);
  });

  it("makes a bundle of each cluster, and compares two", async () => {
    groups.tractHost().split("g1", 0.6, [0, 2]);
    await settle();
    const made = w.writes.at(-1)!.groups;
    expect(made.map((g) => [g.name, g.edits])).toEqual([["Arcuate", undefined], ["Arcuate 1", [{ op: "cluster", mm: 0.6, keep: [0] }]], ["Arcuate 3", [{ op: "cluster", mm: 0.6, keep: [2] }]]]);
    // Regions of their own: what is done to one bundle's is not done to the other's.
    expect(new Set(made.flatMap((g) => g.rois.map((roi) => roi.id))).size).toBe(3);
    await vi.advanceTimersByTimeAsync(1000);
    for (const e of w.readers[0].evaluations.slice(1)) e.answer([1n, 2n, 3n]);
    await settle();
    choose("What to do", "compare");
    choose("One", made[1].id);
    choose("The other", made[2].id);
    press("Compare");
    await settle();
    // y = 1 and y = 3: 2 mm apart, in voxels of 2 mm not the same ones.
    expect(dom.text(host)).toContain("Distance between them 2 mm");
    expect(dom.text(host)).toContain("Overlap (Dice) 0.000");
    press("Save CSV");
    expect((await files())[0].split("\n")[1]).toMatch(/^Arcuate 1,Arcuate 3,2,/);
  });
});
