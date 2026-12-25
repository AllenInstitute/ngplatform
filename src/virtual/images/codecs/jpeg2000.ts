/**
 * JPEG 2000 (ITU-T T.800, part 1), as DICOM and most scanners' files use it:
 * lossless and lossy, up to 16 bits, any tiling, precincts, progression and
 * code-block style.  From the codestream: packets (tag trees), code blocks
 * (the MQ coder and its three passes), the wavelet undone, colours put back.
 */
export interface Decoded2000 {
  width: number;
  height: number;
  /** Values a pixel, side by side. */
  samples: number;
  bits: number;
  signed: boolean;
  /** Whether colours were turned into others for coding, and back: they are then red, green and blue. */
  transformed: boolean;
  values: Int32Array;
}

interface Band {
  /** 0 LL, 1 HL, 2 LH, 3 HH. */
  kind: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Bit planes, and the size of a step (1 for lossless). */
  planes: number;
  step: number;
  data: Float32Array | Int32Array;
}

interface Block {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  included: boolean;
  zeros: number;
  length: number;
  passes: number;
  /** The coded bytes, a run of passes each. */
  parts: { passes: number; bytes: Uint8Array }[];
}

interface Precinct {
  wide: number;
  tall: number;
  blocks: Block[];
  inclusion: TagTree;
  zero: TagTree;
}

interface Resolution {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  bands: Band[];
  /** Precincts across and down, their size's powers of two, and by band the precincts' blocks. */
  across: number;
  down: number;
  ppx: number;
  ppy: number;
  precincts: Precinct[][];
}

interface Style {
  scod: number;
  progression: number;
  layers: number;
  colours: number;
  levels: number;
  xcb: number;
  ycb: number;
  block: number;
  reversible: boolean;
  precincts: [number, number][];
}

interface Quant {
  style: number;
  guard: number;
  steps: [exponent: number, mantissa: number][];
}

interface Size {
  x1: number;
  y1: number;
  x0: number;
  y0: number;
  tw: number;
  th: number;
  tx: number;
  ty: number;
  parts: { bits: number; signed: boolean; dx: number; dy: number }[];
}

const up = (a: number, b: number) => Math.ceil(a / b);

/** A tag tree (B.10.2): the least of each four, coded only when asked past what is known. */
class TagTree {
  private readonly levels: { wide: number; value: Int32Array; low: Int32Array }[] = [];
  constructor(wide: number, tall: number) {
    for (let [w, h] = [wide, tall]; ; w = (w + 1) >> 1, h = (h + 1) >> 1) {
      this.levels.push({ wide: w, value: new Int32Array(w * h).fill(0x7fffffff), low: new Int32Array(w * h) });
      if (w * h <= 1) break;
    }
  }
  /** Whether the value at (x, y) is under `limit`, reading what that takes; `value` is known once it is. */
  under(x: number, y: number, limit: number, bit: () => number): boolean {
    let low = 0;
    for (let k = this.levels.length - 1; k >= 0; --k) {
      const l = this.levels[k];
      const i = (x >> k) + (y >> k) * l.wide;
      if (l.low[i] < low) l.low[i] = low;
      while (l.low[i] < limit && l.value[i] === 0x7fffffff) {
        if (bit()) l.value[i] = l.low[i];
        else ++l.low[i];
      }
      low = l.low[i];
      if (l.value[i] >= limit) return false;
    }
    return true;
  }
  value(x: number, y: number, bit: () => number): number {
    for (let t = 1; ; ++t) if (this.under(x, y, t, bit)) return this.levels[0].value[x + y * this.levels[0].wide];
  }
}

/** Finds the codestream in a JP2 file, or takes it as it is. */
function codestreamOf(b: Uint8Array): Uint8Array {
  if (b[0] === 0xff && b[1] === 0x4f) return b;
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let at = 0; at + 8 <= b.length; ) {
    let size = d.getUint32(at);
    const kind = d.getUint32(at + 4);
    let head = 8;
    if (size === 1) {
      size = Number(d.getBigUint64(at + 8));
      head = 16;
    }
    if (size === 0) size = b.length - at;
    if (kind === 0x6a703263) return b.subarray(at + head, at + size);
    if (size < 8) break;
    at += size;
  }
  throw new Error("not a JPEG 2000 image");
}

