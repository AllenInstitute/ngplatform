/**
 * @license
 * Copyright 2026 Google Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * @file Opens a zarr-vectors store: root and level metadata, the arrays each
 * level holds, and which vertex attributes to expose. The result is plain
 * data, posted as is to the chunk worker.
 */

import { DENSE_MANIFESTS_LAYOUT } from "./dense_manifests.js";
import type {
  ZarrVectorsGeometryDescription,
  ZarrVectorsGroup,
  ZarrVectorsSurfaceInfo,
} from "./base.js";
import type { ElementType } from "./dtype.js";
import {
  attributeDtype,
  ELEMENT_BYTES,
  isElementType,
} from "./dtype.js";
import {
  KIND_CAPABILITIES,
  resolveGeometryKind,
} from "./geometry_kind.js";
import { volumeElement } from "./elements.js";
import { parseStoreJson, unfinishedWork } from "./format011.js";
import { isPackedLinks } from "./link_cells.js";
import { intraLinksPath } from "./links.js";
import { mapConcurrent, warnOnce } from "./util.js";
import type { ZarrArrayRead } from "./zarr_array.js";
import {
  coalesceRangeReads,
  parseZarrArrayMetadata,
  ShardIndexCache,
  ZarrArrayReader,
} from "./zarr_array.js";
import { NotFoundError } from "neuroglancer/unstable/kvstore/index.js";
import { joinBaseUrlAndPath } from "neuroglancer/unstable/kvstore/url.js";
import { allSiPrefixes, supportedUnits } from "neuroglancer/unstable/util/si_units.js";

/**
 * The format versions this reader knows: 0.9.0 to 0.9.4, 0.10.0 (0.9.4's
 * data, its metadata moved: ./format010.ts) and 0.11.0 (the links of a chunk
 * in one cell: ./link_cells.ts, ./format011.ts).
 */
const SUPPORTED = { major: 0, minor: 9, maxPatch: 4 };
const NEWEST = { minor: 11, patch: 0 };
/** zarr-vectors-py edits stores in place from format 0.11 on, and converts older ones first. */
const EDITED_FROM_MINOR = 11;

/** Vertex attributes exposed without an `#attributes=` selection. */
const DEFAULT_ATTRIBUTE_LIMIT = 8;
/** Attributes that can be shown at once (one texture and varying each). */
export const MAX_ATTRIBUTES = 12;

export type ZarrVectorsLinksConvention =
  | "implicit_sequential"
  | "implicit_sequential_with_branches"
  | "explicit";

/** A vertex attribute exposed to shaders. */
export interface ZarrVectorsAttribute {
  /** Directory name under `vertex_attributes/`. */
  name: string;
  /** GLSL-safe identifier; the shader sees `prop_<id>()`. */
  id: string;
  dtype: ElementType;
  /** Values per vertex. */
  components: number;
  /** Category labels of a dictionary-encoded attribute. */
  enumLabels?: string[];
  /**
   * A parcellation's table (a surface store's `headers/surface`
   * `label_tables`): each code's name and colour (r, g, b, a in 0..1).
   */
  labels?: { code: number; name: string; rgba: number[] }[];
  /**
   * Not stored per vertex: an object's value, the same on every vertex of
   * it (`obj_<column>`, or `obj_group` for its first group's index).
   */
  objectValue?: { column: string | undefined };
}

/** `#attributes=` names with this prefix choose object attributes. */
export const OBJECT_ATTRIBUTE_PREFIX = "obj:";

/** `zarr.json` of each per-chunk array of a level. */
export interface ZarrVectorsLevelArrays {
  vertices: any;
  vertexFragments: any | undefined;
  fragmentSegmentIds: any | undefined;
  /** The links inside each chunk (their part of `packedLinks`, where the store has that). */
  intraLinks: any | undefined;
  /** `links/0`, where it is one array holding every link (format 0.11). */
  packedLinks?: any;
  /** Parallel to the store's attributes; `undefined` where absent. */
  attributes: (any | undefined)[];
}

export interface ZarrVectorsLevel {
  index: number;
  /** Level directory relative to the store root, e.g. `"0"`. */
  path: string;
  /** Physical size of one spatial cell at this level. */
  chunkShape: number[];
  vertexCount: number | undefined;
  /**
   * The level says each chunk has one intra link group per vertex fragment,
   * in fragment order (`link_fragments_aligned`; `fragment_link_groups`
   * before format 0.11).
   */
  fragmentLinkGroups: boolean;
  /**
   * How the level relates to the next coarser one: `"replace"`, a complete
   * representation on its own, or `"add"`, the data the coarser levels do
   * not hold (its complete content is its own and the next level's).
   * `vertexCount` counts the level's own vertices either way.
   */
  refinement: "replace" | "add";
  /**
   * The level's chunk keys lead with an attribute bin (`chunk_dims` of four
   * axes, or `chunk_attribute_values`): its cells are not spatial alone.
   */
  attributeChunked: boolean;
  arrays: ZarrVectorsLevelArrays;
}

export interface ZarrVectorsStore {
  description: ZarrVectorsGeometryDescription;
  lowerBounds: number[];
  upperBounds: number[];
  /** World position of stored coordinate 0, when the store declares one. */
  coordinateOffset: number[] | undefined;
  axisNames: string[];
  /** Base SI unit per axis (`"m"`, or `""` when undeclared). */
  axisUnits: string[];
  /** Size of one stored coordinate unit, in `axisUnits`. */
  axisScales: number[];
  levels: ZarrVectorsLevel[];
  /** Its format is one whose stores are edited in place (see reload.ts). */
  editable: boolean;
  /** Diagnostics worth showing once. */
  warnings: string[];
}

/** Reads and lists under a store root. */
export interface ZarrVectorsStoreAccess {
  read: ZarrArrayRead;
  /** Child directory names of `path`; throws if listing is unsupported. */
  listDirectories(path: string, signal?: AbortSignal): Promise<string[]>;
  shardIndexes: ShardIndexCache;
  /** The store's URL, when it has one: named in its warnings. */
  url?: string;
}

