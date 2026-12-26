/**
 * The record saved with a result (src/sdk/record.ts): which app, when, the
 * tool and its settings, and each image with its address, level, voxel size
 * and what its own metadata says of its DOI, licence and citation; and how
 * it is kept: beside a file, or in a PNG.
 */
import { noteChoices } from "../src/sdk/choices.js";
import { keepProblemsIn, told } from "../src/sdk/data_problems.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordFiles, setRecordFiles } from "../src/core/record_files.js";
import { crc32 } from "../src/core/zip.js";
import { attributesOf, atLevel, citationOf, makerText, makeRecord, pngWithRecord, recordAttributes, type RecordContext, recordName, saveRecord, uniqueUses, voxelSizeOf } from "../src/sdk/record.js";
import { fakeDocument } from "../src/sdk/testing.js";
import { omeZarrMetadata } from "../src/virtual/out/volume.js";

const BRAIN = "zarr3://https://data.example.org/brain.ome.zarr/";

/** A scene of these layers' sources, each with 20 µm voxels, drawn at its second level. */
function context(sources: Record<string, string>, more: Partial<{ local: string; pipeline: unknown }> = {}): RecordContext {
  return {
    viewer: {
      layerSpec: (name) => (sources[name] === undefined ? undefined : { name, source: sources[name] }),
      layerBounds: () => ({ lower: [0, 0, 0, 0], upper: [1, 1, 1, 1], voxelSize: [2e-5, 2e-5, 2.5e-5, NaN], units: ["m", "m", "m", ""], levels: [{ voxelSize: 2e-5 }, { voxelSize: 4e-5 }] }),
      renderedLevel: () => ({ levels: [2e-5, 4e-5], drawn: 1, pixelSize: 1e-5, renderScaleTarget: 1 }),
    },
    workspace: {
      local: { locate: (url: string) => (more.local !== undefined && url.includes(more.local) ? { writable: false } : undefined) },
      computed: { pipelineOf: async () => more.pipeline as never },
    },
  };
}

/** Answers these addresses with JSON, and any other with 404; the addresses asked for. */
function web(files: Record<string, unknown>): string[] {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url);
    return url in files ? new Response(JSON.stringify(files[url])) : new Response("", { status: 404 });
  });
  return asked;
}

afterEach(() => vi.unstubAllGlobals());

