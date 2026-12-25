/**
 * Pathology slides, and other large pictures in colour, as virtual Zarr: only
 * the tiles in view are read and decoded, whatever the slide's size.
 *
 * Read: TIFF whose tiles are JPEG or JPEG 2000 (Aperio .svs, pyramids made by
 * others), or of any compression where the picture is large; and Hamamatsu's
 * .ndpi, each level one long JPEG that is cut at its restart markers.  The
 * file's own levels are used; only where the coarsest is still large are
 * coarser ones made, each pixel the mean of four.  A slide's label and the
 * photograph of the glass are not shown: they often name the patient.
 */
import { decodeJpegPixels, type JpegHead, jpegHead, mcuOf } from "./codecs/jpeg_rgb.js";
import { jsonBytes, Lru, type VirtualStore } from "./store.js";
import { bytesAt, decodeBlock, type Ifd, type Page, pageOf, readIfd } from "./tiff.js";

export interface SlideLevel {
  width: number;
  height: number;
  tileWidth: number;
  tileHeight: number;
  /** A tile's pixels, red, green, blue and 255; undefined for one the file leaves out. */
  tile(x: number, y: number): Promise<Uint8Array | undefined>;
}

export interface Slide {
  levels: SlideLevel[];
  /** Micrometres a pixel across and down; undefined where the file does not say. */
  pixel?: [number, number];
  about: string;
}

/** A picture this large is read by its tiles, however they are compressed. */
const LARGE = 4096 * 4096;
/** The coarsest level is at most this many pixels across. */
const COARSEST = 2048;

/** Adds the alpha that the viewer's packed colours have. */
function packed(pixels: Uint8Array, samples: number): Uint8Array {
  if (samples === 4) return pixels;
  const n = pixels.length / samples;
  const out = new Uint8Array(4 * n);
  for (let i = 0, o = 0; o < out.length; i += samples, o += 4) {
    out[o] = pixels[i];
    out[o + 1] = pixels[i + (samples > 1 ? 1 : 0)];
    out[o + 2] = pixels[i + (samples > 1 ? 2 : 0)];
    out[o + 3] = 255;
  }
  return out;
}

function tiledLevel(file: Blob, page: Page, littleEndian: boolean): SlideLevel {
  const across = Math.ceil(page.width / page.blockWidth);
  return {
    width: page.width, height: page.height, tileWidth: page.blockWidth, tileHeight: page.blockHeight,
    async tile(x, y) {
      const i = y * across + x;
      if (!(page.counts[i] > 0)) return undefined;
      const raw = await bytesAt(file, page.offsets[i], page.offsets[i] + page.counts[i]);
      return packed(await decodeBlock({ littleEndian }, page, raw, page.blockWidth, page.blockHeight), page.samples);
    },
  };
}

/** Pixels a JPEG without restart markers may hold: it is decoded whole. */
const WHOLE = 1e8;

/** An NDPI level: one JPEG, cut at the restart markers whose places the file lists. */
async function ndpiLevel(file: Blob, ifd: Ifd): Promise<SlideLevel | undefined> {
  // (The IFD's size: the JPEG's own is 0 past 65,535 pixels.)
  const [width, height] = [await ifd.one(256, 0), await ifd.one(257, 0)];
  const at = await ifd.one(273, 0);
  const end = at + (await ifd.one(279, 0));
  const low = await ifd.values(65426);
  const high = await ifd.values(65432);
  const starts = low.map((v, i) => v + (high[i] ?? 0) * 2 ** 32);
  let head: JpegHead;
  let size = Math.min(end - at, starts[0] ?? 1 << 16);
  for (;;) {
    head = jpegHead(await bytesAt(file, at, at + size));
    // (A longer header than guessed.)
    if (head.scan < size || starts.length > 0 || size >= end - at) break;
    size = Math.min(end - at, size * 8);
  }
  if (head.parts.length === 0) return undefined;
  const [mw, mh] = mcuOf(head);
  const [mcusAcross, mcusDown] = [Math.ceil(width / mw), Math.ceil(height / mh)];
  const n = head.parts.length;
  // Each stretch between markers must be a part of one row of MCUs.
  if (head.interval > 0 && mcusAcross % head.interval === 0 && starts.length === (mcusAcross / head.interval) * mcusDown) {
    const across = mcusAcross / head.interval;
    const alone = { ...head, interval: 0 };
    return {
      width, height, tileWidth: head.interval * mw, tileHeight: mh,
      async tile(x, y) {
        const i = y * across + x;
        const raw = await bytesAt(file, at + starts[i], i + 1 < starts.length ? at + starts[i + 1] : end);
        return packed(decodeJpegPixels(alone, raw, 0, head.interval * mw, mh), n);
      },
    };
  }
  if (width * height > WHOLE) throw new Error(`an NDPI level of ${width} × ${height} pixels without restart markers is not read`);
  return {
    width, height, tileWidth: width, tileHeight: height,
    tile: async () => packed(decodeJpegPixels(head, await bytesAt(file, at, end), head.scan, width, height), n),
  };
}