/** How often a read that failed on the network is tried, and the first wait between tries. */
export interface ReadRetry {
  attempts: number;
  delayMs: number;
}

/** Four tries over about two seconds: a dropped connection, not an outage. */
export const READ_RETRY: ReadRetry = { attempts: 4, delayMs: 250 };

/**
 * A read that failed on the network every time it was tried. It has
 * status 0, as Neuroglancer's network errors do, so callers that keep
 * results (see `retryable` in util.ts) know not to keep it.
 */
export class ReadFailedError extends Error {
  readonly status = 0;
}

/**
 * What a failed read from a kvstore context means: `undefined` when the key
 * is not there (404, or 403 as S3 says it), the error otherwise. Neuroglancer
 * reports a network or CORS failure (status 0) as "not found" too, which
 * would make a dropped connection read as an empty cell; with
 * `throwIfMissing` its cause still tells the two apart.
 */
function missingOrThrow(e: unknown): undefined {
  if (e instanceof NotFoundError) {
    const cause = (e as { cause?: unknown }).cause;
    if ((cause as { status?: unknown } | undefined)?.status === 0) throw cause;
    return undefined;
  }
  throw e;
}

/** A network or CORS failure, as `fetch` (TypeError) or Neuroglancer (status 0) reports it. */
function isNetworkError(e: unknown): boolean {
  return e instanceof TypeError || (e as { status?: unknown } | null)?.status === 0;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Store access through a (frontend or worker) kvstore context. */
export function kvStoreAccess(
  context: {
    read(
      url: string,
      options: any,
    ): Promise<{ response: Response; offset: number } | undefined>;
    list(url: string, options: any): Promise<{ directories: string[] }>;
  },
  storeUrl: string,
  shardIndexes = new ShardIndexCache(),
  retry: ReadRetry = READ_RETRY,
): ZarrVectorsStoreAccess {
  const readOnce = async (
    path: string,
    options: Parameters<ZarrArrayRead>[1],
  ) => {
    const { byteRange } = options;
    const response = await context
      .read(joinBaseUrlAndPath(storeUrl, path), {
        signal: options.signal,
        byteRange,
        throwIfMissing: true,
      })
      .catch(missingOrThrow);
    if (response === undefined) return undefined;
    return { response, bytes: new Uint8Array(await response.response.arrayBuffer()) };
  };
  // A network failure is tried again a few times, waiting longer each
  // time; then it fails the read (and the chunk), never reading as empty.
  const readWithRetry: typeof readOnce = async (path, options) => {
    for (let attempt = 1; ; ++attempt) {
      try {
        return await readOnce(path, options);
      } catch (e) {
        options.signal?.throwIfAborted();
        // (One a host's own `fetch` tried again already, ngplatform's src/sdk/pieces.ts, is not tried here too.)
        if (!isNetworkError(e) || (e as { tried?: boolean }).tried) throw e;
        if (attempt >= retry.attempts) {
          warnOnce(
            "some data could not be read (network error); it is read again " +
              "when the view comes back to it",
            storeUrl,
          );
          throw new ReadFailedError(
            `${path}: network error, ${attempt} tries`,
            { cause: e },
          );
        }
        await sleep(
          retry.delayMs * 2 ** (attempt - 1) * (1 + Math.random() / 2),
          options.signal,
        );
      }
    }
  };
  return {
    // Cells of one shard needed together are fetched together.
    read: coalesceRangeReads(async (path, options) => {
      const { byteRange } = options;
      const read = await readWithRetry(path, options);
      if (read === undefined) return undefined;
      const { response, bytes } = read;
      if (byteRange === undefined) return bytes;
      // A server may ignore the range and send more, such as the whole
      // file; keep only what was asked for, wherever it starts.
      const start =
        "suffixLength" in byteRange
          ? response.offset + bytes.length - byteRange.suffixLength
          : byteRange.offset;
      const from = start - response.offset;
      const length =
        "suffixLength" in byteRange ? byteRange.suffixLength : byteRange.length;
      if (from < 0) {
        throw new Error(
          `${path}: response starts at byte ${response.offset}, after ${start}`,
        );
      }
      return from === 0 && bytes.length <= length
        ? bytes
        : bytes.slice(from, from + length);
    }),
    async listDirectories(path, signal) {
      const response = await context.list(
        joinBaseUrlAndPath(storeUrl, `${path}/`),
        { responseKeys: "suffix", signal },
      );
      return response.directories
        .map((d) => d.replace(/\/$/, ""))
        .filter((d) => d !== "");
    },
    shardIndexes,
    url: storeUrl,
  };
}

export async function readJson(
  read: ZarrArrayRead,
  path: string,
  signal?: AbortSignal,
): Promise<any | undefined> {
  const bytes = await read(path, { signal });
  if (bytes === undefined) return undefined;
  return parseStoreJson(bytes);
}

/** An array's `zarr.json`, checked to be readable, or `undefined` if absent. */
async function readArrayJson(
  read: ZarrArrayRead,
  path: string,
  signal?: AbortSignal,
): Promise<any | undefined> {
  const json = await readJson(read, `${path}/zarr.json`, signal);
  if (json?.node_type !== "array") return undefined;
  parseZarrArrayMetadata(path, json);
  return json;
}

// -------------------------------------------------------------- units

const LONG_UNITS = new Map<string, { unit: string; exponent: number }>([
  ["micron", { unit: "m", exponent: -6 }],
  ["microns", { unit: "m", exponent: -6 }],
]);
for (const base of ["meter", "second"]) {
  for (const p of allSiPrefixes) {
    if (p.longPrefix !== undefined) {
      LONG_UNITS.set(`${p.longPrefix}${base}`, {
        unit: base[0],
        exponent: p.exponent,
      });
    }
  }
}

/** Lengths that are no power of ten of a metre, or whose spelling is not above, in metres (the app's table: src/sdk/units.ts). */
const OTHER_LENGTHS = new Map<string, number>([
  ["\u03bcm", 1e-6],
  ["angstrom", 1e-10],
  ["\u00c5", 1e-10],
  ["\u212b", 1e-10],
  ["inch", 0.0254],
  ["foot", 0.3048],
  ["yard", 0.9144],
  ["mile", 1609.344],
  ["parsec", 3.085677581491367e16],
]);

/**
 * Folds an SI prefix into the scale: `(1, "mm")` becomes `(0.001, "m")`. An
 * unknown or missing unit stays unitless rather than defaulting to metres,
 * which would place the data 1000x away from a millimetre frame.
 */
export function normalizeUnitScale(scale: number, unit: unknown) {
  if (typeof unit !== "string" || unit === "") return { unit: "", scale };
  const metres = OTHER_LENGTHS.get(unit);
  if (metres !== undefined) return { unit: "m", scale: scale * metres };
  const known = LONG_UNITS.get(unit) ?? supportedUnits.get(unit);
  return known === undefined
    ? { unit: "", scale }
    : { unit: known.unit, scale: scale * 10 ** known.exponent };
}

// -------------------------------------------------------------- versions

/** Refuses a store this viewer would read wrongly. Returns whether stores of its format are edited in place. */
function checkFormat(zv: any, warnings: string[]): boolean {
  let editable = false;
  const raw = zv?.zv_version;
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(raw ?? ""));
  if (match === null) {
    warnings.push(
      `unrecognised zv_version ${JSON.stringify(raw)}; reading it as 0.9`,
    );
  } else {
    const [major, minor, patch] = [1, 2, 3].map((i) => Number(match[i] ?? 0));
    editable = major > SUPPORTED.major || minor >= EDITED_FROM_MINOR;
    if (
      major < SUPPORTED.major ||
      (major === SUPPORTED.major && minor < SUPPORTED.minor)
    ) {
      throw new Error(
        `store zv_version ${raw} predates the 0.9 layout this viewer reads; ` +
          "rewrite it with zarr-vectors >= 0.9",
      );
    }
    if (
      major > SUPPORTED.major ||
      minor > NEWEST.minor ||
      (minor === NEWEST.minor && patch > NEWEST.patch) ||
      (minor === SUPPORTED.minor && patch > SUPPORTED.maxPatch)
    ) {
      warnings.push(
        `store zv_version ${raw} is newer than this viewer's ` +
          `${SUPPORTED.major}.${NEWEST.minor}.${NEWEST.patch} reader; ` +
          "newer features may not render",
      );
    }
  }
  // A store lists what a reader must understand to read it correctly; an
  // unknown one would be read wrongly without a word, so it is refused.
  const required = zv?.required_capabilities;
  if (Array.isArray(required)) {
    const unknown = required.filter(
      (c: unknown) => !SUPPORTED_REQUIRED_CAPABILITIES.has(String(c)),
    );
    if (unknown.length > 0) {
      throw new Error(
        `this store requires ${unknown.join(", ")}, which this viewer does ` +
          "not implement",
      );
    }
  }
  return editable;
}