describe("makeRecord", () => {
  it("says which app, when (UTC), the tool, its settings and the image", async () => {
    web({ "https://data.example.org/brain.ome.zarr/zarr.json": { attributes: { ome: {}, doi: "10.5072/abc", license: "CC-BY-4.0", citation: "Someone 2026" } } });
    const record = await makeRecord(context({ brain: BRAIN }), { tool: "Statistics", settings: { label: 3 }, images: [{ layer: "brain", level: 1, voxelSize: 0.04 }] }, new Date(Date.UTC(2026, 11, 24, 9, 31, 7)));
    expect(record).toEqual({
      ngplatform: { version: expect.stringMatching(/^\d+\.\d+\.\d+/), commit: expect.any(String), built: expect.any(String) },
      made: "2026-12-24T09:31:07Z",
      tool: "Statistics",
      settings: { label: 3 },
      images: [{ name: "brain", address: BRAIN, level: 1, voxel_size_mm: 0.04, doi: "10.5072/abc", licence: "CC-BY-4.0", citation: "Someone 2026" }],
    });
  });

  it("takes the voxel size from the layer when the tool gives none, and the level drawn for a picture", async () => {
    web({});
    const { images } = await makeRecord(context({ brain: "zarr3://https://none.example.org/brain.ome.zarr/" }), { tool: "t", images: [{ layer: "brain" }, { layer: "brain", drawn: true }] });
    expect(images![0]).toMatchObject({ voxel_size_mm: [0.02, 0.02, 0.025] });
    expect(images![0].level).toBeUndefined();
    expect(images![1]).toMatchObject({ level: 1, voxel_size_mm: 0.04 });
    // Its metadata says nothing of a licence: nothing is said here either.
    expect(Object.keys(images![0]).sort()).toEqual(["address", "name", "voxel_size_mm"]);
  });

  it("never writes a sign-in or a signed address, in an image or a setting, though it reads the metadata with it", async () => {
    const asked = web({ "https://private.example.org/x.zarr/zarr.json?sig=5ECRET": { attributes: { license: "CC0-1.0" } } });
    const record = await makeRecord(context({ x: "zarr3://https://private.example.org/x.zarr?sig=5ECRET" }), { tool: "t", settings: { grid: "https://me:5ECRET@h.org/y" }, images: [{ layer: "x" }] });
    expect(asked).toContain("https://private.example.org/x.zarr/zarr.json?sig=5ECRET");
    expect(record.images![0]).toMatchObject({ address: "zarr3://https://private.example.org/x.zarr", licence: "CC0-1.0" });
    expect(record.settings).toEqual({ grid: "https://h.org/y" });
    expect(JSON.stringify(record)).not.toContain("5ECRET");
  });

  it("names a file on this computer by its name, and a computed image by its source and its steps", async () => {
    web({});
    const local = await makeRecord(context({ scan: "zarr3://http://localhost:3000/local/ab12/sub%201/brain.nii.gz/|zarr3:" }, { local: "/local/" }), { tool: "t", images: [{ layer: "scan" }] });
    expect(local.images![0].address).toBe("sub 1/brain.nii.gz (a file on this computer)");
    const computed = await makeRecord(context({ smooth: "zarr3://http://localhost:3000/virtual/ngp/abc/" }, { pipeline: { source: "https://h.org/x.zarr?sig=5ECRET", ops: [{ op: "gaussian", sigma: 2 }], chunk: [64, 64, 64] } }), { tool: "t", images: [{ layer: "smooth" }] });
    expect(computed.images![0]).toMatchObject({ name: "smooth", address: "https://h.org/x.zarr", computed: { ops: [{ op: "gaussian", sigma: 2 }] } });
  });

  it("says what was put right in an image, and how someone chose to have it read; not what is only a remark", async () => {
    web({});
    const problem = { code: "nifti-short", said: "1,312", found: "832" };
    keepProblemsIn((source) => (source === BRAIN ? [problem] : []));
    noteChoices(BRAIN, { axes: ["c", "z", "y", "x"] });
    const { images } = await makeRecord(context({ brain: BRAIN, other: "zarr3://https://data.example.org/other.zarr/" }), { tool: "t", images: [{ layer: "brain" }, { layer: "other" }] });
    const { images: made } = await makeRecord(context({ smooth: "zarr3://http://localhost:3000/virtual/ngp/abc/" }, { pipeline: { source: BRAIN, ops: [] } }), { tool: "t", images: [{ layer: "smooth" }] });
    keepProblemsIn(() => []);
    noteChoices(BRAIN, undefined);
    // (A filtered image: its source's.)
    expect(made![0].problems).toHaveLength(1);
    const { what, done } = told(problem);
    expect(images![0]).toMatchObject({ problems: [done === undefined ? what : `${what} ${done}`], read_as: { axes: ["c", "z", "y", "x"] } });
    expect(images![1]).not.toHaveProperty("problems");
    expect(images![1]).not.toHaveProperty("read_as");
  });

  it("lists an image read several times once, and gives a voxel's size along the image's own axes", () => {
    const a = { layer: "a", level: 1 };
    expect(uniqueUses([a, { ...a }, { layer: "a", level: 2 }])).toEqual([a, { layer: "a", level: 2 }]);
    // Turned a quarter about z: 0.5 mm along i, 1 along j, 2 along k.
    expect(voxelSizeOf([0, -1, 0, 9, 0.5, 0, 0, 9, 0, 0, 2, 9, 0, 0, 0, 1])).toEqual([0.5, 1, 2]);
  });

  it("is made whatever is missing: a layer gone, a store that does not answer", async () => {
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Failed to fetch")));
    const broken = { viewer: { layerSpec: () => { throw new Error("gone"); } }, workspace: {} } as unknown as RecordContext;
    expect((await makeRecord(broken, { tool: "t", images: [{ layer: "gone" }] })).images).toEqual([{ name: "gone" }]);
    expect((await makeRecord(context({ a: "zarr3://https://down.example.org/a.zarr" }), { tool: "t", images: [{ layer: "a" }] })).images![0].address).toBe("zarr3://https://down.example.org/a.zarr");
  });
});

