/**
 * The proofreading service's web API (`zvtools proofread serve`, in
 * zarr-vectors-tools), reached through a paired computer's runner or at an
 * address of its own.
 *
 * Object ids are text: a segment's can be larger than a number holds.  A
 * skeleton's node is a number; a supervoxel is a number, or text where it is
 * larger than a number holds.  Positions are nanometres.
 */
import type { HostsApi } from "@ngplatform/sdk";

/** The service's name on a runner (`--service proofread=…`). */
export const SERVICE = "proofread";
/** The answers this was written for. */
export const API_VERSION = 1;

export type Vec3 = [number, number, number];
export type Kind = "skeletons" | "segments";
/** A supervoxel: only compared and sent back, never counted with. */
export type Supervoxel = number | string;

export interface ProjectEntry {
  name: string;
  kind: Kind;
  /** Where viewers read it: `store`, and as it has them `image`, `graphene`, `catmaid`. */
  links: Record<string, string>;
}

export interface About {
  service: string;
  version: number;
  /** Whether anybody may look without a token. */
  public?: boolean;
  user: string;
  role: "view" | "edit";
  projects: ProjectEntry[];
}

export interface ProjectInfo extends ProjectEntry {
  last_op: number;
  bounds_nm: [Vec3, Vec3];
  chunk_nm: Vec3;
  read_only: boolean;
  /** Its edits are kept apart from its store. */
  layered?: boolean;
  user: string;
  role: "view" | "edit";
  image: string | null;
  /** Skeletons: which values its nodes carry. */
  attributes?: string[];
  /** Skeletons: how many synapses there are; missing in a service that keeps none. */
  synapses?: number;
}

export interface Edit {
  op: number;
  time: number;
  user: string;
  kind: string;
  detail: Record<string, unknown>;
  undone: boolean;
  objects: string[];
  old_roots?: string[];
  new_roots?: string[];
}

export interface Task {
  id: number;
  kind: string;
  title: string;
  instructions: string;
  point: Vec3 | null;
  node: Supervoxel | null;
  object: string | null;
  status: "open" | "assigned" | "done" | "skipped";
  assignee: string | null;
  note: string;
}

/** What an edit answers; which fields are there depends on the edit. */
export interface EditResult {
  op: number;
  node?: number;
  skeleton?: string;
  new_skeleton?: string;
  removed_skeleton?: string;
  skeleton_removed?: boolean;
  parent?: number | null;
  children?: number[];
  new_roots?: string[];
  old_roots?: string[];
  /** Undo and redo: the edit taken back or made again, and its kind. */
  undone?: number;
  redone?: number;
  kind?: string;
  synapse?: number;
  /** The edits that divided a supervoxel before the split. */
  divided?: number[];
}

/** One change to a skeleton; several go together as one edit, all or none. */
export type Step =
  /** `"last"`: the node the step before it made. */
  | { do: "create"; xyz: Vec3; parent?: number | "last"; radius?: number; confidence?: number }
  | { do: "insert"; xyz: Vec3; parent: number; children: number[]; radius?: number; confidence?: number }
  | { do: "move"; id: number; xyz: Vec3 }
  | { do: "delete" | "reroot" | "split"; id: number }
  | { do: "set"; id: number; radius?: number; confidence?: number }
  | { do: "join"; child: number; parent: number }
  | { do: "tag"; id: number; label: string; on: boolean }
  | { do: "synapse"; xyz: Vec3 }
  | { do: "delete_synapse"; id: number }
  | { do: "link" | "unlink"; synapse: number | "last"; node: number; relation: Relation };

/** What a node is to a synapse: before it, after it, on one side of a gap junction, or something else. */
export type Relation = "pre" | "post" | "gap" | "other";

/** One node's link to a synapse. */
export interface SynapseLink {
  synapse: number;
  node: number;
  relation: Relation;
  confidence: number;
  /** Where the synapse is. */
  xyz: Vec3;
}

