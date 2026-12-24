/** Computed images asked of a computer's filter service: batches, cancelling, the answer's framing, and which images go there. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { array3, chunkKey, group3 } from "chunkmirage-web/layout";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FRANGI, MEDIAN } from "../plugins/filters/pipeline.js";
import { Cancelled, ComputeHost, frames, Unanswered, unpack } from "../src/virtual/compute_host.js";
import { allow, type ComputeHosts, ComputedImages, encodePipeline, ownPython, type PipelineView } from "../src/virtual/computed.js";

/** The Python filters the service knows, by the text of each. */
const OWN = JSON.parse(readFileSync("runner/ngplatform_filters/own_python.json", "utf8")) as Record<string, string>;

const memory = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => memory.get(k) ?? null,
  setItem: (k: string, v: string) => void memory.set(k, v),
  removeItem: (k: string) => void memory.delete(k),
};

const SPEC: PipelineView = { source: "https://data.example/a.ome.zarr/", ops: [{ op: "gaussian", sigma: 1 }], chunk: [64, 64, 64] };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (b: ArrayBuffer) => new TextDecoder().decode(b);

function frame(head: Record<string, unknown>, body: Uint8Array = new Uint8Array()): Uint8Array {
  const h = new TextEncoder().encode(JSON.stringify({ status: 200, type: "application/octet-stream", length: body.length, ...head }));
  const out = new Uint8Array(4 + h.length + body.length);
  new DataView(out.buffer).setUint32(0, h.length, true);
  out.set(h, 4);
  out.set(body, 4 + h.length);
  return out;
}

/** A filter service whose answers the test gives, piece by piece. */
function service() {
  const calls: { path: string; body: { keys: string[]; batch: string; pipeline?: PipelineView }; signal?: AbortSignal | null; give(key: string, body?: string, head?: Record<string, unknown>): void; end(): void }[] = [];
  const fetch = (path: string, init: RequestInit): Promise<Response> => {
    let to!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start: (c) => void (to = c) });
    init.signal?.addEventListener("abort", () => to.error(new DOMException("aborted", "AbortError")));
    calls.push({
      path,
      body: JSON.parse(init.body as string),
      signal: init.signal,
      give: (key, body = key, head = {}) => to.enqueue(frame({ key, ...head }, new TextEncoder().encode(body))),
      end: () => to.close(),
    });
    return Promise.resolve(path === "cancel" ? new Response("{}") : new Response(stream));
  };
  return { calls, fetch, chunks: () => calls.filter((c) => c.path === "chunks"), cancels: () => calls.filter((c) => c.path === "cancel") };
}