export function decodeJpeg2000(file: Uint8Array): Decoded2000 {
  const b = codestreamOf(file);
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let siz: Size | undefined;
  let cod: Style | undefined;
  let qcd: Quant | undefined;
  const coc = new Map<number, Partial<Style>>();
  const qcc = new Map<number, Quant>();
  const tiles = new Map<number, { cod?: Style; coc: Map<number, Partial<Style>>; qcd?: Quant; qcc: Map<number, Quant>; poc?: Progress[]; parts: Uint8Array[]; headers: Uint8Array[] }>();
  let poc: Progress[] | undefined;
  const wide = () => (siz!.parts.length < 257 ? 1 : 2);
  const index = (at: number) => (wide() === 1 ? b[at] : d.getUint16(at));
  const blocksAt = (at: number, own: boolean): Pick<Style, "levels" | "xcb" | "ycb" | "block" | "reversible" | "precincts"> => {
    const levels = b[at];
    return {
      levels, xcb: (b[at + 1] & 15) + 2, ycb: (b[at + 2] & 15) + 2, block: b[at + 3], reversible: b[at + 4] === 1,
      precincts: Array.from({ length: levels + 1 }, (_v, r) => (own ? [b[at + 5 + r] & 15, b[at + 5 + r] >> 4] : [15, 15]) as [number, number]),
    };
  };
  const quantAt = (at: number, end: number): Quant => {
    const style = b[at] & 31;
    const steps: Quant["steps"] = [];
    if (style === 0) for (let p = at + 1; p < end; ++p) steps.push([b[p] >> 3, 0]);
    else for (let p = at + 1; p + 1 < end; p += 2) steps.push([d.getUint16(p) >> 11, d.getUint16(p) & 2047]);
    return { style, guard: b[at] >> 5, steps };
  };
  const pocAt = (at: number, end: number): Progress[] => {
    const out: Progress[] = [];
    const w = wide();
    for (let p = at; p + 5 + 2 * w <= end; p += 5 + 2 * w) out.push({ r0: b[p], c0: index(p + 1), l1: d.getUint16(p + 1 + w), r1: b[p + 3 + w], c1: index(p + 4 + w) || 256, order: b[p + 4 + 2 * w] });
    return out;
  };
  let tile: ReturnType<typeof tiles.get>;
  let [partAt, partEnd] = [0, 0];
  for (let at = 2; at + 2 <= b.length; ) {
    const marker = d.getUint16(at);
    if (marker === 0xffd9) break;
    if (marker === 0xff93) {
      const end = partEnd === partAt ? b.length : Math.min(b.length, partEnd);
      tile!.parts.push(b.subarray(at + 2, end));
      at = end;
      tile = undefined;
      continue;
    }
    const length = d.getUint16(at + 2);
    const p = at + 4;
    const end = at + 2 + length;
    if (marker === 0xff51) {
      siz = {
        x1: d.getUint32(p + 2), y1: d.getUint32(p + 6), x0: d.getUint32(p + 10), y0: d.getUint32(p + 14), tw: d.getUint32(p + 18), th: d.getUint32(p + 22), tx: d.getUint32(p + 26), ty: d.getUint32(p + 30),
        parts: Array.from({ length: d.getUint16(p + 34) }, (_v, i) => ({ bits: (b[p + 36 + 3 * i] & 127) + 1, signed: b[p + 36 + 3 * i] > 127, dx: b[p + 37 + 3 * i], dy: b[p + 38 + 3 * i] })),
      };
    } else if (marker === 0xff52) {
      const c: Style = { scod: b[p], progression: b[p + 1], layers: d.getUint16(p + 2), colours: b[p + 4], ...blocksAt(p + 5, (b[p] & 1) === 1) };
      if (tile) tile.cod = c;
      else cod = c;
    } else if (marker === 0xff53) (tile?.coc ?? coc).set(index(p), blocksAt(p + wide() + 1, (b[p + wide()] & 1) === 1));
    else if (marker === 0xff5c) {
      if (tile) tile.qcd = quantAt(p, end);
      else qcd = quantAt(p, end);
    } else if (marker === 0xff5d) (tile?.qcc ?? qcc).set(index(p), quantAt(p + wide(), end));
    else if (marker === 0xff5f) {
      if (tile) tile.poc = [...(tile.poc ?? []), ...pocAt(p, end)];
      else poc = pocAt(p, end);
    } else if (marker === 0xff61) tile?.headers.push(b.subarray(p + 1, end));
    else if (marker === 0xff60) throw new Error("JPEG 2000 with its packet headers in the main header is not read");
    else if (marker === 0xff50) throw new Error("high-throughput JPEG 2000 is not read");
    else if (marker === 0xff90) {
      const id = d.getUint16(p);
      partAt = at;
      partEnd = at + d.getUint32(p + 2);
      tile = tiles.get(id);
      if (tile === undefined) tiles.set(id, (tile = { coc: new Map(), qcc: new Map(), parts: [], headers: [] }));
    }
    at = end;
  }
  if (siz === undefined || cod === undefined || qcd === undefined) throw new Error("the JPEG 2000 image is damaged");
  const [first] = siz.parts;
  const n = siz.parts.length;
  // Colours held at a part of the size (chroma) are repeated to that of the finest.
  const [dx, dy] = [Math.min(...siz.parts.map((c) => c.dx)), Math.min(...siz.parts.map((c) => c.dy))];
  if (siz.parts.some((c) => c.dx < 1 || c.dy < 1 || c.dx % dx !== 0 || c.dy % dy !== 0)) throw new Error("the JPEG 2000 image is damaged");
  const [ox, oy] = [up(siz.x0, dx), up(siz.y0, dy)];
  const [width, height] = [up(siz.x1, dx) - ox, up(siz.y1, dy) - oy];
  if (!(width > 0 && height > 0 && width * height * n < 2 ** 28 && siz.tw > 0 && siz.th > 0)) throw new Error("the JPEG 2000 image is damaged");
  const out = new Int32Array(width * height * n);
  const tilesAcross = up(siz.x1 - siz.tx, siz.tw);
  for (const [id, t] of tiles) {
    const [px, py] = [id % tilesAcross, Math.floor(id / tilesAcross)];
    const box = [Math.max(siz.tx + px * siz.tw, siz.x0), Math.max(siz.ty + py * siz.th, siz.y0), Math.min(siz.tx + (px + 1) * siz.tw, siz.x1), Math.min(siz.ty + (py + 1) * siz.th, siz.y1)];
    const main = t.cod ?? cod;
    const styles = siz.parts.map((_c, i) => ({ ...main, ...(t.coc.get(i) ?? (t.cod === undefined ? coc.get(i) : undefined) ?? {}) }));
    const quants = siz.parts.map((_c, i) => t.qcc.get(i) ?? t.qcd ?? qcc.get(i) ?? qcd!);
    const parts = siz.parts.map((c, i) => resolutionsOf(box.map((v, k) => up(v, k & 1 ? c.dy : c.dx)), styles[i], quants[i], c.bits));
    readPackets(t.parts, t.headers, parts, styles, siz, box, t.poc ?? poc);
    const planes = parts.map((rs, i) => {
      for (const r of rs) for (const [k, band] of r.bands.entries()) for (const precinct of r.precincts[k]) for (const block of precinct.blocks) decodeBlock(block, band, styles[i]);
      return wavelet(rs, styles[i].reversible);
    });
    if (main.colours === 1 && n >= 3 && planes[1].length === planes[0].length && planes[2].length === planes[0].length) {
      const [y, u, v] = planes;
      for (let i = 0; i < y.length; ++i) {
        const [a, c, e] = [y[i], u[i], v[i]];
        if (styles[0].reversible) {
          const g = a - ((c + e) >> 2);
          [y[i], u[i], v[i]] = [e + g, g, c + g];
        } else [y[i], u[i], v[i]] = [a + 1.402 * e, a - 0.344136 * c - 0.714136 * e, a + 1.772 * c];
      }
    }
    planes.forEach((plane, c) => {
      const { bits, signed } = siz!.parts[c];
      const middle = signed ? 0 : 2 ** (bits - 1);
      const [lo, hi] = signed ? [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1] : [0, 2 ** bits - 1];
      const { x0, y0, x1 } = parts[c][parts[c].length - 1];
      const across = x1 - x0;
      const [rx, ry] = [siz!.parts[c].dx / dx, siz!.parts[c].dy / dy];
      for (let i = 0; i < plane.length; ++i) {
        const r = Math.round(plane[i]) + middle;
        const v = r < lo ? lo : r > hi ? hi : r;
        const [x, y] = [(x0 + (i % across)) * rx - ox, (y0 + Math.floor(i / across)) * ry - oy];
        if (rx === 1 && ry === 1) out[(y * width + x) * n + c] = v;
        else for (let q = Math.max(0, y); q < Math.min(height, y + ry); ++q) for (let p = Math.max(0, x); p < Math.min(width, x + rx); ++p) out[(q * width + p) * n + c] = v;
      }
    });
  }
  return { width, height, samples: n, bits: first.bits, signed: first.signed, transformed: n >= 3 && cod.colours === 1, values: out };
}

