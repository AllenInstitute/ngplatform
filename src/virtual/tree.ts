/**
 * Groups, attributes and arrays by path, the same from an HDF5 file and
 * from a Zarr store kept in a folder: AnnData, for one, is written as either.
 */
import * as zarr from "zarrita";
import { Hdf5, type Values } from "./hdf5.js";
import { blobSource } from "./images/store.js";

export interface TreeArray {
  shape: number[];
  /** Row by row. */
  values: Values;
  fields?: Map<string, Values>;
}

export interface Tree {
  /** The names in a group; undefined when there is no such group. */
  children(path: string): Promise<string[] | undefined>;
  /** What a group or array says of itself; undefined when it is not there. */
  attributes(path: string): Promise<Record<string, unknown> | undefined>;
  /** An array, whole; undefined when there is none of this name. */
  read(path: string): Promise<TreeArray | undefined>;
}

export const hdf5Tree = async (file: Blob): Promise<Tree> => Hdf5.open(blobSource(file));

/** A Zarr store (version 2 or 3) from its files, by their paths. */
export function zarrTree(files: Map<string, Blob>): Tree {
  const json = async (path: string) => {
    const file = files.get(path);
    if (file === undefined) return undefined;
    try {
      return JSON.parse(await file.text()) as Record<string, any>;
    } catch {
      throw new Error(`${path} is not readable: the store may be damaged`);
    }
  };
  const at = (path: string, name: string) => (path === "" ? name : `${path}/${name}`);
  const tidy = (path: string) => path.replace(/^\/+|\/+$/g, "");
  const store = {
    get: async (key: string) => {
      const file = files.get(key.replace(/^\//, ""));
      return file && new Uint8Array(await file.arrayBuffer());
    },
    // Chunks kept together in a larger file (shards): a part of it.
    getRange: async (key: string, range: { offset: number; length: number } | { suffixLength: number }) => {
      const file = files.get(key.replace(/^\//, ""));
      if (file === undefined) return undefined;
      const from = "suffixLength" in range ? Math.max(0, file.size - range.suffixLength) : range.offset;
      return new Uint8Array(await file.slice(from, "suffixLength" in range ? file.size : from + range.length).arrayBuffer());
    },
  };
  const isGroup = async (path: string) => (await json(at(path, "zarr.json")))?.node_type === "group" || files.has(at(path, ".zgroup"));
  return {
    async children(path) {
      const p = tidy(path);
      if (!(await isGroup(p))) return undefined;
      const names = new Set<string>();
      const base = p === "" ? "" : `${p}/`;
      for (const f of files.keys()) {
        if (!f.startsWith(base)) continue;
        const parts = f.slice(base.length).split("/");
        if (parts.length > 1) names.add(parts[0]);
      }
      return [...names];
    },
    async attributes(path) {
      const p = tidy(path);
      const v3 = await json(at(p, "zarr.json"));
      if (v3 !== undefined) return (v3.attributes ?? {}) as Record<string, unknown>;
      if (!files.has(at(p, ".zgroup")) && !files.has(at(p, ".zarray"))) return undefined;
      return (await json(at(p, ".zattrs"))) ?? {};
    },
    async read(path) {
      const p = tidy(path);
      const v3 = await json(at(p, "zarr.json"));
      if (v3 === undefined ? !files.has(at(p, ".zarray")) : v3.node_type !== "array") return undefined;
      const location = zarr.root(store).resolve(`/${p}`);
      const array = v3 === undefined ? await zarr.open.v2(location, { kind: "array" }) : await zarr.open.v3(location, { kind: "array" });
      const got = (await zarr.get(array)) as unknown;
      const shape = [...array.shape];
      // An array without axes is given as its one value.
      const data = shape.length === 0 && !(typeof got === "object" && got !== null && "data" in got) ? got : (got as { data: unknown }).data;
      const values = data as unknown as ArrayLike<unknown>;
      const stride = (got as { stride?: number[] }).stride;
      if (shape.length === 2 && shape[0] > 1 && shape[1] > 1 && stride?.[0] === 1 && ArrayBuffer.isView(data)) {
        // Kept column by column.
        const from = Array.from(data as unknown as ArrayLike<number | bigint>, Number);
        return { shape, values: Float64Array.from(from, (_v, i) => from[Math.floor(i / shape[1]) + (i % shape[1]) * shape[0]]) };
      }
      // Booleans, and text of a fixed width, come in kinds of their own.
      if (ArrayBuffer.isView(data) || (Array.isArray(data) && typeof (data as unknown[])[0] !== "object")) {
        const plain = Array.isArray(data) && typeof (data as unknown[])[0] === "boolean" ? Uint8Array.from(data as boolean[], Number) : data;
        return { shape, values: plain as Values };
      }
      if (typeof values === "object" && values !== null && Symbol.iterator in (values as object)) {
        const list = [...(values as unknown as Iterable<unknown>)];
        return { shape, values: typeof list[0] === "boolean" ? Uint8Array.from(list as boolean[], Number) : list.map((v) => String(v ?? "")) };
      }
      // A single value.
      return { shape, values: typeof values === "string" ? [values as string] : typeof values === "boolean" ? Uint8Array.of(Number(values)) : Float64Array.of(Number(values)) };
    },
  };
}