/** The slide in a TIFF file; undefined for a TIFF that is read as a stack of planes instead (./tiff.ts). */
export async function slideOf(file: Blob): Promise<Slide | undefined> {
  const h = await bytesAt(file, 0, 16);
  const order = String.fromCharCode(h[0], h[1]);
  if (h.length < 8 || (order !== "II" && order !== "MM")) return undefined;
  const little = order === "II";
  const v = new DataView(h.buffer);
  const version = v.getUint16(2, little);
  if (version !== 42 && version !== 43) return undefined;
  const big = version === 43;
  const first = big ? Number(v.getBigUint64(8, little)) : v.getUint32(4, little);
  // (An NDPI file past 4 GB has the upper half of its first offset where others have anything.)
  if (little && !big) {
    for (const at of new Set([first, first + v.getUint32(8, true) * 2 ** 32])) {
      const ifd = at + 2 < file.size ? await readIfd(file, at, true, false, true).catch(() => undefined) : undefined;
      if (ifd?.has(65420)) return ndpi(file, at);
    }
  }
  return tiled(file, first, little, big);
}

async function ndpi(file: Blob, first: number): Promise<Slide> {
  const levels: SlideLevel[] = [];
  let pixel: Slide["pixel"];
  let about = "Hamamatsu NDPI slide";
  const seen = new Set<number>();
  for (let next = first; next > 0 && next < file.size && !seen.has(next); ) {
    seen.add(next);
    const ifd = await readIfd(file, next, true, false, true);
    next = ifd.next;
    // The label and the glass have no lens (-1, -2); of several depths, the one in focus is read.
    const lens = await ifd.one(65421, 0);
    if (!(lens > 0) || (await ifd.one(65424, 0)) !== 0) continue;
    const compression = await ifd.one(259, 1);
    if (compression !== 7) throw new Error(`an NDPI slide of compression ${compression} is not read (JPEG only)`);
    const level = await ndpiLevel(file, ifd);
    if (level === undefined) continue;
    if (levels.length === 0 || level.width > Math.max(...levels.map((l) => l.width))) {
      const unit = await ifd.one(296, 2);
      const per = [await ifd.one(282, 0), await ifd.one(283, 0)];
      const um = unit === 3 ? 1e4 : unit === 2 ? 25400 : 0;
      pixel = um > 0 && per[0] > 0 && per[1] > 0 ? [um / per[0], um / per[1]] : undefined;
      about = `Hamamatsu NDPI slide, × ${lens}`;
    }
    levels.push(level);
  }
  if (levels.length === 0) throw new Error("the NDPI file holds no slide");
  return { levels: ordered(levels), pixel, about };
}

/** Finest first, each a smaller picture of the same shape. */
function ordered(levels: SlideLevel[]): SlideLevel[] {
  const out: SlideLevel[] = [];
  for (const l of [...levels].sort((a, b) => b.width - a.width)) {
    const [top, last] = [out[0], out[out.length - 1]];
    if (last === undefined) out.push(l);
    else if (last.width / l.width >= 1.2) {
      const [fx, fy] = [top.width / l.width, top.height / l.height];
      // (A level's last pixel may be left out or a part of one.)
      if (Math.abs(fx - fy) / fx < 0.02 + 1 / l.width + 1 / l.height) out.push(l);
    }
  }
  return out;
}