/** A component of a tile: its resolutions, coarsest first, their bands, precincts and code blocks (B.5 to B.7). */
function resolutionsOf(tc: number[], style: Style, quant: Quant, bits: number): Resolution[] {
  const n = style.levels;
  return Array.from({ length: n + 1 }, (_v, r) => {
    const scale = 2 ** (n - r);
    const [x0, y0, x1, y1] = tc.map((v) => up(v, scale));
    const [ppx, ppy] = style.precincts[r];
    const [pw, ph] = [2 ** ppx, 2 ** ppy];
    const across = x1 > x0 ? up(x1, pw) - Math.floor(x0 / pw) : 0;
    const down = y1 > y0 ? up(y1, ph) - Math.floor(y0 / ph) : 0;
    const bands = (r === 0 ? [0] : [1, 2, 3]).map((kind): Band => {
      const nb = r === 0 ? n : n - r + 1;
      const [xo, yo] = [kind & 1, kind >> 1];
      const half = nb > 0 ? 2 ** (nb - 1) : 0;
      const [bx0, by0, bx1, by1] = tc.map((v, k) => up(v - half * (k & 1 ? yo : xo), 2 ** nb));
      const at = r === 0 ? 0 : 3 * (r - 1) + kind;
      // (Steps derived from the first: one exponent for all, less a level's worth each.)
      const [e, m] = quant.style === 1 ? [quant.steps[0][0] - (r === 0 ? 0 : r - 1), quant.steps[0][1]] : quant.steps[at];
      const gain = kind === 0 ? 0 : kind === 3 ? 2 : 1;
      const size = (bx1 - bx0) * (by1 - by0);
      return { kind, x0: bx0, y0: by0, x1: bx1, y1: by1, planes: quant.guard + e - 1, step: style.reversible ? 1 : 2 ** (bits + gain - e) * (1 + m / 2048), data: style.reversible ? new Int32Array(size) : new Float32Array(size) };
    });
    const [bpx, bpy] = r === 0 ? [ppx, ppy] : [ppx - 1, ppy - 1];
    const [cw, ch] = [2 ** Math.min(style.xcb, bpx), 2 ** Math.min(style.ycb, bpy)];
    const precincts = bands.map((band) =>
      Array.from({ length: across * down }, (_p, i): Precinct => {
        const [w, h] = [2 ** bpx, 2 ** bpy];
        const [px, py] = [Math.floor(x0 / pw) + (i % across), Math.floor(y0 / ph) + Math.floor(i / across)];
        const [a, c, e, f] = [Math.max(band.x0, px * w), Math.max(band.y0, py * h), Math.min(band.x1, (px + 1) * w), Math.min(band.y1, (py + 1) * h)];
        const blocks: Block[] = [];
        if (e <= a || f <= c) return { wide: 0, tall: 0, blocks, inclusion: new TagTree(0, 0), zero: new TagTree(0, 0) };
        const [i0, j0, i1, j1] = [Math.floor(a / cw), Math.floor(c / ch), up(e, cw), up(f, ch)];
        for (let j = j0; j < j1; ++j) for (let k = i0; k < i1; ++k) blocks.push({ x0: Math.max(a, k * cw), y0: Math.max(c, j * ch), x1: Math.min(e, (k + 1) * cw), y1: Math.min(f, (j + 1) * ch), included: false, zeros: 0, length: 3, passes: 0, parts: [] });
        return { wide: i1 - i0, tall: j1 - j0, blocks, inclusion: new TagTree(i1 - i0, j1 - j0), zero: new TagTree(i1 - i0, j1 - j0) };
      }),
    );
    return { x0, y0, x1, y1, bands, across, down, ppx, ppy, precincts };
  });
}

