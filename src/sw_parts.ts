/**
 * The service worker's parts that need no worker (src/sw.ts), kept apart so
 * they are tested in Node: which of its jobs a request is for, a Range
 * header read, the caches of other versions, and a question put to a page
 * that is given up after a while, its timer cleared once answered.
 */
import { type GoogleTokenTable, tokenFromTable } from "./core/sign_in_rules.js";

/** The paths under the app (its scope) that the worker answers. */
export interface Prefixes {
  local: string;
  google: string;
  aws: string;
  virtual: string;
}

/** The worker's paths under the app at `scope` (the page's folder). */
export function prefixesOf(scope: string): Prefixes {
  const path = (sub: string) => new URL(sub, scope).pathname;
  return { local: path("./local/"), google: path("./gcs-google/"), aws: path("./s3-aws/"), virtual: path("./virtual/") };
}

/** Which of the worker's jobs a path is for, if any: each only under the app's own folder. */
export function routeOf(pathname: string, prefixes: Prefixes): keyof Prefixes | undefined {
  if (pathname.startsWith(prefixes.google)) return "google";
  if (pathname.startsWith(prefixes.aws)) return "aws";
  if (pathname.startsWith(prefixes.local)) return "local";
  if (pathname.startsWith(prefixes.virtual)) return "virtual";
  return undefined;
}

/**
 * Whether a path under `<app>/virtual/` (`rest`: the part after it) asks for a Zarr or N5 group's metadata above any
 * store: a store there is at least two folders down (`ngp/<view>/`, `page/<id>/`, a page's own id and view), so a
 * viewer looking for a parent group's metadata (Neuroglancer does, for an OME-Zarr's) is told it is not there (404)
 * rather than that no page serves it (503).
 */
export function isParentProbe(rest: string): boolean {
  const parts = rest.split("/");
  return parts.length <= 2 && /^(zarr\.json|\.zattrs|\.zgroup|\.zarray|\.zmetadata|attributes\.json)$/.test(parts[parts.length - 1]);
}

export interface Range {
  start?: number;
  end?: number;
  suffix?: number;
}

/** A Range header of one range (`bytes=a-b`, `bytes=a-`, `bytes=-n`); undefined for none or any other. */
export function parseRange(header: string | null): Range | undefined {
  if (!header) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return undefined;
  if (m[1] === "") return { suffix: Number(m[2]) };
  return { start: Number(m[1]), end: m[2] === "" ? undefined : Number(m[2]) + 1 };
}

/** What the worker's caches are named by: this, then its version. */
export const CACHE_PREFIX = "ngplatform-sw-";

/** The part of a cache's name that says which folder's worker kept it (a site can hold the app twice, e.g. at / and /dev/). */
const scopeKey = (scope: string): string => (scope === "" ? "" : `${new URL(scope).pathname}|`);

/** The cache this version of the worker, at this scope, keeps. */
export const cacheName = (version: string, scope = ""): string => `${CACHE_PREFIX}${scopeKey(scope)}${version}`;

/**
 * The caches of other versions of this folder's worker, to drop once this
 * one is active, and those of workers from before caches named their
 * folder; another folder's worker's caches and anyone else's are left alone.
 */
export function staleCaches(names: string[], version: string, scope = ""): string[] {
  const own = `${CACHE_PREFIX}${scopeKey(scope)}`;
  const current = cacheName(version, scope);
  return names.filter((name) => {
    if (!name.startsWith(CACHE_PREFIX) || name === current) return false;
    const unscoped = !name.slice(CACHE_PREFIX.length).includes("|");
    return unscoped || (own !== CACHE_PREFIX && name.startsWith(own));
  });
}

/**
 * Asks a page over a channel of its own; undefined when it does not answer
 * in `timeout` ms.  The timer is cleared and the channel closed once it
 * answers or the time is up, so nothing is left running.
 */
export function ask<T>(client: { postMessage(message: unknown, transfer: Transferable[]): void }, request: Record<string, unknown>, timeout: number): Promise<T | undefined> {
  const channel = new MessageChannel();
  const answer = new Promise<T | undefined>((resolve) => {
    const done = (value: T | undefined) => {
      clearTimeout(timer);
      channel.port1.onmessage = null;
      channel.port1.close();
      resolve(value);
    };
    const timer = setTimeout(() => done(undefined), timeout);
    channel.port1.onmessage = (e) => done(e.data as T);
  });
  client.postMessage(request, [channel.port2]);
  return answer;
}

/**
 * The Google tokens to read a Cloud Storage object with, each once: those of
 * the tabs named `first` (client ids: the one asking, the one in use), then
 * the other tabs' (each tab has its own sign-ins).
 */
