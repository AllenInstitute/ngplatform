import { describe, expect, it, vi } from "vitest";
import { readRelease, releaseUrl, roleText, showRelease, showStore } from "../release.js";
import { fakeContext } from "./fixtures.js";

const URL_ = "https://files.example/releases/20261224";
const node = (name: string, path: string, role: string) => ({ type: "collection", name, path: { type: "zarr", path }, attributes: { "zv:role": role } });
const record = {
  attributes: {
    zvtools_release: { project: "trial", version: 3, time: "2026-12-24T10:00:00Z", description: "Before the paper", segments: 12 },
    ome: { type: "collection", nodes: [node("segments", "./segments.zv", "graph"), node("meshes", "./meshes.zv", "mesh"), node("syn", "./tables/syn.zv", "synapses"), node("image", "gs://b/em|neuroglancer-precomputed:", "image"), node("elsewhere", "https://evil.example/x.zv", "graph"), { name: "odd" }] },
  },
};
const serving = (value: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(value), { status })) as unknown as typeof fetch;

describe("a release", () => {
  it("is found by any address of its folder", () => {
    for (const text of [URL_, `${URL_}/`, ` ${URL_}/zarr.json `, `${URL_}/zarr.json?x=1`]) expect(releaseUrl(text)).toBe(URL_);
    expect(releaseUrl("gs://b/r/1/")).toBe("https://storage.googleapis.com/b/r/1");
    expect(releaseUrl("s3://b/r/1")).toBe("https://b.s3.amazonaws.com/r/1");
    for (const text of ["", "release", "https://files.example/", "file:///x/y"]) expect(releaseUrl(text)).toBeUndefined();
  });

  it("is read from its folder, and shows the image and the surfaces", async () => {
    const fetchImpl = serving(record);
    const release = await readRelease(URL_, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith(`${URL_}/zarr.json`, expect.anything());
    expect(release).toMatchObject({ project: "trial", version: 3, segments: 12 });
    // One that points out of the folder is left out.
    expect(release.stores.map(roleText)).toEqual(["Supervoxels and links", "Surfaces", "Synapses: syn", "Image"]);
    const f = fakeContext();
    showRelease(f.ctx, release);
    expect(f.ng.layers.map((l) => [l.name, l.source])).toEqual([["image", "gs://b/em|neuroglancer-precomputed:"], ["trial v3 meshes", `${URL_}/meshes.zv/|zarr-vectors:`]]);
    showStore(f.ctx, release, release.stores[1]);
    showStore(f.ctx, release, release.stores[2]);
    expect(f.ng.layers.map((l) => l.name)).toEqual(["image", "trial v3 meshes", "trial v3 syn"]);
  });

  it("says what is wrong", async () => {
    await expect(readRelease(URL_, serving({}, 404))).rejects.toThrow("no release");
    await expect(readRelease(URL_, serving({ attributes: {} }))).rejects.toThrow("not a release");
    await expect(readRelease(URL_, vi.fn(async () => Promise.reject(new TypeError("x"))))).rejects.toThrow("CORS");
  });
});
