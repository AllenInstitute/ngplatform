/**
 * Pieces of the images that could not be read (src/sdk/pieces.ts), as the
 * user sees them: one line an image in the Activity log, naming it and how
 * many, changed in place as more come or are read after all, with Try again.
 */
import { type PieceNotes, READ_AGAIN } from "../sdk/pieces.js";
import { readAt } from "../engine/kept.js";
import type { LogAction, LogLevel } from "./panels/activity.js";

/**
 * Where an image, or a piece of one, is, however it is written: a layer's
 * source (`zarr3://gs://bucket/…`, `s3+aws://…|zarr2:`) and the address its
 * files are read at (Cloud Storage's JSON API, a bucket's own host).
 */
export function addressOf(source: string): string {
  let url = readAt(source)
    .replace(/[?#].*$/s, "")
    .replace(/^gs\+ngauth\+https?:\/\/[^/]+\//, "gs://")
    .replace(/^(gs|s3)\+[a-z]+:\/\//, "$1://")
    .replace(/^middleauth\+/, "")
    .replace(/^https:\/\/storage\.googleapis\.com\/storage\/v1\/b\/([^/]+)\/o\//, "gs://$1/")
    .replace(/^https:\/\/storage\.googleapis\.com\//, "gs://")
    .replace(/^https:\/\/([^/]+)\.s3(\.[a-z0-9-]+)?\.amazonaws\.com\//, "s3://$1/")
    .replace(/^https:\/\/s3(\.[a-z0-9-]+)?\.amazonaws\.com\//, "s3://");
  try {
    url = decodeURIComponent(url);
  } catch {
    // Not encoded: as it is.
  }
  return url.replace(/\/+$/, "");
}

interface Image {
  name: string;
  /** The layers' sources it is read from, as written: what Try again reads. */
  sources: Set<string>;
  failed: Set<string>;
  refused: Set<string>;
  /** Asked for again, and not heard of since. */
  asked: Set<string>;
}

export interface UnreadHost {
  layers(): { name: string; sources: string[] }[];
  /** Says something on the line `key` names (ActivityLog.say). */
  say(key: string, message: string, level: LogLevel, action?: LogAction): void;
  /** Reads a source's pieces again. */
  readAgain(source: string): void;
}

const some = (n: number, what = "piece") => `${n.toLocaleString("en-GB")} ${what}${n === 1 ? "" : "s"}`;

export class UnreadPieces {
  /** By address. */
  private readonly images = new Map<string, Image>();
  /** Folders something was read from. */
  private readonly folders: string[] = [];

  constructor(private readonly host: UnreadHost) {}

  /** What a worker told of its pieces. */
  note(notes: PieceNotes): void {
    const at = this.layersByAddress();
    const changed = new Set<string>();
    for (const folder of notes.folders) {
      const address = addressOf(folder);
      this.folders.push(address);
      // Not all of it is refused after all.
      for (const [key, image] of this.images) if (image.refused.size > 0 && within(address, key)) changed.add(key);
    }
    for (const what of ["failed", "refused", "read"] as const) {
      for (const piece of notes[what]) {
        const key = this.imageOf(piece, at);
        let image = this.images.get(key);
        if (image === undefined) {
          if (what === "read") continue;
          const layers = at.get(key);
          this.images.set(key, (image = { name: layers?.[0].name ?? `Data from ${key.replace(/^\w+:\/\//, "")}`, sources: new Set(layers?.map((l) => l.source)), failed: new Set(), refused: new Set(), asked: new Set() }));
        }
        for (const set of [image.failed, image.refused, image.asked]) if (set.delete(piece)) changed.add(key);
        if (what === "read") continue;
        image[what].add(piece);
        changed.add(key);
      }
    }
    for (const key of changed) this.say(key);
  }

  /** How many of the images now open have parts that could not be read. */
  failing(): number {
    const open = this.layersByAddress();
    return [...this.images].filter(([key, image]) => open.has(key) && (image.failed.size > 0 || this.noAccess(key, image))).length;
  }

  /** Each open image's sources and first layer, by address. */
  private layersByAddress(): Map<string, { name: string; source: string }[]> {
    const out = new Map<string, { name: string; source: string }[]>();
    for (const { name, sources } of this.host.layers()) {
      for (const source of sources) {
        const address = addressOf(source);
        out.set(address, [...(out.get(address) ?? []), { name, source }]);
      }
    }
    return out;
  }

  /** The image a piece is of (the innermost, where one store is in another); its server, for one no layer shows. */
  private imageOf(piece: string, at: Map<string, unknown>): string {
    const address = addressOf(piece);
    let best = "";
    for (const key of [...at.keys(), ...this.images.keys()]) if (key.length > best.length && within(address, key)) best = key;
    return best || (/^\w+:\/\/[^/]+/.exec(address)?.[0] ?? address);
  }

  /** Whether the server refused every piece asked for. */
  private noAccess(key: string, image: Image): boolean {
    return image.refused.size > 0 && image.failed.size === 0 && !this.folders.some((f) => within(f, key));
  }

  private say(key: string): void {
    const image = this.images.get(key)!;
    const { name, failed, refused, asked } = image;
    const again: LogAction = { label: "Try again", run: () => this.tryAgain(key) };
    if (failed.size > 0) {
      const parts = failed.size === 1 ? "part of the image is" : "parts of the image are";
      const more = refused.size > 0 ? ` The server refused ${refused.size.toLocaleString("en-GB")} more (403).` : "";
      this.host.say(key, `${name}: ${some(failed.size)} could not be read, so ${parts} missing from the views.${more}`, "error", again);
    } else if (this.noAccess(key, image)) {
      this.host.say(key, `${name}: the server refused access to every piece asked for (403). You may need to sign in, or ask whoever keeps the data.`, "error", again);
    } else if (refused.size > 0) {
      this.host.say(key, `${name}: the server refused ${some(refused.size)} (403), shown as empty. Some servers answer this for pieces that were never stored.`, "info", again);
    } else if (asked.size > 0) {
      this.host.say(key, `${name}: ${some(asked.size)} that could not be read ${asked.size === 1 ? "is" : "are"} read again as the views need ${asked.size === 1 ? "it" : "them"}.`, "info");
    } else {
      this.images.delete(key);
      this.host.say(key, `${name}: the pieces that could not be read have now been read.`, "info");
    }
  }

  private tryAgain(key: string): void {
    const image = this.images.get(key);
    if (image === undefined) return;
    for (const set of [image.failed, image.refused]) {
      for (const piece of set) image.asked.add(piece);
      set.clear();
    }
    this.say(key);
    // The tools' reader keeps what was refused: it asks again too.
    window.dispatchEvent(new CustomEvent(READ_AGAIN));
    for (const source of image.sources) this.host.readAgain(source);
  }
}

/** Whether an address is `at`, or under it. */
const within = (address: string, at: string): boolean => address === at || address.startsWith(`${at}/`);