/** `required_capabilities` this viewer implements. */
const SUPPORTED_REQUIRED_CAPABILITIES = new Set(["additive_levels", "draco_fragments"]);

/**
 * The levels whose union is level `index`'s complete content: itself, and,
 * while a level is `refinement: "add"`, the next coarser one too.
 */
export function levelChain(
  levels: readonly { refinement?: ZarrVectorsLevel["refinement"] }[],
  index: number,
): number[] {
  const out = [index];
  for (
    let i = index;
    i + 1 < levels.length && levels[i].refinement === "add";
    ++i
  ) {
    out.push(i + 1);
  }
  return out;
}

/** Throws unless the object index layout is one this reader resolves. */
export function checkObjectIndexLayout(objectIndexAttrs: any) {
  const layout = objectIndexAttrs?.layout;
  if (
    layout !== undefined &&
    layout !== "vlen_manifests_v1" &&
    layout !== "vlen_manifests_v2" &&
    layout !== DENSE_MANIFESTS_LAYOUT
  ) {
    throw new Error(
      `object_index layout ${JSON.stringify(layout)} is not supported`,
    );
  }
}

// -------------------------------------------------------------- attributes

/**
 * Names that must not become shader identifiers: Neuroglancer's skeleton
 * shader `#define`s each attribute's bare name, so one called `z` breaks
 * every `.z` swizzle and one called `length` breaks `length()`.
 */
const GLSL_UNSAFE = new Set(
  (
    "x y z w r g b a s t p q abs all any ceil clamp cos cross degrees " +
    "distance dot exp exp2 floor fract inverse length log log2 max min mix " +
    "mod normalize not pow radians reflect refract round sign sin smoothstep " +
    "sqrt step tan transpose texture attribute uniform varying in out inout " +
    "const float int uint bool vec2 vec3 vec4 mat2 mat3 mat4 void if else for " +
    "while do return break continue discard true false highp mediump lowp " +
    "precision struct switch case default layout flat smooth centroid " +
    "sampler2D segment tangent position color main selectedNodeAttr"
  ).split(" "),
);

/** A GLSL-safe identifier for an attribute name, unique within `used`. */
export function safeAttributeId(name: string, used: Set<string>): string {
  let base = name.replace(/[^a-zA-Z0-9_]/g, "_");
  if (!/^[a-z]/.test(base)) base = `a_${base}`;
  base = base.replace(/__+/g, "_");
  if (GLSL_UNSAFE.has(base) || base.startsWith("gl_")) base = `attr_${base}`;
  let id = base;
  for (let i = 2; used.has(id); ++i) id = `${base}_${i}`;
  used.add(id);
  return id;
}

type CellSample = () => Promise<
  { cell: number[]; vertices: number } | undefined
>;

