/**
 * Numbers read from an image the server refused pieces of (403) are marked
 * as incomplete: by the worker that reads them, beside them in the panel, in
 * a label's results, and in the tables saved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformContext } from "@ngplatform/sdk";
import { type FakeDom, fakeDocument, fakeJobs, fakeSelection } from "@ngplatform/sdk/testing";
import { saveProfile, saveStatistics } from "../readings.js";
import { Statistics } from "../statistics_panel.js";
import { type ImageLevel, Voxels } from "../voxels.js";

const NOTE = "Incomplete: 3 pieces of the image could not be read (refused by the server, or damaged), and are counted as empty.";
const AXES = ["x", "y", "z"];
const EYE = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

describe("the worker", () => {
  const BASE = "http://refused.test/";
  const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const files = new Map([
    [".zgroup", json({ zarr_format: 2 })],
    [".zattrs", json({ multiscales: [{ version: "0.4", axes: ["z", "y", "x"].map((name) => ({ name, type: "space", unit: "millimeter" })), datasets: [{ path: "0", coordinateTransformations: [{ type: "scale", scale: [1, 1, 1] }] }] }] })],
    ["0/.zarray", json({ zarr_format: 2, shape: [8, 8, 8], chunks: [4, 4, 4], dtype: "|u1", compressor: null, fill_value: 0, order: "C", filters: null })],
  ]);
  for (let c = 0; c < 8; ++c) files.set(`0/${c >> 2}.${(c >> 1) & 1}.${c & 1}`, new Uint8Array(64).fill(100));
  afterEach(() => vi.unstubAllGlobals());

  it("counts the pieces refused under each kind of reading", async () => {
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const key = String(input).slice(BASE.length);
      if (key.startsWith("0/1.")) return new Response(null, { status: 403 });
      const file = files.get(key);
      return file ? new Response(file as BodyInit) : new Response(null, { status: 404 });
    });
    const posted: any[] = [];
    vi.stubGlobal("self", globalThis);
    vi.stubGlobal("postMessage", (message: unknown) => posted.push(message));
    vi.resetModules();
    await import("../voxel_worker.js");
    let id = 0;
    const ask = async (message: object) => {
      const mine = ++id;
      (globalThis as unknown as { onmessage: (e: { data: object }) => void }).onmessage({ data: { store: BASE, level: 0, ...message, id: mine } });
      return vi.waitFor(() => {
        const answer = posted.find((m) => m.id === mine && m.type !== "progress");
        expect(answer).toBeDefined();
        return answer;
      });
    };
    const box = { kind: "box", affine: [...EYE], lo: [-1, -1, -1], hi: [9, 9, 9] };
    expect((await ask({ type: "stats", lo: [0, 0, 0], hi: [8, 8, 8], region: box })).summary).toMatchObject({ mean: expect.closeTo(50), unread: 4 });
    expect((await ask({ type: "stats", lo: [0, 0, 0], hi: [8, 8, 4], region: box })).summary).toMatchObject({ mean: expect.closeTo(100), unread: 0 });
    // The labels the region is made of count too.
    const label = { kind: "segmentation", affine: [...EYE], store: BASE, level: 0, value: 100 };
    expect((await ask({ type: "stats", lo: [0, 0, 0], hi: [8, 8, 8], region: label })).summary).toMatchObject({ mean: expect.closeTo(100), unread: 8 });
    expect(await ask({ type: "points", points: Float64Array.from([1, 1, 1, 1, 1, 6]), method: "nearest" })).toMatchObject({ unread: 1 });
    expect(await ask({ type: "block", lo: [0, 0, 0], size: [8, 8, 8] })).toMatchObject({ unread: 4 });
    (globalThis as { onmessage?: unknown }).onmessage = null;
  });
});

describe("beside the numbers", () => {
  let dom: FakeDom;
  let saved: Blob | undefined;
  beforeEach(() => {
    dom = fakeDocument();
    vi.spyOn(URL, "createObjectURL").mockImplementation((b) => ((saved = b as Blob), "blob:x"));
  });
  afterEach(() => {
    dom.restore();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const level: ImageLevel = { size: [8, 8, 8], voxelToRas: EYE, voxelSize: 1, type: "uint8" };
  const summary = { count: 8, mean: 50, sd: 50, min: 0, max: 100, median: 50 };
  const layers: Record<string, unknown>[] = [
    { name: "img", type: "image", source: "zarr://https://example.org/img.ome.zarr" },
    { name: "atlas", type: "segmentation", source: "zarr://https://example.org/atlas.ome.zarr" },
    { name: "a", type: "annotation", source: "local://annotations", annotations: [{ type: "axis_aligned_bounding_box", id: "b", pointA: [0, 0, 0], pointB: [2, 2, 2] }] },
  ];
  const axes = { names: AXES, scales: [1e-3, 1e-3, 1e-3], units: ["m", "m", "m"] };
  const state = { dimensions: Object.fromEntries(AXES.map((n) => [n, [1e-3, "m"]])), position: [0, 0, 0], layers };
  const ctx = {
    workspace: fakeSelection().workspace,
    jobs: fakeJobs().jobs,
    viewer: {
      getState: () => state,
      layers: () => layers.map((l) => ({ name: l.name, type: l.type, visible: true, sources: [] })),
      layerSpec: (name: string) => layers.find((l) => l.name === name),
      layerTransform: () => ({ rank: 3, input: axes, output: axes, matrix: EYE, defaultMatrix: EYE }),
      onStateChanged: () => () => {},
      onLayersChanged: () => () => {},
    },
    services: { get: () => new Promise(() => {}) },
  } as unknown as PlatformContext;
  const voxels = (unread: number) => Object.assign(Object.create(Voxels.prototype), { levels: async () => [level], stats: async () => ({ ...summary, unread }) }) as Voxels;

  it("marks each shape's row in the table of statistics, and only where pieces were refused", async () => {
    for (const [unread, note] of [[3, NOTE], [0, ""]] as const) {
      await saveStatistics(ctx, voxels(unread), "img", () => {}, new AbortController().signal);
      const [head, row] = (await saved!.text()).trim().split("\n");
      expect(head.split(",").at(-1)).toBe("note");
      expect(row).toContain(",50,");
      expect(row.endsWith(note === "" ? "," : `"${note}"`)).toBe(true);
    }
  });

  it("marks a profile's table", async () => {
    const profile = { kind: "profile" as const, method: "nearest" as const, image: "img", level: 0, voxelSize: 1, choices: [], distances: [0, 1], values: Float64Array.of(100, 0), positions: [[0, 0, 0], [0, 0, 1]], voxels: [[0, 0, 0], [0, 0, 1]] };
    saveProfile(ctx, { ...profile, unread: 3 }, "line");
    const lines = (await saved!.text()).trim().split("\n");
    expect(lines[0].endsWith(",value,note")).toBe(true);
    expect(lines[1].endsWith(`"${NOTE}"`)).toBe(true);
    // As it was, when all of it was read.
    saveProfile(ctx, { ...profile, unread: 0 }, "line");
    expect((await saved!.text()).split("\n")[0].trim().endsWith(",value")).toBe(true);
  });

  it("marks a label's result, and its row in the table", async () => {
    const host = dom.host();
    new Statistics(ctx, voxels(3)).render(host);
    dom.find(host, "button", "Compute").click();
    await vi.waitFor(() => expect(dom.text(host)).toContain("Mean 50"));
    expect(dom.text(host)).toContain(NOTE);
    dom.find(host, "button", "Save as CSV").click();
    const [head, row] = (await saved!.text()).trim().split("\n");
    expect(head.endsWith(",note")).toBe(true);
    expect(row.endsWith(`"${NOTE}"`)).toBe(true);
  });
});
