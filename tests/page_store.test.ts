import { describe, expect, it, vi } from "vitest";

// The page's end of the service worker's relay: the routes registered, to call as the worker would.
const routes: { prefix: string; handle: (ask: unknown, port: { postMessage: (m: unknown) => void }) => void }[] = [];
vi.mock("chunkmirage-web/routes", () => ({
  route: (prefix: string, handle: (typeof routes)[number]["handle"]) => {
    const r = { prefix, handle };
    routes.push(r);
    return () => routes.splice(routes.indexOf(r), 1);
  },
}));

const { PAGE_STORE_PATH, replyFor, servePageStore } = await import("../src/sdk/page_store.js");

/** A store of two keys. */
const store = {
  closed: false,
  async get(key: string) {
    if (key === "zarr.json") return new TextEncoder().encode('{"zarr_format":3}');
    if (key === "0/c/0/0/0") return Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    return undefined;
  },
  close() {
    this.closed = true;
  },
};
const ask = (range: string | null = null, method = "GET") => ({ range, method });
const bytes = (b: ArrayBuffer | string) => Array.from(new Uint8Array(b as ArrayBuffer));

describe("a store served from the page", () => {
  it("answers a key whole, as JSON or bytes", async () => {
    const meta = await replyFor(store, "zarr.json", ask());
    expect(meta.status).toBe(200);
    expect(meta.type).toBe("application/json");
    expect(new TextDecoder().decode(meta.body as ArrayBuffer)).toBe('{"zarr_format":3}');
    const chunk = await replyFor(store, "0/c/0/0/0", ask());
    expect(chunk.type).toBe("application/octet-stream");
    expect(bytes(chunk.body)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("answers a range with its part (206 and Content-Range), and HEAD with no body", async () => {
    const part = await replyFor(store, "0/c/0/0/0", ask("bytes=2-4"));
    expect(part.status).toBe(206);
    expect(bytes(part.body)).toEqual([2, 3, 4]);
    expect(part.range).toBe("bytes 2-4/10");
    const tail = await replyFor(store, "0/c/0/0/0", ask("bytes=-3"));
    expect(bytes(tail.body)).toEqual([7, 8, 9]);
    expect(tail.range).toBe("bytes 7-9/10");
    const head = await replyFor(store, "0/c/0/0/0", ask(null, "HEAD"));
    expect(head.status).toBe(200);
    expect((head.body as ArrayBuffer).byteLength).toBe(0);
  });

  it("answers 404 for a key it has not got", async () => {
    expect((await replyFor(store, "0/c/9/9/9", ask())).status).toBe(404);
  });

  it("is served at an address of its own until closed", async () => {
    const served = servePageStore(store, "https://app.example/ngp/");
    expect(served.url).toMatch(new RegExp(`^https://app\\.example/ngp/${PAGE_STORE_PATH}[a-z0-9]+-\\d+/$`));
    const path = new URL(served.url).pathname;
    const r = routes.find((x) => `${path}0/c/0/0/0`.includes(x.prefix))!;
    expect(r).toBeDefined();
    const posted = await new Promise<{ status: number; body: ArrayBuffer }>((resolve) => r.handle({ path: `${path}0/c/0/0/0`, range: null, method: "GET" }, { postMessage: (m) => resolve(m as { status: number; body: ArrayBuffer }) }));
    expect(posted.status).toBe(200);
    expect(bytes(posted.body)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // A second store's address is another; neither answers the other's.
    const other = servePageStore(store, "https://app.example/ngp/");
    expect(other.url).not.toBe(served.url);
    served.close();
    expect(store.closed).toBe(true);
    expect(routes.some((x) => `${path}0/c/0/0/0`.includes(x.prefix))).toBe(false);
    other.close();
  });
});