/** A populated cell of a level's `vertices` and its vertex count. */
function vertexSample(
  access: ZarrVectorsStoreAccess,
  path: string,
  json: any,
): CellSample {
  let found: ReturnType<CellSample> | undefined;
  return () => {
    found ??= (async () => {
      const reader = new ZarrArrayReader(
        parseZarrArrayMetadata(path, json),
        access.read,
        access.shardIndexes,
      );
      const { nonemptyCells, shape, origin } = reader.array;
      const candidates = [...(nonemptyCells ?? [])]
        .slice(0, 4)
        .map((key) => key.split(".").map(Number));
      for (let i = 0; candidates.length === 0 && i < 64; ++i) {
        if (i >= shape[0] * shape[1] * shape[2]) break;
        candidates.push([
          Math.floor(i / (shape[1] * shape[2])) + origin[0],
          (Math.floor(i / shape[2]) % shape[1]) + origin[1],
          (i % shape[2]) + origin[2],
        ]);
      }
      const dtype = (json.attributes?.dtype ?? "float32") as ElementType;
      for (const cell of candidates) {
        const length = await cellLength(reader, cell);
        if (length > 0) {
          return { cell, vertices: length / (3 * ELEMENT_BYTES[dtype]) };
        }
      }
      return undefined;
    })();
    return found;
  };
}

/**
 * Values per vertex. `row_shape` says so, except that zarr-vectors-py stamps
 * `[]` on `(N, C)` attributes, so an empty one is measured from a populated
 * cell.
 */
async function attributeWidth(
  access: ZarrVectorsStoreAccess,
  path: string,
  json: any,
  sample: CellSample,
): Promise<number> {
  const rowShape = json.attributes?.row_shape;
  if (Array.isArray(rowShape) && rowShape.length > 0) {
    return rowShape.reduce((a: number, b: number) => a * Number(b), 1);
  }
  // zarr-vectors-py's own order: row_shape, then the channel names.
  const channelNames = json.attributes?.channel_names;
  if (Array.isArray(channelNames) && channelNames.length > 0) {
    return channelNames.length;
  }
  const found = await sample();
  if (found === undefined) return 1;
  const reader = new ZarrArrayReader(
    parseZarrArrayMetadata(path, json),
    access.read,
    access.shardIndexes,
  );
  const length = await cellLength(reader, found.cell);
  if (length === 0) return 1;
  const dtype = attributeDtype(json) as ElementType;
  const width = length / (found.vertices * ELEMENT_BYTES[dtype]);
  return Number.isInteger(width) && width >= 1 ? width : 1;
}

/**
 * A cell's payload length, 0 if empty: from its header alone where the cell
 * can be read by range (a whole-brain cell is tens of MB), else by reading it.
 */
async function cellLength(reader: ZarrArrayReader, cell: number[]) {
  const length = await reader.cellPayloadLength(cell);
  if (length !== null) return length;
  return (await reader.readCell(cell))?.byteLength ?? 0;
}

/** Chooses the vertex attributes to expose and reads their metadata. */
async function selectAttributes(
  access: ZarrVectorsStoreAccess,
  levelPath: string,
  verticesJson: any,
  zv: any,
  selected: readonly string[] | undefined,
  synthesisesTangent: boolean,
  warnings: string[],
  signal?: AbortSignal,
  surface?: ZarrVectorsSurfaceInfo,
): Promise<{ attributes: ZarrVectorsAttribute[]; json: any[]; available: string[] }> {
  let names: string[];
  let available: string[] = [];
  // Declared in the root's attribute_specs but perhaps not written yet:
  // dropped quietly if absent, unlike a listed or chosen name.
  let declaredOnly = new Set<string>();
  if (selected !== undefined) {
    names = [...new Set(selected)];
    if (names.length > MAX_ATTRIBUTES) {
      throw new Error(
        `#attributes names more than ${MAX_ATTRIBUTES} attributes`,
      );
    }
    // The others, for a picker: listed as when none are chosen, quietly.
    try {
      available = [...new Set([...(await access.listDirectories(`${levelPath}/vertex_attributes`, signal)), ...names])].sort();
    } catch {
      available = [...names].sort();
    }
  } else {
    const declared = new Set(Object.keys(zv?.attribute_specs?.vertex ?? {}));
    const found = new Set<string>();
    const group = await readJson(
      access.read,
      `${levelPath}/vertex_attributes/zarr.json`,
      signal,
    );
    if (group !== undefined) {
      try {
        const listed = await access.listDirectories(
          `${levelPath}/vertex_attributes`,
          signal,
        );
        for (const name of listed) found.add(name);
      } catch (e) {
        warnings.push(
          "could not list vertex_attributes/ " +
            `(${e instanceof Error ? e.message : e}); name attributes with ` +
            "#attributes= to show them",
        );
      }
    }
    for (const name of declared) {
      if (!found.has(name)) declaredOnly.add(name);
      found.add(name);
    }
    // Where the renderer synthesises `tangent`, a stored one would shadow it.
    if (synthesisesTangent) found.delete("tangent");
    names = [...found].sort();
    available = names.slice();
    if (names.length > DEFAULT_ATTRIBUTE_LIMIT && surface !== undefined) {
      // A surface's maps: the ones a surface is first looked at with, the
      // rest offered by name (the platform's Surface controls load them).
      const kept = surfaceDefaults(names, surface).slice(0, DEFAULT_ATTRIBUTE_LIMIT);
      warnings.push(
        `surface store has ${names.length} vertex attributes; showing ` +
          `${kept.join(", ")}. Append #attributes=a,b,c to the source URL ` +
          `for others (up to ${MAX_ATTRIBUTES})`,
      );
      names = kept;
    } else if (names.length > DEFAULT_ATTRIBUTE_LIMIT) {
      // A gene panel would fetch that many cells per chunk; let the user choose. A taxonomy's coarsest
      // tier (its groups and their colours) is shown first, so the cells start coloured by type.
      const tier = defaultTier(zv?.taxonomy);
      const first = tier === undefined ? [] : [tier.attribute, tier.color_attribute].filter((n): n is string => typeof n === "string" && found.has(n));
      warnings.push(
        `store has ${names.length} vertex attributes; ` +
          (first.length ? `showing ${first.join(", ")}` : "none load by default") +
          `. Choose others in Colour by, or append #attributes=a,b,c to the source URL (up to ${MAX_ATTRIBUTES})`,
      );
      names = first;
      declaredOnly = new Set();
    }
  }
  const sample = vertexSample(access, `${levelPath}/vertices`, verticesJson);
  const results = new Array<{
    attribute?: ZarrVectorsAttribute;
    json?: any;
    problem?: string;
  }>(names.length);
  await mapConcurrent(names, 16, async (name, i) => {
    const path = `${levelPath}/vertex_attributes/${name}`;
    try {
      const json = await readArrayJson(access.read, path, signal);
      if (json === undefined) {
        if (declaredOnly.has(name)) return;
        throw new Error("missing");
      }
      const dtype = attributeDtype(json);
      if (!isElementType(dtype)) throw new Error(`dtype ${dtype}`);
      const components = await attributeWidth(access, path, json, sample);
      if (components > 4) {
        throw new Error(`${components} components (at most 4)`);
      }
      const categories = json.attributes?.categories;
      results[i] = {
        json,
        attribute: {
          name,
          id: "",
          dtype,
          components,
          enumLabels:
            json.attributes?.encoding === "dictionary" &&
            Array.isArray(categories)
              ? categories.map(String)
              : undefined,
        },
      };
    } catch (e) {
      results[i] = {
        problem: `${name} (${e instanceof Error ? e.message : e})`,
      };
    }
  });
  const problems = results.flatMap((r) => (r?.problem ? [r.problem] : []));
  if (problems.length > 0) {
    if (selected !== undefined) {
      throw new Error(
        `#attributes names attributes this viewer cannot read: ${problems.join(", ")}`,
      );
    }
    warnings.push(`skipped vertex attributes: ${problems.join(", ")}`);
  }
  const kept = results.filter((r) => r?.attribute !== undefined);
  const wide = kept
    .filter(
      (r) => r.attribute!.dtype === "int64" || r.attribute!.dtype === "uint64",
    )
    .map((r) => r.attribute!.name);
  if (wide.length > 0) {
    warnings.push(
      `vertex attribute(s) ${wide.join(", ")} are 64-bit integers, drawn as ` +
        "float32: values beyond 16,777,216 (such as segment ids) lose precision",
    );
  }
  const used = new Set<string>();
  for (const r of kept)
    r.attribute!.id = safeAttributeId(r.attribute!.name, used);
  return {
    attributes: kept.map((r) => r.attribute!),
    json: kept.map((r) => r.json),
    available,
  };
}

