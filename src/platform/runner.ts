/**
 * The runner on this computer (runner/ in this repository: `python -m
 * ngplatform_runner`): its HTTP API, and the pairing kept for the visit.
 *
 * The runner listens on 127.0.0.1 only and answers requests that carry its
 * pairing token, or rather a key made from it (RunnerClient).  The address
 * and token are kept in this tab until it is closed
 * (src/sdk/visit_storage.ts), never in the link: the runner's own link
 * pairs again (docs/dev/security.md).  A runner older than this app
 * needs (MIN_RUNNER_VERSION) is reported in Settings › Compute and About.  While something watches (the Activity dock or Settings › Compute) or a job is running,
 * the job list is fetched every 1.5 s.
 */
import { RUNNER_TIMEOUT, seconds, timedOut, withDeadline } from "./deadline.js";
import type { HostGpu, HostServiceState, InstalledAtlases, InstalledTools, RunnerJob } from "../sdk/types.js";

/**
 * The oldest runner this app works with: 0.1.0 brought what it asks of
 * every runner (its computer and GPUs in /info, jobs that report progress,
 * --public-url for a tunnel).  Raise it when the app starts to need
 * something newer, with the runner's own version (runner/pyproject.toml
 * and ngplatform_runner/__init__.py).
 */
export const MIN_RUNNER_VERSION = "0.1.0";

/** Compares two versions (1.2.3, with any pre-release part after the numbers ignored): negative when a is older. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.trim().replace(/^v/i, "").split(/[-+]/)[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** What to tell the user of a runner too old for this app (undefined when it is new enough). */
export function runnerVersionWarning(version: string | undefined, minimum = MIN_RUNNER_VERSION): string | undefined {
  if (version !== undefined && version !== "" && compareVersions(version, minimum) >= 0) return undefined;
  return (
    `This runner (${version || "of an unknown version"}) is older than this app needs (${minimum} or later): some jobs may fail or not appear. ` +
    "Update it from the same copy of ngplatform as this app (git pull; if it was installed, pip install ./runner again), then stop it and start it again."
  );
}

export interface RunnerKind {
  kind: string;
  title: string;
  description: string;
}

export interface RunnerInfo {
  name: string;
  version: string;
  pid: number;
  address: string;
  roots: string[];
  python: string;
  /** zarr-vectors-tools' version where jobs run, or null when it is missing. */
  tools: string | null;
  maxRunning: number;
  kinds: RunnerKind[];
  /** The address it was started to be reached at through a tunnel (--public-url), if any. */
  publicUrl?: string | null;
  /** Its computer (runners before 0.1.0's tunnel support do not say). */
  hostname?: string;
  platform?: string;
  gpus?: HostGpu[];
  services?: Record<string, HostServiceState>;
  /** Started with --idle-stop: it stops after so many seconds without use, and in how many as things are. */
  idleStop?: { after: number; left: number } | null;
  /** Started with --stop-at: when it stops, in seconds since 1970 (a cluster job's end). */
  stopAt?: number | null;
}

export interface RunnerServe {
  id: string;
  path: string;
  name: string;
  /** "store" (a folder), "file" (a NIfTI, as it is) or "virtual" (a file read by a process, served as a store). */
  mode: "store" | "file" | "virtual";
  url: string;
  /** The layer source: `<url>|zarr-vectors:` or `nifti://<url>`. */
  source: string;
  ready: boolean;
  job?: string | null;
  error?: string;
}

export interface RunnerEntry {
  name: string;
  path: string;
  type: "file" | "dir" | "store";
  size?: number;
  modified?: number;
}

export interface RunnerListing {
  path: string;
  parent: string | null;
  entries: RunnerEntry[];
  truncated: boolean;
}

export interface Pairing {
  address: string;
  token: string;
  /** A link's `name=`: the pairing is for another computer of that name (through a tunnel), not This computer. */
  name?: string;
}

export type RunnerConnection = "unpaired" | "connecting" | "connected" | "unreachable" | "refused";

