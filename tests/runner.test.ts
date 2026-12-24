/** The runner client: addresses, pairing, requests with the token, and the job list it keeps. */
import { describe, expect, it, vi } from "vitest";
import { normaliseAddress, pairingFromHash, proofOf, runKey, RunnerClient, RunnerError, RunnerService } from "../src/platform/runner.js";
import { labelTable, openable, servedBy } from "../src/ui/runner.js";
import type { RunnerJob } from "../src/sdk/types.js";

function memory() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

function job(id: string, state: RunnerJob["state"], progress: number | null = null): RunnerJob {
  return { id, kind: "filter", title: `Job ${id}`, args: {}, pid: 100 + Number(id), state, created: 1, started: 1, finished: state === "running" ? null : 2, progress, message: "", outputs: [] };
}

const INFO = { name: "ngplatform-runner", version: "0.1.0", pid: 7, address: "http://127.0.0.1:8765", roots: ["/data"], python: "python", tools: "0.2.0", maxRunning: 2, kinds: [] };

/** A fake runner: answers by method and path, records what was asked. */
function fakeRunner(token = "secret-token-123456") {
  const calls: { method: string; url: string; auth: string | null; body: unknown }[] = [];
  let jobs: RunnerJob[] = [];
  let down = false;
  let run = "run1";
  const asked: { url: string; auth: string | null }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    const nonce = /\/proof\?nonce=(\w+)$/.exec(url)?.[1];
    if (nonce !== undefined) {
      asked.push({ url, auth: headers.get("Authorization") });
      if (down) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify({ name: "ngplatform-runner", at: "8765", run, proof: await proofOf(token, "8765", nonce) }));
    }
    calls.push({ method: init?.method ?? "GET", url, auth: headers.get("Authorization"), body });
    if (down) throw new TypeError("Failed to fetch");
    const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
    if (headers.get("Authorization") !== `Bearer ${await runKey(token, run)}`) return reply(401, { error: "the pairing token is missing or wrong" });
    const path = url.replace(/^http:\/\/[^/]+/, "");
    if (path === "/status") return reply(200, INFO);
    if (path === "/jobs" && init?.method === "GET") return reply(200, { jobs });
    if (path === "/jobs" && init?.method === "POST") {
      if (body.kind !== "filter") return reply(400, { error: `unknown job kind '${body.kind}'` });
      const started = job(String(jobs.length + 1), "running");
      jobs = [started, ...jobs];
      return reply(201, started);
    }
    if (path.startsWith("/resolve")) return reply(200, { path: path.includes("stores%2Fabc") ? "/data/a.trk" : null });
    return reply(404, { error: `no ${path}` });
  }) as typeof fetch;
  return {
    fetchImpl,
    calls,
    /** The questions that ask for a proof. */
    asked,
    setJobs: (j: RunnerJob[]) => (jobs = j),
    setDown: (d: boolean) => (down = d),
    /** The runner ended and started again. */
    restart: () => (run += "1"),
    token,
  };
}