/** A taxonomy's tier shown first: the first of its depth order (the coarsest), else its first tier. */
function defaultTier(taxonomy: any): { attribute?: unknown; color_attribute?: unknown } | undefined {
  const tiers: any[] = Array.isArray(taxonomy?.tiers) ? taxonomy.tiers : [];
  const first = Array.isArray(taxonomy?.depth_order) ? taxonomy.depth_order[0] : undefined;
  return tiers.find((t) => t?.name === first) ?? tiers[0];
}

/**
 * A store's groups: its taxonomy's tiers (the root's `zarr_vectors.taxonomy`), coarsest first as its
 * depth order lists them (others after), each with its names from an AnnData header's categories
 * (`headers/h5ad`, by tier name) when the store has one.
 */
export function taxonomyGroups(taxonomy: any, categories: Record<string, unknown> | undefined): ZarrVectorsGroup[] {
  const tiers: any[] = Array.isArray(taxonomy?.tiers) ? taxonomy.tiers : [];
  const order: string[] = Array.isArray(taxonomy?.depth_order) ? taxonomy.depth_order.map(String) : [];
  const rank = (name: string) => {
    const i = order.indexOf(name);
    return i === -1 ? order.length : i;
  };
  return tiers
    .filter((t) => typeof t?.name === "string" && typeof t?.attribute === "string")
    .sort((a, b) => rank(a.name) - rank(b.name))
    .map((t) => {
      const names = categories?.[t.name];
      return {
        name: t.name,
        attribute: t.attribute,
        ...(typeof t.color_attribute === "string" ? { colorAttribute: t.color_attribute } : {}),
        count: Number.isInteger(t.count) ? t.count : Array.isArray(names) ? names.length : 0,
        ...(Array.isArray(names) ? { names: names.map(String) } : {}),
        ...(typeof t.parent_tier === "string" ? { parent: t.parent_tier } : {}),
        ...(Array.isArray(t.parent_index) ? { parentIndex: t.parent_index.map(Number) } : {}),
      };
    });
}

// -------------------------------------------------------------- skeletons

/**
 * zarr-vectors-tools' skeleton layout (`skeleton_layout.py`): recorded on the
 * root; otherwise an SWC header means linked, a per-fragment `segment_id`
 * means split (the precomputed ingests), and anything else linked.
 */
async function skeletonLayout(
  access: ZarrVectorsStoreAccess,
  root: any,
  level0: ZarrVectorsLevelArrays,
  signal?: AbortSignal,
): Promise<"linked" | "split"> {
  const marker = root.attributes?.zarr_vectors_tools?.skeleton_layout;
  if (marker === "linked_across_chunks") return "linked";
  if (marker === "split_at_chunk_faces") return "split";
  const swc = await readJson(access.read, "headers/swc/zarr.json", signal);
  if (swc !== undefined) return "linked";
  return level0.fragmentSegmentIds !== undefined ? "split" : "linked";
}

// -------------------------------------------------------------- surfaces

/**
 * A surface store's header (`headers/surface`, as zarr-vectors-tools'
 * `SurfaceHeader` writes it, plus `surfaces` and `maps` from stores made
 * from FreeSurfer files in the page); undefined without one.
 */
