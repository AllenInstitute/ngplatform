/** The decoding worker says it is ready only once every operation is there (src/engine/workers/async_worker.ts). */
import { afterEach, describe, expect, it, vi } from "vitest";

const loaded: string[] = [];
const sent: unknown[] = [];

vi.mock("../plugins/workers.js", () => ({
  CHUNK_WORKER_MODULES: {},
  ASYNC_WORKER_MODULES: {
    // As zarr-vectors' decoders: the request handler they import reports ready there and then.
    vectors: async () => {
      if (loaded.length === 0) self.postMessage(null);
      loaded.push("vectors");
      return { afterNeuroglancer: () => void loaded.push("after") };
    },
  },
}));
vi.mock("neuroglancer/worker/async_computation", () => {
  loaded.push("neuroglancer");
  return {};
});

describe("the decoding worker", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reports ready after Neuroglancer's operations and the plugins' are registered, once", async () => {
    const post = (message: unknown) => void sent.push([message, [...loaded]]);
    const scope = { name: JSON.stringify({ plugins: ["vectors"] }), postMessage: post };
    vi.stubGlobal("self", scope);
    await import("../src/engine/workers/async_worker.js");
    expect(sent).toEqual([[null, ["vectors", "neuroglancer", "vectors", "after"]]]);
    // Answers go straight out from then on.
    expect(scope.postMessage).toBe(post);
  });
});
