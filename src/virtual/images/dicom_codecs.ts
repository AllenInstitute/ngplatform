/** The ways DICOM compresses pixels, each undone to the values as an uncompressed file holds them (little-endian, colours side by side). */
import { decodeJpeg } from "./codecs/jpeg.js";
import { decodeJpeg2000 } from "./codecs/jpeg2000.js";
import { decodeJpegLs } from "./codecs/jpeg_ls.js";
import type { PixelFormat } from "./dicom_series.js";

export interface Plain {
  bytes: Uint8Array;
  /** What the colours are, where the compressed data say so themselves: that goes before the file's photometric interpretation. */
  colours?: "rgb" | "ybr";
}

type Codec = (bytes: Uint8Array, format: PixelFormat) => Plain;

/** Decoded values as the file's own type, little-endian. */
function asFile(values: ArrayLike<number>, d: { width: number; height: number; samples: number }, f: PixelFormat): Uint8Array {
  if (d.width !== f.cols || d.height !== f.rows || d.samples !== f.samples) throw new Error(`the compressed picture is ${d.width} × ${d.height} × ${d.samples}, not ${f.cols} × ${f.rows} × ${f.samples} as the file says`);
  if (f.allocated === 8) return Uint8Array.from(values);
  return new Uint8Array(f.allocated === 16 ? Uint16Array.from(values).buffer : Int32Array.from(values).buffer);
}

const jpeg: Codec = (b, f) => {
  const d = decodeJpeg(b);
  return { bytes: asFile(d.data, d, f), ...(d.samples === 3 && d.transform !== undefined ? { colours: d.transform === 0 ? "rgb" : "ybr" } : {}) };
};
const jpegLs: Codec = (b, f) => {
  const d = decodeJpegLs(b);
  return { bytes: asFile(d.data, d, f) };
};
const jpeg2000: Codec = (b, f) => {
  const d = decodeJpeg2000(b);
  return { bytes: asFile(d.values, d, f), ...(d.transformed ? { colours: "rgb" } : {}) };
};

const CODECS: Record<string, Codec> = {
  "1.2.840.10008.1.2.5": (b, f) => ({ bytes: runLength(b, f) }),
  "1.2.840.10008.1.2.4.50": jpeg,
  "1.2.840.10008.1.2.4.51": jpeg,
  "1.2.840.10008.1.2.4.57": jpeg,
  "1.2.840.10008.1.2.4.70": jpeg,
  "1.2.840.10008.1.2.4.80": jpegLs,
  "1.2.840.10008.1.2.4.81": jpegLs,
  "1.2.840.10008.1.2.4.90": jpeg2000,
  "1.2.840.10008.1.2.4.91": jpeg2000,
};
const NAMES: Record<string, string> = {
  "1.2.840.10008.1.2.4.55": "progressive JPEG",
  "1.2.840.10008.1.2.4.201": "high-throughput JPEG 2000",
  "1.2.840.10008.1.2.4.202": "high-throughput JPEG 2000",
  "1.2.840.10008.1.2.4.203": "high-throughput JPEG 2000",
  "1.2.840.10008.1.2.4.100": "MPEG-2 video",
  "1.2.840.10008.1.2.4.102": "H.264 video",
  "1.2.840.10008.1.2.4.110": "JPEG XL",
};

/** Undoes a frame's compression. */
export function decompress(syntax: string, bytes: Uint8Array, format: PixelFormat): Plain {
  const codec = CODECS[syntax];
  if (codec === undefined) throw new Error(`pixels compressed as ${NAMES[syntax] ?? syntax} are not read`);
  return codec(bytes, format);
}

/** Whether pixels written so can be read. */
export const reads = (syntax: string): boolean => syntax in CODECS;
export const codecName = (syntax: string): string => NAMES[syntax] ?? syntax;

/** RLE (PS3.5 annex G): a run-length coded segment for each byte of each colour, the highest byte first. */
function runLength(b: Uint8Array, f: PixelFormat): Uint8Array {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const size = f.allocated / 8;
  const n = f.rows * f.cols;
  const count = d.getUint32(0, true);
  if (count !== size * f.samples) throw new Error(`the RLE frame has ${count} parts, not ${size * f.samples}`);
  const out = new Uint8Array(n * size * f.samples);
  for (let s = 0; s < count; ++s) {
    let at = d.getUint32(4 + 4 * s, true);
    const end = s + 1 < count ? d.getUint32(8 + 4 * s, true) : b.length;
    const stride = size * f.samples;
    let to = Math.floor(s / size) * size + (size - 1 - (s % size));
    let left = n;
    while (at < end && left > 0) {
      const c = b[at++];
      if (c === 128) continue;
      let run = Math.min(left, c < 128 ? c + 1 : 257 - c);
      left -= run;
      if (c < 128) for (; run > 0; --run, to += stride) out[to] = b[at++];
      else for (const v = b[at++]; run > 0; --run, to += stride) out[to] = v;
    }
  }
  return out;
}
