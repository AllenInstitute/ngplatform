/** A DICOM frame's bytes as numbers. */
import type { PixelFormat } from "./dicom_series.js";

export type Values = Uint8Array | Int8Array | Uint16Array | Int16Array | Uint32Array | Int32Array | Float32Array | Float64Array;

/** A frame's values as numbers of the file's type, its unused bits (which may hold an overlay) put right. `frame`: which of the file's it is. */
export function numbersOf(bytes: Uint8Array, f: PixelFormat, little: boolean, frame = 0): Values {
  const n = f.rows * f.cols * f.samples;
  if (f.allocated === 1) {
    // One frame's bits follow another's, wherever in a byte they end.
    const skip = (frame * n) & 7;
    const out = new Uint8Array(n);
    for (let i = 0, k = skip; i < n; ++i, ++k) out[i] = (bytes[k >> 3] >> (k & 7)) & 1;
    return out;
  }
  const size = f.allocated / 8;
  const own = new Uint8Array(n * size);
  // (Of a file cut short, the rest stays empty.)
  own.set(bytes.subarray(0, own.length));
  if (!little && size > 1) for (let i = 0; i < own.length; i += size) own.subarray(i, i + size).reverse();
  const b = own.buffer;
  if (f.float) return size === 8 ? new Float64Array(b) : new Float32Array(b);
  const v: Values = size === 1 ? (f.signed ? new Int8Array(b) : own) : size === 2 ? (f.signed ? new Int16Array(b) : new Uint16Array(b)) : size === 4 ? (f.signed ? new Int32Array(b) : new Uint32Array(b)) : new Float64Array(0);
  if (v.length !== n) throw new Error(`values of ${f.allocated} bits are not read`);
  if (f.stored < f.allocated && f.stored > 0) {
    const up = 32 - 1 - f.high;
    const down = 32 - f.stored;
    if (f.signed) for (let i = 0; i < n; ++i) v[i] = (v[i] << up) >> down;
    else for (let i = 0; i < n; ++i) v[i] = (v[i] << up) >>> down;
  }
  return v;
}
