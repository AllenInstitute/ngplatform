/**
 * The shader a Zarr Vectors layer is coloured by (points, lines, meshes):
 * by the direction a line runs in, by its segments (the layer's own colours,
 * one each or one for all), by a group the vertex belongs
 * to (a tier of a taxonomy: each group in its stored colour or a palette's,
 * groups not chosen hidden), or by an attribute through a colour map
 * between a low and a high value, values outside that window hidden or
 * drawn at its ends.  The Colour section of the layer's card writes it
 * (inspector/colour_by.ts); the low and high are shader controls, so
 * dragging them recompiles nothing.
 *
 * The choices are kept in the first line (`// Colour by: {…}`), so the
 * controls show them again.  A shader edited by hand below that line is the
 * person's own (`writtenLook` tells): the controls then leave it alone.
 * Pure text, no Neuroglancer: tested in Node.
 */
import { COLORMAPS } from "./colormaps.js";

export interface ColourByLook {
  by: "segment" | "direction" | "group" | "attribute";
  /** By group: the tier's index attribute (its shader id) and colour attribute (0xRRGGBB), and which groups show. */
  group?: {
    tier: string;
    attribute: string;
    colorAttribute?: string;
    /** "stored": each group's colour from the store; "palette": one per group from a fixed palette. */
    colours: "stored" | "palette";
    /** The groups shown, by index; undefined: all. */
    shown?: number[];
  };
  /** By attribute: its shader id, the colour map, the controls' range and the window. */
  attribute?: string;
  colormap?: string;
  range?: [number, number];
  low?: number;
  high?: number;
  /** Hide what lies outside [low, high] (else drawn in the map's end colours). */
  hideOutside?: boolean;
}

const HEADER = "// Colour by: ";

/** The colour maps offered: the image layers' maps that are one function. */
export const COLOUR_BY_COLORMAPS: { id: string; label: string }[] = COLORMAPS.filter((m) => m.definition !== undefined).map((m) => ({ id: m.id, label: m.label }));

function num(v: number): string {
  const s = String(Number(v.toPrecision(6)));
  return /[.e]/.test(s) ? s : `${s}.0`;
}

/** Sorted indices as runs [first, last]: a list of groups as few comparisons as it allows. */
export function runs(indices: readonly number[]): [number, number][] {
  const sorted = [...new Set(indices.filter((i) => Number.isInteger(i) && i >= 0))].sort((a, b) => a - b);
  const out: [number, number][] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && i === last[1] + 1) last[1] = i;
    else out.push([i, i]);
  }
  return out;
}

/** The most runs of shown groups a shader tests (past this, every group shows and the controls say so). */
export const MAX_RUNS = 256;

/** What has no value, or no group: grey. */
const NONE = "vec3(0.4)";

/**
 * The shader for `look`; `prop_<id>()` reads the layer's attributes (dense_frontend.ts).
 * `before`: as it was written until December 2026, when a value that is not
 * there took the lowest value's colour; links made then still hold it.
 */
