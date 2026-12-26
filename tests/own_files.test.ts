/** The app's own files, asked for by a worker the service worker is not in charge of: the page asks instead, and "not there" from the web server is never believed. */
import { describe, expect, it, vi } from "vitest";
import { answerWorker, isOwnFile, MARK, markAnswer, readingOwn } from "../src/core/own_files.js";

const URL_ = "https://app.org/viewer/local/abc/scan.nii.gz/0/c/1/2/3";
const inCharge = { controller: {} as ServiceWorker, addEventListener: () => {} };
type Workers = Parameters<typeof answerWorker>[2];

/** A worker whose own requests get `direct`, and its page, whose requests get `viaPage`. */
function setup(direct: () => Response, viaPage: (init: RequestInit) => Response | Promise<Response>, workers: Workers = inCharge) {
  const asked: [string, RequestInit][] = [];
  const page = vi.fn(async (url: unknown, init: RequestInit = {}) => (asked.push([String(url), init]), viaPage(init))) as unknown as typeof fetch;
  const post = (data: unknown, transfer: Transferable[]) => void answerWorker({ data, ports: transfer } as unknown as MessageEvent, page, workers);
  const read = (init?: RequestInit) => readingOwn(vi.fn(async () => Object.defineProperty(direct(), "url", { value: URL_ })) as unknown as typeof fetch, post, URL_, init);
  return { read, asked };
}
const missing = () => new Response("no such file", { status: 404 });
const bytes = async (r: Response) => [...new Uint8Array(await r.arrayBuffer())];

describe("a worker reading the app's own files", () => {
  it("takes the service worker's answers as they are, 404 too", async () => {
    for (const status of [200, 404]) {
      const { read, asked } = setup(() => markAnswer(new Response("x", { status })), missing);
      expect((await read()).status).toBe(status);
      expect(asked).toEqual([]);
    }
  });

  it("asks its page when the web server answered, with the range, and gives that answer", async () => {
    const { read, asked } = setup(missing, () => markAnswer(new Response(new Uint8Array([7, 8]), { status: 206, headers: { "content-range": "bytes 0-1/9" } })));
    const got = await read({ headers: { Range: "bytes=0-1" } });
    expect([got.status, got.headers.get("content-range"), got.headers.get(MARK)]).toEqual([206, "bytes 0-1/9", "1"]);
    expect(await bytes(got)).toEqual([7, 8]);
    // (Neuroglancer reads the answer's address.)
    expect(got.url).toBe(URL_);
    expect(asked[0][0]).toBe(URL_);
    expect(new Headers(asked[0][1].headers).get("range")).toBe("bytes=0-1");
  });

  it("believes the page that a piece is not there", async () => {
    expect((await setup(missing, () => markAnswer(missing())).read()).status).toBe(404);
  });

  it("waits for the service worker to take charge of the page", async () => {
    let taken = () => {};
    const workers = { controller: null as unknown, addEventListener: (_: string, run: () => void) => void (taken = run) };
    const { read, asked } = setup(missing, () => markAnswer(new Response("ok")), workers as Workers);
    const got = read();
    await new Promise((r) => setTimeout(r, 5));
    expect(asked).toEqual([]);
    workers.controller = {};
    taken();
    expect(await (await got).text()).toBe("ok");
  });

  it("fails, rather than drawing nothing, when the page cannot ask either; and not as a lost connection", async () => {
    const error = await setup(missing, () => { throw new TypeError("Failed to fetch"); }).read().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TypeError);
  });

  it("stops the page's request when it no longer needs the piece", async () => {
    let signal: AbortSignal | undefined;
    const { read } = setup(missing, (init) => ((signal = init.signal!), new Promise<Response>(() => {})));
    const stop = new AbortController();
    const got = read({ signal: stop.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(signal).toBeDefined());
    stop.abort(new Error("moved on"));
    expect(((await got) as Error).message).toBe("moved on");
    await vi.waitFor(() => expect(signal!.aborted).toBe(true));
  });
});

describe("which addresses those are, and the mark", () => {
  it("are the service worker's, of this app's server only", () => {
    expect(isOwnFile(URL_, "https://app.org")).toBe(true);
    expect(isOwnFile("https://app.org/viewer/virtual/page/1/zarr.json", "https://app.org")).toBe(true);
    expect(isOwnFile("https://data.org/local/x", "https://app.org")).toBe(false);
    expect(isOwnFile("https://app.org/viewer/assets/a.js", "https://app.org")).toBe(false);
    expect(isOwnFile("gs://local/x", "https://app.org")).toBe(false);
  });

  it("is set on an answer passed on from a server, whose headers are read-only", async () => {
    const from = new Response("body", { status: 206, headers: { etag: "e" } });
    from.headers.set = () => { throw new TypeError("immutable"); };
    const got = markAnswer(from);
    expect([got.status, got.headers.get("etag"), got.headers.get(MARK), await got.text()]).toEqual([206, "e", "1", "body"]);
  });
});