async function tiled(file: Blob, first: number, little: boolean, big: boolean): Promise<Slide | undefined> {
  const levels: { level: SlideLevel; page: Page }[] = [];
  let description = "";
  let philips = false;
  let pixel: Slide["pixel"];
  const add = (page: Page) => levels.push({ page, level: tiledLevel(file, page, little) });
  const seen = new Set<number>();
  for (let next = first; next > 0 && next < file.size && !seen.has(next); ) {
    seen.add(next);
    const ifd = await readIfd(file, next, little, big);
    next = ifd.next;
    const page = await pageOf(ifd, false);
    if (levels.length === 0) {
      // Decided by the first page: one plane in colour, in tiles, and coded as pictures or large.
      if (page === undefined || !page.tiled || page.samples < 3 || page.bits !== 8) return undefined;
      if (![7, 33003, 33004, 33005, 34712].includes(page.compression) && page.width * page.height < LARGE) return undefined;
      description = (await ifd.text(270)) ?? "";
      philips = /^Philips/.test((await ifd.text(305)) ?? "");
      const unit = await ifd.one(296, 2);
      const um = unit === 3 ? 1e4 : unit === 2 ? 25400 : 0;
      const per = [await ifd.one(282, 0), await ifd.one(283, 0)];
      if (um > 0 && per[0] > 100 && per[1] > 100) pixel = [um / per[0], um / per[1]];
      add(page);
      for (const at of await ifd.values(330)) {
        const sub = at > 0 && at < file.size ? await pageOf(await readIfd(file, at, little, big), false) : undefined;
        if (sub?.tiled) add(sub);
      }
      continue;
    }
    if (page === undefined || !page.tiled || page.samples !== levels[0].page.samples || page.bits !== 8) continue;
    // A second picture of the same size: a stack of planes, not a slide.
    if (page.width === levels[0].page.width && page.height === levels[0].page.height) return undefined;
    add(page);
  }
  if (levels.length === 0) return undefined;
  if (philips) {
    // Each level is half the one before, and padded to whole tiles: the padding is left out.
    const [full] = levels;
    levels.forEach(({ level }, k) => {
      level.width = Math.min(level.width, Math.ceil(full.level.width / 2 ** k));
      level.height = Math.min(level.height, Math.ceil(full.level.height / 2 ** k));
    });
    // (Millimetres, down and across; quotes are written as they are or as &quot;.)
    const spacing = /DICOM_PIXEL_SPACING"[^>]*>(?:"|&quot;)([\d.eE-]+)(?:"|&quot;)\s+(?:"|&quot;)([\d.eE-]+)/.exec(description);
    if (spacing !== null && Number(spacing[1]) > 0 && Number(spacing[2]) > 0) pixel = [Number(spacing[2]) * 1e3, Number(spacing[1]) * 1e3];
  }
  const mpp = Number(/(?:^|\|)\s*MPP\s*=\s*([\d.]+)/i.exec(description)?.[1]);
  if (mpp > 0) pixel = [mpp, mpp];
  const ome = /<Pixels\b[^>]*>/.exec(description)?.[0];
  if (ome !== undefined) {
    const size = (["X", "Y"] as const).map((a) => {
      const unit = new RegExp(`\\sPhysicalSize${a}Unit="([^"]*)"`).exec(ome)?.[1];
      return Number(new RegExp(`\\sPhysicalSize${a}="([^"]*)"`).exec(ome)?.[1]) * (unit === "nm" ? 1e-3 : unit === "mm" ? 1e3 : 1);
    });
    if (size.every((s) => s > 0)) pixel = size as [number, number];
  }
  return { levels: ordered(levels.map((l) => l.level)), pixel, about: /^Aperio/.test(description) ? "Aperio slide" : philips ? "Philips slide" : "Tiled picture" };
}

/** Decoded tiles kept. */
const TILES = 128 << 20;

interface Served {
  size: [number, number];
  chunk: [number, number];
  /** Level 0's pixels a pixel here, across and down. */
  factor: [number, number];
  own?: SlideLevel;
}

export class SlideStore implements VirtualStore {
  readonly levels: Served[] = [];
  private readonly tiles = new Lru<Uint8Array>(TILES);
  private readonly made = new Lru<Uint8Array>(TILES);

  constructor(readonly slide: Slide, readonly name: string) {
    const [full] = slide.levels;
    // Whole tiles to a chunk, about 512 pixels across; long or large tiles are cut.
    const chunk = (tile: number, size: number) => Math.min(size, tile <= 512 ? tile * Math.floor(512 / tile) : 512);
    for (const l of slide.levels) this.levels.push({ size: [l.width, l.height], chunk: [chunk(l.tileWidth, l.width), chunk(l.tileHeight, l.height)], factor: [nominal(full.width / l.width), nominal(full.height / l.height)], own: l });
    for (let last = this.levels[this.levels.length - 1]; Math.max(...last.size) > COARSEST; last = this.levels[this.levels.length - 1]) {
      const size = last.size.map((n) => Math.ceil(n / 2)) as [number, number];
      this.levels.push({ size, chunk: size.map((n) => Math.min(n, 512)) as [number, number], factor: last.factor.map((f) => 2 * f) as [number, number] });
    }
  }