describe("asking a computer for computed pieces", () => {
  it("asks for a view's pieces together, a few batches at once, and gives each as it comes", async () => {
    const s = service();
    const host = new ComputeHost(s.fetch);
    const keys = Array.from({ length: 24 * 4 + 5 }, (_, i) => `0/c/0/0/${i}`);
    const asked = keys.map((k) => host.ask("p", SPEC, k).piece);
    await wait(20);
    expect(s.chunks().map((c) => c.body.keys.length)).toEqual([24, 24, 24, 24]);
    expect(s.chunks()[0].body.pipeline).toEqual(SPEC);
    // Out of order: the second is there while the first is still computed.
    s.chunks()[0].give(keys[1]);
    expect(text((await asked[1]).body)).toBe(keys[1]);
    for (const k of s.chunks()[0].body.keys) if (k !== keys[1]) s.chunks()[0].give(k);
    s.chunks()[0].end();
    expect(text((await asked[0]).body)).toBe(keys[0]);
    await wait(5);
    // A batch done: the rest goes.
    expect(s.chunks()[4].body.keys).toEqual(keys.slice(96));
  });

  it("cancels pieces no longer needed: before they are sent, one by one, and by hanging up when none is left", async () => {
    const s = service();
    const host = new ComputeHost(s.fetch);
    const [a, b, c, d] = ["a", "b", "c", "d"].map((k) => host.ask("p", SPEC, k));
    const failed = [a, b, c, d].map((x) => x.piece.catch((e: Error) => e));
    a.cancel();
    expect(await failed[0]).toBeInstanceOf(Cancelled);
    await wait(20);
    expect(s.chunks()[0].body.keys).toEqual(["b", "c", "d"]);
    b.cancel();
    await wait(50);
    expect(s.cancels().map((x) => x.body)).toEqual([{ batch: s.chunks()[0].body.batch, keys: ["b"] }]);
    expect(s.chunks()[0].signal?.aborted).toBe(false);
    s.chunks()[0].give("c");
    expect((await c.piece).status).toBe(200);
    d.cancel();
    expect(s.chunks()[0].signal?.aborted).toBe(true);
    expect(await failed[3]).toBeInstanceOf(Cancelled);
    await wait(50);
    expect(s.cancels()).toHaveLength(1);
    // Asked for again, it is computed again.
    const again = host.ask("p", SPEC, "d");
    await wait(20);
    s.chunks()[1].give("d", "new");
    expect(text((await again.piece).body)).toBe("new");
  });

  it("says why a piece, or all of them, failed", async () => {
    const s = service();
    const host = new ComputeHost(s.fetch);
    const [a, b] = ["a", "b"].map((k) => host.ask("p", SPEC, k).piece.catch((e: Error) => e.message));
    await wait(20);
    s.chunks()[0].give("a", "", { status: 500, error: "out of memory" });
    expect(await a).toBe("out of memory");
    s.chunks()[0].end();
    expect(await b).toMatch(/was cut/);
    const refusing = new ComputeHost(() => Promise.resolve(new Response(JSON.stringify({ error: "must be under one of the runner's folders" }), { status: 403 })));
    await expect(refusing.ask("p", SPEC, "a").piece).rejects.toThrow("runner's folders");
    const away = new ComputeHost(() => Promise.reject(new Error("workstation does not answer")));
    await expect(away.ask("p", SPEC, "a").piece).rejects.toThrow("does not answer");
  });

  it("tells a computer that did not answer from one that answered with an error", async () => {
    const failing = (fetch: () => Promise<Response>) => new ComputeHost(fetch).ask("p", SPEC, "a").piece.catch((e: Error) => e);
    const answer = (status: number) => Promise.resolve(new Response(JSON.stringify({ error: "why" }), { status }));
    const broken = new ReadableStream<Uint8Array>({ start: (c) => c.error(new TypeError("network error")) });
    expect(await failing(() => Promise.reject(new Error("away")))).toBeInstanceOf(Unanswered);
    expect(await failing(() => Promise.resolve(new Response(broken)))).toBeInstanceOf(Unanswered);
    expect(await failing(() => answer(503))).toBeInstanceOf(Unanswered);
    for (const answered of [await failing(() => answer(403)), await failing(() => Promise.resolve(new Response(frame({ key: "a", status: 500, error: "why" }))))]) {
      expect(answered).not.toBeInstanceOf(Unanswered);
      expect((answered as Error).message).toBe("why");
    }
  });

  it("reads the answer however the network cuts it, and unpacks pieces", async () => {
    const values = Float32Array.from({ length: 100 }, (_, i) => i / 7);
    const raw = new Uint8Array(values.buffer);
    // As the service packs it: the bytes grouped by their place in each value.
    const planes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; ++i) planes[(i % 4) * 100 + Math.floor(i / 4)] = raw[i];
    const packed = new Uint8Array(deflateSync(planes));
    const all = [frame({ key: "one", packed: 4 }, packed), frame({ key: "two" }), frame({ key: "three" }, new Uint8Array([1, 2, 3]))];
    const bytes = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
    all.reduce((at, p) => (bytes.set(p, at), at + p.length), 0);
    for (const size of [1, 7, 1000]) {
      const got = [];
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size));
          c.close();
        },
      });
      for await (const f of frames(stream)) got.push(f);
      expect(got.map((f) => f.head.key)).toEqual(["one", "two", "three"]);
      expect(new Float32Array(await unpack(got[0].body, 4))).toEqual(values);
      expect(new Uint8Array(got[2].body)).toEqual(new Uint8Array([1, 2, 3]));
    }
  });

  it("may mix the computer's pieces with this browser's: both describe an image alike", () => {
    // The image of runner/tests/test_filters_service.py, which holds the service to the same file.
    const expected = JSON.parse(readFileSync("runner/tests/filter_layout.json", "utf8")) as Record<string, unknown>;
    const level = (n: number) => ({ shape: [40, 50, 60].map((v) => v / n), voxel: [20 * n, 20 * n, 20 * n], origin: [0, 0, 0] });
    const view = { axes: ["z", "y", "x"].map((name) => ({ name, unit: "um" })), levels: [level(1), level(2)], dtype: "uint16", halo: [3, 3, 3], lead: 0, out: "float32" } as unknown as Parameters<typeof array3>[0];
    const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;
    expect(plain(group3("view", view, [{ path: "0", level: 0 }, { path: "1", level: 1 }]))).toEqual(expected["zarr.json"]);
    for (const i of [0, 1]) expect(plain(array3(view, [16, 24, 32], i))).toEqual(expected[`${i}/zarr.json`]);
    expect(chunkKey("zarr3", "0", 0, [1, 2, 3])).toBe("0/c/1/2/3");
  });

  it("knows the platform's own Python by the text the service has", () => {
    const digest = (code: string) => createHash("sha256").update(code.replace(/^#halo[ \d]*$/m, "#halo")).digest("hex");
    expect(OWN).toEqual({ median: digest(MEDIAN), frangi: digest(FRANGI) });
  });
});

