/**
 * Images computed in the page by chunkmirage's browser engine
 * (vendor/chunkmirage/web/src/engine.ts): a pipeline of chunkmirage ops over
 * any image the viewer reads (an OME-Zarr, N5 or precomputed volume at a
 * URL, or a file on this computer under <app>/local/), served as OME-Zarr
 * 0.5 under <app>/virtual/ngp/<view>/.  <view> is the pipeline itself
 * (deflated JSON in base64url), so a link carries all of it and any tab of
 * the app answers it.  The engine (its reader, and Pyodide workers once ops
 * need Python) loads the first time a pipeline is asked for.
 *
 * A chunk is computed when the viewer asks for it, at the level it shows;
 * chunks the viewer stops waiting for are dropped.  Ops run on each level's
 * own voxels, so a coarse level is a preview of the fine result.
 *
 * Ops of chunkmirage's `python` kind run the Python they carry: a link from
 * elsewhere runs them only once this browser has allowed that pipeline
 * (`allow`), or when the code is one of the platform's own (`OWN_PYTHON`).
 */
import { LOCAL_HOST } from "../platform/hosts.js";
import type { GoogleTokenTable } from "../core/sign_in_rules.js";
import type { Engine } from "chunkmirage-web/engine";
import { route } from "chunkmirage-web/routes";
import { ZYX_PREFIX } from "./images/zyx.js";
import type { Ask, PipelineView as EnginePipeline } from "chunkmirage-web/types";
import { Cancelled, ComputeHost, Unanswered } from "./compute_host.js";
import type { EnginePlacement } from "./engine_placement.js";
import { type Numbers, slabChunk, slabReach, type SlabSpec } from "./slab.js";
import { ChainWarp, FieldWarp, fitTps, mmPerUnit, type Tps, type Vec3, type Warp, warpChunk } from "./warp.js";
import { cutLevels, cutPiece, type Within } from "./within.js";

const ARRAYS = { uint8: Uint8Array, int8: Int8Array, uint16: Uint16Array, int16: Int16Array, uint32: Uint32Array, int32: Int32Array, float32: Float32Array } as const;

/** A buffer the engine read as numbers of its dtype. */
function typed(dtype: string, buffer: ArrayBuffer): ArrayLike<number> {
  const ctor = { ...ARRAYS, float64: Float64Array }[dtype];
  if (ctor !== undefined) return new ctor(buffer);
  // 64-bit integers: as numbers.
  return Array.from(dtype === "int64" ? new BigInt64Array(buffer) : new BigUint64Array(buffer), Number);
}

/**
 * A source warped through a displacement field (OME-NGFF 0.6's
 * `displacements`), between affine steps: the output voxel's place p (mm;
 * x, y, z) goes through `before`, then q → q + D(q) (D the field, looked up
 * at q, trilinear; its inverse with `invert`), then `after`, to its place
 * in the source (mm).
 */
export interface FieldWarpSpec {
  kind: "field";
  /** The field: an OME-Zarr multiscale group whose displacement axis comes before z, y, x (its finest level is read). */
  url: string;
  /** 4 × 4 affines (16 numbers, row-major, mm) applied in order before the field. */
  before?: number[][];
  /** And after it. */
  after?: number[][];
  /** The field's inverse (x with x + D(x) = q, by iteration): a field written from the source's side. */
  invert?: boolean;
  /** The axes the vector's components are, in order (["z", "y", "x"]); by default the field's spatial axes. */
  components?: string[];
  /** A coordinate field (`coordinates`): its values are the place in the source, not a displacement. */
  absolute?: boolean;
}

/**
 * A pipeline: chunkmirage's (a source, ops, output chunks), or a source
 * warped (`warp`), which the page computes itself (./warp.ts): by landmark
 * pairs (a thin-plate spline from the fixed points, mm, to the moving ones,
 * the source's mm), or through a displacement field; or the brightest,
 * darkest or mean value through a slab of it (`slab`, ./slab.ts).
 */
export type PipelineView = EnginePipeline & { warp?: { kind: "tps"; fixed: number[][]; moving: number[][] } | FieldWarpSpec | { kind: "fields"; parts: FieldWarpSpec[] }; slab?: SlabSpec; within?: Within };

/**
 * A displacement field's axes from its group's metadata (zarr.json's
 * attributes, or .zattrs): every axis's name, and the displacement axis
 * (typed `displacement`, else the one axis not t, z, y or x).
 */
export function fieldAxes(attrs: any): { names: string[]; displacement: string } {
  const ome = attrs?.attributes?.ome ?? attrs?.ome ?? attrs?.attributes ?? attrs;
  const ms = (ome?.multiscales ?? [])[0];
  if (ms === undefined) throw new Error("the displacement field is not an OME-Zarr multiscale group");
  let axes: any[] = ms.axes ?? [];
  if (Array.isArray(ms.coordinateSystems) && ms.coordinateSystems.length > 0) {
    const wanted = ms.datasets?.[0]?.coordinateTransformations?.find((t: any) => t?.output)?.output;
    const name = typeof wanted === "string" ? wanted : wanted?.name;
    axes = (ms.coordinateSystems.find((s: any) => name === undefined || s.name === name) ?? ms.coordinateSystems[0]).axes ?? [];
  }
  const names = axes.map((a) => String(typeof a === "string" ? a : a?.name));
  const typed = axes.find((a) => a?.type === "displacement");
  const others = names.filter((n) => !["t", "z", "y", "x"].includes(n));
  const displacement = typed !== undefined ? String(typed.name) : others.length === 1 ? others[0] : undefined;
  if (displacement === undefined) throw new Error(`the displacement field has no displacement axis (axes ${names.join(", ")})`);
  const at = names.indexOf(displacement);
  if (names.slice(at + 1).join("") !== "zyx") throw new Error(`the displacement field's axes are ${names.join(", ")}: its displacement axis must come just before z, y, x, as OME-NGFF 0.6 has it`);
  return { names, displacement };
}