interface Progress {
  r0: number;
  c0: number;
  l1: number;
  r1: number;
  c1: number;
  order: number;
}

/** The packets in the order they were written (B.12), each a layer of one precinct. */
function* sequence(parts: Resolution[][], styles: Style[], siz: Size, box: number[], given: Progress[] | undefined): Generator<[c: number, r: number, p: number]> {
  const deepest = Math.max(...parts.map((p) => p.length));
  const done = new Map<string, number>();
  /** The next layer of a precinct, if it is `l` (with changes of order, some have been given already). */
  const take = function* (l: number, c: number, r: number, p: number): Generator<[number, number, number]> {
    const key = `${c},${r},${p}`;
    if ((done.get(key) ?? 0) !== l) return;
    done.set(key, l + 1);
    yield [c, r, p];
  };
  for (const o of given ?? [{ r0: 0, c0: 0, l1: styles[0].layers, r1: deepest, c1: parts.length, order: styles[0].progression }]) {
    const cs = parts.map((_v, i) => i).slice(o.c0, o.c1);
    const rs = Array.from({ length: Math.min(o.r1, deepest) - o.r0 }, (_v, i) => o.r0 + i);
    const ls = Array.from({ length: Math.min(o.l1, styles[0].layers) }, (_v, i) => i);
    const count = (c: number, r: number) => (parts[c][r] === undefined ? 0 : parts[c][r].across * parts[c][r].down);
    /** Where a precinct begins on the image's own grid. */
    const begins = (c: number, r: number, p: number): [number, number] => {
      const res = parts[c][r];
      const scale = 2 ** (parts[c].length - 1 - r);
      const x = (Math.floor(res.x0 / 2 ** res.ppx) + (p % res.across)) * 2 ** res.ppx * scale * siz.parts[c].dx;
      const y = (Math.floor(res.y0 / 2 ** res.ppy) + Math.floor(p / res.across)) * 2 ** res.ppy * scale * siz.parts[c].dy;
      return [Math.max(x, box[0]), Math.max(y, box[1])];
    };
    const placed = (c: number, r: number) => Array.from({ length: count(c, r) }, (_v, p) => ({ c, r, p, at: begins(c, r, p) }));
    if (o.order === 0) {
      for (const l of ls) for (const r of rs) for (const c of cs) for (let p = 0; p < count(c, r); ++p) yield* take(l, c, r, p);
    } else if (o.order === 1) {
      for (const r of rs) for (const l of ls) for (const c of cs) for (let p = 0; p < count(c, r); ++p) yield* take(l, c, r, p);
    } else {
      // By place: sorted once, rather than walked over the image.
      const groups = o.order === 2 ? rs.map((r) => cs.flatMap((c) => placed(c, r))) : o.order === 3 ? [cs.flatMap((c) => rs.flatMap((r) => placed(c, r)))] : cs.map((c) => rs.flatMap((r) => placed(c, r)));
      for (const g of groups) {
        g.sort((a, b) => a.at[1] - b.at[1] || a.at[0] - b.at[0] || (o.order === 2 ? a.c - b.c || a.p - b.p : a.c - b.c || a.r - b.r || a.p - b.p));
        for (const x of g) for (const l of ls) yield* take(l, x.c, x.r, x.p);
      }
    }
  }
}

