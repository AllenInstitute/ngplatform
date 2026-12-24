/**
 * A moved image saved from one the server refused pieces of (403) says so,
 * in the answer (which the panel shows) and in the file; one whose pieces
 * could not be read is not saved.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { TRIES } from "@ngplatform/sdk/pieces";

const BASE = "http://moved.test/";
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const files = new Map([
  [".zgroup", json({ zarr_format: 2 })],
  [".zattrs", json({ multiscales: [{ version: "0.4", axes: ["z", "y", "x"].map((name) => ({ name, type: "space", unit: "millimeter" })), datasets: [{ path: "0", coordinateTransformations: [{ type: "scale", scale: [1, 1, 1] }] }] }] })],
  ["0/.zarray", json({ zarr_format: 2, shape: [8, 8, 8], chunks: [4, 4, 4], dtype: "|u1", compressor: null, fill_value: 0, order: "C", filters: null })],
]);
for (let c = 0; c < 8; ++c) files.set(`0/${c >> 2}.${(c >> 1) & 1}.${c & 1}`, new Uint8Array(64).fill(100));

const { waitMs } = TRIES;
afterEach(() => {
  TRIES.waitMs = waitMs;
  (globalThis as { onmessage?: unknown }).onmessage = null;
  vi.unstubAllGlobals();
});

/** The worker over the image, half of it answered by `bad`; `ask` gives its answer. */
async function worker(bad?: () => Response) {
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const key = String(input).slice(BASE.length);
    if (bad !== undefined && key.startsWith("0/1.")) return bad();
    const file = files.get(key);
    return file ? new Response(file as BodyInit) : new Response(null, { status: 404 });
  });
  const posted: any[] = [];
  vi.stubGlobal("self", globalThis);
  vi.stubGlobal("postMessage", (message: unknown) => posted.push(message));
  vi.resetModules();
  // The worker's own copy of the module, loaded afresh.
  (await import("@ngplatform/sdk/pieces")).TRIES.waitMs = 1;
  await import("../save_worker.js");
  return async (message: object) => {
    (globalThis as unknown as { onmessage: (e: { data: object }) => void }).onmessage({ data: { id: 1, store: BASE, move: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], header: false, method: "nearest", format: "nii", name: "img", label: true, maxBytes: 2 ** 29, ...message } });
    return vi.waitFor(() => {
      const answer = posted.find((m) => m.type !== "progress");
      expect(answer).toBeDefined();
      return answer;
    });
  };
}
const refused = () => new Response(null, { status: 403 });
/** As the page sends it: the version and the tool. */
const maker = "ngplatform 0.2.0, Registration";
const description = (nii: Uint8Array) => new TextDecoder().decode(nii.subarray(148, 228)).replace(/\0.*$/s, "");

describe("a moved image saved", () => {
  it("from an image all read says nothing", async () => {
    const saved = await (await worker())({ type: "save", maker });
    expect(saved).toMatchObject({ type: "saved", unread: false });
    expect(description(saved.files[0][1])).toBe(maker);
  });

  it("with pieces refused is marked, in the answer and in the file", async () => {
    const saved = await (await worker(refused))({ type: "save", maker });
    expect(saved).toMatchObject({ type: "saved", unread: true });
    expect(description(saved.files[0][1])).toBe(`INCOMPLETE: pieces refused (403). ${maker}`);
  });

  it("written in parts is marked in the answer", async () => {
    const writable = { write: async () => {}, close: async () => {}, abort: async () => {} };
    const saved = await (await worker(refused))({ type: "save", maker, maxBytes: 1, file: { createWritable: async () => writable } });
    expect(saved).toMatchObject({ type: "saved", written: true, unread: true });
  });

  it("is not saved when pieces could not be read", async () => {
    const failed = await (await worker(() => {
      throw new TypeError("Failed to fetch");
    }))({ type: "save", maker });
    expect(failed).toMatchObject({ type: "error" });
    expect(failed.message).toMatch(/could not be read.*connection was lost/);
  });
});
