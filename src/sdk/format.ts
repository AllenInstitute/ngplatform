/**
 * Numbers and tables as text, for plugins (and the shell):
 *
 *     import { csv, ticks } from "@ngplatform/sdk/format";
 */

/** A CSV field: quoted when it holds a comma, a quote or a line break. */
export function csvField(text: string): string {
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Rows as CSV text, a line break after each; numbers that are not finite are empty. */
export function csv(rows: (string | number)[][]): string {
  const cell = (v: string | number) => csvField(typeof v === "number" ? (Number.isFinite(v) ? String(v) : "") : v);
  return rows.map((r) => r.map(cell).join(",")).join("\n") + "\n";
}

/** About `count` round tick values (1, 2 or 5 × a power of ten apart) covering [lo, hi]. */
export function ticks(lo: number, hi: number, count = 4): number[] {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= raw * (1 - 1e-9)) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

/** Units of length and their millimetres, the largest first. */
const LENGTHS: [string, number][] = [
  ["m", 1e3],
  ["mm", 1],
  ["µm", 1e-3],
  ["nm", 1e-6],
];

/**
 * The unit a length in millimetres reads best in, and its millimetres: the
 * largest it is at least one of, as Neuroglancer's scale bar has it.
 */
export function lengthUnit(mm: number): [string, number] {
  return LENGTHS.find(([, size]) => Math.abs(mm) >= size) ?? LENGTHS[mm === 0 || !Number.isFinite(mm) ? 1 : 3];
}

/**
 * A length in millimetres, to three significant figures: "138 mm",
 * "1.25 mm", "250 µm", "400 nm".  Every length the app or a plugin shows is
 * written by this (or, measured, by `physicalText`), so that the same length
 * reads the same everywhere.  It takes the length alone, so that a list can
 * be written with `lengths.map(mmText)`.
 */
export function mmText(mm: number): string {
  return lengthText(mm, 3);
}

function lengthText(mm: number, digits: number): string {
  if (!Number.isFinite(mm)) return "–";
  // The unit goes by the number as shown: 0.9999 mm is "1 mm", not "1000 µm".
  const [unit, size] = lengthUnit(Number(mm.toPrecision(digits)));
  const v = mm / size;
  return `${Math.abs(v) >= 10 ** digits ? v.toFixed(0) : Number(v.toPrecision(digits))} ${unit}`;
}

/**
 * A length (power 1), an area (2) or a volume (3) in millimetres, to about
 * four significant figures; a volume the size of a person's brain in cm³.
 */
export function physicalText(mm: number, power: 1 | 2 | 3 = 1): string {
  if (power === 1) return lengthText(mm, 4);
  const sup = power === 2 ? "²" : "³";
  if (!Number.isFinite(mm)) return `– mm${sup}`;
  const a = Math.abs(mm);
  if (a === 0) return `0 mm${sup}`;
  const text = (name: string, size: number) => `${Number((mm / size ** power).toPrecision(4))} ${name}${sup}`;
  if (a >= 1e3 ** power) return text("m", 1e3);
  if (power === 3 && a >= 1e5) return text("cm", 10);
  // Squares and cubes grow fast: the largest unit whose tenth, squared or cubed, the value reaches.
  const [name, size] = LENGTHS.slice(1).find(([, size]) => a >= (size * 0.1) ** power) ?? LENGTHS[3];
  return text(name, size);
}

/** A size in bytes (powers of 1024): "1.5 TB", "2.0 GB", "350 MB", "12 KB". */
export function bytesText(bytes: number): string {
  if (bytes >= 2 ** 40) return `${(bytes / 2 ** 40).toFixed(1)} TB`;
  if (bytes >= 2 ** 30) return `${(bytes / 2 ** 30).toFixed(1)} GB`;
  if (bytes >= 2 ** 20) return `${(bytes / 2 ** 20).toFixed(0)} MB`;
  return `${Math.ceil(bytes / 2 ** 10)} KB`;
}

/**
 * A size as typed, in bytes (powers of 1024, as bytesText writes it):
 * "512 MB", "2 GB", "1.5g", "64 KiB"; a bare number is in MB.  Undefined
 * when the text is not a size.
 */
export function parseBytes(text: string): number | undefined {
  const m = /^\s*(\d+(?:\.\d*)?|\.\d+)\s*(?:([kmgt])(?:i?b)?|(b))?\s*$/i.exec(text);
  if (m === null) return undefined;
  const power = m[3] !== undefined ? 0 : "kmgt".indexOf((m[2] ?? "m").toLowerCase()) + 1;
  return Math.round(Number(m[1]) * 1024 ** power);
}

/**
 * An address in three parts, as a layer's source line shows it: where
 * (its schemes and host), the path between, and the end of the path (the
 * store's own name), with a pipeline after "|" kept on the end.
 * "zarr3://https://host/a/b/c.ome.zarr/" is where "zarr3://https://host",
 * path "/a/b/", name "c.ome.zarr/".
 */
export function splitAddress(url: string): { where: string; path: string; name: string } {
  const bar = url.indexOf("|");
  const address = bar < 0 ? url : url.slice(0, bar);
  const pipeline = bar < 0 ? "" : url.slice(bar);
  const m = /^((?:[a-z][a-z0-9+.-]*:\/\/)*)([^/]*)(.*)$/i.exec(address)!;
  const [, schemes, host, rest] = m;
  // Nothing after the host ("local://annotations"): the host is the name.
  if (rest.replace(/\/+$/, "") === "") return { where: schemes, path: "", name: host + rest + pipeline };
  const trimmed = rest.replace(/\/+$/, "");
  const cut = trimmed.lastIndexOf("/");
  return { where: schemes + host, path: rest.slice(0, cut + 1), name: rest.slice(cut + 1) + pipeline };
}

/** Said of a saved image whose voxel size nobody has given: its file has to hold a number. */
export const UNKNOWN_SIZE = "Its voxel size is a guess: the image states no unit.";

/** A round length (1, 2 or 5 times a power of ten) of at most this. */
export function roundLength(most: number): number {
  const ten = 10 ** Math.floor(Math.log10(most));
  return [5, 2, 1].map((n) => n * ten).find((v) => v <= most * (1 + 1e-9)) ?? ten;
}