/** Under the app's base: where pipelines are served. */
export const COMPUTED_PATH = "virtual/ngp/";
const ALLOWED_KEY = "ngplatform.computed.allowed";

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array {
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

async function through(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(stream)).arrayBuffer());
}

/** A pipeline as the path segment it is served under. */
export async function encodePipeline(spec: PipelineView): Promise<string> {
  return base64url(await through(new TextEncoder().encode(JSON.stringify(spec)), new CompressionStream("deflate-raw")));
}

export async function decodePipeline(code: string): Promise<PipelineView> {
  const spec = JSON.parse(new TextDecoder().decode(await through(fromBase64url(code), new DecompressionStream("deflate-raw")))) as PipelineView;
  if (typeof spec?.source !== "string" || !Array.isArray(spec.chunk)) throw new Error("not a pipeline");
  return spec;
}

/**
 * A layer's source as chunkmirage reads it: Neuroglancer's scheme prefix
 * (zarr3://, zarr://, n5://) and its pipeline (`|zarr3:`) taken off; a
 * precomputed:// URL is kept, chunkmirage reads that prefix itself.
 */
export function engineSource(source: string): string {
  const url = source.replace(/\|.*$/, "");
  if (url.startsWith("precomputed://")) return url;
  return url.replace(/^(zarr3?|zarr2|n5|ome-zarr):\/\//, "");
}

/**
 * Where the engine reads a pipeline's source in this tab: a `gs+google://`
 * one through the app's own path for it (the link keeps `gs+google://`, so
 * it works on any host).
 */
export function readableSource(source: string, base: string): string {
  const signedIn = (u: string) => u.replace(/^gs\+google:\/\//, `${base}${GOOGLE_PATH}`).replace(/^s3\+aws:\/\//, `${base}${AWS_PATH}`);
  if (source.startsWith("precomputed://")) return `precomputed://${signedIn(source.slice("precomputed://".length))}`;
  return signedIn(source);
}

/**
 * Under the app's base: Cloud Storage read with the Google sign-in
 * (<app>/gcs-google/<bucket>/<object>), which the service worker fetches
 * with the token of the bucket's account (its sign-in rule's, else the
 * default), from the tokens this page gives it, so the engine's reader reads a
 * `gs+google://` image as any other URL.
 */
export const GOOGLE_PATH = "gcs-google/";
/** Under the app's base: S3 read with the AWS sign-in (<app>/s3-aws/<bucket>/<key>), signed by a tab for the service worker. */
export const AWS_PATH = "s3-aws/";

/** The pipeline a computed layer's source URL carries, if it is one. */
export function pipelineCode(source: string): string | undefined {
  const at = source.indexOf(`/${COMPUTED_PATH}`);
  if (at === -1) return undefined;
  return source.slice(at + COMPUTED_PATH.length + 1).split("/")[0] || undefined;
}

/** Python of the platform's own, which any link may run: by its text, whatever its #halo. */
const OWN_PYTHON = new Set<string>();
const anyHalo = (code: string) => code.replace(/^#halo[ \d]*$/m, "#halo");

/**
 * Marks code as the platform's own (a filter written as a python op), its
 * #halo line any width: the plugin sets that from the filter's size.
 */
export function ownPython(code: string): string {
  OWN_PYTHON.add(anyHalo(code));
  return code;
}

function pythonOf(spec: PipelineView): string[] {
  return (spec.ops ?? []).filter((o) => o.op === "python").map((o) => String(o.code ?? ""));
}

async function digest(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(hash.subarray(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

function allowedSet(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(ALLOWED_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

/** As kept: allowed in this tab, by the code alone; on a computer, where it can do far more, with the computer's name. */
const allowedAs = async (code: string, on?: string) => (on === undefined ? "" : `${on}/`) + (await digest(code));

/** Whether `spec`'s Python may run in this browser, or on the computer `on`: the platform's own, or allowed there. */
export async function mayRun(spec: PipelineView, on?: string): Promise<boolean> {
  const code = pythonOf(spec).filter((c) => !OWN_PYTHON.has(anyHalo(c)));
  if (code.length === 0) return true;
  const allowed = allowedSet();
  for (const c of code) if (!allowed.has(await allowedAs(c, on))) return false;
  return true;
}

/** Lets `spec`'s Python run in this browser, or on the computer `on` (it was written or read here). */
export async function allow(spec: PipelineView, on?: string): Promise<void> {
  const allowed = allowedSet();
  for (const c of pythonOf(spec)) allowed.add(await allowedAs(c, on));
  try {
    localStorage.setItem(ALLOWED_KEY, JSON.stringify([...allowed]));
  } catch {
    // No storage (a private window): allowed for this visit only.
  }
}

/** The engine's own answer to a relayed request (routes.ts's handler), which pipelines are passed on to. */
type Replier = { reply(ask: Ask, port: MessagePort): Promise<void> };

export interface ComputedStatus {
  /** What the engine is doing, as it says (starting, loading Python). */
  status: string;
  computed: number;
  dropped: number;
  failed: number;
  failure: { view: string; message: string } | null;
}

/** The computers with runners this browser is paired with (platform/hosts.ts's HostList). */
export interface ComputeHosts {
  list(): { name: string; address: string; available: boolean; info?: { services: Record<string, { ready: boolean }> } }[];
  fetch(name: string, path: string, init?: RequestInit): Promise<Response>;
  onChange(listener: () => void): () => void;
}

/** The runner service that computes images (runner/ngplatform_filters), by the name it is started with. */
export const FILTER_SERVICE = "filters";
/** The computer images are computed on, kept in this browser; none: here. */
const COMPUTE_ON_KEY = "ngplatform.computed.on";
/** ms from an answer that shows a computer is back to asking again for what failed, and the least between two such times. */
const AGAIN = 1000;
const AGAIN_APART = 5000;
const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])$/;

export class ComputedImages {
  /**
   * Asks the person whether to run a pipeline's Python that came in a link
   * (the shell gives a dialog), `on` the computer it would run on (none: this
   * tab); without it, such a pipeline is refused.
   */
  confirmPython: ((code: string[], on?: string) => Promise<boolean>) | undefined;
  /** Called when what failed may work now (a pipeline allowed after it was refused, its computer back): the viewer asks for it again. */
  onAllowed: (() => void) | undefined;
  private asking = new Map<string, Promise<boolean>>();
  private engine?: Promise<Engine>;
  /** Pipelines served, by their code: the engine's view name. */
  private served = new Map<string, Promise<string>>();
  private listeners = new Set<() => void>();
  /** Views whose group metadata is the engine's placed as the source is (./engine_placement.ts), by the view's name. */
  private placed = new Map<string, EnginePlacement>();
  /** Views kept to a box (`within`): the whole computed image each is cut from, and the voxel each level starts at. */
  private cut = new Map<string, { whole: string; from: number[][]; chunk: number[] }>();
  /** What the engine leaves out of a source's placement, asked once a source. */
  private placings = new Map<string, Promise<EnginePlacement | undefined>>();
  private message = "";
  private started?: Engine;
  private hosts?: ComputeHosts;
  private askers = new Map<string, ComputeHost>();
  /** What a computer's filter service says of itself, asked once while it is up. */
  private abilities = new Map<string, Promise<{ allow_code?: boolean; own_python?: string[] } | undefined>>();
  /** What was asked of a computer. */
  private there = { waiting: 0, computed: 0, dropped: 0, failed: 0, failure: null as ComputedStatus["failure"] };
  /**
   * Whether anything failed there since it was last asked again, and whether for want of an answer.  Kept apart from
   * `there.failure`, what is shown: that goes with the next piece that comes, while the viewer keeps what failed as failed.
   */
  private failed = { any: false, unanswered: false };
  private againTimer: ReturnType<typeof setTimeout> | undefined;
  private askedAgain = 0;
  /** The computers offered, as last told, and whether the chosen one was up. */
  private offered = "";
  private up = false;

  /** `base`: the app's base URL. */
  constructor(readonly base = new URL(".", location.href).href) {}

  /**
   * Answers <app>/virtual/ngp/... from now on (the service worker asks
   * every open tab of the app; src/sw.ts), and tells the worker when this
   * tab is the one in use, which it asks first.
   */
  /**
   * Gives the service worker the Google tokens for <app>/gcs-google/: the
   * default account's, and one per sign-in rule naming an account.
   */
  setGoogleTokens(tokens: GoogleTokenTable): void {
    this.googleTokens = tokens;
    navigator.serviceWorker?.controller?.postMessage({ type: "google-tokens", tokens });
  }

  private googleTokens: GoogleTokenTable = { default: null, rules: [] };

  listen(): void {
    if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
    navigator.serviceWorker.addEventListener("controllerchange", () => this.setGoogleTokens(this.googleTokens));
    // The worker keeps the tokens in memory only: started again by the browser, it asks for them.
    navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => {
      if ((e.data as { type?: string } | null)?.type === "google-tokens-ask") e.ports[0]?.postMessage(this.googleTokens);
    });
    route(`/${COMPUTED_PATH}`, (ask, port) => void this.reply(ask, port));
    const active = () => {
      if (document.visibilityState === "visible") navigator.serviceWorker.controller?.postMessage({ type: "ngp-active" });
    };
    document.addEventListener("visibilitychange", active);
    window.addEventListener("focus", active);
    navigator.serviceWorker.addEventListener("controllerchange", active);
    active();
  }

  /** The source URL Neuroglancer reads `spec` at. */
  async url(spec: PipelineView): Promise<string> {
    return `zarr3://${this.base}${COMPUTED_PATH}${await encodePipeline(spec)}/`;
  }

  get status(): ComputedStatus {
    const e = this.started;
    const t = this.there;
    return {
      status: t.waiting > 0 ? `Computing on ${this.computeOn ?? "another computer"}: ${t.waiting} left` : this.message,
      computed: (e?.counts.computed ?? 0) + t.computed,
      dropped: (e?.counts.dropped ?? 0) + t.dropped,
      failed: (e?.counts.failed ?? 0) + t.failed,
      failure: t.failure ?? e?.failure ?? null,
    };
  }

  /** Lets images be computed on the computers paired with, those whose runner has the filter service. */
  useHosts(hosts: ComputeHosts): void {
    this.hosts = hosts;
    hosts.onChange(() => this.hostsChanged());
    // Chosen in another tab: the same choice here.
    globalThis.addEventListener?.("storage", (e: StorageEvent) => {
      if (e.key === COMPUTE_ON_KEY) this.chosen();
    });
    this.hostsChanged();
  }

  /** The computers images can be computed on: those with the filter service, and the one chosen though it is away. */
  computers(): { name: string; ready: boolean }[] {
    const on = this.computeOn;
    return (this.hosts?.list() ?? [])
      .filter((h) => h.info?.services[FILTER_SERVICE] !== undefined || h.name === on)
      .map((h) => ({ name: h.name, ready: h.available && h.info?.services[FILTER_SERVICE]?.ready === true }));
  }

  /** The computer images are computed on; undefined: this browser (none chosen, or it is no longer paired). */
  get computeOn(): string | undefined {
    let name: string | null = null;
    try {
      name = localStorage.getItem(COMPUTE_ON_KEY);
    } catch {
      // No storage: this browser.
    }
    return name !== null && this.hosts?.list().some((h) => h.name === name) ? name : undefined;
  }

  set computeOn(name: string | undefined) {
    if (name === this.computeOn) return;
    if (name === undefined) localStorage.removeItem(COMPUTE_ON_KEY);
    else localStorage.setItem(COMPUTE_ON_KEY, name);
    this.chosen();
  }

  /** Another place was chosen.  What is shown stays (both compute the same); what failed is asked for again. */
  private chosen(): void {
    const again = this.failed.any || this.status.failure !== null;
    this.failed.unanswered = false;
    this.there.failure = null;
    this.offered = "";
    this.hostsChanged();
    if (again) this.askAgain();
  }

  /** Has the viewer ask again for what failed. */
  private askAgain(): void {
    clearTimeout(this.againTimer);
    this.againTimer = undefined;
    this.askedAgain = Date.now();
    this.failed = { any: false, unanswered: false };
    this.there.failure = null;
    this.onAllowed?.();
  }

  /** The computer answers, though it had not: asked again shortly, once, and not often over a connection that comes and goes. */
  private askAgainSoon(): void {
    this.againTimer ??= setTimeout(() => this.askAgain(), Math.max(AGAIN, this.askedAgain + AGAIN_APART - Date.now()));
  }

  private hostsChanged(): void {
    const on = this.computeOn;
    const computers = this.computers();
    const up = computers.some((c) => c.name === on && c.ready);
    for (const c of computers) if (!c.ready) this.abilities.delete(c.name);
    // It answers again: what failed meanwhile is asked for again.
    const back = up && !this.up && this.failed.unanswered;
    this.up = up;
    if (back) this.askAgain();
    const offered = JSON.stringify([on, computers]);
    if (offered === this.offered) return;
    this.offered = offered;
    this.changed();
  }

  /** Where `spec` is computed: `on` the computer chosen, or in this browser, with `why` when one was chosen. */
  async placeOf(spec: PipelineView): Promise<{ on?: string; why?: string }> {
    const on = this.computeOn;
    if (on === undefined) return {};
    const why = this.onlyHere(spec, on) ?? (await this.refusesPython(spec, on)) ?? (await this.placedHere(spec));
    return why === undefined ? { on } : { why };
  }

  /** Why only this browser can compute `spec`, whatever computer is chosen; undefined when `on` can. */
  private onlyHere(spec: PipelineView, on: string): string | undefined {
    if (spec.warp !== undefined) return "warped images are computed in the browser";
    if (spec.within !== undefined) return "a filter kept to a box is computed in the browser";
    if (spec.slab !== undefined) return "slabs are computed in the browser";
    const source = engineSource(spec.source).replace(/^precomputed:\/\//, "");
    if (/^(gs\+google|s3\+aws):\/\//.test(source)) return "it is read with your sign-in, which stays in this browser";
    if (!/^(https?|gs|s3):\/\//.test(source) || [this.base + "local/", this.base + "virtual/"].some((at) => source.startsWith(at))) return "only this browser can read it";
    if (!/^https?:/.test(source)) return undefined;
    const at = new URL(source);
    if (!LOOPBACK.test(at.hostname)) return undefined;
    // localhost is this computer: the chosen one's runner when it has that port (a tunnel's end), and nothing it can reach otherwise.
    const hosts = this.hosts?.list() ?? [];
    const served = hosts.find((h) => new URL(h.address).port === at.port);
    if (served !== undefined) return served.name === on ? undefined : `it is served by ${served.name}`;
    return on === LOCAL_HOST ? undefined : "it is on this computer";
  }

  /**
   * Why `spec` is computed here for the sake of its source's place: this browser puts on what the engine leaves out
   * (or says why it cannot).
   */
  private async placedHere(spec: PipelineView): Promise<string | undefined> {
    const lacks = await this.placing(readableSource(engineSource(spec.source), this.base)).catch(() => true);
    return lacks ? "the image's own affine or scales are put on in this browser" : undefined;
  }

  /** What the engine leaves out of the placement of `source` (`own`: in the image's own coordinate system); no answer from its server is as nothing found, and asked again. */
  private placing(source: string, own = false): Promise<EnginePlacement | undefined> {
    const key = `${own ? "own " : ""}${source}`;
    let asked = this.placings.get(key);
    if (asked === undefined) {
      asked = import("./engine_placement.js").then((m) => m.enginePlacement(source, own));
      this.placings.set(key, asked);
      asked.catch(() => this.placings.delete(key));
    }
    // (A server that does not answer a page's requests: the engine says so where it matters.)
    return asked.catch((e) => {
      if (e?.cause === "unread") return undefined;
      throw e;
    });
  }

  /** Why `on` would not run `spec`'s Python; its service knows the platform's own by their text, and says so. */
  private async refusesPython(spec: PipelineView, on: string): Promise<string | undefined> {
    const code = pythonOf(spec);
    if (code.length === 0) return undefined;
    let asked = this.abilities.get(on);
    if (asked === undefined) {
      asked = this.hosts!.fetch(on, `${FILTER_SERVICE}/info`).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined);
      this.abilities.set(on, asked);
      void asked.then((said) => said === undefined && this.abilities.delete(on));
    }
    const said = await asked;
    if (said?.allow_code !== false) return undefined;
    // The plugin these come with may be off here, as for someone sent a link to a filtered view.
    const known = await Promise.all(code.map(async (c) => digest(anyHalo(c)).then((d) => said.own_python?.some((own) => own.startsWith(d)) === true)));
    if (known.every(Boolean)) return undefined;
    // One of the platform's own that a service installed before it does not have, or anyone's.
    return code.every((c, i) => known[i] || OWN_PYTHON.has(anyHalo(c))) ? `the filter service on ${on} does not have this filter` : `${on} does not run Python written in a layer`;
  }

  /** Answers for one piece (or the image's description) from the computer `on`. */
  private async replyFrom(on: string, code: string, spec: PipelineView, key: string, port: MessagePort): Promise<void> {
    let host = this.askers.get(on);
    if (host === undefined) this.askers.set(on, (host = new ComputeHost((path, init) => this.hosts!.fetch(on, `${FILTER_SERVICE}/${path}`, init))));
    const { source, ops, chunk, select } = spec;
    const { piece, cancel } = host.ask(code, { source, ...(ops ? { ops } : {}), chunk, ...(select ? { select } : {}) }, key);
    const t = this.there;
    t.waiting++;
    const counted = piece.then(
      (p) => {
        t.computed++;
        t.failure = null;
        if (this.failed.unanswered) this.askAgainSoon();
        return p;
      },
      (e: Error) => {
        if (e instanceof Cancelled) t.dropped++;
        else {
          t.failed++;
          t.failure = { view: code, message: e.message };
          this.failed.any = true;
          if (e instanceof Unanswered) this.failed.unanswered = true;
        }
        throw e;
      },
    );
    const done = () => {
      t.waiting--;
      this.changed();
    };
    counted.then(done, done);
    this.changed();
    if (!/^\d+\/c\//.test(key)) {
      const p = await counted;
      port.postMessage({ status: p.status, body: new TextDecoder().decode(p.body), type: p.type });
      return;
    }
    // The head now, the piece once computed; the viewer may stop wanting it in between.
    port.onmessage = (m: MessageEvent<{ cancel?: boolean }>) => {
      if (m.data?.cancel) cancel();
    };
    port.postMessage({ status: 200, type: "application/octet-stream", stream: true });
    await counted
      .then(
        (p) => (p.status === 200 ? port.postMessage({ body: p.body }, [p.body]) : port.postMessage({ error: "no such piece" })),
        (e: Error) => port.postMessage({ error: e.message }),
      )
      .finally(() => port.close());
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const l of this.listeners) l();
  }

  /** The engine, started the first time a pipeline is asked for. */
  private start(): Promise<Engine> {
    this.engine ??= (async () => {
      const { Engine } = await import("chunkmirage-web/engine");
      const engine = new Engine(() => {
        // Its last word was about loading Python: done, once a chunk is.
        if (engine.counts.computed + engine.counts.failed > 0) this.message = "";
        this.changed();
      });
      await engine.start({}, (s) => {
        this.message = s;
        this.changed();
      });
      this.started = engine;
      this.message = "";
      this.changed();
      return engine;
    })();
    this.engine.catch(() => (this.engine = undefined));
    return this.engine;
  }

  /** The engine's view for a pipeline's code, served the first time. */
  private view(code: string): Promise<string> {
    let served = this.served.get(code);
    if (served === undefined) {
      served = (async () => {
        const spec = await decodePipeline(code);
        await this.consent(code, spec);
        const name = `p${await digest(code)}`;
        const source = /^[a-z][a-z0-9+.-]*:\/\//i.test(spec.source) ? spec.source : new URL(spec.source, this.base).href;
        const { within, ...whole } = spec;
        const view = { [name]: { ...whole, source: readableSource(source, this.base) } };
        if (spec.warp !== undefined) {
          if (within !== undefined) throw new Error("a warped image cannot be kept to a box");
          await this.serveWarp(name, view[name]);
          return name;
        }
        // A file on this computer read as an image (NIfTI, MGH, NumPy, TIFF): its axes in the order z, y, x.
        const zyx = await zyxSource(view[name].source, this.base);
        if (zyx !== undefined) view[name].source = zyx.source;
        const placing = zyx !== undefined ? { group: zyx.group } : await this.placing(view[name].source);
        if (placing !== undefined) this.placed.set(name, placing);
        if (spec.slab !== undefined) {
          if (within !== undefined) throw new Error("a slab cannot be kept to a box");
          await this.serveSlab(name, view[name], spec.slab);
          return name;
        }
        try {
          await add(await this.start(), view);
        } catch (e) {
          // Python that loaded without its packages (a CDN hiccup): a fresh engine, once.
          if (!/No module named|ModuleNotFoundError|loadPackage|pyodide/i.test(String((e as Error)?.message ?? e))) throw e;
          this.restart();
          await add(await this.start(), view);
        }
        return within === undefined ? name : this.serveWithin(name, spec.chunk, within);
      })();
      this.served.set(code, served);
      served.catch(() => this.served.delete(code));
    }
    return served;
  }

  /**
   * The computed image `whole` kept to a box: a view of its own, with each
   * level cut to the box, whose pieces are cut from `whole`'s as they are
   * asked for (`replyCut`).
   */
  private async serveWithin(whole: string, chunk: number[], within: Within): Promise<string> {
    const engine = await this.start();
    const info = engine.infos[whole];
    const names = info.axes.map((a) => a.name);
    if (info.lead > 0 || (info.added?.length ?? 0) > 0 || (["x", "y", "z"] as const).some((k) => !names.includes(k))) throw new Error("this image cannot be kept to a box: it has more than x, y and z");
    const name = `${whole}b`;
    const { levels, from } = cutLevels(info.levels, names, within);
    engine.serve(name, { ...info, levels }, chunk, () => Promise.reject(new Error("cut from the whole image instead")));
    this.cut.set(name, { whole, from, chunk });
    const placed = this.placed.get(whole);
    if (placed !== undefined) this.placed.set(name, placed);
    return name;
  }

  /** A whole answer of the engine's for one path of a view. */
  private answered(engine: Engine, ask: Ask, view: string, path: string): Promise<{ status: number; body?: string | ArrayBuffer; type?: string } | null> {
    return new Promise((resolve, reject) => {
      const channel = new MessageChannel();
      let head: { status: number; type?: string } | undefined;
      channel.port1.onmessage = ({ data }: MessageEvent<any>) => {
        if (data?.stream === true) return void (head = data);
        channel.port1.close();
        if (data?.error !== undefined) reject(new Error(data.error));
        else resolve(head === undefined ? data : { ...head, body: data.body });
      };
      void (engine as unknown as Replier).reply({ ...ask, range: null, path: `/virtual/${engine.page}/${view}/${path}` }, channel.port2);
    });
  }

  /** Answers for one piece of an image kept to a box. */
  private async replyCut(engine: Engine, ask: Ask, view: string, level: number, index: number[], port: MessagePort): Promise<void> {
    const { whole, from, chunk } = this.cut.get(view)!;
    const { shape } = engine.infos[view].levels[level];
    const body = await cutPiece(index, chunk, shape, from[level], async (at) => {
      const got = await this.answered(engine, ask, whole, `${level}/c/${at.join("/")}`);
      return got?.status === 200 && got.body instanceof ArrayBuffer ? got.body : undefined;
    });
    if (body === undefined) port.postMessage({ status: 404, body: "", type: "text/plain" });
    else port.postMessage({ status: 200, body, type: "application/octet-stream" }, [body]);
  }

  /**
   * A warped source: the source opened as a view of its own (and a
   * displacement field's components as views too), and the warped view
   * computed here, chunk by chunk, on the source's grid and levels
   * (float32; the first channel).
   */
  private async serveWarp(name: string, spec: PipelineView): Promise<void> {
    const warp = spec.warp!;
    await this.placedWhole(spec.source);
    const engine = await this.start();
    const from = `${name}s`;
    await add(engine, { [from]: { source: spec.source, chunk: spec.chunk, ...(spec.select ? { select: spec.select } : {}) } });
    const info = engine.sources[from];
    const xyz = info.axes.map((a) => ["x", "y", "z"].indexOf(a.name));
    if (xyz.some((k) => k === -1)) throw new Error(`a warp needs an image with x, y and z axes, not ${info.axes.map((a) => a.name).join(", ")}`);
    const mm = info.axes.map((a) => mmPerUnit(a.unit));
    const by: Tps | Warp =
      warp.kind === "field"
        ? await this.fieldWarp(name, warp)
        : warp.kind === "fields"
          ? new ChainWarp(await Promise.all(warp.parts.map((part, i) => this.fieldWarp(`${name}p${i}`, part))))
          : fitTps(warp.fixed as Vec3[], warp.moving as Vec3[]);
    engine.serve(name, { ...info, channels: 1, out: "float32", halo: [0, 0, 0], lead: 0, kind: "image" }, spec.chunk, async (level, index) => {
      const l = info.levels[level];
      const grid = { shape: l.shape, voxel: l.voxel, origin: l.origin, xyz, mm };
      const out = await warpChunk(grid, spec.chunk, index, by, async (lo, hi) => typed(info.dtype, await engine.read(from, level, lo, hi)));
      return out.buffer as ArrayBuffer;
    });
  }

  /** The brightest, darkest or mean value through a slab of the source, on its grid and levels (its first channel); the mean as float32. */
  private async serveSlab(name: string, spec: PipelineView, slab: SlabSpec): Promise<void> {
    const engine = await this.start();
    const from = `${name}s`;
    await add(engine, { [from]: { source: spec.source, chunk: spec.chunk, ...(spec.select ? { select: spec.select } : {}) } });
    const info = engine.sources[from];
    const axis = info.axes.findIndex((a) => a.name === slab.axis);
    if (axis === -1) throw new Error(`the image has no ${slab.axis} axis for a slab to be through (its axes are ${info.axes.map((a) => a.name).join(", ")})`);
    const out = slab.how !== "mean" && info.dtype in ARRAYS ? (info.dtype as keyof typeof ARRAYS) : "float32";
    const finest = info.levels[0].shape[axis];
    engine.serve(name, { ...info, channels: 1, out, halo: [0, 0, 0], lead: 0, kind: "image" }, spec.chunk, async (level, index) => {
      const { shape } = info.levels[level];
      const chunk: Numbers & { buffer: ArrayBufferLike } = new ARRAYS[out](spec.chunk.reduce((n, s) => n * s, 1));
      await slabChunk(shape, spec.chunk, index, { axis, reach: slabReach(slab.voxels, finest / shape[axis]), how: slab.how }, async (lo, hi) => typed(info.dtype, await engine.read(from, level, lo, hi)), chunk);
      return chunk.buffer as ArrayBuffer;
    });
  }

  /** Refuses to warp with, or through, an image whose levels the engine places wrongly in the image's own coordinate system, where warps look places up. */
  private async placedWhole(source: string): Promise<void> {
    if ((await this.placing(source, true)) !== undefined) throw new Error(`${source} cannot be warped here: its scales would be read wrongly`);
  }

  /**
   * A displacement field as a warp: its metadata read for the displacement
   * axis, then each component opened as a view of the engine (that axis
   * pinned), read box by box at its finest level.
   */
  private async fieldWarp(name: string, warp: FieldWarpSpec): Promise<FieldWarp> {
    const engine = await this.start();
    const stripped = engineSource(warp.url).replace(/\/+$/, "");
    const url = readableSource(/^[a-z][a-z0-9+.-]*:\/\//i.test(stripped) ? stripped : new URL(stripped, this.base).href, this.base);
    const metadata = async (): Promise<unknown> => {
      for (const key of ["zarr.json", ".zattrs"]) {
        const response = await fetch(`${url}/${key}`).catch(() => undefined);
        if (response?.ok) return response.json();
      }
      throw new Error(`could not read the displacement field at ${warp.url}`);
    };
    const { displacement } = fieldAxes(await metadata());
    await this.placedWhole(url);
    const views = [0, 1, 2].map((k) => `${name}f${k}`);
    await add(engine, Object.fromEntries(views.map((v, k) => [v, { source: url, chunk: [64, 64, 64], select: { [displacement]: k } }])));
    const info = engine.sources[views[0]];
    const level = info.levels[0];
    const xyz = info.axes.map((a) => ["x", "y", "z"].indexOf(a.name));
    if (xyz.some((k) => k === -1)) throw new Error(`a displacement field needs x, y and z axes, not ${info.axes.map((a) => a.name).join(", ")}`);
    const components = (warp.components ?? info.axes.map((a) => a.name)).map((n) => ["x", "y", "z"].indexOf(n));
    if (components.length !== 3 || components.some((k) => k === -1)) throw new Error(`a displacement field's components must be x, y and z, not ${(warp.components ?? []).join(", ")}`);
    const grid = { shape: level.shape, voxel: level.voxel, origin: level.origin, xyz, mm: info.axes.map((a) => mmPerUnit(a.unit)) };
    return new FieldWarp(
      { before: warp.before ?? [], after: warp.after ?? [], invert: warp.invert === true, grid, components, mm: grid.mm[0], absolute: warp.absolute === true },
      (lo, hi) => Promise.all(views.map(async (v) => typed(info.dtype, await engine.read(v, 0, lo, hi)))),
    );
  }

  private async consent(code: string, spec: PipelineView, on?: string): Promise<void> {
    if (!(await mayRun(spec, on)) && !(await this.ask(code, spec, on))) throw new Refused("This layer runs Python from its link, which was not allowed here.");
  }

  /** Asks once per pipeline and place whether to run its Python there; allowed, it is remembered in this browser. */
  private ask(code: string, spec: PipelineView, on?: string): Promise<boolean> {
    const about = `${on ?? ""}/${code}`;
    let asked = this.asking.get(about);
    if (asked === undefined) {
      asked = (async () => {
        if (this.confirmPython === undefined) return false;
        const ok = await this.confirmPython(pythonOf(spec), on);
        if (ok) {
          await allow(spec, on);
          this.onAllowed?.();
        }
        return ok;
      })();
      this.asking.set(about, asked);
    }
    return asked;
  }

  /** Stops the engine; the next pipeline asked for starts another (pipelines served again on it). */
  private restart(): void {
    this.started?.stop();
    this.started = undefined;
    this.engine = undefined;
    this.served.clear();
    this.placed.clear();
    this.cut.clear();
  }

  private async reply(ask: Ask, port: MessagePort): Promise<void> {
    const at = ask.path.indexOf(`/${COMPUTED_PATH}`);
    const [code, ...rest] = ask.path.slice(at + COMPUTED_PATH.length + 1).split("/");
    try {
      if (this.computeOn !== undefined) {
        const spec = await decodePipeline(code);
        const { on } = await this.placeOf(spec);
        if (on !== undefined) {
          await this.consent(code, spec, on);
          return await this.replyFrom(on, code, spec, rest.join("/"), port);
        }
      }
      const view = await this.view(code);
      const engine = await this.start();
      const relayed = { ...ask, path: `/virtual/${engine.page}/${view}/${rest.join("/")}` };
      const piece = this.cut.has(view) ? /^(\d+)\/c\/(\d+)\/(\d+)\/(\d+)$/.exec(rest.join("/")) : null;
      if (piece !== null) return await this.replyCut(engine, ask, view, Number(piece[1]), piece.slice(2).map(Number), port);
      const placed = this.placed.get(view);
      if (placed !== undefined && rest.join("/") === "zarr.json") {
        // The group's metadata: placed as the source is (its affine to the world, its levels' scales).
        const answer = await this.answered(engine, ask, view, "zarr.json");
        if (answer?.status === 200 && answer.body !== undefined) {
          const text = typeof answer.body === "string" ? answer.body : new TextDecoder().decode(answer.body);
          port.postMessage({ status: 200, body: JSON.stringify((await import("./engine_placement.js")).placeOutput(JSON.parse(text), placed)), type: "application/json" });
        } else port.postMessage(answer);
        return;
      }
      await (engine as unknown as Replier).reply(relayed, port);
    } catch (e) {
      const refused = e instanceof Refused;
      port.postMessage({ status: refused ? 403 : 500, body: (e as Error).message ?? String(e), type: "text/plain" });
    }
  }
}

class Refused extends Error {}

/**
 * Serves `views` on `engine`. The engine chains its `ready` on the plan with no handler of
 * its own, so a failed plan, which the caller sees here, would also be an unhandled rejection.
 */
function add(engine: Engine, views: Parameters<Engine["add"]>[0]): Promise<void> {
  const added = engine.add(views);
  engine.ready.catch(() => {});
  return added;
}

/** Whether the engine still answers relayed requests the way this module passes them on. */
export function engineReplies(engine: object): boolean {
  return typeof (engine as Partial<Replier>).reply === "function";
}

/**
 * A source on this computer (under <app>/local/) that local data reads as
 * an image: its z, y, x view (./images/zyx.ts) and that view's group
 * metadata; undefined for anything else (a Zarr folder, a URL).
 */
async function zyxSource(source: string, base: string): Promise<{ source: string; group: unknown } | undefined> {
  if (!source.startsWith(`${base}local/`)) return undefined;
  const view = `${source.replace(/\/+$/, "")}/${ZYX_PREFIX.replace(/\/$/, "")}`;
  const response = await fetch(`${view}/zarr.json`).catch(() => undefined);
  if (!response?.ok) return undefined;
  const group = await response.json().catch(() => undefined);
  return group === undefined ? undefined : { source: view, group };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The engine's group metadata for a view (OME-Zarr 0.5: the source's axes,
 * each level's scale and translation in the source's array voxels) placed
 * as the source is: OME-Zarr 0.6, those levels in the source's array
 * system, and the source's affine from it to the world, reduced to the
 * output's axes (an axis pinned by `select` drops out, a channel axis the
 * ops add maps to itself).  A source with no affine to a world system (an
 * OME-Zarr 0.4 or 0.5 image) is placed by the engine's metadata as it is.
 */
export function placeLike(output: any, source: any): any {
  const out = output?.attributes?.ome?.multiscales?.[0];
  const ms = source?.attributes?.ome?.multiscales?.[0];
  const first = (ms?.datasets?.[0]?.coordinateTransformations ?? []).find((t: any) => t?.output);
  const system = typeof first?.output === "string" ? first.output : first?.output?.name;
  const arraySystem = (ms?.coordinateSystems ?? []).find((s: any) => s.name === system);
  const toWorld = (ms?.coordinateTransformations ?? []).find((t: any) => t?.input === system && t?.type === "affine" && Array.isArray(t.affine?.[0]));
  const world = (ms?.coordinateSystems ?? []).find((s: any) => s.name === toWorld?.output);
  if (out === undefined || arraySystem === undefined || toWorld === undefined || world === undefined) return output;
  const nameOf = (a: any) => String(typeof a === "string" ? a : a?.name);
  const inNames: string[] = arraySystem.axes.map(nameOf);
  const outAxes: any[] = out.axes ?? [];
  const outNames = outAxes.map(nameOf);
  const m: number[][] = toWorld.affine;
  const n = inNames.length;
  // World rows: space always; another axis (t) only where the output keeps it.
  const rows: { axis: any; row: number[] }[] = [];
  world.axes.forEach((axis: any, r: number) => {
    if (axis?.type !== "space" && !outNames.includes(nameOf(axis))) return;
    rows.push({ axis, row: [...outNames.map((o) => (inNames.includes(o) ? m[r][inNames.indexOf(o)] : 0)), m[r][n]] });
  });
  // An axis of the output the source does not have (a channel the ops add): itself.
  outNames.forEach((o, c) => {
    if (inNames.includes(o) || rows.some((r) => nameOf(r.axis) === o)) return;
    rows.unshift({ axis: outAxes[c], row: [...outNames.map((_, k) => (k === c ? 1 : 0)), 0] });
  });
  const worldName = String(world.name);
  const multiscale = {
    ...(out.name ? { name: out.name } : {}),
    coordinateSystems: [
      { name: worldName, axes: rows.map((r) => r.axis) },
      { name: "array", axes: outAxes.map((a, c) => (inNames.includes(outNames[c]) ? arraySystem.axes[inNames.indexOf(outNames[c])] : a)) },
    ],
    datasets: (out.datasets ?? []).map((d: any) => ({
      path: d.path,
      coordinateTransformations: [{ type: "sequence", input: String(d.path), output: "array", transformations: d.coordinateTransformations ?? [] }],
    })),
    coordinateTransformations: [{ type: "affine", affine: rows.map((r) => r.row), input: "array", output: worldName }],
  };
  return { ...output, attributes: { ...output.attributes, ome: { ...output.attributes.ome, version: "0.6", multiscales: [multiscale] } } };
}
