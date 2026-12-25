/**
 * The page's `fetch`, giving Neuroglancer an image's description as its
 * files show it to be (src/sdk/examine.ts): it reads the descriptions of the
 * images it opens here, and everything it draws follows from them.  The
 * files themselves are never changed, and every other request is made as
 * it is.  Numbers that Neuroglancer cannot draw are described as a type that
 * it can, and converted as they are read (src/sdk/drawn.ts).  The tools' own readers examine a store in the same way, each in
 * its worker (src/sdk/examined.ts).
 */
import type { Choices } from "../sdk/choices.js";
import { drawnAs, drawnDescription, isLabels, STORED_AS } from "../sdk/drawn.js";
import type { Examined, StoreKind } from "../sdk/examine.js";

const KINDS: Record<string, StoreKind> = { "zarr.json": "zarr", ".zattrs": "zarr", ".zarray": "zarr", "attributes.json": "n5", info: "precomputed" };

/** The folder and name of a description a page asks for, by the address the readers know it by; undefined for other files. */
export function descriptionAt(address: string): { base: string; name: string } | undefined {
  if (!/^https?:/i.test(address)) return undefined;
  // Cloud Storage's JSON API names an object in one part of its path.
  const cloud = /^https:\/\/storage\.googleapis\.com\/storage\/v1\/b\/([^/]+)\/o\/([^?#]+)/.exec(address);
  let url: string;
  try {
    url = cloud === null ? address.replace(/[?#].*$/s, "") : `https://storage.googleapis.com/${cloud[1]}/${decodeURIComponent(cloud[2])}`;
  } catch {
    return undefined;
  }
  const m = /^(.*\/)(zarr\.json|\.zattrs|\.zarray|attributes\.json|info)$/s.exec(url);
  return m === null || /\/virtual\//.test(m[1]) ? undefined : { base: m[1], name: m[2] };
}

export interface DescribedHost {
  /** How someone said the store at `base` is to be read. */
  choicesFor(base: string): Choices | undefined;
  /** What was found of it. */
  found(base: string, seen: Examined): void;
}

/** What was found of a store, and its folders. */
interface Root {
  base: string;
  kind: StoreKind;
  seen: Promise<Examined | undefined>;
}

export class Described {
  private readonly roots = new Map<string, Root>();

  constructor(
    private readonly plain: typeof fetch,
    private readonly host: DescribedHost,
  ) {}

  readonly fetch: typeof fetch = async (input, init) => {
    const request = typeof input === "string" || input instanceof URL ? undefined : input;
    const at = descriptionAt(request?.url ?? String(input));
    const headers = new Headers(init?.headers ?? request?.headers);
    if (at === undefined || (init?.method ?? request?.method ?? "GET").toUpperCase() !== "GET" || headers.has("range")) return this.plain(input, init);
    const corrected = await this.corrected(at.base, at.name);
    init?.signal?.throwIfAborted();
    if (corrected === undefined) return this.plain(input, init);
    if (corrected === null) return new Response(null, { status: 404, statusText: "Not Found" });
    const response = new Response(JSON.stringify(corrected), { status: 200, headers: { "Content-Type": "application/json" } });
    // (Neuroglancer looks at the address an answer came from; one made here has none.)
    return Object.defineProperty(response, "url", { value: new URL(request?.url ?? String(input), globalThis.location?.href).href });
  };

  /** Forgets a store: it is examined again when it is next opened. */
  async forget(base: string): Promise<void> {
    this.roots.delete(base);
    (await import("../sdk/examined.js")).forgetExamined(base);
  }

  /** The description to give; null for one that is not to be seen, undefined for the store's own. */
  private async corrected(base: string, name: string): Promise<unknown> {
    const kind = KINDS[name];
    // A level of an image that was opened before it, else a store of its own.
    for (const root of [...this.roots.values()].filter((r) => r.kind === kind && base.startsWith(r.base)).sort((a, b) => b.base.length - a.base.length)) {
      const seen = await root.seen;
      // (Nor is what is in a store of points, lines or surfaces an image.)
      if (seen?.vectors) return undefined;
      const inside = base.slice(root.base.length);
      if (inside === "" || seen?.levels.includes(inside.replace(/\/$/, ""))) return this.given(root.base, inside + name, seen);
    }
    const root: Root = { base, kind, seen: this.examine(base, kind) };
    this.roots.set(base, root);
    const seen = await root.seen;
    // (Nothing there yet, or not read: asked again when it is next opened.)
    if (seen?.group === undefined && !seen?.vectors) this.roots.delete(base);
    return this.given(base, name, seen);
  }

  /** A description as the views are to have it. */
  private async given(base: string, path: string, seen: Examined | undefined): Promise<unknown> {
    const corrected = seen?.files.get(path);
    if (corrected === null || seen?.how === undefined || drawnAs(seen.how.type) === undefined || !/(^|\/)(zarr\.json|\.zarray|\.zattrs|attributes\.json)$/.test(path)) return corrected;
    // (Of an array of Zarr's second version, `.zattrs` tells how its numbers are stored.)
    const beside = path.endsWith(".zattrs");
    const level = path.replace(/\/?[^/]*$/, "") || ".";
    if (beside && (seen.group?.zarr_format === 3 || !seen.levels.includes(level))) return corrected;
    let own: any = corrected;
    if (own === undefined) {
      const [{ storeFiles }, { lenientJson }] = await Promise.all([import("../sdk/examined.js"), import("../sdk/piece_bytes.js")]);
      const file = await storeFiles(base, this.plain)(path, {}).catch(() => undefined);
      own = file === undefined ? undefined : lenientJson(new TextDecoder().decode(file.bytes));
    }
    if (beside) return { ...own, [STORED_AS]: seen.how.type };
    return own === undefined ? undefined : drawnDescription(own, isLabels(seen.group));
  }

  private async examine(base: string, kind: StoreKind): Promise<Examined | undefined> {
    try {
      const [{ examined }, { withChoices }] = await Promise.all([import("../sdk/examined.js"), import("../sdk/choices.js")]);
      const seen = await examined(withChoices(base, this.host.choicesFor(base)), kind, undefined, this.plain);
      this.host.found(base, seen);
      return seen;
    } catch {
      // It could not be read at all: whoever asked finds the same, and says so.
      return undefined;
    }
  }
}