  /** A box of a level's pixels, four bytes each. */
  async region(index: number, x0: number, y0: number, width: number, height: number): Promise<Uint8Array> {
    const { own, size } = this.levels[index];
    const out = new Uint8Array(width * height * 4);
    const [x1, y1] = [Math.min(size[0], x0 + width), Math.min(size[1], y0 + height)];
    if (own === undefined) {
      const from = await this.region(index - 1, 2 * x0, 2 * y0, 2 * width, 2 * height);
      for (let y = 0; y < y1 - y0; ++y) {
        for (let x = 0; x < x1 - x0; ++x) {
          const i = (2 * y * 2 * width + 2 * x) * 4;
          let n = 0;
          let [r, g, b] = [0, 0, 0];
          for (const j of [i, i + 4, i + 8 * width, i + 8 * width + 4]) {
            // (Past the edge, or left out by the file.)
            if (from[j + 3] === 0) continue;
            ++n;
            r += from[j];
            g += from[j + 1];
            b += from[j + 2];
          }
          if (n === 0) continue;
          const o = (y * width + x) * 4;
          out[o] = Math.round(r / n);
          out[o + 1] = Math.round(g / n);
          out[o + 2] = Math.round(b / n);
          out[o + 3] = 255;
        }
      }
      return out;
    }
    const { tileWidth: tw, tileHeight: th } = own;
    const jobs: Promise<void>[] = [];
    for (let ty = Math.floor(y0 / th); ty * th < y1; ++ty) {
      for (let tx = Math.floor(x0 / tw); tx * tw < x1; ++tx) {
        jobs.push(
          this.tiles.get(`${index}/${tx}/${ty}`, async () => (await own.tile(tx, ty)) ?? new Uint8Array(0), (t) => t.byteLength).then((tile) => {
            if (tile.length === 0) return;
            const [a, b] = [Math.max(x0, tx * tw), Math.min(x1, (tx + 1) * tw)];
            for (let y = Math.max(y0, ty * th); y < Math.min(y1, (ty + 1) * th); ++y) {
              const from = ((y - ty * th) * tw + a - tx * tw) * 4;
              out.set(tile.subarray(from, from + (b - a) * 4), ((y - y0) * width + a - x0) * 4);
            }
          }),
        );
      }
    }
    await Promise.all(jobs);
    return out;
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    if (key === "zarr.json") return jsonBytes(this.group());
    const meta = /^(\d+)\/zarr\.json$/.exec(key);
    if (meta !== null) return this.levels[Number(meta[1])] && jsonBytes(this.array(this.levels[Number(meta[1])]));
    const at = /^(\d+)\/c\/(\d+)\/(\d+)\/0$/.exec(key)?.slice(1).map(Number);
    const level = at && this.levels[at[0]];
    if (level === undefined) return undefined;
    const [index, x, y] = at!;
    const [w, h] = level.chunk;
    if (x * w >= level.size[0] || y * h >= level.size[1]) return undefined;
    const make = () => this.region(index, x * w, y * h, w, h);
    return level.own === undefined ? this.made.get(key, make, (c) => c.byteLength) : make();
  }

  /** Its tiles are read where they lie, so nothing is made or kept beforehand (the page asks for an overview of other large images). */
  message(): never {
    throw new Error("a slide is read tile by tile and needs no overview");
  }

  private array({ size, chunk }: Served): unknown {
    return {
      zarr_format: 3, node_type: "array", shape: [...size, 1], data_type: "uint32",
      chunk_grid: { name: "regular", configuration: { chunk_shape: [...chunk, 1] } },
      chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
      fill_value: 0,
      // Stored row by row, x fastest.
      codecs: [{ name: "transpose", configuration: { order: [2, 1, 0] } }, { name: "bytes", configuration: { endian: "little" } }],
      dimension_names: ["x", "y", "z"],
      attributes: {},
    };
  }

  private group(): unknown {
    const [px, py] = this.slide.pixel ?? [1, 1];
    const unit = this.slide.pixel === undefined ? {} : { unit: "micrometer" };
    const axes = (more: object) => ["x", "y", "z"].map((name) => ({ name, type: "space", ...more }));
    return {
      zarr_format: 3, node_type: "group",
      attributes: {
        ome: {
          version: "0.6",
          multiscales: [{
            name: this.name,
            coordinateSystems: [{ name: "voxel", axes: axes(unit) }, { name: "array", axes: axes({}) }],
            datasets: this.levels.map((l, i) => {
              const [input, output, scale] = [String(i), "array", [...l.factor, 1]];
              return {
                path: input,
                coordinateTransformations: [
                  i === 0
                    ? { type: "scale", scale, input, output }
                    : { type: "sequence", input, output, transformations: [{ type: "scale", scale }, { type: "translation", translation: scale.map((f) => (f - 1) / 2) }] },
                ],
              };
            }),
            // (As thick as a pixel is wide.)
            coordinateTransformations: [{ type: "affine", affine: [[px, 0, 0, 0], [0, py, 0, 0], [0, 0, px, 0]], input: "array", output: "voxel" }],
            type: "mean",
            metadata: { description: this.slide.about },
          }],
        },
        ngplatform: { rendering: "rgb" },
      },
    };
  }
}

/** A level's scale: the whole number it is within 1 % of (sizes are rounded), else the ratio itself. */
function nominal(ratio: number): number {
  const whole = Math.round(ratio);
  return Math.abs(ratio - whole) / whole < 0.01 ? whole : ratio;
}