export function colourShader(look: ColourByLook, before = false): string {
  const lines = [`${HEADER}${JSON.stringify(look)}`];
  const body: string[] = [];
  if (look.by === "group" && look.group !== undefined) {
    const g = look.group;
    body.push(`  float group = prop_${g.attribute}();`);
    const shown = g.shown === undefined ? undefined : runs(g.shown);
    if (shown !== undefined && shown.length <= MAX_RUNS) {
      lines.push(
        "bool zvShown(float group) {",
        "  int k = int(floor(group + 0.5));",
        ...shown.map(([a, b]) => (a === b ? `  if (k == ${a}) return true;` : `  if (k >= ${a} && k <= ${b}) return true;`)),
        "  return false;",
        "}",
      );
      body.push("  if (!zvShown(group)) discard;");
    }
    if (g.colours === "stored" && g.colorAttribute !== undefined) {
      lines.push(
        "vec3 zvPacked(float packed) {",
        "  // 0xRRGGBB, exact as a float up to 2^24.",
        "  float v = floor(packed + 0.5);",
        "  return vec3(floor(v / 65536.0), mod(floor(v / 256.0), 256.0), mod(v, 256.0)) / 255.0;",
        "}",
      );
      body.push(`  emitRGB(zvPacked(prop_${g.colorAttribute}()));`);
    } else {
      lines.push(
        "vec3 zvPalette(float group) {",
        "  // A colour per group: hues spread by the golden angle, two lightnesses alternating.",
        "  float k = floor(group + 0.5);",
        "  float h = fract(k * 0.61803398875);",
        "  vec3 c = clamp(abs(mod(h * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);",
        "  return mix(vec3(1.0), c, mod(k, 2.0) < 1.0 ? 0.75 : 0.55) * (mod(floor(k / 2.0), 2.0) < 1.0 ? 1.0 : 0.8);",
        "}",
      );
      body.push(before ? "  emitRGB(zvPalette(group));" : `  emitRGB(group < -0.5 ? ${NONE} : zvPalette(group));`);
    }
  } else if (look.by === "attribute" && look.attribute !== undefined) {
    const [lo, hi] = look.range ?? [0, 1];
    const span = hi - lo || 1;
    const step = num(Math.abs(span) / 1000);
    lines.push(
      `#uicontrol float low slider(min=${num(lo)}, max=${num(hi)}, step=${step}, default=${num(look.low ?? lo)})`,
      `#uicontrol float high slider(min=${num(lo)}, max=${num(hi)}, step=${step}, default=${num(look.high ?? hi)})`,
    );
    const definition = COLORMAPS.find((m) => m.id === (look.colormap ?? "viridis"))?.definition ?? COLORMAPS.find((m) => m.definition !== undefined)?.definition ?? "";
    lines.push(definition);
    body.push(`  float value = prop_${look.attribute}();`);
    if (look.hideOutside) body.push("  if (!(value >= low && value <= high)) discard;");
    const mapped = "colormap(clamp((value - low) / max(high - low, 1e-12), 0.0, 1.0))";
    body.push(before ? `  emitRGB(${mapped});` : `  emitRGB(isnan(value) ? ${NONE} : ${mapped});`);
  } else if (look.by === "direction") {
    body.push("  emitRGB(abs(prop_tangent()));");
  } else {
    body.push("  emitDefault();");
  }
  return `${lines.join("\n")}\nvoid main() {\n${body.join("\n")}\n}\n`;
}

/** The look a shader was written for, from its first line; undefined for any other shader. */
export function colourLookOf(shader: string): ColourByLook | undefined {
  const first = shader.split("\n", 1)[0];
  if (!first.startsWith(HEADER)) return undefined;
  try {
    const look = JSON.parse(first.slice(HEADER.length));
    return look !== null && typeof look === "object" && typeof look.by === "string" ? (look as ColourByLook) : undefined;
  } catch {
    return undefined;
  }
}

const squash = (shader: string) => shader.replace(/\s+/g, " ").trim();
/** What a layer starts with, before anything is chosen: its own colours, or (curves) their direction. */
const STARTS: [string, ColourByLook][] = [
  ["void main() { emitDefault(); }", { by: "segment" }],
  ["void main() { emitRGB(abs(prop_tangent())); }", { by: "direction" }],
];

/**
 * The look of a shader that is exactly what the controls (or a layer's
 * start) write; undefined for one written or edited by hand, even below a
 * `// Colour by:` line, which the controls must not write over unasked.
 */
export function writtenLook(shader: string): ColourByLook | undefined {
  const text = squash(shader);
  const look = colourLookOf(shader);
  if (look !== undefined) return squash(colourShader(look)) === text || squash(colourShader(look, true)) === text ? look : undefined;
  return STARTS.find(([start]) => start === text)?.[1];
}

/** `v` to six figures, as the shader's text has it, never past it (`up`: never below it) as a 32-bit number, so no value drawn falls outside. */
function outward(v: number, up: boolean): number {
  const r = Number(v.toPrecision(6));
  const [f, g] = [Math.fround(r), Math.fround(v)];
  if (up ? f >= g : f <= g) return r;
  const step = 10 ** (Math.floor(Math.log10(Math.abs(v))) - 5);
  return Number((r + (up ? step : -step)).toPrecision(6));
}

/** The most values sorted for the percentiles; of more, evenly spaced ones. */
const SORTED = 200_000;

/**
 * Where an attribute's controls start, from its values: the sliders span all of them (finite ones), the
 * window from the 2nd to the 98th percentile.
 */