describe("runner addresses", () => {
  it("takes this computer's addresses only", () => {
    expect(normaliseAddress("127.0.0.1:8765")).toBe("http://127.0.0.1:8765");
    expect(normaliseAddress(" http://localhost:9000/ ")).toBe("http://localhost:9000");
    expect(normaliseAddress("http://[::1]:8765")).toBe("http://[::1]:8765");
    expect(() => normaliseAddress("http://example.com:8765")).toThrow(/this computer/);
    expect(() => normaliseAddress("https://127.0.0.1:8765")).toThrow(/http:\/\//);
    expect(() => normaliseAddress("")).toThrow(RunnerError);
  });

  it("reads the pairing a link carries", () => {
    expect(pairingFromHash("#runner=http%3A%2F%2F127.0.0.1%3A8765&token=abcdefghijklmnopqrstu")).toEqual({ address: "http://127.0.0.1:8765", token: "abcdefghijklmnopqrstu" });
    expect(pairingFromHash("#!{}")).toBeUndefined();
    expect(pairingFromHash("#runner=http%3A%2F%2Fevil.example&token=abcdefghijklmnopqrstu")).toBeUndefined();
    expect(pairingFromHash("#runner=http%3A%2F%2F127.0.0.1%3A8765&token=short")).toBeUndefined();
    // The local app's link: the runner that served the page, and files to open.
    const link = "#runner=http%3A//127.0.0.1%3A8766&token=abcdefghijklmnopqrstu&open=/data/t1.nii.gz&open=/data/My%20Scans/brain.ome.zarr";
    expect(pairingFromHash(link)).toEqual({ address: "http://127.0.0.1:8766", token: "abcdefghijklmnopqrstu" });
    expect(new URLSearchParams(link.slice(1)).getAll("open")).toEqual(["/data/t1.nii.gz", "/data/My Scans/brain.ome.zarr"]);
  });
});

describe("the local app's runner", () => {
  it("is the one that served the page: same scheme, host and port", () => {
    expect(servedBy("http://127.0.0.1:8766", "http://127.0.0.1:8766")).toBe(true);
    expect(servedBy("http://127.0.0.1:8766", "http://127.0.0.1:8765")).toBe(false);
    expect(servedBy("http://localhost:8766", "http://127.0.0.1:8766")).toBe(false);
    expect(servedBy("http://127.0.0.1:8766", "https://alleninstitute.github.io")).toBe(false);
    expect(servedBy("not an address", "http://127.0.0.1:8766")).toBe(false);
  });
});

describe("RunnerClient", () => {
  it("sends the key of the runner's run, never the token, and reports the runner's errors", async () => {
    const fake = fakeRunner();
    const client = new RunnerClient("http://127.0.0.1:8765", fake.token, fake.fetchImpl);
    expect((await client.status()).name).toBe("ngplatform-runner");
    expect(fake.calls[0].auth).toBe(`Bearer ${await runKey(fake.token, "run1")}`);
    const started = await client.start("filter", { input: "/data/a.trk" });
    expect(started.state).toBe("running");
    expect(fake.calls[1]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8765/jobs", body: { kind: "filter", args: { input: "/data/a.trk" } } });
    await expect(client.start("shell", {})).rejects.toThrow(/unknown job kind/);
    const wrong = new RunnerClient("http://127.0.0.1:8765", "wrong", fake.fetchImpl);
    await expect(wrong.status()).rejects.toMatchObject({ status: 401, message: expect.stringMatching(/pair again/) });
    fake.setDown(true);
    await expect(client.status()).rejects.toMatchObject({ status: 0, message: expect.stringMatching(/does not answer/) });
  });
});

describe("the runner's proof", () => {
  // The same case is in runner/tests/test_own_account.py: both ends work the proof out alike.
  it("is worked out as the runner does", async () => {
    expect(await proofOf("t".repeat(43), "8765", "n".repeat(20))).toBe("5c2aef65ff2b01e20f2e6a7a4bffed1e534cb5ff62527d6346c2921535534654");
    expect(await runKey("t".repeat(43), "r".repeat(32))).toBe("d3b480d101b271ac98d7459151a7ca0fefdcad7eddafb0f39d3ae838ac5891a2");
  });

  it("is asked for before anything is sent, once for requests made together, and again after a failure", async () => {
    const fake = fakeRunner();
    const client = new RunnerClient("http://127.0.0.1:8765", fake.token, fake.fetchImpl);
    await Promise.all([client.status(), client.jobs()]);
    expect(fake.asked).toEqual([{ url: expect.stringMatching(/\/proof\?nonce=\w{48}$/), auth: null }]);
    await client.jobs();
    expect(fake.asked).toHaveLength(1);
    fake.setDown(true);
    await expect(client.jobs()).rejects.toThrow(/does not answer/);
    fake.setDown(false);
    await client.jobs();
    expect(fake.asked).toHaveLength(2);
    expect(fake.asked[1].url).not.toBe(fake.asked[0].url);
  });

  it("is asked for again when the runner has started again, and the request made once more", async () => {
    const fake = fakeRunner();
    const client = new RunnerClient("http://127.0.0.1:8765", fake.token, fake.fetchImpl);
    await client.status();
    fake.restart();
    expect((await client.status()).name).toBe("ngplatform-runner");
    expect(fake.asked).toHaveLength(2);
    expect(fake.calls.map((c) => c.auth)).toEqual([`Bearer ${await runKey(fake.token, "run1")}`, `Bearer ${await runKey(fake.token, "run1")}`, `Bearer ${await runKey(fake.token, "run11")}`]);
  });

  it("is asked for again after a while, so a program that took the port is found out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const fake = fakeRunner();
      const client = new RunnerClient("http://127.0.0.1:8765", fake.token, fake.fetchImpl);
      for (let i = 0; i < 4; i++) {
        await client.jobs();
        vi.setSystemTime(Date.now() + 6000);
      }
      expect(fake.asked).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting for it when the request is given up", async () => {
    const client = new RunnerClient("http://127.0.0.1:8765", "secret-token-123456", (() => new Promise(() => undefined)) as unknown as typeof fetch);
    const stop = new AbortController();
    const asked = client.status(stop.signal);
    stop.abort();
    await expect(asked).rejects.toMatchObject({ name: "AbortError" });
  });

  it("keeps the token from a program that cannot prove itself", async () => {
    const told: (string | null)[] = [];
    const program = (answer: () => Response) => (async (_: RequestInfo | URL, init?: RequestInit) => {
      told.push(new Headers(init?.headers).get("Authorization"));
      return answer();
    }) as typeof fetch;
    const json = (value: unknown, status = 200) => () => new Response(JSON.stringify(value), { status });
    const status = (answer: () => Response) => new RunnerClient("http://127.0.0.1:8765", "secret-token-123456", program(answer)).status();
    await expect(status(json({ name: "ngplatform-runner", at: "8765", run: "r", proof: "0".repeat(64) }))).rejects.toMatchObject({ status: 401, message: expect.stringMatching(/was not sent/) });
    await expect(status(json(INFO))).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/not an ngplatform runner, or is one older/) });
    await expect(status(json({ error: "the pairing token is missing or wrong" }, 401))).rejects.toMatchObject({ status: 403 });
    await expect(status(() => new Response("<html>", { status: 200 }))).rejects.toMatchObject({ status: 403 });
    await expect(status(json({ error: "this runner answers only programs of the account it runs under" }, 403))).rejects.toThrow(/only programs of the account/);
    expect(told).toEqual([null, null, null, null, null]);
  });
});

