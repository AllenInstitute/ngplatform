/**
 * Reading the files of an image so that one that could not be read is never
 * taken for an empty one (src/sdk/pieces.ts): the `fetch` given to
 * Neuroglancer's chunk worker, which takes a lost connection for a missing file;
 * servers that hide their 404s from pages; and what a worker tells its page.
 */
import { HttpError, isNotFoundError } from "neuroglancer/unstable/util/http_request.js";
import { fetchOk } from "neuroglancer/unstable/util/http_request.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { problemOf } from "../src/sdk/data_problems.js";
import { problemHeader } from "../src/sdk/file_problems.js";
import { passOnPieces, type PieceNotes, PIECES_MESSAGE, readFile, readingPieces, RefusedError, sendPieceNotes, TRIES } from "../src/sdk/pieces.js";

const wait = TRIES.waitMs;
beforeAll(() => void (TRIES.waitMs = 1));
afterAll(() => void (TRIES.waitMs = wait));
afterEach(() => {
  sendPieceNotes(undefined);
  vi.unstubAllGlobals();
});

type Answer = (url: string, init: RequestInit | undefined, times: number) => Response;
/** A `fetch` that answers as `answer` says; `asked`: each request's method and address. */
function server(answer: Answer) {
  const asked: string[] = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const what = `${init?.method ?? "GET"} ${String(input)}`;
    asked.push(what);
    return answer(String(input), init, asked.filter((a) => a === what).length);
  }) as unknown as typeof fetch;
  return { fetcher, asked };
}
const lost = (): never => {
  throw new TypeError("Failed to fetch");
};
const ok = () => new Response(new Uint8Array([1, 2, 3]));
/** As Neuroglancer's kvstore reads: undefined for a file that is not there, as it sees it. */
const asNeuroglancer = async (fetcher: typeof fetch, url: string, init?: RequestInit) => {
  vi.stubGlobal("fetch", fetcher);
  try {
    return new Uint8Array(await (await fetchOk(url, init)).arrayBuffer());
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    throw error;
  }
};