export function attributeRange(values: ArrayLike<number>): Required<Pick<ColourByLook, "range" | "low" | "high">> {
  let [min, max] = [Infinity, -Infinity];
  const some: number[] = [];
  const stride = Math.max(1, Math.ceil(values.length / SORTED));
  for (let i = 0; i < values.length; ++i) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    if (i % stride === 0) some.push(v);
  }
  if (min > max) return { range: [0, 1], low: 0, high: 1 };
  const sorted = Float64Array.from(some).sort();
  // Each end to the value further out, so that a few values (one for each of seven streamlines) keep their ends.
  const at = (index: number, or: number) => sorted[index] ?? or;
  const lo = outward(min, false);
  const hi = min === max ? lo + 1 : outward(max, true);
  const low = outward(at(Math.floor(0.02 * (sorted.length - 1)), min), false);
  const high = Math.min(hi, outward(at(Math.ceil(0.98 * (sorted.length - 1)), max), true));
  // Nearly all of them one value (a neuron's compartments): the whole range, so that the others are told apart.
  return min < max && high <= low ? { range: [lo, hi], low: lo, high: hi } : { range: [lo, hi], low, high: Math.max(low, high) };
}

/** An attribute's shader id, as the Zarr Vectors plugin makes it (`safeAttributeId`, for names without clashes); `obj:<name>` is obj_<name>. */
export function attributeShaderId(name: string): string {
  if (name.startsWith("obj:")) name = `obj_${name.slice(4)}`;
  let base = name.replace(/[^a-zA-Z0-9_]/g, "_");
  if (!/^[a-z]/.test(base)) base = `a_${base}`;
  return base.replace(/__+/g, "_");
}

/**
 * A layer's look as it is drawn now, from its state (`skeletonRendering`:
 * the shader, and its controls, where the low and high are as last
 * dragged); undefined when it colours by segment or its shader is not one
 * the Colour by controls wrote.  For the plugins that draw a layer
 * themselves (Luxar, Anatomical rendering) in the layer's colours.
 */
export function layerColourLook(spec: unknown): ColourByLook | undefined {
  const rendering = (spec as { skeletonRendering?: { shader?: unknown; shaderControls?: Record<string, unknown> } } | undefined)?.skeletonRendering;
  const look = typeof rendering?.shader === "string" ? colourLookOf(rendering.shader) : undefined;
  if (look === undefined || look.by === "segment" || look.by === "direction") return undefined;
  if (look.by === "group") return look.group === undefined ? undefined : look;
  if (look.attribute === undefined) return undefined;
  const control = (k: "low" | "high") => {
    const v = rendering?.shaderControls?.[k];
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  };
  return { ...look, low: control("low") ?? look.low, high: control("high") ?? look.high };
}

/** The attributes (shader ids) a look reads. */
export function lookAttributes(look: ColourByLook | undefined): string[] {
  if (look?.by === "group" && look.group !== undefined) return [look.group.attribute, ...(look.group.colours === "stored" && look.group.colorAttribute ? [look.group.colorAttribute] : [])];
  if (look?.by === "attribute" && look.attribute !== undefined) return [look.attribute];
  return [];
}

/** A group's palette colour (RGB 0 to 1), as the shader's zvPalette draws it. */
export function groupPalette(group: number): [number, number, number] {
  const k = Math.floor(group + 0.5);
  const h = (((k * 0.61803398875) % 1) + 1) % 1;
  const lightness = ((k % 2) + 2) % 2 < 1 ? 0.75 : 0.55;
  const dim = ((Math.floor(k / 2) % 2) + 2) % 2 < 1 ? 1 : 0.8;
  return [0, 4, 2].map((o) => {
    const c = Math.min(1, Math.max(0, Math.abs((((h * 6 + o) % 6) + 6) % 6 - 3) - 1));
    return (1 + (c - 1) * lightness) * dim;
  }) as [number, number, number];
}

/** A stored colour (0xRRGGBB as a number) as RGB 0 to 1, as the shader's zvPacked reads it. */
export function unpackRgb(packed: number): [number, number, number] {
  const v = Math.floor(packed + 0.5);
  return [Math.floor(v / 65536) % 256, Math.floor(v / 256) % 256, v % 256].map((c) => c / 255) as [number, number, number];
}