const BASE = "https://app.example/ngplatform/";

/** Two computers: this one, and a workstation through a tunnel at port 7000. */
function computers(services: Record<string, { ready: boolean }> = { filters: { ready: true } }) {
  const listeners = new Set<() => void>();
  const s = service();
  const state = { available: true, allowCode: false, services };
  const hosts: ComputeHosts = {
    list: () => [
      { name: "This computer", address: "http://127.0.0.1:8765", available: true, info: { services: {} } },
      { name: "workstation", address: "http://localhost:7000", available: state.available, info: { services: state.services } },
    ],
    fetch: (_name, path, init = {}) => (path === "filters/info" ? Promise.resolve(new Response(JSON.stringify({ allow_code: state.allowCode, own_python: Object.values(OWN) }))) : s.fetch(path.replace("filters/", ""), init)),
    onChange: (l) => (listeners.add(l), () => listeners.delete(l)),
  };
  return { hosts, state, service: s, tell: () => listeners.forEach((l) => l()) };
}

/** A relayed request, and what was answered on its port. */
async function relay(images: ComputedImages, spec: PipelineView, key: string) {
  const { port1, port2 } = new MessageChannel();
  const said: { status?: number; body?: unknown; error?: string; stream?: boolean }[] = [];
  port1.onmessage = (e) => void said.push(e.data);
  const path = `/ngplatform/virtual/ngp/${await encodePipeline(spec)}/${key}`;
  void (images as unknown as { reply(ask: unknown, port: MessagePort): Promise<void> }).reply({ path, search: "", range: null, method: "GET", headers: [], body: null }, port2);
  return { said, cancel: () => port1.postMessage({ cancel: true }), close: () => port1.close() };
}

