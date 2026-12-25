/** Numbers from the bytes of a file: apart from ./examine.ts, so that a reader of files needs no more than this. */
import { halfToNumber } from "./drawn.js";

export const WIDTH: Record<string, number> = { bool: 1, uint8: 1, int8: 1, uint16: 2, int16: 2, float16: 2, uint32: 4, int32: 4, float32: 4, uint64: 8, int64: 8, float64: 8 };

/** Numbers as they are stored. */
export function numbersOf(raw: Uint8Array, type: string, big: boolean): Float64Array {
  const width = WIDTH[type];
  const n = Math.floor(raw.length / width);
  const view = new DataView(raw.buffer, raw.byteOffset, n * width);
  const out = new Float64Array(n);
  const get: Record<string, (at: number) => number> = {
    bool: (i) => view.getUint8(i),
    uint8: (i) => view.getUint8(i),
    int8: (i) => view.getInt8(i),
    uint16: (i) => view.getUint16(i, !big),
    int16: (i) => view.getInt16(i, !big),
    float16: (i) => halfToNumber(view.getUint16(i, !big)),
    uint32: (i) => view.getUint32(i, !big),
    int32: (i) => view.getInt32(i, !big),
    float32: (i) => view.getFloat32(i, !big),
    uint64: (i) => Number(view.getBigUint64(i, !big)),
    int64: (i) => Number(view.getBigInt64(i, !big)),
    float64: (i) => view.getFloat64(i, !big),
  };
  const at = get[type];
  for (let i = 0; i < n; ++i) out[i] = at(i * width);
  return out;
}