export class RunnerError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * A runner address as typed ("127.0.0.1:8765", "http://localhost:8765/")
 * as `http://host:port`.  Only this computer's addresses are taken: the
 * runner never listens elsewhere.
 */
export function normaliseAddress(text: string): string {
  let value = text.trim();
  if (value === "") throw new RunnerError("Enter the runner's address, such as http://127.0.0.1:8765", 0);
  if (!/^[a-z]+:\/\//i.test(value)) value = `http://${value}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RunnerError(`${text} is not an address`, 0);
  }
  if (url.protocol !== "http:") throw new RunnerError("The runner's address starts with http://", 0);
  if (!LOOPBACK.test(url.hostname)) throw new RunnerError("The runner runs on this computer: its address is http://127.0.0.1:<port> or http://localhost:<port>", 0);
  return `http://${url.host}`;
}

/**
 * The pairing a link's fragment carries (`#runner=<address>&token=<token>`,
 * as the runner prints it, with `&name=<name>` for another computer, as
 * `python -m ngplatform_runner tunnel` prints it), if any.
 */
export function pairingFromHash(hash: string): Pairing | undefined {
  if (!hash.startsWith("#runner=")) return undefined;
  const params = new URLSearchParams(hash.slice(1));
  const address = params.get("runner");
  const token = params.get("token");
  const name = params.get("name")?.trim().replace(/\s+/g, " ");
  if (address === null || token === null || token.length < 16) return undefined;
  try {
    return { address: normaliseAddress(address), token, ...(name ? { name: name.slice(0, 64) } : {}) };
  } catch {
    return undefined;
  }
}

/** How long what answers at the address is taken to be the runner that proved itself there (ms). */
const PROOF_HOLDS = 15_000;

/** What only a holder of `token` can work out from `text`: an HMAC-SHA256, in hexadecimal. */
async function digest(token: string, text: string): Promise<string> {
  const utf8 = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", utf8.encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8.encode(text))));
}

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** What the runner with `token`, listening at `at`, answers to `nonce` (proof_of in runner/ngplatform_runner/server.py). */
export const proofOf = (token: string, at: string, nonce: string): Promise<string> => digest(token, `ngplatform-runner\n${at}\n${nonce}`);

/** The key requests carry in place of the token, while the runner's run named `run` lasts (run_key, there). */
export const runKey = (token: string, run: string): Promise<string> => digest(token, `ngplatform-run\n${run}`);

/**
 * The runner's API, for one address and token.
 *
 * The token itself is never sent.  On a computer others use, another person's
 * program can take the port the moment a runner ends, and would be handed
 * what the page sends next.  So the runner first proves that it has the token
 * and names its run; requests then carry a key made from both, which is worth
 * nothing once that run has ended.
 */
export class RunnerClient {
  private known: { key: string; at: number } | undefined;
  private asking: Promise<string> | undefined;

  constructor(
    readonly address: string,
    readonly token: string,
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    /** The computer's name, for errors (a host's); none for This computer's runner. */
    readonly name?: string,
    /** How long a request may take (ms) before it is given up. */
    private readonly timeout = RUNNER_TIMEOUT,
  ) {}

  /** The runner as errors name it. */
  private who(): string {
    return this.name === undefined ? `The runner at ${this.address}` : `${this.name} (${this.address})`;
  }

