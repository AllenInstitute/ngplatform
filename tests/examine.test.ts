/**
 * Images with one thing wrong each (runner/tests/data/bad_data.json.gz),
 * examined: every one tells of exactly what is wrong with it
 * (bad_data_expected.json, written by hand), and the good ones of nothing.
 * The render computer's examiner is held to the same (runner/tests/test_examine.py).
 */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { told } from "../src/sdk/data_problems.js";
import { type Examined, examine, type Files, numbersOf, type StoreKind, survey } from "../src/sdk/examine.js";
import { type Packing, unpack, withoutChecksum } from "../src/sdk/piece_bytes.js";

const data = (name: string) => new URL(`../runner/tests/data/${name}`, import.meta.url);
interface Case {
  kind: string;
  about: string;
  scheme: string;
  files: Record<string, string>;
  truth: { voxel: number[]; value: number | number[] }[] | null;
}
const CASES = JSON.parse(gunzipSync(readFileSync(data("bad_data.json.gz"))).toString()) as Record<string, Case>;
const EXPECTED = JSON.parse(readFileSync(data("bad_data_expected.json"), "utf8")) as { opening: Record<string, string[]>; later: Record<string, string> };
const STORES = Object.entries(CASES).filter(([, c]) => c.kind !== "file");

const filesOf = (c: Case): Files => {
  const files = new Map(Object.entries(c.files).map(([path, text]) => [path, new Uint8Array(Buffer.from(text, "base64"))]));
  return async (path, { head }) => {
    const bytes = files.get(path);
    return bytes && { bytes: head === undefined ? bytes : bytes.slice(0, head), size: bytes.length };
  };
};
const examined = (c: Case, choices = {}): Promise<Examined> => examine(filesOf(c), c.scheme as StoreKind, choices);

describe("an image read exactly as it is described", () => {
  it.each(["type said uint8, is uint16", "axes capital", "n5 said uint8, is uint16", "n5 said gzip, is raw", "precomputed said jpeg, is raw", "precomputed resolution 0"])("%s", async (name) => {
    const c = CASES[name];
    expect((await examined(c)).files.size).toBeGreaterThan(0);
    const { problems, files, group, how } = await examined(c, { asDescribed: true });
    expect([problems, files.size]).toEqual([[], 0]);
    expect(group).toBeDefined();
    expect(how).toBeDefined();
  });
});

describe("a check of more files", () => {
  it.each([["good", 8, []], ["precomputed good", 8, []], ["precomputed chunk cut short", 8, ["piece-short"]], ["n5 block cut short", 8, ["piece-short"]], ["file fails its checksum", 8, ["piece-checksum"]]] as [string, number, string[]][])("%s", async (name, looked, codes) => {
    const c = CASES[name];
    const found = await survey(filesOf(c), await examined(c), 60, new AbortController().signal);
    expect([found.looked, found.unread, found.damaged.map((p) => p.code)]).toEqual([looked, 0, codes]);
  });
});