export function surfaceInfo(json: any): ZarrVectorsSurfaceInfo | undefined {
  const h = json?.attributes;
  if (h === undefined || h === null || typeof h !== "object") return undefined;
  const strings = (o: any): Record<string, string> =>
    Object.fromEntries(
      Object.entries(o ?? {}).filter(
        (e): e is [string, string] => typeof e[1] === "string",
      ),
    );
  const labelTables: ZarrVectorsSurfaceInfo["labelTables"] = {};
  for (const [name, table] of Object.entries<any>(h.label_tables ?? {})) {
    if (table === null || typeof table !== "object") continue;
    labelTables[name] = Object.entries<any>(table)
      .map(([code, entry]) => ({
        code: Number(code),
        name: String(entry?.name ?? code),
        rgba: Array.isArray(entry?.rgba)
          ? [0, 1, 2, 3].map((i) => Number(entry.rgba[i] ?? 1))
          : [0.5, 0.5, 0.5, 1],
      }))
      .filter((l) => Number.isFinite(l.code))
      .sort((a, b) => a.code - b.code);
  }
  const maps = Array.isArray(h.maps)
    ? h.maps.map(String)
    : [...Object.keys(h.scalars ?? {}), ...Object.keys(labelTables)];
  return {
    geometry: typeof h.geometry === "string" ? h.geometry : "",
    alternates: strings(h.alternates),
    surfaces: strings(h.surfaces),
    maps,
    labelTables,
  };
}

/** Maps a surface is first looked at with, in this order. */
const SURFACE_FIRST = ["curv", "sulc", "thickness", "area"];
const SURFACE_SHAPES = ["inflated", "pial", "white", "sphere"];

/**
 * A surface store's attributes, most wanted first: curvature and thickness,
 * the parcellations, the other surfaces (`coords_inflated`…), then the
 * rest; never the join key.
 */
