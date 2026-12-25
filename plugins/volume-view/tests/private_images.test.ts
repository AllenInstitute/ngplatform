/**
 * Private images in the readers: their addresses turned into those the app reads them at, and, for the sign-ins that
 * go as a header, the header on the reads under that address and no others.  (Against made-up servers: no private
 * store was read.)
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { signedAddress } from "@ngplatform/sdk/sources";
import { storeOf } from "../sources.js";

afterEach(() => vi.unstubAllGlobals());

describe("a private image's store", () => {
  it("is the address the app reads it at, for every format", () => {
    vi.stubGlobal("location", { href: "https://app.test/ngplatform/?x=1#!{}" });
    const app = "https://app.test/ngplatform/";
    expect(storeOf("zarr://gs+google://b/a.zarr/")).toBe(`${app}gcs-google/b/a.zarr/`);
    expect(storeOf("gs+google://b/a.zarr/|zarr3:")).toBe(`${app}gcs-google/b/a.zarr/`);
    expect(storeOf("zarr3://s3+aws://b/folder/a.zarr")).toBe(`${app}s3-aws/b/folder/a.zarr/`);
    expect(storeOf("n5://gs+google://b/organ/")).toBe(`n5:${app}gcs-google/b/organ/`);
    expect(storeOf("s3+aws://b/a.n5|n5:")).toBe(`n5:${app}s3-aws/b/a.n5/`);
    expect(storeOf("precomputed://gs+google://b/em")).toBe(`precomputed:${app}gcs-google/b/em/`);
    expect(storeOf("precomputed://gs+ngauth+https://auth.test/bucket/em")).toBe("precomputed:https://storage.googleapis.com/bucket/em/");
    expect(storeOf("zarr://gs+ngauth+https://auth.test/bucket/a.zarr")).toBe("https://storage.googleapis.com/bucket/a.zarr/");
    expect(storeOf("precomputed://middleauth+https://em.test/table/em")).toBe("precomputed:https://em.test/table/em/");
    // As before: public ones, and formats that are not read.
    expect(storeOf("zarr://gs://b/a.zarr")).toBe("https://storage.googleapis.com/b/a.zarr/");
    expect(storeOf("nifti://gs+google://b/a.nii")).toBe("https://app.test/ngplatform/local/web/https%3A//app.test/ngplatform/gcs-google/b/a.nii/");
    expect(storeOf("nifti://middleauth+https://a.org/a.nii")).toBeUndefined();
    expect(storeOf(undefined)).toBeUndefined();
    expect(signedAddress("https://a.test/x").signIn).toBeUndefined();
  });
});

describe("reads that need a header", () => {
  it("are given it by the page, under the signed address only, and a new one when it has run out", async () => {
    const { withSharedChunks, stopSharedChunks } = await import("../chunk_host.js");
    const { SIGN_IN_PORT, useSignInPort } = await import("../signed_reads.js");
    storeOf("precomputed://gs+ngauth+https://auth.test/private/em");
    let token = 0;
    const seen: [string, string | null][] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "https://auth.test/token") return new Response(`token${++token}`);
      const auth = new Headers(init?.headers).get("Authorization");
      seen.push([url, auth]);
      const isPrivate = /private/.test(url);
      return new Response(null, { status: isPrivate && auth !== `Bearer token${Math.max(token, 1)}` ? 401 : 200 });
    });
    // A worker that keeps the ports it is given.
    const posted: { type: string; prefix: string; port: MessagePort }[] = [];
    const fake = () => ({ postMessage: (m: (typeof posted)[number]) => posted.push(m), terminate() {} }) as unknown as Worker;
    withSharedChunks(fake(), fake);
    const given = posted.filter((m) => m.type === SIGN_IN_PORT && m.prefix === "https://storage.googleapis.com/private/");
    // One for the chunk worker, one for the tool's.
    expect(given).toHaveLength(2);
    useSignInPort(given[0].prefix, given[0].port);

    const object = "https://storage.googleapis.com/storage/v1/b/private/o/em%2Finfo?alt=media";
    const three = await Promise.all([fetch(object), fetch(object, { headers: { Range: "bytes=0-9" } }), fetch("https://storage.googleapis.com/public/info")]);
    expect(three.map((r) => r.status)).toEqual([200, 200, 200]);
    // Asked for once for both; nothing sent where it is not for.
    expect(token).toBe(1);
    expect(seen).toEqual(expect.arrayContaining([[object, "Bearer token1"], ["https://storage.googleapis.com/public/info", null]]));
    expect((await fetch("https://storage.googleapis.com/private-other/info")).status).toBe(401);
    expect(seen.at(-1)![1]).toBeNull();
    // Run out: the server now wants the next one.
    const before = seen.length;
    token = 2;
    expect((await fetch(object)).status).toBe(200);
    expect(seen.slice(before).map(([, a]) => a)).toEqual(["Bearer token1", "Bearer token3"]);
    for (const m of posted) m.port?.close();
    stopSharedChunks();
  });
});