function readPackets(chunks: Uint8Array[], headers: Uint8Array[], parts: Resolution[][], styles: Style[], siz: Size, box: number[], poc: Progress[] | undefined): void {
  const join = (a: Uint8Array[]) => {
    if (a.length === 1) return a[0];
    const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
    let at = 0;
    for (const x of a) {
      out.set(x, at);
      at += x.length;
    }
    return out;
  };
  const body = join(chunks);
  // The packets' headers may be kept apart from what they head.
  const apart = headers.length > 0;
  const head = apart ? join(headers) : body;
  let [at, hat] = [0, 0];
  let [buffer, have, last] = [0, 0, 0];
  const bit = () => {
    if (have === 0) {
      buffer = head[hat++] ?? 0;
      have = last === 0xff ? 7 : 8;
      last = buffer;
    }
    return (buffer >> --have) & 1;
  };
  const take = (n: number) => {
    let v = 0;
    for (let i = 0; i < n; ++i) v = v * 2 + bit();
    return v;
  };
  const layerOf = new Map<Resolution, Int32Array>();
  for (const [c, r, p] of sequence(parts, styles, siz, box, poc)) {
    if (!apart) hat = at;
    if (hat >= head.length) return;
    const res = parts[c][r];
    let layers = layerOf.get(res);
    if (layers === undefined) layerOf.set(res, (layers = new Int32Array(res.across * res.down)));
    const layer = layers[p]++;
    const style = styles[c];
    if (head[hat] === 0xff && head[hat + 1] === 0x91) hat += 6;
    else if (apart && body[at] === 0xff && body[at + 1] === 0x91) at += 6;
    [have, last] = [0, 0];
    const wanted: { block: Block; passes: number; length: number }[] = [];
    if (bit()) {
      for (const band of res.precincts) {
        const own = band[p];
        for (let i = 0; i < own.blocks.length; ++i) {
          const block = own.blocks[i];
          const [x, y] = [i % own.wide, Math.floor(i / own.wide)];
          if (block.included ? !bit() : !own.inclusion.under(x, y, layer + 1, bit)) continue;
          if (!block.included) {
            block.included = true;
            block.zeros = own.zero.value(x, y, bit);
          }
          let passes = 1;
          if (bit()) {
            passes = 2;
            if (bit()) {
              passes = 3 + take(2);
              if (passes === 6) {
                passes = 6 + take(5);
                if (passes === 37) passes = 37 + take(7);
              }
            }
          }
          while (bit()) ++block.length;
          // Where the coder ends after some of the passes, each such run has a length of its own.
          for (let left = passes, from = block.passes; left > 0; ) {
            const run = Math.min(left, runOf(from, style.block));
            wanted.push({ block, passes: run, length: take(block.length + Math.floor(Math.log2(run))) });
            left -= run;
            from += run;
          }
          block.passes += passes;
        }
      }
    }
    // The header ends on a whole byte, and one of ones is followed by a stuffed bit.
    if (last === 0xff && have === 0) ++hat;
    if (head[hat] === 0xff && head[hat + 1] === 0x92) hat += 2;
    if (!apart) at = hat;
    for (const w of wanted) {
      w.block.parts.push({ passes: w.passes, bytes: body.subarray(at, at + w.length) });
      at += w.length;
    }
  }
}

/** How many passes from pass `from` on go to one ending of the coder: all of them, each one, or (bypass) by turns. */
function runOf(from: number, style: number): number {
  if (style & 4) return 1;
  if (style & 1) {
    // The first ten together; then the two raw passes, and the clean-up one, each run its own.
    if (from < 10) return 10 - from;
    return (from - 10) % 3 === 0 ? 2 : (from - 10) % 3 === 1 ? 1 : 1;
  }
  return Infinity;
}