  /** The key for this run of the runner, once what answers at the address has proved to be it. */
  private async key(signal: AbortSignal): Promise<string> {
    if (this.known !== undefined && Date.now() - this.known.at < PROOF_HOLDS) return this.known.key;
    // One question serves every request waiting; each stops waiting by its own signal.
    this.asking ??= this.askWho().finally(() => (this.asking = undefined));
    signal.throwIfAborted();
    let stop = (): void => undefined;
    const stopped = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
    });
    return Promise.race([this.asking, stopped]).finally(() => signal.removeEventListener("abort", stop));
  }

  private async askWho(): Promise<string> {
    this.known = undefined;
    const nonce = hex(crypto.getRandomValues(new Uint8Array(24)));
    const response = await this.fetchImpl(`${this.address}/proof?nonce=${nonce}`, { method: "GET", signal: withDeadline(this.timeout), cache: "no-store" });
    const value = (await response.json().catch(() => undefined)) as { proof?: unknown; at?: unknown; run?: unknown; error?: string } | undefined;
    const there = this.name === undefined ? this.address : `${this.name} (${this.address})`;
    if (response.status === 403 && value?.error !== undefined) throw new RunnerError(value.error, 403);
    if (!response.ok || typeof value?.proof !== "string" || typeof value.at !== "string" || typeof value.run !== "string") {
      throw new RunnerError(`What answers at ${there} is not an ngplatform runner, or is one older than this app needs: update and restart it. The pairing token was not sent.`, 403);
    }
    if (value.proof !== (await proofOf(this.token, value.at, nonce))) {
      throw new RunnerError(`What answers at ${there} does not have this pairing token, so it was not sent: pair again with the token your runner prints.`, 401);
    }
    this.known = { key: await runKey(this.token, value.run), at: Date.now() };
    return this.known.key;
  }

  /** A request to the runner, with its run's key: asked once more when the runner has been started again since. */
  async send(path: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
    for (let again = false; ; again = true) {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${await this.key(signal)}`);
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.address}${path}`, { cache: "no-store", ...init, headers, signal });
      } catch (e) {
        // Who answers there next must say who it is.
        if ((e as Error).name !== "AbortError") this.known = undefined;
        throw e;
      }
      if (response.status !== 401 || again) return response;
      this.known = undefined;
    }
  }

  async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    let response: Response;
    let text: string;
    try {
      const init = { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) };
      // A tunnel that is half open never answers: the request is given up after a while.
      response = await this.send(path, init, withDeadline(this.timeout, signal));
      text = await response.text();
    } catch (e) {
      if (e instanceof RunnerError) throw e;
      if (timedOut(e)) throw new RunnerError(`${this.who()} did not answer in ${seconds(this.timeout)}: is the runner running${this.name === undefined ? "" : " and the tunnel open"}?`, 0);
      if ((e as Error).name === "AbortError") throw e;
      throw new RunnerError(
        this.name === undefined
          ? `${this.who()} does not answer: is it running? (python -m ngplatform_runner --root <folder>)`
          : `${this.who()} does not answer: is the tunnel open and the runner running?`,
        0,
      );
    }
    let value: unknown;
    try {
      value = text === "" ? undefined : JSON.parse(text);
    } catch {
      value = undefined;
    }
    if (!response.ok) {
      const message = (value as { error?: string } | undefined)?.error ?? `${response.status} ${response.statusText}`;
      throw new RunnerError(response.status === 401 ? "The runner refused the pairing token: pair again with the token it prints" : message, response.status);
    }
    return value as T;
  }

  status(signal?: AbortSignal): Promise<RunnerInfo> {
    return this.request("GET", "/status", undefined, signal);
  }
  async jobs(signal?: AbortSignal): Promise<RunnerJob[]> {
    const jobs = (await this.request<{ jobs: RunnerJob[] } | undefined>("GET", "/jobs", undefined, signal))?.jobs;
    if (!Array.isArray(jobs)) throw new RunnerError(`${this.who()} did not answer as a runner does`, 0);
    return jobs;
  }
  job(id: string): Promise<RunnerJob> {
    return this.request("GET", `/jobs/${encodeURIComponent(id)}`);
  }
  start(kind: string, args: Record<string, unknown>): Promise<RunnerJob> {
    return this.request("POST", "/jobs", { kind, args });
  }
  cancel(id: string): Promise<RunnerJob> {
    return this.request("POST", `/jobs/${encodeURIComponent(id)}/cancel`);
  }
  async forget(id: string): Promise<void> {
    await this.request("DELETE", `/jobs/${encodeURIComponent(id)}`);
  }
  log(id: string, tail = 32768): Promise<{ text: string; size: number; truncated: boolean }> {
    return this.request("GET", `/jobs/${encodeURIComponent(id)}/log?tail=${tail}`);
  }
  /** The outside tools installed there; a runner from before tools has none, and says so. */
  async tools(fresh = false): Promise<InstalledTools> {
    try {
      return await this.request("GET", `/tools${fresh ? "?fresh=1" : ""}`);
    } catch (e) {
      if (e instanceof RunnerError && e.status === 404) return { tools: [], offered: [], why: "This runner is older than the app and has no tools: update it and start it again." };
      throw e;
    }
  }
  /** The atlases BrainGlobe keeps there; none from a runner older than the app. */
  async atlases(): Promise<InstalledAtlases> {
    try {
      return await this.request("GET", "/atlases");
    } catch (e) {
      if (e instanceof RunnerError && e.status === 404) return { atlases: [], old: [] };
      throw e;
    }
  }
  async atlasNames(id: string): Promise<string> {
    return (await this.request<{ names: string }>("GET", `/atlases/${encodeURIComponent(id)}/names`)).names;
  }
  files(path = ""): Promise<RunnerListing> {
    return this.request("GET", `/files?path=${encodeURIComponent(path)}`);
  }
  find(name: string): Promise<{ matches: { path: string; type: string; size: number }[]; complete: boolean }> {
    return this.request("GET", `/find?name=${encodeURIComponent(name)}`);
  }
  serve(path: string): Promise<RunnerServe> {
    return this.request("POST", "/serve", { path });
  }
  async serves(): Promise<RunnerServe[]> {
    return (await this.request<{ serves: RunnerServe[] }>("GET", "/serve")).serves;
  }
  async stopServing(id: string): Promise<void> {
    await this.request("DELETE", `/serve/${encodeURIComponent(id)}`);
  }
  async resolve(url: string): Promise<string | undefined> {
    return (await this.request<{ path: string | null }>("GET", `/resolve?url=${encodeURIComponent(url)}`)).path ?? undefined;
  }
}

