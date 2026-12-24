/**
 * The images the browser computes (src/virtual/computed.ts), placed as their source is: the shared test images
 * (runner/tests/data/reader_vectors.json) through chunkmirage's own reader and its own output metadata, then
 * `placeOutput`, read back by the page's OME-Zarr reader.  Each point is where the table has it, or the image is
 * refused.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { group3 } from "chunkmirage-web/layout";
import { openSource } from "chunkmirage-web/sources";
import type { ViewInfo } from "chunkmirage-web/types";
import { apply, parseOmeLevels } from "../plugins/volume-view/ome.js";
import { ComputedImages, encodePipeline } from "../src/virtual/computed.js";
import { enginePlacement, placeOutput } from "../src/virtual/engine_placement.js";

/** The engine without its workers: its own reader and its own group metadata, nothing computed. */
vi.mock("chunkmirage-web/engine", () => ({
  Engine: class {
    page = "page";
    ready = Promise.resolve();
    counts = { computed: 0, dropped: 0, failed: 0 };
    private views: Record<string, unknown> = {};
    async start() {}
    async add(views: Record<string, { source: string }>) {
      for (const [name, { source }] of Object.entries(views)) this.views[name] = engineGroup(await openSource(source));
    }
    async reply({ path }: { path: string }, port: MessagePort) {
      port.postMessage({ status: 200, body: JSON.stringify(this.views[path.split("/")[3]]), type: "application/json" });
    }
  },
}));

/** The group metadata the engine serves for a source it opened, its values as they are. */
function engineGroup(opened: Awaited<ReturnType<typeof openSource>>): unknown {
  const info = { ...opened, out: opened.dtype, kind: "image", lead: 0, halo: [0, 0, 0], added: [] } as unknown as ViewInfo;
  return JSON.parse(JSON.stringify(group3("v", info, opened.levels.map((_, level) => ({ path: String(level), level })))));
}

interface Case {
  scheme: string;
  files: Record<string, string>;
  points?: { level: string; voxel: number[]; mm: number[]; value: number }[];
  refused?: string;
  assumed?: string;
}
const { units, cases } = JSON.parse(readFileSync(new URL("../runner/tests/data/reader_vectors.json", import.meta.url), "utf8")) as { units: Record<string, number>; cases: Record<string, Case> };
const BASE = "https://readers.test/image";

function serve(files: Record<string, string>): void {
  vi.stubGlobal("fetch", async (request: string | URL | Request) => {
    const key = (request instanceof Request ? request.url : String(request)).slice(BASE.length + 1);
    return key in files ? new Response(new Uint8Array(Buffer.from(files[key], "base64"))) : new Response(null, { status: 404 });
  });
}
afterEach(() => vi.unstubAllGlobals());

/** Compressed, or with axes, as the engine does not read N5: refused by it. */
const ENGINE_REFUSES = ["n5-one-channel", "n5-channel-first", "n5-two-channels", "n5-zstd"];
/** Read wrongly or not at all by the engine for want of these, so refused before it. */
const REFUSED_FOR_IT = { "n5-zlib": /compressed in a way/, "n5-compression-type": /compressed in a way/ } as Record<string, RegExp>;
/** Its first coordinate system taken for the array's: the engine finds x, y, z axes and refuses. */
const MISREAD = ["ome06-listed-second"];

const source = (c: Case) => `${c.scheme === "precomputed" ? "precomputed://" : ""}${BASE}`;
const sound = ([name, c]: [string, Case]) => c.points !== undefined && !(name in REFUSED_FOR_IT) && ![...ENGINE_REFUSES, ...MISREAD].includes(name);

