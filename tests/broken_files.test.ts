/**
 * Files on this computer that are cut short, empty, damaged or a web page
 * under another name: each kind is refused in words, or opens and says how
 * much of it could be read.  Never in a program's own terms.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { sentence } from "../src/sdk/data_problems.js";
import { faultOf } from "../src/sdk/file_problems.js";
import type { VirtualStore } from "../src/sdk/virtual.js";
import { openImage } from "../src/virtual/images/open.js";

type Open = (file: File, related: Record<string, File>) => Promise<VirtualStore>;
const worker = vi.hoisted(() => ({ open: undefined as unknown }));
vi.mock("../src/sdk/virtual.js", async (original) => ({ ...(await original<object>()), serveVirtualStores: (open: unknown) => void (worker.open = open) }));
vi.stubGlobal("self", Object.assign(globalThis, { addEventListener() {} }));
await import("../src/virtual/vectors/worker.js");

const [ZV, OWN] = ["../plugins/zarr-vectors/testdata/", "testdata/"];
const at = (folder: string) => new URL(folder, import.meta.url);
/** Every file of the folders that opens by itself, with its reader. (LAZ needs WebAssembly from the page; an edge list its nodes.) */
const files = (folders: string[], kinds: RegExp, open: Open) =>
  folders.flatMap((folder) => readdirSync(at(folder)).filter((f) => kinds.test(f)).map((name) => ({ name, bytes: readFileSync(at(`${folder}/${name}`)), open })));
const FILES = [
  ...files([`${ZV}tractograms`, `${ZV}meshes`, `${ZV}points`, `${OWN}tracts`, `${OWN}las`, `${OWN}graphs`], /(?<!edges)\.(trk|tck|trx|ply|stl|obj|gii|swc|csv|xyz|vtp|vtk|mz3|tt\.gz|tract|graphml|las)$/, (f, r) => (worker.open as Open)(f, r)),
  ...files([`${OWN}scans`, `${OWN}npy`, `${OWN}mgh`], /\.(nrrd|mha|mif|mif\.gz|npy|mg[hz]|mnc|nii)$/, openImage as unknown as Open),
];

/** Opens a file and reads a little of it; why it could not, as the page is told. */
async function outcome(open: Open, name: string, bytes: Uint8Array): Promise<{ store?: VirtualStore; said?: string; code?: string }> {
  const file = new File([bytes as BlobPart], name);
  try {
    const store = await open(file, {});
    const level = JSON.parse(new TextDecoder().decode((await store.get("0/zarr.json"))!)) as { node_type: string; shape?: number[] };
    if (level.shape !== undefined) await store.get(`0/c/${level.shape.map(() => 0).join("/")}`);
    return { store };
  } catch (error) {
    const problem = await faultOf(error, file);
    return problem === undefined ? { said: String((error as Error).message) } : { said: sentence(problem), code: problem.code };
  }
}

/** Words of a program's, not of a file's. */
const RAW = /^$|DataView|undefined|\bNaN\b|array length|Offset is|JSON|null|reading '/;
const page = new TextEncoder().encode("<!DOCTYPE html><html><head><title>Sign in</title></head></html>");
const junk = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 73 + 41 + (i >> 5) * 7) & 255);

describe("a file that is not what it should be", () => {
  it.each(FILES)("$name", async ({ name, bytes, open }) => {
    expect((await outcome(open, name, bytes)).said).toBeUndefined();
    expect((await outcome(open, name, new Uint8Array(0))).code).toBe("file-empty");
    expect((await outcome(open, name, page)).code).toBe("web-page");
    const middle = Math.floor(bytes.length * 0.6);
    const hurt = Uint8Array.from(bytes);
    hurt.set(junk(Math.min(64, bytes.length - middle)), middle);
    for (const broken of [bytes.subarray(0, middle), bytes.subarray(0, bytes.length - 7), junk(bytes.length), hurt]) {
      const { store, said } = await outcome(open, name, broken);
      if (store === undefined) expect(said).not.toMatch(RAW);
    }
  });

  it.each([
    ["tracks.tck", /^The file ends too early: \d+ (of \d+ )?streamlines could be read whole/],
    ["points_v14.las", /^The file ends too early: \d+ of 37 points could be read whole/],
    ["cycle.graphml", /^The file ends too early: \d+ nodes could be read whole/],
  ])("%s, cut short, opens and says how much of it there is; whole, it says nothing", async (name, words) => {
    const { bytes, open } = FILES.find((f) => f.name === name)!;
    expect((await outcome(open, name, bytes)).store!.met?.()).toBeUndefined();
    const { store } = await outcome(open, name, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
    expect(sentence(store!.met!()!)).toMatch(words);
  });

  it("is not blamed for want of memory, or for a fault of the program's", async () => {
    const file = new File(["abc"], "a.trk");
    expect(await faultOf(new RangeError("Array buffer allocation failed"), file)).toBeUndefined();
    expect(await faultOf(new TypeError("store.get is not a function"), file)).toBeUndefined();
    expect(await faultOf(new Error("needs its .img file"), file)).toBeUndefined();
    expect((await faultOf(new TypeError("The compressed data was not valid: incorrect header check."), file))?.code).toBe("file-cut");
  });
});