const STORAGE_KEY = "ngplatform.runner";
const ACTIVE: RunnerJob["state"][] = ["queued", "running"];

export function isActive(job: RunnerJob): boolean {
  return ACTIVE.includes(job.state);
}

/** The pairing with this computer's runner, and its jobs as last fetched. */
export class RunnerService {
  private pairingValue: Pairing | undefined;
  private clientValue: RunnerClient | undefined;
  private state: RunnerConnection = "unpaired";
  private errorValue: string | undefined;
  private infoValue: RunnerInfo | undefined;
  private jobList: RunnerJob[] = [];
  private listeners = new Set<() => void>();
  private watchers = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  /** What the last fetch found, to tell listeners only of changes. */
  private lastSeen = "";

  constructor(
    private readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
    private readonly fetchImpl?: typeof fetch,
    /** ms between fetches while watched or while a job runs. */
    private readonly interval = 1500,
    /** The computer's name, for errors (a host's); none for This computer's runner. */
    private readonly name?: string,
  ) {
    try {
      const raw = storage.getItem(STORAGE_KEY);
      const saved = raw === null ? undefined : (JSON.parse(raw) as Pairing);
      if (saved !== undefined && typeof saved.address === "string" && typeof saved.token === "string") this.use({ address: normaliseAddress(saved.address), token: saved.token });
    } catch {
      // A pairing that cannot be read is no pairing.
    }
  }

  private use(pairing: Pairing | undefined): void {
    this.pairingValue = pairing;
    this.clientValue = pairing === undefined ? undefined : new RunnerClient(pairing.address, pairing.token, this.fetchImpl, this.name);
    this.state = pairing === undefined ? "unpaired" : "connecting";
    this.infoValue = undefined;
    this.errorValue = undefined;
    this.jobList = [];
    // A fetch for the client before answers nothing here; the next refresh starts one for this client.
    this.inFlight = undefined;
  }