export interface Synapse {
  id: number;
  xyz: Vec3;
  user: string;
  links: { node: number; relation: Relation; skeleton: string | null }[];
}

/** A skeleton as sent: columns with one value for each node; `positions` three. */
export interface SkeletonData {
  id: string;
  last_op: number;
  nodes: number[];
  parents: number[];
  positions: number[];
  radii: number[];
  confidence: number[];
  tags: Record<string, number[]>;
  /** By user, the nodes each has looked at. */
  reviewed: Record<string, number[]>;
  synapses?: SynapseLink[];
}

export interface Picked {
  node: Supervoxel;
  object: string;
  xyz: Vec3;
  away_nm: number;
  /** Where the click was; `xyz` is a place in the supervoxel's middle. */
  clicked?: Vec3;
}

export interface SplitPreview {
  /** Links the split would cut, and where they are. */
  links: number;
  places: Vec3[];
  parts: { supervoxels: number; side: "sources" | "sinks" | null; points: number[] }[];
}

export interface ObjectSummary {
  id: string;
  name: string | null;
  notes: Record<string, string>;
  /** Segments: whether it is what its supervoxels are in now, and else where they are. */
  current?: boolean;
  latest?: string[];
  supervoxels?: number;
  volume_nm3?: number;
  position?: Vec3;
}

/** What the service refused, in its own words; `status` 0 when nothing answered. */
export class ServiceError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ServiceError";
  }
}

type Fetch = (path: string, init?: RequestInit) => Promise<Response>;

/** Where a service is: a paired computer's name, or an address. */
export type Place = { host: string } | { url: string };

export const placeText = (p: Place) => ("host" in p ? p.host : p.url);