describe("a computed image is placed as its source", () => {
  it.each(Object.entries(cases).filter(sound))("%s", async (_, c) => {
    serve(c.files);
    const placing = await enginePlacement(source(c));
    const engine = engineGroup(await openSource(source(c)));
    const { levels } = parseOmeLevels("https://app.test/virtual/", placing === undefined ? engine : placeOutput(engine, placing));
    const paths = [...new Set(c.points!.map((p) => p.level))];
    expect(levels).toHaveLength(paths.length);
    for (const p of c.points!) {
      const level = levels[paths.indexOf(p.level)];
      // (No unit in the source, none in the output: then in the unit assumed for it.)
      const mm = apply(level.voxelToRas, p.voxel).map((v) => v * (level.unitAssumed ? units[c.assumed!] : 1));
      const size = Math.max(...p.mm.map(Math.abs));
      p.mm.forEach((v, k) => expect(Math.abs(mm[k] - v), `${mm} is not ${p.mm}`).toBeLessThanOrEqual(1e-9 * size));
    }
    expect(levels[0].unitAssumed !== undefined).toBe(c.assumed !== undefined);
  });

  it("leaves alone what the engine places whole", async () => {
    for (const name of ["ome04", "ome04-tczyx", "ome05-inch", "ome05-no-unit", "n5-zstd", "n5-pixel-resolution", "n5-no-unit", "precomputed"]) {
      serve(cases[name].files);
      expect(await enginePlacement(source(cases[name])), name).toBeUndefined();
    }
  });

  it.each(Object.entries(cases).filter(([name, c]) => c.refused !== undefined || name in REFUSED_FOR_IT))("%s: refused in words", async (name, c) => {
    serve(c.files);
    await expect(enginePlacement(source(c))).rejects.toThrow(REFUSED_FOR_IT[name] ?? c.refused);
  });

  it.each([...ENGINE_REFUSES, ...MISREAD])("%s: the engine refuses it", async (name) => {
    serve(cases[name].files);
    await expect(openSource(source(cases[name]))).rejects.toThrow();
  });

  it("is served so to the viewer, or answered with the reason it is not", async () => {
    const ask = async (name: string, spec: object = {}) => {
      serve(cases[name].files);
      const images = new ComputedImages("https://app.test/");
      const { port1, port2 } = new MessageChannel();
      const said = new Promise<{ status: number; body: string }>((resolve) => (port1.onmessage = (e) => resolve(e.data)));
      const path = `/virtual/ngp/${await encodePipeline({ source: BASE, chunk: [64, 64, 64], ...spec })}/zarr.json`;
      void (images as unknown as { reply(ask: object, port: MessagePort): Promise<void> }).reply({ path }, port2);
      const answer = await said;
      port1.close();
      return answer;
    };
    const affine = await ask("ome06-affine");
    const { levels } = parseOmeLevels("https://app.test/virtual/", JSON.parse(affine.body));
    const [p] = cases["ome06-affine"].points!;
    apply(levels[0].voxelToRas, p.voxel).forEach((v, k) => expect(v).toBeCloseTo(p.mm[k], 9));
    // As the engine has it, where that is right.
    expect(JSON.parse((await ask("ome04")).body).attributes.ome.version).toBe("0.5");
    expect(await ask("n5-unknown-unit")).toMatchObject({ status: 500, body: expect.stringContaining("furlong") });
    // A warp looks places up in the engine's own.
    const warp = { warp: { kind: "tps", fixed: [], moving: [] } };
    expect(await ask("n5", warp)).toMatchObject({ status: 500, body: expect.stringContaining("cannot be warped") });
  });

  it("refuses levels rotated against each other", async () => {
    const { files } = cases["ome06-affine"];
    const group = JSON.parse(Buffer.from(files["zarr.json"], "base64").toString());
    const { datasets } = group.attributes.ome.multiscales[0];
    const [t] = datasets[1].coordinateTransformations;
    datasets[1].coordinateTransformations = [{ ...t, type: "sequence", scale: undefined, transformations: [{ type: "rotation", rotation: [[1, 0, 0], [0, 0.8, -0.6], [0, 0.6, 0.8]] }] }];
    serve({ ...files, "zarr.json": Buffer.from(JSON.stringify(group)).toString("base64") });
    await expect(enginePlacement(BASE)).rejects.toThrow(/rotated or sheared against each other/);
  });

  it("for a warp, looks only at the image's own coordinate system", async () => {
    serve(cases["ome06-affine"].files);
    expect(await enginePlacement(BASE, true)).toBeUndefined();
    serve(cases.n5.files);
    expect(await enginePlacement(BASE, true)).toBeDefined();
  });
});