describe("an image's description against its files", () => {
  it("has every case it expects something of", () => {
    expect(Object.keys({ ...EXPECTED.opening, ...EXPECTED.later }).filter((name) => CASES[name] === undefined)).toEqual([]);
  });

  it.each(STORES)("%s", async (name, c) => {
    const { problems } = await examined(c);
    expect(problems.map((p) => p.code)).toEqual(EXPECTED.opening[name] ?? []);
    for (const p of problems) for (const text of Object.values(told(p))) expect(text).not.toMatch(/\{|\?|undefined|NaN/);
  });

  /** A voxel's value by the corrected description alone: what any reader that follows it finds. */
  async function valueAt(c: Case, seen: Examined, voxel: number[], components: number): Promise<number | number[]> {
    const image = (seen.group.attributes?.ome ?? seen.group).multiscales[0];
    const names = image.axes.map((a: { name: string }) => a.name) as string[];
    const files = filesOf(c);
    const sizes = image.datasets.map((d: any) => d.coordinateTransformations?.find((t: any) => t.type === "scale").scale[names.indexOf("x")] ?? 1);
    const path = image.datasets[sizes.indexOf(Math.min(...sizes))].path;
    const at = path === "." ? "" : `${path}/`;
    const own = async (name: string) => seen.files.get(at + name) ?? JSON.parse(new TextDecoder().decode((await files(at + name, {}))?.bytes ?? new Uint8Array([110, 117, 108, 108])));
    const v2 = await own(".zarray");
    const meta = v2 ?? (await own("zarr.json"));
    const chunk: number[] = v2 ? meta.chunks : meta.chunk_grid.configuration.chunk_shape;
    const separator = v2 ? (meta.dimension_separator ?? ".") : meta.chunk_key_encoding.configuration.separator;
    const prefix = v2 || meta.chunk_key_encoding.name === "v2" ? "" : `c${separator}`;
    const packs = v2 ? (meta.compressor ? [meta.compressor.id] : []) : meta.codecs.slice(1).map((k: { name: string }) => k.name);
    const type = v2 ? ({ u2: "uint16", u1: "uint8", f8: "float64", i8: "int64", f2: "float16", b1: "bool" } as Record<string, string>)[meta.dtype.slice(1)] : meta.data_type;
    const big = v2 ? meta.dtype[0] === ">" : meta.codecs[0].configuration?.endian === "big";
    // All the chunks in one file, and their places at its end.
    const shard: number[] | undefined = meta.codecs?.[0].name === "sharding_indexed" ? meta.codecs[0].configuration.chunk_shape : undefined;
    const one = async (component: number) => {
      const index = names.map((n) => ("xyz".includes(n) ? voxel["xyz".indexOf(n)] : component));
      const file = await files(`${at}${prefix}${index.map((i, d) => Math.floor(i / chunk[d])).join(separator)}`, {});
      if (file === undefined) return Number(meta.fill_value ?? 0);
      let bytes = file.bytes;
      if (shard !== undefined) {
        const n = index.reduce((k, i, d) => k * (chunk[d] / shard[d]) + Math.floor(i / shard[d]), 0);
        const all = shard.reduce((k, s, d) => k * (chunk[d] / s), 1);
        const places = new DataView(bytes.slice(bytes.length - 16 * all - 4).buffer);
        const from = Number(places.getBigUint64(16 * n, true));
        return numbersOf(bytes.slice(from, from + Number(places.getBigUint64(16 * n + 8, true))), type, false)[index.reduce((k, i, d) => k * shard[d] + (i % shard[d]), 0)];
      }
      for (const p of [...packs].reverse()) bytes = p === "crc32c" ? withoutChecksum(bytes)! : await unpack(bytes, p as Packing);
      const inside = index.map((i, d) => i % chunk[d]);
      const order = v2 && meta.order === "F" ? inside.map((_, d) => inside.length - 1 - d) : inside.map((_, d) => d);
      return numbersOf(bytes, type, big)[order.reduce((n, d) => n * chunk[d] + inside[d], 0)];
    };
    return components === 0 ? one(0) : Promise.all(Array.from({ length: components }, (_, i) => one(i)));
  }

  /** Their numbers are stored another way, which the readers of directions put right. */
  const PACKED = ["vectors as uint8", "vectors as int16"];
  it.each(STORES.filter(([name, c]) => c.scheme === "zarr" && c.truth !== null && !PACKED.includes(name)))("gives the numbers the image holds: %s", async (_, c) => {
    const seen = await examined(c);
    for (const { voxel, value } of c.truth!) {
      const got = await valueAt(c, seen, voxel, Array.isArray(value) ? value.length : 0);
      for (const [i, v] of [value].flat().entries()) {
        const g = [got].flat()[i];
        if (Number.isFinite(v)) expect(g).toBeCloseTo(v, 4);
        else expect(Number.isFinite(g)).toBe(false);
      }
    }
  });

  it("leaves a description that is right as it is", async () => {
    for (const [name, c] of STORES) {
      if (EXPECTED.opening[name] !== undefined || /strings/.test(name)) continue;
      expect([name, (await examined(c)).files.size]).toEqual([name, 0]);
    }
  });
});

// The images every reader is tested on (reader_vectors.json): nothing is wrong with them but what their names say.
const SOUND = JSON.parse(readFileSync(data("reader_vectors.json"), "utf8")).cases as Record<string, Pick<Case, "scheme" | "files">>;

describe("sound images", () => {
  it.each(Object.entries(SOUND).filter(([name]) => !name.includes("unknown-unit")))("are left as they are, and nothing is said of them: %s", async (_, c) => {
    const seen = await examined(c as Case);
    expect(seen.problems).toEqual([]);
    expect([...seen.files]).toEqual([]);
  });

  it.each(Object.entries(SOUND).filter(([name]) => name.includes("unknown-unit")))("has a unit no one knows taken out, and says so: %s", async (_, c) => {
    const seen = await examined(c as Case);
    expect(seen.problems.map((p) => p.code)).toEqual(["unit-unknown"]);
    expect(JSON.stringify(seen.group)).not.toContain("furlong");
  });

  /** A 4-D image whose last axis is as short as the numbers of a direction: a scan of few slices. */
  const thin = (axes: object[], shape: number[], value: (i: number[]) => number) => {
    const files: Record<string, string> = {
      ".zattrs": Buffer.from(JSON.stringify({ multiscales: [{ version: "0.4", axes, datasets: [{ path: "0", coordinateTransformations: [{ type: "scale", scale: shape.map(() => 1) }] }] }] })).toString("base64"),
      "0/.zarray": Buffer.from(JSON.stringify({ zarr_format: 2, shape, chunks: shape, dtype: "|u1", compressor: null, fill_value: 0, order: "C", filters: null })).toString("base64"),
    };
    const bytes = new Uint8Array(shape.reduce((a, b) => a * b, 1));
    for (let n = 0; n < bytes.length; ++n) {
      let rest = n;
      const at = [...shape].reverse().map((s) => [rest % s, (rest = Math.floor(rest / s))][0]).reverse();
      bytes[n] = value(at);
    }
    files["0/0.0.0.0"] = Buffer.from(bytes).toString("base64");
    return { kind: "store", about: "", scheme: "zarr", files, truth: null } as Case;
  };
  const time = { name: "t", type: "time", unit: "second" };
  const [x, y, z] = ["x", "y", "z"].map((name) => ({ name, type: "space", unit: "millimeter" }));

  it("asks nothing of a time series with few slices, last", async () => {
    // Quiet, changing alike along time and slices, and empty.
    for (const value of [([t, i, j, k]: number[]) => 100 + 20 * t + 3 * i + 2 * j + 9 * k, () => 0]) {
      const seen = await examined(thin([time, x, y, z], [12, 6, 5, 4], value));
      expect([seen.problems, seen.files.size]).toEqual([[], 0]);
    }
  });

  it("asks when a number of channels makes no sense and the files do not tell", async () => {
    const seen = await examined(thin([{ name: "c", type: "channel" }, z, y, x], [40, 20, 20, 3], () => 0));
    expect(seen.problems.map((p) => p.code)).toEqual(["axes-moved-doubt"]);
  });

  it("keeps each system's own units in OME-Zarr 0.6 while something else is put right", async () => {
    const system = (name: string, axes: object[]) => ({ name, axes });
    const description = (unit: string) => ({
      zarr_format: 3,
      node_type: "group",
      attributes: {
        ome: {
          version: "0.6",
          multiscales: [
            {
              coordinateSystems: [system("scanner", [time, { ...z, unit }, y, { ...x, orientation: { type: "anatomical", value: "left-to-right" } }]), system("array", [time, ...["z", "y", "x"].map((name) => ({ name, type: "space" }))])],
              datasets: [{ path: "0", coordinateTransformations: [{ type: "scale", scale: [1, 1, 1, 1], input: "0", output: "array" }] }, { path: "gone", coordinateTransformations: [{ type: "scale", scale: [1, 2, 2, 2], input: "gone", output: "array" }] }],
              coordinateTransformations: [{ type: "scale", scale: [2, 1, 1, 1], input: "array", output: "scanner" }],
            },
          ],
        },
      },
    });
    const array = { zarr_format: 3, node_type: "array", shape: [2, 16, 16, 16], data_type: "uint8", chunk_grid: { name: "regular", configuration: { chunk_shape: [1, 16, 16, 16] } }, chunk_key_encoding: { name: "default", configuration: { separator: "/" } }, fill_value: 0, codecs: [{ name: "bytes" }], attributes: {} };
    const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
    const open = async (unit: string) => {
      const seen = await examined({ kind: "store", about: "", scheme: "zarr", truth: null, files: { "zarr.json": base64(description(unit)), "0/zarr.json": base64(array) } });
      return { codes: seen.problems.map((p) => p.code), axes: seen.group.attributes.ome.multiscales[0].coordinateSystems[0].axes };
    };
    const good = await open("millimeter");
    expect(good.codes).toEqual(["level-missing", "files-none"]);
    expect(good.axes).toEqual([time, z, y, { ...x, orientation: { type: "anatomical", value: "left-to-right" } }]);
    expect((await open("um")).axes[1].unit).toBe("micrometer");
    const bad = await open("furlong-ish");
    expect(bad.codes).toEqual(["level-missing", "files-none", "unit-unknown"]);
    expect(bad.axes.map((a: { unit?: string }) => a.unit)).toEqual(["second", undefined, undefined, undefined]);
  });
});