describe("RunnerService", () => {
  it("pairs, keeps the pairing in this browser, and unpairs", async () => {
    const fake = fakeRunner();
    const storage = memory();
    const service = new RunnerService(storage, fake.fetchImpl, 10);
    expect(service.connection()).toBe("unpaired");
    await expect(service.pair("127.0.0.1:8765", "wrong-token-0000000")).rejects.toThrow(/pairing token/);
    expect(storage.map.size).toBe(0);
    await service.pair("127.0.0.1:8765", fake.token);
    expect(service.connection()).toBe("connected");
    expect(service.info()?.roots).toEqual(["/data"]);
    expect(JSON.parse(storage.map.get("ngplatform.runner")!)).toEqual({ address: "http://127.0.0.1:8765", token: fake.token });
    // A new page finds the pairing again.
    const again = new RunnerService(storage, fake.fetchImpl, 10);
    expect(again.connection()).toBe("connecting");
    await again.refresh();
    expect(again.connection()).toBe("connected");
    again.unpair();
    expect(storage.map.size).toBe(0);
    expect(again.connection()).toBe("unpaired");
  });

  it("says when the runner is down or refuses the token", async () => {
    const fake = fakeRunner();
    const storage = memory();
    storage.setItem("ngplatform.runner", JSON.stringify({ address: "http://127.0.0.1:8765", token: "stale-token-000000000" }));
    const service = new RunnerService(storage, fake.fetchImpl, 10);
    await service.refresh();
    expect(service.connection()).toBe("refused");
    storage.setItem("ngplatform.runner", JSON.stringify({ address: "http://127.0.0.1:8765", token: fake.token }));
    const down = new RunnerService(storage, fake.fetchImpl, 10);
    fake.setDown(true);
    await down.refresh();
    expect(down.connection()).toBe("unreachable");
    expect(down.error()).toMatch(/does not answer/);
    expect(down.available()).toBe(false);
  });

  it("tells its listeners of changes, not of every poll", async () => {
    const fake = fakeRunner();
    const service = new RunnerService(memory(), fake.fetchImpl, 5);
    await service.pair("http://127.0.0.1:8765", fake.token);
    let heard = 0;
    service.onChange(() => heard++);
    const unwatch = service.watch();
    await new Promise((r) => setTimeout(r, 60));
    unwatch();
    expect(heard).toBeLessThanOrEqual(1);
  });

  it("follows a job to its end", async () => {
    const fake = fakeRunner();
    const service = new RunnerService(memory(), fake.fetchImpl, 5);
    await service.pair("http://127.0.0.1:8765", fake.token);
    const started = await service.start("filter", { input: "/data/a.trk" });
    expect(service.jobs()[0].id).toBe(started.id);
    const seen: (number | null)[] = [];
    const finished = service.wait(started.id, (j) => seen.push(j.progress));
    fake.setJobs([job(started.id, "running", 0.5)]);
    await new Promise((r) => setTimeout(r, 30));
    fake.setJobs([{ ...job(started.id, "done", 1), outputs: [{ path: "/data/out.trk", type: "trk" }] }]);
    const done = await finished;
    expect(done.state).toBe("done");
    expect(done.outputs[0].path).toBe("/data/out.trk");
    expect(seen).toContain(0.5);
  });

  it("finds the file behind a source the runner serves", async () => {
    const fake = fakeRunner();
    const service = new RunnerService(memory(), fake.fetchImpl, 10);
    expect(await service.pathOf("http://127.0.0.1:8765/stores/abc/a.trk/|zarr-vectors:")).toBeUndefined();
    await service.pair("http://127.0.0.1:8765", fake.token);
    expect(await service.pathOf("http://127.0.0.1:8765/stores/abc/a.trk/|zarr-vectors:")).toBe("/data/a.trk");
    expect(await service.pathOf("gs://bucket/a.zarr/|zarr-vectors:")).toBeUndefined();
    expect(await service.pathOf("http://127.0.0.1:9999/stores/abc/a.trk/|zarr-vectors:")).toBeUndefined();
  });
});

describe("a tool's result", () => {
  it("is opened with the lookup table its card names", () => {
    expect(labelTable("freesurfer")).toBe("lut://FreeSurferColorLUT");
    expect(labelTable("Yeo2011_7Networks")).toBe("lut://Yeo2011_7Networks");
    for (const no of [undefined, "", "https://example.org/a.txt", "inline/x/y", "../x"]) expect(labelTable(no)).toBeUndefined();
  });

  it("can be opened when it is an image store", () => {
    expect(openable({ path: "/d/a.ome.zarr", type: "ome-zarr", show: "labels" })).toBe(true);
    expect(openable({ path: "/d/a.txt", type: "file" })).toBe(false);
  });

  it("comes from a runner that knows tools; an older one is said to be old", async () => {
    const f = fakeRunner();
    const client = new RunnerClient("http://127.0.0.1:8765", f.token, f.fetchImpl);
    const answer = await client.tools();
    expect(answer.tools).toEqual([]);
    expect(answer.why).toMatch(/older than the app/);
  });
});
