/**
 * The service worker's parts that need no worker (src/sw_parts.ts): its
 * jobs answered only under the app's folder, Range headers, the caches of
 * older versions dropped, and a page's answer awaited with nothing left
 * running once it comes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ask, cacheName, googleTokensFor, isParentProbe, parseRange, prefixesOf, routeOf, staleCaches } from "../src/sw_parts.js";

afterEach(() => vi.useRealTimers());

describe("the service worker's routes", () => {
  it("answers /virtual/, /local/, /gcs-google/ and /s3-aws/ only under the app's folder", () => {
    const prefixes = prefixesOf("https://example.org/app/");
    expect(prefixes).toEqual({ local: "/app/local/", google: "/app/gcs-google/", aws: "/app/s3-aws/", virtual: "/app/virtual/" });
    expect(routeOf("/app/s3-aws/bucket/a/b", prefixes)).toBe("aws");
    expect(routeOf("/app/data/s3-aws/bucket/a", prefixes)).toBeUndefined();
    expect(routeOf("/app/virtual/ngp/v1/zarr.json", prefixes)).toBe("virtual");
    expect(routeOf("/app/local/abc/brain.nii.gz", prefixes)).toBe("local");
    expect(routeOf("/app/gcs-google/bucket/a/b", prefixes)).toBe("google");
    // Elsewhere on the site, or deeper in a dataset's path: not the app's.
    expect(routeOf("/other/virtual/ngp/v1/zarr.json", prefixes)).toBeUndefined();
    expect(routeOf("/app/data/virtual/chunk", prefixes)).toBeUndefined();
    expect(routeOf("/virtual/ngp/v1/", prefixes)).toBeUndefined();
    expect(routeOf("/app/index.html", prefixes)).toBeUndefined();
  });

  it("tells a viewer looking for a parent group above every virtual store that there is none", () => {
    for (const rest of ["zarr.json", "page/zarr.json", "ngp/zarr.json", "page/.zattrs", "ngp/attributes.json"]) expect(isParentProbe(rest)).toBe(true);
    for (const rest of ["page/abc-1/zarr.json", "ngp/code/zarr.json", "page/abc-1/0/c/0/0/0", "page/abc-1/held/zarr.json", "ngp/code"]) expect(isParentProbe(rest)).toBe(false);
  });

  it("reads one range of bytes", () => {
    expect(parseRange(null)).toBeUndefined();
    expect(parseRange("bytes=10-19")).toEqual({ start: 10, end: 20 });
    expect(parseRange("bytes=10-")).toEqual({ start: 10, end: undefined });
    expect(parseRange("bytes=-500")).toEqual({ suffix: 500 });
    expect(parseRange("bytes=0-1,5-6")).toBeUndefined();
  });
});

describe("Google tokens from several tabs, each with its own sign-ins", () => {
  const table = (token: string | null, rules: { prefix: string; token: string | null }[] = []) => ({ default: token, rules });

  it("tries the asking tab's, then the tab in use's, then the others', each once", () => {
    const tabs = new Map([
      ["a", table("ta")],
      ["b", table(null)],
      ["c", table("tc", [{ prefix: "bucket/private/", token: "tp" }])],
      ["d", table("ta")],
    ]);
    expect(googleTokensFor(tabs, ["", "c"], "bucket", "x")).toEqual(["tc", "ta"]);
    expect(googleTokensFor(tabs, ["b", "a"], "bucket", "x")).toEqual(["ta", "tc"]);
    expect(googleTokensFor(tabs, ["c", undefined], "bucket", "private/x")).toEqual(["tp", "ta"]);
  });

  it("has none while no tab is signed in", () => {
    expect(googleTokensFor(new Map([["a", table(null)]]), ["a"], "bucket", "x")).toEqual([]);
    expect(googleTokensFor(new Map(), [], "bucket", "x")).toEqual([]);
  });
});

describe("the service worker's versions", () => {
  it("drops the caches of its other versions, and no one else's", () => {
    const names = [cacheName("0.2.0-a"), cacheName("0.2.0-b"), "some-other-cache", cacheName("0.1.0-z")];
    expect(staleCaches(names, "0.2.0-b")).toEqual([cacheName("0.2.0-a"), cacheName("0.1.0-z")]);
    expect(staleCaches([cacheName("0.2.0-b")], "0.2.0-b")).toEqual([]);
  });

  it("keeps another folder's caches: the app at / and at /dev/ on one site", () => {
    const root = "https://x.github.io/ngplatform/";
    const dev = "https://x.github.io/ngplatform/dev/";
    const names = [cacheName("1", root), cacheName("2", root), cacheName("1", dev), cacheName("2", dev), cacheName("0-old"), "some-other-cache"];
    expect(staleCaches(names, "2", root)).toEqual([cacheName("1", root), cacheName("0-old")]);
    expect(staleCaches(names, "2", dev)).toEqual([cacheName("1", dev), cacheName("0-old")]);
  });
});

describe("asking a page", () => {
  it("clears its timer and closes the channel once the page answers", async () => {
    vi.useFakeTimers();
    const page = { postMessage: (_: unknown, [port]: Transferable[]) => (port as MessagePort).postMessage(true) };
    const answer = ask<boolean>(page, { type: "local-has", id: "a" }, 10_000);
    await vi.waitFor(async () => expect(await Promise.race([answer, Promise.resolve("waiting")])).toBe(true));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up when the page does not answer in time", async () => {
    vi.useFakeTimers();
    const silent = { postMessage: () => {} };
    const answer = ask<boolean>(silent, { type: "local-has", id: "a" }, 5_000);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await answer).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
