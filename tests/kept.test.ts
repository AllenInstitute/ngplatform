/** Asking again for what failed, against Neuroglancer's own memory of what it read. */
import { StringMemoize } from "neuroglancer/unstable/util/memoize.js";
import { describe, expect, it, vi } from "vitest";
import { keptBy, type Kept, type OpenedSource, readAgain, readAt, reopenFailed } from "../src/engine/kept.js";

const VIEW = "http://127.0.0.1:4231/virtual/ngp/abc/";
const tick = () => new Promise((r) => setTimeout(r));

/** A layer's source as Neuroglancer's is: setting `spec` opens it, through the memory. */
class Source implements OpenedSource {
  loadState: { error?: unknown } | undefined;
  opened = 0;
  constructor(
    private memoize: StringMemoize,
    private read: (url: string) => Promise<string>,
    private spec_: { url: string },
  ) {
    this.spec = spec_;
  }
  get spec() {
    return this.spec_;
  }
  set spec(spec: { url: string }) {
    this.spec_ = spec;
    this.opened++;
    this.loadState = undefined;
    const url = `${readAt(spec.url)}/zarr.json`;
    this.memoize.getAsync({ type: "zarr:json", url }, {}, () => this.read(url)).then(
      () => (this.loadState = {}),
      (error: unknown) => (this.loadState = { error }),
    );
  }
}

describe("asking again for what failed", () => {
  it("opens the failed sources again, which Neuroglancer alone would not ask for", async () => {
    const memoize = new StringMemoize();
    let away = true;
    const read = vi.fn(async (url: string) => {
      if (away && url.includes("/virtual/ngp/")) throw new Error("workstation does not answer");
      return "{}";
    });
    const image = new Source(memoize, read, { url: "zarr3://http://localhost:7055/stores/a/" });
    const filtered = new Source(memoize, read, { url: `zarr3://${VIEW}` });
    await tick();
    expect(filtered.loadState?.error).toBeDefined();
    away = false;

    // The fault: opened again, it fails from memory, with no request.
    read.mockClear();
    filtered.spec = { ...filtered.spec };
    await tick();
    expect(read).not.toHaveBeenCalled();
    expect(filtered.loadState?.error).toBeDefined();

    const opened = image.opened;
    expect(reopenFailed([image, filtered], keptBy({ memoize }), "/virtual/ngp/")).toBe(1);
    await tick();
    expect(read).toHaveBeenCalledOnce();
    expect(filtered.loadState).toEqual({});
    expect(image.opened).toBe(opened);
    // Nothing failed any more: nothing is opened.
    expect(reopenFailed([image, filtered], keptBy({ memoize }))).toBe(0);
  });

  it("opens only those asked for, and reads an address two layers share once", async () => {
    const memoize = new StringMemoize();
    let away = true;
    const read = vi.fn(async () => {
      if (away) throw new Error("away");
      return "{}";
    });
    const other = new Source(memoize, read, { url: "zarr3://https://example.org/b.zarr/" });
    const two = [0, 1].map(() => new Source(memoize, read, { url: `${VIEW}|zarr3:` }));
    await tick();
    away = false;
    read.mockClear();
    expect(reopenFailed([other, ...two], keptBy({ memoize }), "/virtual/ngp/")).toBe(2);
    await tick();
    expect(read).toHaveBeenCalledOnce();
    expect(two.map((s) => s.loadState)).toEqual([{}, {}]);
    expect(other.loadState?.error).toBeDefined();
  });

  it("finds the address in both ways of writing a source", () => {
    expect(readAt("zarr3://http://h/a.zarr/")).toBe("http://h/a.zarr");
    expect(readAt("http://h/a.zarr/|zarr3:")).toBe("http://h/a.zarr");
    expect(readAt("gs://bucket/a.zarr|zarr2:")).toBe("gs://bucket/a.zarr");
  });

  it("reads the pieces again of the images named, and only those", () => {
    vi.useFakeTimers();
    const entry = (): Kept & { invalidateCache: ReturnType<typeof vi.fn> } => ({ invalidateCache: vi.fn(), addRef: vi.fn(), dispose: vi.fn() });
    const [mine, others] = [entry(), entry()];
    const kept = new Map<string, Kept>([[`{"url":"${VIEW}0/"}`, mine], ['{"url":"https://example.org/0/"}', others]]);
    readAgain(kept, "/virtual/ngp/");
    expect(mine.invalidateCache).toHaveBeenCalledOnce();
    expect(others.invalidateCache).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(mine.dispose).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});