// The MQ coder's states (T.800, table C.2): the probability, and the state after a more or a less likely one.
const QE = [0x5601, 0x3401, 0x1801, 0x0ac1, 0x0521, 0x0221, 0x5601, 0x5401, 0x4801, 0x3801, 0x3001, 0x2401, 0x1c01, 0x1601, 0x5601, 0x5401, 0x5101, 0x4801, 0x3801, 0x3401, 0x3001, 0x2801, 0x2401, 0x2201, 0x1c01, 0x1801, 0x1601, 0x1401, 0x1201, 0x1101, 0x0ac1, 0x09c1, 0x08a1, 0x0521, 0x0441, 0x02a1, 0x0221, 0x0141, 0x0111, 0x0085, 0x0049, 0x0025, 0x0015, 0x0009, 0x0005, 0x0001, 0x5601];
const MORE = [1, 2, 3, 4, 5, 38, 7, 8, 9, 10, 11, 12, 13, 29, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 45, 46];
const LESS = [1, 6, 9, 12, 29, 33, 6, 14, 14, 14, 17, 18, 20, 21, 14, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 46];
const FLIPS = new Set([0, 6, 14]);

class Mq {
  private a = 0x8000;
  private c: number;
  private ct = 0;
  private at = 0;
  constructor(
    private readonly b: Uint8Array,
    private readonly state: Uint8Array,
    private readonly sense: Uint8Array,
  ) {
    this.c = (b.length > 0 ? b[0] : 0xff) << 16;
    this.byte();
    this.c <<= 7;
    this.ct -= 7;
  }
  private byte(): void {
    const { b } = this;
    const own = this.at < b.length ? b[this.at] : 0xff;
    const next = this.at + 1 < b.length ? b[this.at + 1] : 0xff;
    if (own === 0xff) {
      if (next > 0x8f) {
        this.c += 0xff00;
        this.ct = 8;
      } else {
        ++this.at;
        this.c += next << 9;
        this.ct = 7;
      }
    } else {
      ++this.at;
      this.c += next << 8;
      this.ct = 8;
    }
  }
  decode(cx: number): number {
    const s = this.state[cx];
    const q = QE[s];
    let bit = this.sense[cx];
    this.a -= q;
    if (((this.c >>> 16) & 0xffff) < q) {
      // The lower part: the less likely, unless the parts have changed places.
      if (this.a < q) this.state[cx] = MORE[s];
      else {
        bit = 1 - bit;
        if (FLIPS.has(s)) this.sense[cx] = bit;
        this.state[cx] = LESS[s];
      }
      this.a = q;
    } else {
      this.c -= q << 16;
      if (this.a & 0x8000) return bit;
      if (this.a < q) {
        bit = 1 - bit;
        if (FLIPS.has(s)) this.sense[cx] = bit;
        this.state[cx] = LESS[s];
      } else this.state[cx] = MORE[s];
    }
    do {
      if (this.ct === 0) this.byte();
      this.a <<= 1;
      this.c <<= 1;
      --this.ct;
    } while ((this.a & 0x8000) === 0);
    return bit;
  }
}

/** Bits as they are (the bypass): after a byte of ones, seven. */
class Raw {
  private at = 0;
  private buffer = 0;
  private have = 0;
  constructor(private readonly b: Uint8Array) {}
  bit(): number {
    if (this.have === 0) {
      const before = this.buffer;
      this.buffer = this.at < this.b.length ? this.b[this.at++] : 0xff;
      this.have = before === 0xff ? 7 : 8;
    }
    return (this.buffer >> --this.have) & 1;
  }
}

/** The context of a value not yet significant, by its band and how many neighbours are: beside, above and below, at the corners (table D.1). */
const ZERO = [0, 1, 2, 3].map((kind) => {
  const t = new Uint8Array(45);
  for (let h = 0; h < 3; ++h) {
    for (let v = 0; v < 3; ++v) {
      for (let d = 0; d < 5; ++d) {
        let c: number;
        if (kind === 3) {
          const hv = h + v;
          c = d >= 3 ? 8 : d === 2 ? (hv >= 1 ? 7 : 6) : d === 1 ? (hv >= 2 ? 5 : hv === 1 ? 4 : 3) : hv >= 2 ? 2 : hv;
        } else {
          const [a, b] = kind === 1 ? [v, h] : [h, v];
          c = a === 2 ? 8 : a === 1 ? (b >= 1 ? 7 : d >= 1 ? 6 : 5) : b === 2 ? 4 : b === 1 ? 3 : d >= 2 ? 2 : d;
        }
        t[h * 15 + v * 5 + d] = c;
      }
    }
  }
  return t;
});

const [SIG, NEG, SEEN, REFINED] = [1, 2, 4, 8];