  pairing(): Pairing | undefined {
    return this.pairingValue;
  }
  client(): RunnerClient | undefined {
    return this.clientValue;
  }
  connection(): RunnerConnection {
    return this.state;
  }
  error(): string | undefined {
    return this.errorValue;
  }
  info(): RunnerInfo | undefined {
    return this.infoValue;
  }
  jobs(): RunnerJob[] {
    return [...this.jobList];
  }
  available(): boolean {
    return this.state === "connected";
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** Pairs with the runner at `address`: checks the token first, then keeps both for the visit. */
  async pair(address: string, token: string): Promise<RunnerInfo> {
    const pairing = { address: normaliseAddress(address), token: token.trim() };
    if (pairing.token === "") throw new RunnerError("Enter the token the runner printed", 0);
    const client = new RunnerClient(pairing.address, pairing.token, this.fetchImpl, this.name);
    const info = await client.status();
    if (info.name !== "ngplatform-runner") throw new RunnerError(`${pairing.address} is not an ngplatform runner`, 0);
    this.storage.setItem(STORAGE_KEY, JSON.stringify(pairing));
    this.use(pairing);
    this.infoValue = info;
    this.state = "connected";
    this.notify();
    await this.refresh();
    return info;
  }

  unpair(): void {
    this.storage.removeItem(STORAGE_KEY);
    this.use(undefined);
    this.stopTimer();
    this.notify();
  }

  /** Fetches the runner's status (when not yet known) and its jobs. */
  refresh(): Promise<void> {
    this.inFlight ??= this.fetchNow().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async fetchNow(): Promise<void> {
    const client = this.clientValue;
    if (client === undefined) return;
    try {
      if (this.infoValue === undefined || this.state !== "connected") this.infoValue = await client.status();
      const jobs = await client.jobs();
      if (client !== this.clientValue) return;
      this.jobList = jobs;
      this.state = "connected";
      this.errorValue = undefined;
    } catch (e) {
      if (client !== this.clientValue) return;
      this.state = (e as RunnerError).status === 401 || (e as RunnerError).status === 403 ? "refused" : "unreachable";
      this.errorValue = (e as Error).message;
    }
    // Listeners (the Activity dock's job list redraws) hear of a change, or of a job still
    // running (its elapsed time), not of every poll: a redraw every 1.5 s
    // would drop focus and clicks in the list.
    const seen = JSON.stringify([this.state, this.errorValue, this.jobList]);
    if (seen !== this.lastSeen || this.jobList.some(isActive)) this.notify();
    this.lastSeen = seen;
    this.schedule();
  }

  private stopTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    this.stopTimer();
    if (this.clientValue === undefined) return;
    const busy = this.jobList.some(isActive) || this.waiting > 0;
    if (this.watchers === 0 && !busy) return;
    // An unreachable runner is asked again less often.
    const delay = this.state === "connected" ? this.interval : Math.max(this.interval, 5000);
    this.timer = setTimeout(() => void this.refresh(), delay);
  }

  /** Keeps the job list fresh while the returned function has not been called (the Activity dock's job list, while shown). */
  watch(): () => void {
    this.watchers++;
    void this.refresh();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.watchers--;
      if (this.watchers === 0 && !this.jobList.some(isActive)) this.stopTimer();
    };
  }

  private need(): RunnerClient {
    if (this.clientValue === undefined) throw new RunnerError("This browser is not paired with a runner: pair This computer in Settings → Compute", 0);
    return this.clientValue;
  }

  async start(kind: string, args: Record<string, unknown>): Promise<RunnerJob> {
    const job = await this.need().start(kind, args);
    this.jobList = [job, ...this.jobList.filter((j) => j.id !== job.id)];
    this.notify();
    void this.refresh();
    return job;
  }

  async cancel(id: string): Promise<void> {
    await this.need().cancel(id);
    await this.refresh();
  }