describe("a store's own metadata", () => {
  it("is asked for where the page can read it", () => {
    const base = "https://app.org/ngplatform/";
    const at = (source: string) => attributesOf(source, base)?.("zarr.json");
    expect(at("zarr3://https://h.org/x.zarr/")).toBe("https://h.org/x.zarr/zarr.json");
    expect(at("https://h.org/x.zarr/|zarr3:")).toBe("https://h.org/x.zarr/zarr.json");
    expect(at("https://h.org/tracts|zarr-vectors:")).toBe("https://h.org/tracts/zarr.json");
    expect(at("gs://b/x.zarr|zarr:")).toBe("https://storage.googleapis.com/storage/v1/b/b/o/x.zarr%2Fzarr.json?alt=media");
    expect(at("zarr://gs+google://b/x.zarr")).toBe("https://app.org/ngplatform/gcs-google/b/x.zarr/zarr.json");
    expect(at("zarr://s3+aws://b/x.zarr")).toBe("https://app.org/ngplatform/s3-aws/b/x.zarr/zarr.json");
    expect(at("zarr://s3://b/x.zarr")).toBe("https://b.s3.amazonaws.com/x.zarr/zarr.json");
    // Not Zarr, or not readable from here without a sign-in: not asked.
    for (const other of ["precomputed://https://h.org/x", "nifti://https://h.org/x.nii", "zarr://middleauth+https://h.org/x", "zarr://gs+ngauth+https://s.org/b/x", "local://annotations"]) expect(at(other)).toBeUndefined();
  });

  it("gives only the fields it names, as it writes them", () => {
    expect(citationOf({ ome: { multiscales: [{ metadata: { description: "HiP-CT, CC-BY 4.0", doi: "10.5072/x" } }], license: "CC-BY-4.0" } })).toEqual({ doi: "10.5072/x", licence: "CC-BY-4.0", description: "HiP-CT, CC-BY 4.0" });
    expect(citationOf({ licence: "MIT", citation: "" })).toEqual({ licence: "MIT" });
    // Not a text, or a name like one of them: not taken.
    expect(citationOf({ license: { url: 1 }, doi_of_another: "10.5072/y" })).toEqual({});
    expect(citationOf(undefined)).toEqual({});
  });
});