/** A typed address as kept: `http(s)://host[:port][/path]`, with no slash at the end; undefined when it is none. */
export function serviceUrl(text: string): string | undefined {
  const typed = text.trim();
  if (typed === "") return undefined;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(typed);
  try {
    const u = new URL(/^https?:\/\//i.test(typed) ? typed : `${local ? "http" : "https"}://${typed}`);
    // (An address copied from what the service printed may go on to one of its projects.)
    const path = u.pathname.replace(/\/(v1|catmaid|store|image|segmentation|info)(\/.*)?$/, "").replace(/\/+$/, "");
    return `${u.origin}${path}`;
  } catch {
    return undefined;
  }
}

/**
 * Tokens for services at an address, kept where Neuroglancer keeps its
 * middleauth tokens, so that layers read from an https service are signed
 * in with the same one.
 */
export class Tokens {
  constructor(private readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem">) {}

  private key = (url: string) => `auth_token_v2_${url}/login`;

  get(url: string): string | undefined {
    try {
      const kept = JSON.parse(this.storage.getItem(this.key(url)) ?? "null") as { accessToken?: unknown } | null;
      return typeof kept?.accessToken === "string" ? kept.accessToken : undefined;
    } catch {
      return undefined;
    }
  }

  set(url: string, token: string | undefined): void {
    if (token === undefined || token === "") this.storage.removeItem(this.key(url));
    else this.storage.setItem(this.key(url), JSON.stringify({ tokenType: "Bearer", accessToken: token, url: `${url}/login`, appUrls: [new URL(url).origin] }));
  }
}

/** What signing in needs from the browser; tests give fakes. */
export interface Windows {
  open(url: string): { readonly closed: boolean; close(): void } | null;
  onMessage(listener: (event: { origin: string; source: unknown; data: unknown }) => void): () => void;
}

const browserWindows: Windows = {
  open: (url) => window.open(url, "ngplatform-proofreading-sign-in", "popup,width=480,height=640"),
  onMessage: (listener) => {
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  },
};

/** Ends the sign-in that is waiting for its window, if there is one. */
let giveUp: (() => void) | undefined;

/**
 * Signs in at the service's own page, in a window, and resolves with the
 * token it gives this page.  Call it from a click, so the browser allows the
 * window.  The account's provider (Amazon Cognito, say) is the service's to
 * talk to: no sign-in of this app is ever sent to a service.
 *
 * There is one such window: signing in somewhere else takes it over, and the
 * first then rejects with an `AbortError`.
 */
export function signInWindow(url: string, windows: Windows = browserWindows): Promise<string> {
  const origin = new URL(url).origin;
  giveUp?.();
  const popup = windows.open(`${url}/login/api/v1/authorize`);
  if (popup === null) return Promise.reject(new Error("The sign-in window was blocked: allow pop-ups for this site and try again."));
  return new Promise((resolve, reject) => {
    let closed = 0;
    const end = () => {
      off();
      clearInterval(poll);
      if (giveUp === stop) giveUp = undefined;
    };
    const stop = () => {
      end();
      reject(new DOMException("Another sign-in took its place.", "AbortError"));
    };
    giveUp = stop;
    const off = windows.onMessage((event) => {
      const token = (event.data as { token?: unknown } | null)?.token;
      if (event.source !== popup || event.origin !== origin || typeof token !== "string" || token === "") return;
      end();
      popup.close();
      resolve(token);
    });
    const poll = setInterval(() => {
      // Seen twice: the window posts its token, then closes.
      if (!popup.closed || ++closed < 2) return;
      end();
      reject(new Error("The sign-in window was closed before signing in."));
    }, 400);
  });
}

export class ProofreadClient {
  private readonly send: Fetch;

  constructor(
    readonly place: Place,
    hosts: Pick<HostsApi, "get">,
    private readonly token?: string,
    fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  ) {
    this.send =
      "host" in place
        ? (path, init) => {
            const host = hosts.get(place.host);
            if (host === undefined) throw new ServiceError(`${place.host} is not paired: pair it in Settings → Compute`, 0);
            return host.fetch(`${SERVICE}/${path}`, init);
          }
        : (path, init) => fetchImpl(`${place.url}/${path}`, { cache: "no-store", ...init, headers: { ...(init?.headers as Record<string, string>), ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  }

  async call<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const text = await this.text(method, path, body, signal);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ServiceError("What answers there is not a proofreading service", 200);
    }
  }

  /** An answer as it comes. */
  async text(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, signal?: AbortSignal): Promise<string> {
    let response: Response;
    try {
      response = await this.send(path, { method, signal, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }) });
    } catch (e) {
      if (e instanceof ServiceError || (e as Error).name === "AbortError") throw e;
      throw new ServiceError("url" in this.place ? `Nothing answers at ${this.place.url}, or it does not let this page in (start it with --origin ${globalThis.location?.origin ?? "and this page's address"})` : (e as Error).message, 0);
    }
    const text = await response.text();
    if (response.ok) return text;
    let said: unknown;
    try {
      said = (JSON.parse(text) as { error?: unknown }).error;
    } catch {
      // Not the service's own words.
    }
    throw new ServiceError(String(said ?? `The service answered ${response.status}`), response.status);
  }

  async about(signal?: AbortSignal): Promise<About> {
    const about = await this.call<About>("GET", "v1", undefined, signal);
    if (about?.service !== "proofread" || !Array.isArray(about.projects)) throw new ServiceError("What answers there is not a proofreading service", 200);
    if (about.version > API_VERSION) throw new ServiceError("This proofreading service is newer than the app: reload the page, or update the app", 200);
    return about;
  }

  /** The account people can sign in to the service with ("AWS", say), where it takes one. */
  async signInName(): Promise<string | undefined> {
    if (!("url" in this.place)) return undefined;
    const name = await this.call<{ sign_in?: unknown }>("GET", "auth_info").then(
      (info) => info.sign_in,
      () => undefined,
    );
    return typeof name === "string" && name !== "" ? name.slice(0, 40) : undefined;
  }

  project(name: string): ProjectClient {
    return new ProjectClient(this, name);
  }

  /** Layers cannot read it: over plain http Neuroglancer has no way to send them a token. */
  layersShut(about: About): boolean {
    return this.token !== undefined && about.public === false && "url" in this.place && this.place.url.startsWith("http://");
  }

  /** A link the service gave, as a layer reads it: an https service that asks for a token through Neuroglancer's middleauth. */
  layerUrl(link: string): string {
    return this.token !== undefined && link.startsWith("https://") ? `middleauth+${link}` : link;
  }
}

/** One project's calls. */
export class ProjectClient {
  private readonly base: string;

  constructor(
    private readonly client: ProofreadClient,
    readonly name: string,
  ) {
    this.base = `v1/${encodeURIComponent(name)}`;
  }

  private get<T>(path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
    const q = Object.entries(query).filter(([, v]) => v !== undefined);
    return this.client.call("GET", `${this.base}/${path}${q.length ? `?${new URLSearchParams(q.map(([k, v]) => [k, String(v)]))}` : ""}`);
  }

  private post<T>(path: string, body: unknown = {}): Promise<T> {
    return this.client.call("POST", `${this.base}/${path}`, body);
  }

  info = () => this.get<ProjectInfo>("info");
  log = (query: { limit?: number; after?: number; object?: string } = {}) => this.get<Edit[]>("log", query);
  undo = (op?: number) => this.post<EditResult>("undo", op === undefined ? {} : { op });
  redo = () => this.post<EditResult>("redo");
  object = (id: string) => this.get<ObjectSummary>(`object/${id}`);
  note = (id: string, key: string, value: string) => this.post<object>(`object/${id}/note`, { key, value });

  tasks = (query: { status?: string; limit?: number } = {}) => this.get<Task[]>("tasks", query);
  nextTask = () => this.post<{ task: Task | null }>("tasks/next").then((r) => r.task);
  updateTask = (id: number, values: { status?: Task["status"]; note?: string }) => this.post<Task>(`tasks/${id}`, values);

  skeletons = () => this.get<{ ids: string[]; names: Record<string, string> }>("skeletons");
  skeleton = (id: string) => this.get<SkeletonData>(`skeleton/${id}`);
  nearest = ([x, y, z]: Vec3, reach?: number) => this.get<{ id: number; skeleton: string }>("nearest", { x, y, z, reach });
  edit = (kind: string, steps: Step[]) => this.post<EditResult>("edit", { kind, steps });
  synapse = (id: number) => this.get<Synapse>(`synapse/${id}`);
  /** A skeleton as an SWC file's text, in micrometres. */
  swc = (id: string) => this.client.text("GET", `${this.base}/skeleton/${id}.swc`);
  /** A file's trees as new skeletons, one edit. */
  addSwc = (text: string, name: string, unit_nm: number) => this.post<EditResult & { nodes: number; new_skeletons: string[] }>("swc", { text, name, unit_nm });
  review = (nodes: number[], on = true) => this.post<{ reviewed: number }>("review", { nodes, on });

  at = ([x, y, z]: Vec3, objects?: string[]) => this.get<Picked>("at", { x, y, z, object: objects?.join(",") });
  merge = (points: Picked[]) => this.post<EditResult>("merge", { points: points.map(place) });
  /** With `divide`, a supervoxel that has places of both sides is divided first. */
  split = (sources: Picked[], sinks: Picked[], divide = false) => this.post<EditResult>("split", { sources: sources.map(spot), sinks: sinks.map(spot), ...(divide ? { divide } : {}) });
  preview = (sources: Picked[], sinks: Picked[]) => this.post<SplitPreview>("split_preview", { sources: sources.map(place), sinks: sinks.map(place) });
  path = (object: string, points: Picked[]) => this.post<{ points: number[]; nodes: Supervoxel[] }>("path", { object, points: points.map(place) });
}

const place = ({ node, xyz }: Picked) => ({ node, xyz });
const spot = ({ node, xyz, clicked }: Picked) => ({ node, xyz: clicked ?? xyz });