  /** The outside tools installed on its computer. */
  async tools(fresh = false): Promise<InstalledTools> {
    return this.need().tools(fresh);
  }

  atlases(): Promise<InstalledAtlases> {
    return this.need().atlases();
  }

  atlasNames(id: string): Promise<string> {
    return this.need().atlasNames(id);
  }

  /** The files and folders the runner serves to the viewer. */
  serves(): Promise<RunnerServe[]> {
    return this.need().serves();
  }

  /** Stops serving a file: its record goes too, so a restarted runner does not serve it again. */
  async stopServing(serveId: string): Promise<void> {
    await this.need().stopServing(serveId);
    await this.refresh();
  }

  async forget(id: string): Promise<void> {
    await this.need().forget(id);
    this.jobList = this.jobList.filter((j) => j.id !== id);
    this.notify();
  }

  /** Takes every finished job off the list (their outputs stay). */
  async clearFinished(): Promise<void> {
    for (const job of this.jobList.filter((j) => !isActive(j) && j.kind !== "serve")) await this.need().forget(job.id).catch(() => {});
    await this.refresh();
  }

  private waiting = 0;

  /** Resolves with the job once it has finished. */
  wait(id: string, onProgress?: (job: RunnerJob) => void, signal?: AbortSignal): Promise<RunnerJob> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        return;
      }
      this.waiting++;
      let done = false;
      let off = () => {};
      const onAbort = () => finish(() => reject(signal!.reason ?? new DOMException("Aborted", "AbortError")));
      // Once only: a job's end, an abort, an unpairing or the job gone, whichever comes first.
      const finish = (f: () => void) => {
        if (done) return;
        done = true;
        off();
        signal?.removeEventListener("abort", onAbort);
        this.waiting--;
        f();
      };
      let seen = false;
      const check = () => {
        if (this.connection() === "unpaired") return finish(() => reject(new RunnerError("The runner was unpaired", 0)));
        const job = this.jobList.find((j) => j.id === id);
        if (job === undefined) {
          // Gone from a list that had it (forgotten, or the runner's state cleared).
          if (seen) finish(() => reject(new RunnerError(`The job ${id} is no longer on the runner`, 404)));
          return;
        }
        seen = true;
        onProgress?.(job);
        if (!isActive(job)) finish(() => resolve(job));
      };
      off = this.onChange(check);
      signal?.addEventListener("abort", onAbort);
      check();
      void this.refresh();
    });
  }

  /** Serves a path under the runner's folders; resolves once it can be read (a large file is read first). */
  async serve(path: string, signal?: AbortSignal): Promise<RunnerServe> {
    const client = this.need();
    let served = await client.serve(path);
    if (served.job) void this.refresh();
    const deadline = Date.now() + 6 * 3600_000;
    while (!served.ready && served.error === undefined && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.interval));
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      served = (await client.serves()).find((s) => s.id === served.id) ?? { ...served, error: "The runner stopped serving it" };
    }
    if (!served.ready) throw new RunnerError(served.error ?? `${served.name} is not served`, 0);
    return served;
  }

  /** A file under the runner's folders, which it serves as it is (a NIfTI), read whole. */
  async read(path: string, signal?: AbortSignal): Promise<File> {
    const { url, name, mode } = await this.serve(path, signal);
    if (mode !== "file") throw new RunnerError(`${name} is not a file that can be read as it is`, 0);
    const got = await fetch(url, { signal });
    if (!got.ok) throw new RunnerError(`${name} could not be read (${got.status})`, got.status);
    return new File([await got.blob()], name);
  }

  /** The path on this computer a layer source reads, when this runner serves it. */
  async pathOf(source: string): Promise<string | undefined> {
    const client = this.clientValue;
    if (client === undefined) return undefined;
    const bare = source.replace(/^[a-z0-9+]+:\/\/(?=https?:)/, "").replace(/\|.*$/, "");
    if (!bare.startsWith(`${client.address}/stores/`)) return undefined;
    return client.resolve(bare);
  }
}