describe("choosing where images are computed", () => {
  /** The sources' metadata files a page can read, by their address: none unless a test gives some. */
  const files = new Map<string, unknown>();
  beforeEach(() => {
    memory.clear();
    files.clear();
    vi.stubGlobal("fetch", async (url: string) => (files.has(url) ? Response.json(files.get(url)) : new Response(null, { status: 404 })));
  });

  it("is this browser until a computer is chosen, and offers those with the filter service", async () => {
    const c = computers();
    const images = new ComputedImages(BASE);
    expect(images.computers()).toEqual([]);
    images.useHosts(c.hosts);
    expect(images.computers()).toEqual([{ name: "workstation", ready: true }]);
    expect(images.computeOn).toBeUndefined();
    expect(await images.placeOf(SPEC)).toEqual({});
    images.computeOn = "workstation";
    expect(await images.placeOf(SPEC)).toEqual({ on: "workstation" });
    // Kept in this browser; chosen, it stays listed while it is away.
    expect(new ComputedImages(BASE).computeOn).toBeUndefined(); // no computers paired there
    c.state.available = false;
    expect(images.computers()).toEqual([{ name: "workstation", ready: false }]);
    images.computeOn = undefined;
    expect(memory.size).toBe(0);
    expect(new ComputedImages(BASE).computers()).toEqual([]);
  });

  it("keeps in this browser what only it can compute, and says why", async () => {
    const c = computers();
    const images = new ComputedImages(BASE);
    images.useHosts(c.hosts);
    images.computeOn = "workstation";
    const why = async (change: Partial<PipelineView>) => (await images.placeOf({ ...SPEC, ...change })).why;
    expect(await why({ source: `${BASE}local/0123456789ab/a.nii/` })).toMatch(/only this browser/);
    expect(await why({ source: `${BASE}virtual/page/masked/` })).toMatch(/only this browser/);
    expect(await why({ source: "local/0123456789ab/a.nii/" })).toMatch(/only this browser/);
    expect(await why({ source: "gs+google://private/a.zarr" })).toMatch(/sign-in/);
    expect(await why({ source: "precomputed://s3+aws://private/a" })).toMatch(/sign-in/);
    expect(await why({ source: "http://127.0.0.1:8765/stores/x/a.zarr" })).toBe("it is served by This computer");
    expect(await why({ source: "http://localhost:9999/a.zarr" })).toMatch(/on this computer/);
    expect(await why({ warp: { kind: "tps", fixed: [], moving: [] } })).toMatch(/warped/);
    // The tunnel's end is the workstation's own runner; public images it reads itself.
    for (const source of ["http://127.0.0.1:7000/stores/x/a.zarr", "gs://bucket/a.zarr", "precomputed://https://data.example/a"]) expect(await why({ source })).toBeUndefined();
  });

  it("computes here an image with an affine of its own, which the service leaves out", async () => {
    const images = new ComputedImages(BASE);
    images.useHosts(computers().hosts);
    images.computeOn = "workstation";
    const space = (unit?: string) => ["z", "y", "x"].map((name) => ({ name, type: "space", ...(unit ? { unit } : {}) }));
    const multiscale = {
      coordinateSystems: [{ name: "array", axes: space("millimeter") }, { name: "world", axes: space("millimeter") }],
      datasets: [{ path: "0", coordinateTransformations: [{ type: "scale", scale: [1, 1, 1], input: "0", output: "array" }] }],
      coordinateTransformations: [] as unknown[],
    };
    files.set("https://data.example/a.ome.zarr/zarr.json", { attributes: { ome: { version: "0.6", multiscales: [multiscale] } } });
    expect(await images.placeOf(SPEC)).toEqual({ on: "workstation" });
    multiscale.coordinateTransformations.push({ type: "translation", translation: [0, 0, 5], input: "array", output: "world" });
    files.set("https://data.example/b.ome.zarr/zarr.json", { attributes: { ome: { version: "0.6", multiscales: [multiscale] } } });
    expect((await images.placeOf({ ...SPEC, source: "https://data.example/b.ome.zarr/" })).why).toMatch(/affine/);
  });

  it("sends its own Python there, and other Python only where the service runs it", async () => {
    const c = computers();
    const images = new ComputedImages(BASE);
    images.useHosts(c.hosts);
    images.computeOn = "workstation";
    ownPython(MEDIAN);
    const python = (code: string): PipelineView => ({ ...SPEC, ops: [{ op: "python", code }] });
    expect(await images.placeOf(python(MEDIAN.replace("#halo 1", "#halo 4")))).toEqual({ on: "workstation" });
    // Even where the Filters plugin, which marks its own Python, is off (someone sent a link to a filtered view).
    expect(await images.placeOf(python(FRANGI.replace("#halo 9", "#halo 13")))).toEqual({ on: "workstation" });
    expect((await images.placeOf(python(`${FRANGI}# changed\n`))).why).toMatch(/does not run Python/);
    expect((await images.placeOf(python("def apply(b):\n    return b\n"))).why).toMatch(/does not run Python/);
    // One of the platform's own that the service there does not have: said, and computed here, not refused there.
    ownPython("# a newer filter\ndef apply(b):\n    return b\n");
    expect((await images.placeOf(python("# a newer filter\ndef apply(b):\n    return b\n"))).why).toBe("the filter service on workstation does not have this filter");
    const free = computers();
    free.state.allowCode = true;
    const others = new ComputedImages(BASE);
    others.useHosts(free.hosts);
    expect(await others.placeOf(python("def apply(b):\n    return b\n"))).toEqual({ on: "workstation" });
    // Python from a link is asked about first, wherever it would run.
    others.confirmPython = vi.fn(async () => false);
    const asked = await relay(others, python("def apply(b):\n    return b * 3\n"), "0/c/0/0/0");
    await vi.waitFor(() => expect(asked.said).toHaveLength(1), 3000);
    expect(others.confirmPython).toHaveBeenCalledExactlyOnceWith(["def apply(b):\n    return b * 3\n"], "workstation");
    expect(asked.said[0].status).toBe(403);
    expect(free.service.calls).toEqual([]);
    asked.close();
  });

  it("answers the viewer with the computer's pieces, drops what it lets go of, and asks again when the computer is back", async () => {
    const c = computers();
    const images = new ComputedImages(BASE);
    images.useHosts(c.hosts);
    images.computeOn = "workstation";
    images.onAllowed = vi.fn();
    const meta = await relay(images, SPEC, "zarr.json");
    const [a, b, d] = [await relay(images, SPEC, "0/c/0/0/0"), await relay(images, SPEC, "0/c/0/0/1"), await relay(images, SPEC, "0/c/0/0/2")];
    // Together or in several batches, as fast as they were asked for.
    await vi.waitFor(() => expect(c.service.chunks().flatMap((x) => x.body.keys).sort()).toEqual(["0/c/0/0/0", "0/c/0/0/1", "0/c/0/0/2", "zarr.json"]), 3000);
    const batchOf = (key: string) => c.service.chunks().find((x) => x.body.keys.includes(key))!;
    expect(images.status.status).toBe("Computing on workstation: 4 left");
    expect(batchOf("zarr.json").body.pipeline).toEqual(SPEC);
    batchOf("zarr.json").give("zarr.json", '{"zarr_format":3}', { type: "application/json" });
    batchOf("0/c/0/0/0").give("0/c/0/0/0", "piece");
    b.cancel();
    // Let go of: said to the service, or its connection hung up when nothing else was in it.
    const dropped = () => c.service.cancels().some((x) => x.body.keys.includes("0/c/0/0/1")) || batchOf("0/c/0/0/1").signal?.aborted === true;
    await vi.waitFor(() => expect([meta.said.length, a.said.length, dropped()]).toEqual([1, 2, true]), 3000);
    expect(meta.said).toEqual([{ status: 200, body: '{"zarr_format":3}', type: "application/json" }]);
    expect(a.said[0]).toEqual({ status: 200, type: "application/octet-stream", stream: true });
    expect(text(a.said[1].body as ArrayBuffer)).toBe("piece");
    expect(images.status).toMatchObject({ dropped: 1, failed: 0, failure: null });
    // The connection goes: said on the piece, not computed here instead.
    batchOf("0/c/0/0/2").end();
    c.state.available = false;
    c.tell();
    await vi.waitFor(() => expect(d.said).toHaveLength(2), 3000);
    expect(d.said[1].error).toMatch(/was cut/);
    expect(images.status.failure?.message).toMatch(/was cut/);
    expect(images.onAllowed).not.toHaveBeenCalled();
    c.state.available = true;
    c.tell();
    expect(images.onAllowed).toHaveBeenCalledOnce();
    expect(images.status.failure).toBeNull();
    for (const x of [meta, a, b, d]) x.close();
  });

  it("asks again before Python allowed in the tab runs on a computer, where it can do more", async () => {
    const c = computers();
    c.state.allowCode = true;
    const images = new ComputedImages(BASE);
    images.useHosts(c.hosts);
    images.computeOn = "workstation";
    const spec: PipelineView = { ...SPEC, ops: [{ op: "python", code: "def apply(b):\n    return b * 7\n" }] };
    await allow(spec);
    images.confirmPython = vi.fn(async () => true);
    for (const key of ["0/c/0/0/0", "0/c/0/0/1"]) {
      const before = c.service.chunks().length;
      const asked = await relay(images, spec, key);
      await vi.waitFor(() => expect(c.service.chunks().length).toBeGreaterThan(before), 3000);
      asked.close();
    }
    // Once, naming the computer; then remembered for it.
    expect(images.confirmPython).toHaveBeenCalledExactlyOnceWith(["def apply(b):\n    return b * 7\n"], "workstation");
    const later = new ComputedImages(BASE);
    later.useHosts(c.hosts);
    later.confirmPython = vi.fn(async () => false);
    const again = await relay(later, spec, "0/c/0/0/2");
    await vi.waitFor(() => expect(c.service.chunks().at(-1)!.body.keys).toContain("0/c/0/0/2"), 3000);
    expect(later.confirmPython).not.toHaveBeenCalled();
    again.close();
  });

  /** One piece asked for and answered: `how` gives the answer; resolves once the viewer has it. */
  async function once(c: ReturnType<typeof computers>, images: ComputedImages, key: string, how: (batch: ReturnType<typeof c.service.chunks>[number]) => void): Promise<void> {
    const before = c.service.chunks().length;
    const asked = await relay(images, SPEC, key);
    await vi.waitFor(() => expect(c.service.chunks().length).toBeGreaterThan(before), 3000);
    how(c.service.chunks().at(-1)!);
    await vi.waitFor(() => expect(asked.said.length).toBeGreaterThan(key.includes("/c/") ? 1 : 0), 3000);
    asked.close();
  }

  it("asks again for what failed though another answer came since, and for what was answered with an error only elsewhere", async () => {
    const c = computers();
    const images = new ComputedImages(BASE);
    images.useHosts(c.hosts);
    images.computeOn = "workstation";
    images.onAllowed = vi.fn();
    c.state.available = false;
    c.tell();
    await once(c, images, "zarr.json", (batch) => batch.end());
    // One answer gets through (a file that is not there): nothing to report, but the layer still has no description.
    await once(c, images, ".zattrs", (batch) => batch.give(".zattrs", "", { status: 404 }));
    expect(images.status.failure).toBeNull();
    expect(images.onAllowed).not.toHaveBeenCalled();
    c.state.available = true;
    c.tell();
    expect(images.onAllowed).toHaveBeenCalledOnce();

    // Answered with an error: the same again if asked again there, so only once another place is chosen.
    await once(c, images, "0/c/0/0/0", (batch) => batch.give("0/c/0/0/0", "", { status: 500, error: "out of memory" }));
    await once(c, images, "0/c/0/0/1", (batch) => batch.give("0/c/0/0/1"));
    for (const available of [false, true]) {
      c.state.available = available;
      c.tell();
    }
    expect(images.onAllowed).toHaveBeenCalledOnce();
    images.computeOn = undefined;
    expect(images.onAllowed).toHaveBeenCalledTimes(2);
  });

  it("asks again as soon as an answer shows the computer is back, once, without waiting to be told", async () => {
    const c = computers();
    const images = new ComputedImages(BASE);
    images.useHosts(c.hosts);
    images.computeOn = "workstation";
    images.onAllowed = vi.fn();
    await once(c, images, "0/c/0/0/0", (batch) => batch.end());
    for (const i of [1, 2]) await once(c, images, `0/c/0/0/${i}`, (batch) => batch.give(`0/c/0/0/${i}`));
    expect(images.onAllowed).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(images.onAllowed).toHaveBeenCalled(), 3000);
    await wait(1200);
    expect(images.onAllowed).toHaveBeenCalledOnce();
  });
});