function decodeBlock(block: Block, band: Band, style: Style): void {
  if (block.parts.length === 0) return;
  const [w, h] = [block.x1 - block.x0, block.y1 - block.y0];
  const wide = w + 2;
  const flags = new Uint8Array(wide * (h + 2));
  const mag = new Int32Array(w * h);
  /** The lowest plane each value was coded to. */
  const low = new Uint8Array(w * h);
  const state = new Uint8Array(19);
  const sense = new Uint8Array(19);
  const reset = () => {
    state.fill(0);
    sense.fill(0);
    state[0] = 4;
    state[17] = 3;
    state[18] = 46;
  };
  reset();
  const zero = ZERO[band.kind];
  const causal = (style.block & 8) !== 0;
  let plane = band.planes - 1 - block.zeros;
  let kind = 2;
  let mq: Mq | undefined;
  let raw: Raw | undefined;
  /** Neighbours that are significant, as an index into the table; `last`: the row below belongs to the next stripe and is not looked at. */
  const around = (f: number, last: boolean) => {
    const hh = (flags[f - 1] & 1) + (flags[f + 1] & 1);
    const vv = (flags[f - wide] & 1) + (last ? 0 : flags[f + wide] & 1);
    const dd = (flags[f - wide - 1] & 1) + (flags[f - wide + 1] & 1) + (last ? 0 : (flags[f + wide - 1] & 1) + (flags[f + wide + 1] & 1));
    return hh * 15 + vv * 5 + dd;
  };
  const sign = (f: number, last: boolean): number => {
    if (raw) return raw.bit();
    const one = (g: number) => (flags[g] & SIG ? (flags[g] & NEG ? -1 : 1) : 0);
    const hh = Math.max(-1, Math.min(1, one(f - 1) + one(f + 1)));
    const vv = Math.max(-1, Math.min(1, one(f - wide) + (last ? 0 : one(f + wide))));
    const flip = hh < 0 || (hh === 0 && vv < 0) ? 1 : 0;
    const [a, b] = flip ? [-hh, -vv] : [hh, vv];
    return mq!.decode(a === 1 ? 12 + b : 9 + b) ^ flip;
  };
  const found = (f: number, i: number, last: boolean) => {
    flags[f] |= SIG | (sign(f, last) ? NEG : 0);
    mag[i] = 1 << plane;
    low[i] = plane;
  };
  for (const part of joined(block.parts, style.block)) {
    const bypass = (style.block & 1) !== 0 && part.from >= 10 && kind !== 2;
    raw = bypass ? new Raw(part.bytes) : undefined;
    mq = bypass ? undefined : new Mq(part.bytes, state, sense);
    for (let pass = 0; pass < part.passes && plane >= 0; ++pass) {
      for (let y0 = 0; y0 < h; y0 += 4) {
        const y1 = Math.min(h, y0 + 4);
        for (let x = 0; x < w; ++x) {
          let y = y0;
          if (kind === 2 && y1 - y0 === 4) {
            // Four together with nothing near them: one decision for all.
            let none = true;
            for (let k = y0; k < y1 && none; ++k) {
              const f = (k + 1) * wide + x + 1;
              none = (flags[f] & (SIG | SEEN)) === 0 && around(f, causal && k === y1 - 1) === 0;
            }
            if (none) {
              if (mq!.decode(17) === 0) continue;
              y = y0 + (mq!.decode(18) << 1);
              y += mq!.decode(18);
              found((y + 1) * wide + x + 1, y * w + x, causal && y === y1 - 1);
              ++y;
            }
          }
          for (; y < y1; ++y) {
            const f = (y + 1) * wide + x + 1;
            const i = y * w + x;
            const last = causal && y === y1 - 1;
            const own = flags[f];
            if (kind === 0) {
              if (own & SIG) continue;
              const near = around(f, last);
              if (near === 0) continue;
              flags[f] |= SEEN;
              if (raw ? raw.bit() : mq!.decode(zero[near])) found(f, i, last);
            } else if (kind === 1) {
              if ((own & SIG) === 0 || own & SEEN) continue;
              const bit = raw ? raw.bit() : mq!.decode(own & REFINED ? 16 : around(f, last) > 0 ? 15 : 14);
              flags[f] |= REFINED;
              mag[i] |= bit << plane;
              low[i] = plane;
            } else if ((own & (SIG | SEEN)) === 0 && mq!.decode(zero[around(f, last)])) found(f, i, last);
          }
        }
      }
      if (kind === 2) {
        if (style.block & 32) for (let k = 0; k < 4; ++k) mq!.decode(18);
        for (let i = 0; i < flags.length; ++i) flags[i] &= ~SEEN;
        --plane;
      }
      kind = (kind + 1) % 3;
      if (style.block & 2) reset();
    }
  }
  const across = band.x1 - band.x0;
  const { step, data } = band;
  const exact = data instanceof Int32Array;
  for (let y = 0, i = 0; y < h; ++y) {
    let to = (block.y0 - band.y0 + y) * across + block.x0 - band.x0;
    for (let x = 0; x < w; ++x, ++i, ++to) {
      if (mag[i] === 0) continue;
      // What was not coded lies in the middle of what it can be.
      const v = exact ? mag[i] + (low[i] > 0 ? 1 << (low[i] - 1) : 0) : (mag[i] + 0.5 * (1 << low[i])) * step;
      data[to] = flags[(y + 1) * wide + x + 1] & NEG ? -v : v;
    }
  }
}