export function surfaceDefaults(
  names: readonly string[],
  surface: ZarrVectorsSurfaceInfo,
): string[] {
  const rank = (name: string) => {
    const first = SURFACE_FIRST.indexOf(name);
    if (first !== -1) return first;
    if (surface.labelTables[name] !== undefined) return 10;
    const shape = SURFACE_SHAPES.indexOf(surface.alternates[name] ?? "");
    if (shape !== -1) return 20 + shape;
    return 30;
  };
  return names
    .filter((n) => n !== "zv_join_key")
    .map((n, i) => ({ n, i, r: rank(n) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.n);
}

// -------------------------------------------------------------- levels

function levelPaths(multiscales: any): string[] {
  const paths = (multiscales?.[0]?.datasets ?? [])
    .map((d: any) => d?.path)
    .filter((p: unknown): p is string => typeof p === "string" && p !== "");
  return paths.length > 0 ? paths : ["0"];
}

/** What opening a level's links needs to know. */
interface LinksToRead {
  /** Level 0's `links/0`: a group there means one array per offset at every level. */
  family: any | undefined;
  /** Path of the links inside a chunk; undefined where the row order says them. */
  intra: string | undefined;
}

/**
 * A level's links: the `zarr.json` of those inside a chunk, and of `links/0`
 * where that is one array holding all of them (format 0.11).
 */
async function readLinks(
  access: ZarrVectorsStoreAccess,
  levelPath: string,
  index: number,
  links: LinksToRead | undefined,
  signal?: AbortSignal,
): Promise<{ intraLinks?: any; packedLinks?: any }> {
  if (links === undefined) return {};
  const { family, intra } = links;
  if (family === undefined || isPackedLinks(family)) {
    const packed =
      index === 0 ? family : await readJson(access.read, `${levelPath}/links/0/zarr.json`, signal);
    if (isPackedLinks(packed)) {
      parseZarrArrayMetadata(`${levelPath}/links/0`, packed);
      const { segments, ...attributes } = packed.attributes;
      const own = intra === undefined ? undefined : segments?.[intra.slice("links/0/".length)];
      return {
        packedLinks: packed,
        intraLinks:
          own === undefined ? undefined : { ...packed, attributes: { ...attributes, ...own } },
      };
    }
  }
  return {
    intraLinks:
      intra === undefined
        ? undefined
        : await readArrayJson(access.read, `${levelPath}/${intra}`, signal),
  };
}

/** What a writer was doing to a level when it was cut short, or `undefined`. */
function unfinishedLevel(meta: any): { doing: string; replacing: boolean } | undefined {
  if (meta.swapping) {
    return { doing: `replacing ${[meta.swapping].flat().join(", ")}`, replacing: true };
  }
  if (meta.incomplete) return { doing: String(meta.incomplete), replacing: false };
  return undefined;
}

async function readLevel(
  access: ZarrVectorsStoreAccess,
  index: number,
  path: string,
  rootChunkShape: number[],
  attributes: ZarrVectorsAttribute[],
  attributeJson: any[] | undefined,
  /** Undefined where links are not drawn. */
  links: LinksToRead | undefined,
  hasObjects: boolean,
  warnings: string[],
  signal?: AbortSignal,
): Promise<ZarrVectorsLevel | undefined> {
  const optional = (p: string) =>
    readArrayJson(access.read, `${path}/${p}`, signal);
  const [
    levelJson,
    vertices,
    vertexFragments,
    fragmentSegmentIds,
    { intraLinks, packedLinks },
    ...attrs
  ] = await Promise.all([
    readJson(access.read, `${path}/zarr.json`, signal),
    readJson(access.read, `${path}/vertices/zarr.json`, signal),
    optional("vertex_fragments"),
    hasObjects ? optional("fragment_attributes/segment_id") : undefined,
    readLinks(access, path, index, links, signal),
    ...attributes.map(
      (a, i) => attributeJson?.[i] ?? optional(`vertex_attributes/${a.name}`),
    ),
  ]);
  const meta = levelJson?.attributes?.zarr_vectors_level ?? {};
  const unfinished = unfinishedLevel(meta);
  if (unfinished !== undefined) {
    // The finest level is worth showing in part, unless its arrays are being replaced.
    if (index === 0 && unfinished.replacing) {
      throw new Error(
        `${path} was interrupted while ${unfinished.doing}; run that zarr-vectors command again to finish it`,
      );
    }
    warnings.push(
      `${path} was not finished (${unfinished.doing}); ` +
        (index === 0 ? "some of it may be missing" : "the level is left out"),
    );
    if (index > 0) return undefined;
  }
  if (vertices?.node_type !== "array") {
    throw new Error(
      `${path}/vertices has no description that can be read (its zarr.json ` +
        "is missing or damaged), or the store was written before " +
        "zarr-vectors 0.9.0 and must be written again",
    );
  }
  parseZarrArrayMetadata(`${path}/vertices`, vertices);
  const dtype = vertices.attributes?.dtype ?? "float32";
  if (!isElementType(dtype)) {
    throw new Error(`${path}/vertices has unsupported dtype ${dtype}`);
  }
  const vertexCount = Number(meta.vertex_count);
  return {
    index,
    path,
    chunkShape:
      Array.isArray(meta.chunk_shape) && meta.chunk_shape.length === 3
        ? meta.chunk_shape.map(Number)
        : rootChunkShape,
    vertexCount: Number.isFinite(vertexCount) ? vertexCount : undefined,
    fragmentLinkGroups:
      meta.link_fragments_aligned === true || meta.fragment_link_groups === true,
    refinement: meta.refinement === "add" ? "add" : "replace",
    attributeChunked:
      (Array.isArray(meta.chunk_dims) && meta.chunk_dims.length > 3) ||
      Array.isArray(meta.chunk_attribute_values),
    arrays: {
      vertices,
      vertexFragments,
      fragmentSegmentIds,
      intraLinks,
      ...(packedLinks === undefined ? {} : { packedLinks }),
      attributes: attrs,
    },
  };
}

// -------------------------------------------------------------- store

export async function openZarrVectorsStore(
  access: ZarrVectorsStoreAccess,
  selectedAttributes: readonly string[] | undefined,
  signal?: AbortSignal,
  /**
   * Called with level 0's path as soon as the store is known to have an
   * object index, before its levels are read, so the caller can start on
   * the objects meanwhile.
   */
  onObjects?: (levelPath: string, additive: boolean) => void,
): Promise<ZarrVectorsStore> {
  const { read } = access;
  const root = await readJson(read, "zarr.json", signal);
  if (root === undefined) {
    throw new Error(
      "no zarr.json found: the URL must be the store's root folder (the one " +
        "holding zarr.json), served by a running server",
    );
  }
  const zv = root?.attributes?.zarr_vectors;
  if (zv === undefined) {
    throw new Error(
      "not a zarr-vectors store: the root zarr.json has no zarr_vectors block",
    );
  }
  const warnings: string[] = [];
  const editable = checkFormat(zv, warnings);
  warnings.push(...unfinishedWork(root.attributes));
  const [lower, upper] = Array.isArray(zv.bounds) ? zv.bounds : [];
  if (lower?.length !== 3 || upper?.length !== 3) {
    throw new Error(
      "this viewer reads 3-D stores; bounds must be [[x, y, z], [x, y, z]]",
    );
  }
  if (!Array.isArray(zv.chunk_shape) || zv.chunk_shape.length !== 3) {
    throw new Error("store chunk_shape must have 3 entries");
  }

  const paths = levelPaths(root.attributes.multiscales);
  const [family, level0Vertices, objectIndex] = await Promise.all([
    readJson(read, `${paths[0]}/links/0/zarr.json`, signal),
    readJson(read, `${paths[0]}/vertices/zarr.json`, signal),
    readJson(read, `${paths[0]}/object_index/zarr.json`, signal),
  ]);
  if (level0Vertices?.node_type !== "array") {
    throw new Error(
      `${paths[0]}/vertices has no description that can be read (its zarr.json ` +
        "is missing or damaged), or the store was written before " +
        "zarr-vectors 0.9.0 and must be written again",
    );
  }
  const declaredWidth = Number(family?.attributes?.link_width);
  const { kind, ignored } = resolveGeometryKind(zv.geometry_types ?? [], {
    present: family !== undefined,
    width: Number.isInteger(declaredWidth) ? declaredWidth : undefined,
  });
  if (ignored.length > 0) {
    warnings.push(
      `ignoring declared geometry ${ignored.join(", ")}; rendering ${kind}`,
    );
  }
  const { primitive } = KIND_CAPABILITIES[kind];
  const convention =
    zv.links_convention ??
    (kind === "skeleton"
      ? "implicit_sequential_with_branches"
      : kind === "graph" || kind === "mesh"
        ? "explicit"
        : "implicit_sequential");
  if (
    convention !== "implicit_sequential" &&
    convention !== "implicit_sequential_with_branches" &&
    convention !== "explicit"
  ) {
    throw new Error(`unknown links_convention ${JSON.stringify(convention)}`);
  }
  const linkWidth =
    Number.isInteger(declaredWidth) && declaredWidth >= 2
      ? declaredWidth
      : primitive === "triangles"
        ? 3
        : 2;
  // A volume mesh (format 0.10): its records are solid cells, drawn as their boundary. One this reader does not
  // know would be drawn as polygons, wrongly: refused.
  const declaredElement = family?.attributes?.element;
  const element = declaredElement === undefined || declaredElement === null ? undefined : volumeElement(declaredElement, linkWidth);
  if (declaredElement !== undefined && declaredElement !== null && element === undefined) {
    throw new Error(
      `links/0 declares its records to be ${JSON.stringify(declaredElement)} cells of ${linkWidth} vertices, ` +
        "which this viewer cannot draw (it knows tetra, pyramid, wedge and hexahedron)",
    );
  }
  const hasObjects = objectIndex !== undefined;
  if (hasObjects) {
    const required = zv.required_capabilities;
    onObjects?.(
      paths[0],
      Array.isArray(required) && required.includes("additive_levels"),
    );
  }
  const links =
    primitive === "points"
      ? undefined
      : {
          family,
          intra: convention === "implicit_sequential" ? undefined : intraLinksPath(linkWidth),
        };

  const surface =
    primitive === "triangles"
      ? surfaceInfo(
          await readJson(read, "headers/surface/zarr.json", signal).catch(
            () => undefined,
          ),
        )
      : undefined;
  const { attributes, json, available } = await selectAttributes(
    access,
    paths[0],
    level0Vertices,
    zv,
    // `obj:` names choose object attributes; the frontend handles them.
    selectedAttributes?.filter((n) => !n.startsWith(OBJECT_ATTRIBUTE_PREFIX)),
    KIND_CAPABILITIES[kind].tangent !== undefined,
    warnings,
    signal,
    surface,
  );
  if (surface !== undefined) {
    for (const a of attributes) a.labels = surface.labelTables[a.name];
  }
  const allLevels = await Promise.all(
    paths.map((path, index) =>
      readLevel(
        access,
        index,
        path,
        zv.chunk_shape.map(Number),
        attributes,
        index === 0 ? json : undefined,
        links,
        hasObjects,
        warnings,
        signal,
      ),
    ),
  );
  const levels = allLevels.filter((level): level is ZarrVectorsLevel => {
    if (level === undefined) return false;
    if (level.attributeChunked) {
      warnings.push(
        `${level.path} is chunked by attribute value as well as space ` +
          "(chunk_attribute_values), which this viewer cannot read yet",
      );
      return false;
    }
    if (level.arrays.vertices.attributes?.encoding !== "draco") return true;
    warnings.push(
      `${level.path} stores Draco-encoded vertices, which this viewer ` +
        "cannot read yet",
    );
    return false;
  });
  if (levels.length === 0) {
    throw new Error("the store has no level this viewer can read");
  }

  // Groups (a taxonomy), with their names from an AnnData header when there is one.
  const groups = zv?.taxonomy
    ? taxonomyGroups(
        zv.taxonomy,
        (await readJson(read, "headers/h5ad/zarr.json", signal).catch(() => undefined))?.attributes?.categories,
      )
    : [];
  const axes: any[] = root.attributes.multiscales?.[0]?.axes ?? [];
  const hints = root.attributes.neuroglancer?.coordinate_space;
  const units = [0, 1, 2].map((i) =>
    normalizeUnitScale(
      Number(hints?.scales?.[i] ?? 1),
      hints?.units?.[i] ?? axes[i]?.unit ?? zv.crs?.units,
    ),
  );
  if (units.every((u) => u.unit === "")) {
    warnings.push("store declares no axis units; it is shown unitless");
  }
  const offset: number[] = Array.isArray(zv.coordinate_offset)
    ? zv.coordinate_offset.map(Number)
    : [];

  return {
    description: {
      geometryKind: kind,
      linksConvention: convention,
      linkWidth,
      ...(element !== undefined ? { element } : {}),
      skeletonLayout:
        convention === "implicit_sequential_with_branches"
          ? await skeletonLayout(access, root, levels[0].arrays, signal)
          : undefined,
      attributes,
      hasObjects,
      ...(surface !== undefined ? { surface } : {}),
      available,
      ...(groups.length ? { groups } : {}),
    },
    lowerBounds: lower.map(Number),
    upperBounds: upper.map(Number),
    coordinateOffset:
      offset.length === 3 &&
      offset.every(Number.isFinite) &&
      offset.some((v) => v !== 0)
        ? offset
        : undefined,
    axisNames: [0, 1, 2].map((i) =>
      String(hints?.names?.[i] ?? axes[i]?.name ?? "xyz"[i]),
    ),
    axisUnits: units.map((u) => u.unit),
    axisScales: units.map((u) => u.scale),
    levels,
    editable,
    warnings,
  };
}

// -------------------------------------------------------------- URLs

const ATTRIBUTES_PREFIX = "attributes=";

const CHANGES_PREFIX = "changes=";

/**
 * A source URL's fragment without `changes=<address>`, and that address: the
 * proofreading project whose edits change the surfaces of the store.
 */
export function splitChanges(fragment: string | undefined): {
  changes: string | undefined;
  rest: string | undefined;
} {
  const parts = (fragment ?? "").split("&");
  const found = parts.find((p) => p.startsWith(CHANGES_PREFIX));
  const changes =
    found && decodeURIComponent(found.slice(CHANGES_PREFIX.length));
  if (changes !== undefined && !/^(middleauth\+)?https?:\/\//.test(changes)) {
    throw new Error("#changes= takes the http address of a project");
  }
  return {
    changes: changes?.endsWith("/") === false ? `${changes}/` : changes,
    rest: parts.filter((p) => p !== found).join("&") || undefined,
  };
}

/** The `#attributes=a,b` selection of a source URL, or `undefined`. */
export function parseAttributesFragment(
  fragment: string | undefined,
): string[] | undefined {
  if (!fragment) return undefined;
  if (!fragment.startsWith(ATTRIBUTES_PREFIX)) {
    throw new Error("the supported fragments are #attributes=<names> and #changes=<address>");
  }
  // Split before decoding: an encoded comma is part of a name.
  return fragment
    .slice(ATTRIBUTES_PREFIX.length)
    .split(",")
    .map((part) => {
      try {
        return decodeURIComponent(part.trim());
      } catch {
        return part.trim();
      }
    })
    .filter((name) => name !== "");
}

/** The inverse of {@link parseAttributesFragment}. */
export function formatAttributesFragment(
  attributes: readonly string[] | undefined,
): string {
  if (attributes === undefined) return "";
  return `#${ATTRIBUTES_PREFIX}${attributes.map(encodeURIComponent).join(",")}`;
}

/**
 * The cells a level's grid spans. Computed in floats: a sub-unit chunk
 * (0.5 mm) must not truncate to zero.
 */
export function chunkIndexBounds(
  lowerBounds: readonly number[],
  upperBounds: readonly number[],
  chunkShape: readonly number[],
) {
  const lowerChunkBound = new Float32Array(3);
  const upperChunkBound = new Float32Array(3);
  for (let i = 0; i < 3; ++i) {
    if (!(chunkShape[i] > 0)) {
      throw new Error(`chunk_shape[${i}] must be positive`);
    }
    lowerChunkBound[i] = Math.floor(lowerBounds[i] / chunkShape[i]);
    // The upper bound is the largest coordinate, inclusive: a vertex on it
    // is stored in the cell that starts there.
    upperChunkBound[i] = Math.floor(upperBounds[i] / chunkShape[i]) + 1;
  }
  return { lowerChunkBound, upperChunkBound };
}