describe("the chunk worker's fetch", () => {
  it("fails a lost connection, which Neuroglancer on its own takes for a missing piece", async () => {
    const { fetcher, asked } = server(lost);
    expect(await asNeuroglancer(fetcher, "https://a.test/x/0/1")).toBeUndefined();
    asked.length = 0;
    const error = await asNeuroglancer(readingPieces(fetcher), "https://a.test/x/0/1?signature=secret").then(() => undefined, (e: Error) => e);
    expect(error?.message).toBe("https://a.test/x/0/1: the connection was lost (asked 4 times)");
    expect(error).not.toBeInstanceOf(HttpError);
    expect(asked.filter((a) => a.startsWith("GET https://a.test/x/0/1")).length).toBe(TRIES.again + 1);
  });

  it("asks again for one lost once, also on the way, and for a server in trouble; not for ever", async () => {
    for (const first of [lost, () => new Response(null, { status: 502 }), () => new Response(new ReadableStream({ pull: (c) => c.error(new TypeError("network error")) }))]) {
      const { fetcher } = server((_u, _i, times) => (times === 1 ? first() : ok()));
      expect(Array.from((await asNeuroglancer(readingPieces(fetcher), "https://b.test/x/0/1"))!)).toEqual([1, 2, 3]);
    }
    const { fetcher, asked } = server(() => new Response(null, { status: 500 }));
    await expect(asNeuroglancer(readingPieces(fetcher), "https://b.test/x/0/1")).rejects.toThrow("500 (asked 4 times)");
    expect(asked.length).toBe(4);
  });

  it("leaves a busy server to Neuroglancer, which waits longer, and says so meanwhile", async () => {
    const told: PieceNotes[] = [];
    sendPieceNotes((notes) => told.push(notes));
    vi.useFakeTimers();
    try {
      const url = "https://busy.test/x/0/1";
      const { fetcher, asked } = server((_url, _init, times) => (times <= 8 ? new Response(null, { status: 503 }) : ok()));
      const read = asNeuroglancer(readingPieces(fetcher), url);
      await vi.advanceTimersByTimeAsync(20_000);
      // After a few tries the page is told, and the piece is still being asked for.
      expect(told.flatMap((n) => n.failed)).toEqual([url]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(Array.from((await read)!)).toEqual([1, 2, 3]);
      expect(asked).toHaveLength(9);
      expect(told.flatMap((n) => n.read)).toEqual([url]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves 404 and 403 as Neuroglancer takes them, a HEAD a server does not allow, and what is not a read", async () => {
    for (const status of [404, 403]) {
      const { fetcher, asked } = server(() => new Response(null, { status }));
      expect(await asNeuroglancer(readingPieces(fetcher), "https://c.test/x/0/1")).toBeUndefined();
      expect(asked.length).toBe(1);
    }
    const head = server(lost);
    await expect(readingPieces(head.fetcher)("https://c.test/x", { method: "HEAD" })).rejects.toThrow(TypeError);
    expect(head.asked.length).toBe(1);
    const post = server(lost);
    await expect(readingPieces(post.fetcher)("https://c.test/x", { method: "POST" })).rejects.toThrow(TypeError);
    expect(post.asked.length).toBe(1);
  });

  it("stops at once when cancelled between two tries", async () => {
    TRIES.waitMs = 60_000;
    try {
      const { fetcher, asked } = server(lost);
      const stop = new AbortController();
      const read = readingPieces(fetcher)("https://d.test/x/0/1", { signal: stop.signal });
      setTimeout(() => stop.abort(), 10);
      await expect(read).rejects.toThrow(/abort/i);
      expect(asked.filter((a) => a === "GET https://d.test/x/0/1").length).toBe(1);
    } finally {
      TRIES.waitMs = 1;
    }
  });
});

describe("a server that hides its 404s from pages (no CORS header on them, as nginx is often set up)", () => {
  /** Files under /there/ are read; the page may not see the answer for any other. */
  const hiding: Answer = (url, init) => (url.includes("/there/") ? ok() : init?.mode === "no-cors" ? new Response(null) : lost());

  it("has a missing piece refused, at once, not taken for a lost connection", async () => {
    const { fetcher, asked } = server(hiding);
    expect(await asNeuroglancer(readingPieces(fetcher), "https://nginx.test/x/0/1")).toBeUndefined();
    expect(asked.filter((a) => a === "GET https://nginx.test/x/0/1").length).toBe(1);
    // Asked about once a server.
    await asNeuroglancer(readingPieces(fetcher), "https://nginx.test/x/0/2");
    expect(asked.filter((a) => a.includes("ngplatform-not-there") && a.startsWith("GET")).length).toBe(1);
    vi.stubGlobal("fetch", fetcher);
    await expect(readFile("https://nginx.test/x/0/3")).rejects.toThrow(RefusedError);
    // A file that describes a store is simply not there.
    expect(await readFile("https://nginx.test/x/.zattrs")).toBeUndefined();
  });

  it("is not one whose 404s are seen: a piece it lost the connection for is unread", async () => {
    const { fetcher, asked } = server((url, init) => (url.endsWith("/1") ? (init?.method === "HEAD" ? ok() : lost()) : new Response(null, { status: 404 })));
    await expect(readingPieces(fetcher)("https://seen.test/x/0/1")).rejects.toThrow("the connection was lost");
    // The server is asked about once, however many pieces fail.
    expect(asked.filter((a) => !a.endsWith("/1"))).toEqual(["GET https://seen.test/x/0/ngplatform-not-there"]);
  });
});

describe("what a worker tells its page", () => {
  it("is each piece that could not be read, was refused, and is read after all; nothing while all are read", async () => {
    vi.useFakeTimers();
    try {
      const told: PieceNotes[] = [];
      sendPieceNotes((n) => told.push(n));
      let good = false;
      const { fetcher } = server((url) => (good || url.includes("/0/c/0/") ? ok() : url.endsWith("/3") ? new Response(null, { status: 403 }) : new Response(null, { status: 500 })));
      const read = readingPieces(fetcher);
      const all = async (urls: string[]) => {
        const done = Promise.allSettled(urls.map((u) => read(u, { headers: { range: "bytes=0-9" } })));
        await vi.advanceTimersByTimeAsync(1000);
        await done;
      };
      const at = "https://e.test/a.zarr";
      await all([`${at}/0/c/0/1`]);
      expect(told).toEqual([]);
      await all([`${at}/0/c/1/2`, `${at}/0/c/1/3`, `${at}/zarr.json`]);
      const sum = (k: "failed" | "refused" | "read" | "folders") => told.flatMap((n) => n[k]);
      expect(sum("failed")).toEqual([`${at}/0/c/1/2#bytes=0-9`]);
      expect(sum("refused")).toEqual([`${at}/0/c/1/3#bytes=0-9`]);
      expect(sum("folders")).toEqual([`${at}/0/`]);
      told.length = 0;
      good = true;
      await all([`${at}/0/c/1/2`, `${at}/0/c/1/3`]);
      expect(sum("read").sort()).toEqual([`${at}/0/c/1/2#bytes=0-9`, `${at}/0/c/1/3#bytes=0-9`]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("comes to the page as an event, and to no other listener of the worker's", () => {
    vi.stubGlobal("window", new EventTarget());
    const worker = new EventTarget() as Worker;
    const seen: unknown[] = [];
    window.addEventListener(PIECES_MESSAGE, (e) => seen.push((e as CustomEvent).detail));
    passOnPieces(worker).addEventListener("message", (e) => seen.push((e as MessageEvent).data));
    const notes: PieceNotes = { failed: ["x"], refused: [], read: [], damaged: [], problems: [], folders: [] };
    worker.dispatchEvent(new MessageEvent("message", { data: { type: PIECES_MESSAGE, notes } }));
    worker.dispatchEvent(new MessageEvent("message", { data: { functionName: "ready" } }));
    expect(seen).toEqual([notes, { functionName: "ready" }]);
  });
});

describe("a file on this computer whose content cannot be used", () => {
  const url = "https://app.org/local/x1/brain.nii.gz/0/c/0/0/0";
  const answer = (headers: Record<string, string>) => vi.stubGlobal("fetch", async () => new Response("", { status: 422, statusText: "", headers }));

  it("is told of in the words for what is wrong with it, not as a status", async () => {
    answer(problemHeader({ code: "nifti-short", said: "1,312", found: "832" }));
    const error = (await readFile(url).catch((e: unknown) => e)) as Error;
    expect(problemOf(error)?.code).toBe("nifti-short");
    expect(error.message).toContain("832");
    expect(error.message).not.toMatch(/422|https?:/);
  });

  it("read in part, tells the page once of each thing found, by the workers' own reader and the tools'", async () => {
    const told: PieceNotes["problems"] = [];
    sendPieceNotes((notes) => void told.push(...notes.problems));
    const damaged = { code: "tiff-damaged", where: "3", found: "one place" };
    const more = { ...damaged, found: "2 places" };
    const tiff = "https://app.org/local/x1/cells.tif";
    let now = damaged;
    vi.stubGlobal("fetch", async () => new Response("abc", { headers: problemHeader(now) }));
    vi.stubGlobal("location", { origin: "https://app.org" });
    await readFile(`${tiff}/0/c/0/0/0`);
    await readFile(`${tiff}/0/c/0/0/1`);
    now = more;
    const response = await readingPieces(fetch)(`${tiff}/0/c/0/0/2`);
    expect(await response.text()).toBe("abc");
    await vi.waitFor(() => expect(told).toEqual([[tiff, damaged], [tiff, more]]), { timeout: 5000 });
  });

  it("says so in words when the answer does not say what", async () => {
    answer({});
    expect(((await readFile(url).catch((e: unknown) => e)) as Error).message).toBe("brain.nii.gz: its content cannot be used");
  });
});