/** A block's coded bytes by the coder's endings: layers add to one until it ends. */
function joined(parts: Block["parts"], style: number): { passes: number; from: number; bytes: Uint8Array }[] {
  const out: { passes: number; from: number; pieces: Uint8Array[] }[] = [];
  let from = 0;
  let room = 0;
  for (const p of parts) {
    if (room <= 0) {
      out.push({ passes: 0, from, pieces: [] });
      room = runOf(from, style);
    }
    const last = out[out.length - 1];
    last.passes += p.passes;
    last.pieces.push(p.bytes);
    from += p.passes;
    room -= p.passes;
  }
  return out.map(({ passes, from: f, pieces }) => {
    const bytes = new Uint8Array(pieces.reduce((n, x) => n + x.length, 0));
    let at = 0;
    for (const x of pieces) {
      bytes.set(x, at);
      at += x.length;
    }
    return { passes, from: f, bytes };
  });
}

/** One line's wavelet undone in place: `a` holds low and high by turns, from place `start` on, with 4 more at each end. */
function lift(a: Float32Array | Int32Array, start: number, n: number, reversible: boolean): void {
  const P = 4;
  if (n === 1) {
    if (start & 1) a[P] /= 2;
    return;
  }
  // The ends mirrored.
  for (let k = 1; k <= P; ++k) {
    const m = 2 * (n - 1);
    a[P - k] = a[P + (k % m > n - 1 ? m - (k % m) : k % m)];
    const e = (n - 1 + k) % m;
    a[P + n - 1 + k] = a[P + (e > n - 1 ? m - e : e)];
  }
  const end = P + n;
  const even = (from: number) => from + ((from - P + start) & 1);
  const odd = (from: number) => from + (1 - ((from - P + start) & 1));
  if (reversible) {
    for (let i = even(P - 1); i < end + 1; i += 2) a[i] -= (a[i - 1] + a[i + 1] + 2) >> 2;
    for (let i = odd(P); i < end; i += 2) a[i] += (a[i - 1] + a[i + 1]) >> 1;
    return;
  }
  const [alpha, beta, gamma, delta, K] = [-1.586134342059924, -0.052980118572961, 0.882911075530934, 0.443506852043971, 1.230174104914001];
  for (let i = 0; i < end + P; ++i) a[i] *= (i - P + start) & 1 ? 1 / K : K;
  for (let i = even(P - 3); i < end + 3; i += 2) a[i] -= delta * (a[i - 1] + a[i + 1]);
  for (let i = odd(P - 2); i < end + 2; i += 2) a[i] -= gamma * (a[i - 1] + a[i + 1]);
  for (let i = even(P - 1); i < end + 1; i += 2) a[i] -= beta * (a[i - 1] + a[i + 1]);
  for (let i = odd(P); i < end; i += 2) a[i] -= alpha * (a[i - 1] + a[i + 1]);
}

/** A component from its bands: each resolution from the one below it and three bands (F.3). */
function wavelet(rs: Resolution[], reversible: boolean): Float32Array | Int32Array {
  const make = (n: number) => (reversible ? new Int32Array(n) : new Float32Array(n));
  let below = rs[0].bands[0].data;
  for (let r = 1; r < rs.length; ++r) {
    const { x0, y0, x1, y1, bands } = rs[r];
    const [w, h] = [x1 - x0, y1 - y0];
    const out = make(w * h);
    if (w === 0 || h === 0) {
      below = out;
      continue;
    }
    const lower = rs[r - 1];
    // The four put by turns: even places low, odd ones high.
    const spread = (data: Float32Array | Int32Array, bx0: number, by0: number, bx1: number, xo: number, yo: number) => {
      const across = bx1 - bx0;
      for (let i = 0; i < data.length; ++i) out[(2 * (by0 + Math.floor(i / across)) + yo - y0) * w + 2 * (bx0 + (i % across)) + xo - x0] = data[i];
    };
    spread(below, lower.x0, lower.y0, lower.x1, 0, 0);
    for (const b of bands) spread(b.data, b.x0, b.y0, b.x1, b.kind & 1, b.kind >> 1);
    const row = make(w + 8);
    for (let y = 0; y < h; ++y) {
      row.set(out.subarray(y * w, (y + 1) * w), 4);
      lift(row, x0, w, reversible);
      out.set(row.subarray(4, 4 + w), y * w);
    }
    const column = make(h + 8);
    for (let x = 0; x < w; ++x) {
      for (let y = 0; y < h; ++y) column[4 + y] = out[y * w + x];
      lift(column, y0, h, reversible);
      for (let y = 0; y < h; ++y) out[y * w + x] = column[4 + y];
    }
    below = out;
  }
  return below;
}
