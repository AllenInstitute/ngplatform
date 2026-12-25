/** A NIfTI on a web server, read at a local address as one of this computer is. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { webNiftiStore } from "../src/sdk/sources.js";
import { LocalData, NIFTI_FORMAT, splitVirtual } from "../src/virtual/local_data.js";

afterEach(() => void vi.unstubAllGlobals());

describe("a NIfTI on a web server", () => {
  it("is fetched once, from the address its local one holds", async () => {
    const asked: string[] = [];
    let status = 500;
    vi.stubGlobal("fetch", async (url: string) => (asked.push(url), new Response(status === 200 ? new Uint8Array([1, 2, 3]) : null, { status, headers: { "last-modified": "Fri, 25 Dec 2026 12:00:00 GMT" } })));
    const local = new LocalData("http://app.test/");
    const at = local.parse(`${webNiftiStore("nifti://https://a.org/my%20brains/x y.nii.gz", local.base)}0/c/0/0/0`)!;
    const virtual = splitVirtual(at.path, [NIFTI_FORMAT])!;
    expect([at.id, virtual.file, virtual.key]).toEqual(["web", "https://a.org/my%20brains/x y.nii.gz", "0/c/0/0/0"]);
    // Not read: asked for again the next time.
    await expect(local.file(at.id, virtual.file)).rejects.toThrow(/500/);
    status = 200;
    const [a, b] = await Promise.all([local.file(at.id, virtual.file), local.file(at.id, virtual.file)]);
    expect([a!.name, a!.size, a === b, a!.lastModified]).toEqual(["x y.nii.gz", 3, true, Date.UTC(2026, 11, 25, 12)]);
    expect(asked).toEqual([virtual.file, virtual.file]);
    // It is no folder of the user's.
    expect(local.list()).toEqual([]);
    expect(await local.file("web", "etc/x.nii")).toBeUndefined();
  });
});