describe("how it is kept", () => {
  it("in an OME-Zarr, beside its own metadata", async () => {
    const record = await makeRecord(context({}), { tool: "Export", images: [{ name: "a" }, { name: "b" }] });
    const files = omeZarrMetadata([{ size: [2, 2, 2], voxelToRas: Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) }], "uint8", "x", { attributes: recordAttributes(atLevel(record, 2, 0.08)) });
    const { ome, ngplatform } = JSON.parse(new TextDecoder().decode(files.get("zarr.json"))).attributes;
    expect(ome.multiscales.length).toBe(1);
    expect(ngplatform.record.images).toEqual([{ name: "a", level: 2, voxel_size_mm: 0.08 }, { name: "b" }]);
  });

  it("beside a file, under its name", () => {
    expect(recordName("label_statistics.csv")).toBe("label_statistics.record.json");
    expect(recordName("brain.nii.gz")).toBe("brain.record.json");
    expect(recordName("brain.ome.zarr.zip")).toBe("brain.record.json");
    expect(recordName("a.b/tracts v1.2.trk")).toBe("tracts v1.2.record.json");
  });

  it("is saved as a file, naming the result", async () => {
    const dom = fakeDocument();
    let saved: Blob | undefined;
    vi.spyOn(URL, "createObjectURL").mockImplementation((b) => ((saved = b as Blob), "blob:x"));
    try {
      const info = vi.fn();
      await saveRecord({ log: { info } }, makeRecord(context({}), { tool: "t" }), "label_statistics.csv");
      expect(JSON.parse(await saved!.text())).toMatchObject({ result: "label_statistics.csv", tool: "t" });
      expect(info).toHaveBeenCalledWith(expect.stringContaining("label_statistics.record.json"));
    } finally {
      vi.restoreAllMocks();
      dom.restore();
    }
  });

  it("is not saved beside a file once that is turned off; a store and a picture keep theirs", async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) });
    const dom = fakeDocument();
    const made = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    const record = await makeRecord(context({}), { tool: "t" });
    try {
      expect(recordFiles()).toBe(true);
      setRecordFiles(false);
      expect(kept.get("ngplatform.recordFiles")).toBe("0");
      const info = vi.fn();
      await saveRecord({ log: { info } }, record, "label_statistics.csv");
      expect([made.mock.calls.length, info.mock.calls.length]).toEqual([0, 0]);
      expect(recordAttributes(record)).toEqual({ ngplatform: { record } });
      setRecordFiles(true);
      await saveRecord({ log: { info } }, record, "label_statistics.csv");
      expect(made).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
      dom.restore();
    }
  });

  it("in a NIfTI's description, the version and the tool in 79 characters", () => {
    expect(makerText("Export")).toMatch(/^ngplatform \d+\.\d+\.\d+\S*: Export$/);
    expect(makerText("x".repeat(200)).length).toBe(79);
  });

  it("in a PNG, as text after its header, the rest as it was", async () => {
    // Signature, IHDR (13 bytes), then the end.
    const chunk = (type: string, data: number[]) => {
      const body = Uint8Array.from([...new TextEncoder().encode(type), ...data]);
      const out = new Uint8Array(12 + data.length);
      new DataView(out.buffer).setUint32(0, data.length);
      out.set(body, 4);
      new DataView(out.buffer).setUint32(8 + data.length, crc32(body));
      return [...out];
    };
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, ...chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]), ...chunk("IEND", [])]);
    const record = await makeRecord(context({}), { tool: "Pìcture" });
    const out = new Uint8Array(await (await pngWithRecord(new Blob([png], { type: "image/png" }), record)).arrayBuffer());
    const view = new DataView(out.buffer);
    const chunks: { type: string; data: Uint8Array }[] = [];
    for (let at = 8; at < out.length; ) {
      const n = view.getUint32(at);
      expect(view.getUint32(at + 8 + n)).toBe(crc32(out.subarray(at + 4, at + 8 + n)));
      chunks.push({ type: String.fromCharCode(...out.subarray(at + 4, at + 8)), data: out.subarray(at + 8, at + 8 + n) });
      at += 12 + n;
    }
    expect(chunks.map((c) => c.type)).toEqual(["IHDR", "iTXt", "iTXt", "IEND"]);
    const text = (c: { data: Uint8Array }) => new TextDecoder().decode(c.data).split("\0");
    expect(text(chunks[1])).toEqual(["Software", "", "", "", "", expect.stringMatching(/^ngplatform /)]);
    expect(JSON.parse(text(chunks[2]).at(-1)!)).toMatchObject({ tool: "Pìcture" });
    // Not a PNG: left as it is.
    const other = new Blob(["GIF89a"]);
    expect(await pngWithRecord(other, record)).toBe(other);
  });
});