export function googleTokensFor(tabs: ReadonlyMap<string, GoogleTokenTable>, first: (string | undefined)[], bucket: string, object: string): string[] {
  const ids = new Set([...first.filter((id): id is string => id !== undefined && tabs.has(id)), ...tabs.keys()]);
  return [...new Set([...ids].map((id) => tokenFromTable(tabs.get(id)!, bucket, object)).filter((t) => t !== null))];
}

/** What a page answers the worker's `aws-sign`: a signed URL, or why there is none. */
export type AwsSignAnswer = { url: string } | { status: number; message: string };

/** `<scope>s3-aws/<bucket>/<key>?<query>` → its bucket, key (decoded) and query (as sent). */
export function awsRouteParts(url: URL, prefix: string): { bucket: string; key: string; query: string } {
  const rest = url.pathname.slice(prefix.length);
  const slash = rest.indexOf("/");
  const bucket = decodeURIComponent(slash === -1 ? rest : rest.slice(0, slash));
  const key = slash === -1 ? "" : decodeURIComponent(rest.slice(slash + 1));
  return { bucket, key, query: url.search.replace(/^\?/, "") };
}

// ---------------------------------------------------------------- the app shell

/** What a request under the app is, for the worker's cache of the app itself. */
export type ShellRequest = "page" | "asset";

/**
 * Whether a request is for the app itself, kept so it opens offline: its
 * page (`./`, `./index.html`, `./neuroglancer.html`; fetched from the
 * network first, the copy kept used when that fails) or a file the build
 * named by its contents (`./assets/…`, the fonts, the icon, the theme's
 * first script; none changed within a build, whose worker starts afresh, so
 * a kept copy is used first).  Anything else (data, the
 * worker's own jobs, the dev server's modules) is left to the network.
 */
export function shellRequest(url: URL, scope: string, mode: string): ShellRequest | undefined {
  const base = new URL(scope);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return undefined;
  const rest = url.pathname.slice(base.pathname.length);
  if (mode === "navigate") return rest === "" || rest === "index.html" || rest === "neuroglancer.html" ? "page" : undefined;
  if (/^assets\/[^/]+$/.test(rest) && !rest.endsWith(".map")) return "asset";
  if (/^fonts\/[^/]+$/.test(rest) || rest === "favicon.svg" || rest === "theme.js") return "asset";
  return undefined;
}

/** The address a page is kept under: `./` and `./index.html` are the same page, whatever their query. */
export function shellPageKey(url: URL, scope: string): string {
  const rest = url.pathname.slice(new URL(scope).pathname.length);
  return new URL(rest === "" ? "index.html" : rest, scope).href;
}

/** A file of the build, as Rollup describes it (the parts read here). */
export interface BuiltFile {
  fileName: string;
  type: "chunk" | "asset";
  isEntry?: boolean;
  isDynamicEntry?: boolean;
  facadeModuleId?: string | null;
  imports?: string[];
  css?: string[];
}

/** Neuroglancer's workers, which every viewer starts. */
const VIEWER_WORKERS = /^assets\/(chunk_worker|async_worker|chunk_worker\.bundle|async_computation\.bundle)-[^/]+\.js$/;

/**
 * The files the worker keeps when it is installed, so the app opens offline
 * after one visit: the page, the code it starts with (the main entry, the
 * plugin it waits for, everything they import, their styles) and
 * Neuroglancer's workers.  The rest (plugins' code, decoders) is kept as it
 * is first used.  Paths relative to the app's folder.
 */
export function shellFiles(files: BuiltFile[], extra: string[] = []): string[] {
  const byName = new Map(files.map((f) => [f.fileName, f]));
  const keep = new Set<string>(["./", "index.html", ...extra]);
  const visit = (name: string) => {
    if (keep.has(name)) return;
    const file = byName.get(name);
    if (file === undefined) return;
    keep.add(name);
    for (const css of file.css ?? []) keep.add(css);
    for (const next of file.imports ?? []) visit(next);
  };
  for (const f of files) {
    if (f.type !== "chunk") continue;
    if (f.isEntry && /(^|\/)index\.html$/.test(f.facadeModuleId ?? "")) visit(f.fileName);
    // The data type plugin main.ts waits for (vite.config.ts preloads it too).
    if (f.isDynamicEntry && /zarr-vectors\/src\/register_default\.ts$/.test(f.facadeModuleId ?? "")) visit(f.fileName);
  }
  for (const f of files) if (VIEWER_WORKERS.test(f.fileName)) keep.add(f.fileName);
  return [...keep].sort();
}
