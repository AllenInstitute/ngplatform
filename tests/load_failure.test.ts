import { describe, expect, it } from "vitest";
import { isOfFailure, probeUrl, shortFailure, whyNotLoaded } from "../src/core/load_failure.js";

const NONE = 'Failed to auto-detect data source for "https://x.org/a.zarr/": no format detected';
const answers = (status: number, type = "") => (async () => new Response(null, { status, headers: { "content-type": type } })) as typeof fetch;

describe("why data did not load", () => {
  it("tells the causes apart that Neuroglancer words alike", async () => {
    const why = (ask: typeof fetch) => whyNotLoaded("https://x.org/a.zarr/", NONE, ask);
    expect(await why(answers(404))).toMatch(/^No dataset was found/);
    expect(await why(answers(403))).toMatch(/^The server refused access/);
    expect(await why(answers(503))).toMatch(/error 503/);
    expect(await why(answers(200, "text/html; charset=utf-8"))).toMatch(/opens a web page/);
    expect(await why(answers(200, "application/octet-stream"))).toMatch(/no format that can be opened/);
    const down = (async () => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch;
    expect(await why(down)).toMatch(/did not answer/);
    // There, but closed to other sites: only an answer that cannot be read arrives.
    const closed = (async (_: unknown, init?: RequestInit) => (init?.mode === "no-cors" ? new Response(null) : Promise.reject(new TypeError("Failed to fetch")))) as typeof fetch;
    expect(await why(closed)).toMatch(/does not let other sites/);
  });

  it("says what the reader of a file on this computer says", async () => {
    const said = "scan.HEAD: scan.HEAD is only the description: its voxels are in scan.BRIK. Open the folder that holds both, or drop both files together";
    const ask = (async () => new Response(said, { status: 500 })) as typeof fetch;
    expect(await whyNotLoaded("zarr3://https://app.org/local/ab12/scan.HEAD/", NONE, ask)).toBe(said.slice("scan.HEAD: ".length));
    expect(await whyNotLoaded("https://x.org/a.zarr/", NONE, ask)).toMatch(/error 500/);
  });

  it("keeps a message that names the fault, and never asks for private or local data", async () => {
    const never = (() => { throw new Error("asked"); }) as unknown as typeof fetch;
    expect(await whyNotLoaded("https://x.org/a.zarr/", "Expected 3 axes, got 2", never)).toBeUndefined();
    for (const source of ["gs+google://b/a.zarr", "s3+aws://b/a.zarr", "middleauth+https://x.org/a", "local://annotations"]) expect(await whyNotLoaded(source, NONE, never)).toBeUndefined();
    expect(probeUrl("precomputed://gs://b/seg|x:")).toBe("https://storage.googleapis.com/b/seg");
  });

  it("is short on a layer's row", () => {
    expect(shortFailure(NONE)).toBe("No data could be read at this address");
    expect(shortFailure("Expected 3 axes, got 2")).toBe("Expected 3 axes, got 2");
  });

  it("is said once, without the address", () => {
    const fault = "0/vertices is not a zarr array";
    const message = `http://127.0.0.1:4271/zv/a.zarrvectors/: ${fault}`;
    expect(shortFailure(message)).toBe(fault);
    expect(shortFailure(`${message}: ${fault}`)).toBe(fault);
    expect(shortFailure("cell 1: no index: no index")).toBe("Cell 1: no index: no index");
    expect(isOfFailure(`${message}: ${fault}`, message)).toBe(true);
    expect(isOfFailure("Unknown axis", message)).toBe(false);
    expect(isOfFailure(message, undefined)).toBe(false);
  });
});
