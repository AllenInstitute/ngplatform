/**
 * What the panel asks and sends, without the panel: which images a tool can
 * be run on, a setting's value as the card takes it, the job's arguments.
 * The runner checks everything again against the card.
 */
import type { InstalledTool, LayerInfo, ToolSetting } from "@ngplatform/sdk";

export type Value = boolean | number | string;
export type Values = Record<string, Value>;

/** An image to run on: a layer's source, or a path chosen under the runner's folders. */
export interface Input {
  key: string;
  label: string;
  source?: string;
  path?: string;
}

/** Whether a tool bends images onto one another: the Registration panel runs those. */
export const bends = (tool: Pick<InstalledTool, "how">): boolean => tool.how === "fit" || tool.how === "template";

const NIFTI = /\.nii(\.gz)?(?=$|[|?#/])/i;
export const isNifti = (text: string): boolean => NIFTI.test(text);

/** A file on this computer that opens here and that tools do not read: its ending. */
export const unreadBy = (source: string): string | undefined => /\/local\/[^|]*?(\.(?:p?tiff?|svs|ndpi|npy|mg[hz]|nrrd|nhdr|mh[ad]|mif(?:\.gz)?|mih|head|mnc(?:\.gz)?|mrcs?|rec|st|ali|map|h5|hdf5|nwb|ims|hdfimage|dicom|dcm|ima|hdr))(?=\/?(?:$|[|?#]))/i.exec(source)?.[1].toLowerCase();

const base = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path;
const folder = (path: string) => path.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "");

/** The scene's images (not segmentations or vectors), each once. */
export function inputsOf(layers: Pick<LayerInfo, "name" | "type" | "sources">[]): Input[] {
  const seen = new Set<string>();
  const out: Input[] = [];
  for (const l of layers) {
    const source = l.sources[0];
    if (l.type !== "image" || source === undefined || seen.has(source)) continue;
    seen.add(source);
    out.push({ key: `layer:${source}`, label: l.name, source });
  }
  return out;
}

/** A length and its unit: "1.5 mm". */
export function size(text: unknown): { value: number; unit: string } | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(nm|um|µm|mm)\s*$/.exec(String(text));
  return m === null ? undefined : { value: Number(m[1]), unit: m[2] === "µm" ? "um" : m[2] };
}

const NM: Record<string, number> = { nm: 1, um: 1e3, mm: 1e6 };
/** A limit of a size setting, in the unit its default is given in. */
function sizeIn(text: unknown, unit: string): number | undefined {
  const s = size(text);
  return s === undefined ? undefined : Number(((s.value * NM[s.unit]) / NM[unit]).toPrecision(12));
}

/** The numbers a setting may take, in its own unit. */
export function limits(s: ToolSetting): { low?: number; high?: number; unit?: string } {
  if (s.type !== "size") return { low: typeof s.low === "number" ? s.low : undefined, high: typeof s.high === "number" ? s.high : undefined };
  const unit = size(s.default)?.unit ?? "um";
  return { low: sizeIn(s.low, unit), high: sizeIn(s.high, unit), unit };
}

export function defaults(tool: InstalledTool): Values {
  return Object.fromEntries(Object.entries(tool.settings ?? {}).map(([name, s]) => [name, s.default]));
}

/** The number a number box holds, as the setting takes it; what is wrong with it as a text. */
export function numberFor(s: ToolSetting, value: number): { value: Value } | { wrong: string } {
  const { low, high, unit } = limits(s);
  const u = unit === undefined ? "" : ` ${unit === "um" ? "µm" : unit}`;
  if (!Number.isFinite(value)) return { wrong: `${s.title}: a number is needed` };
  if (s.type === "int" && !Number.isInteger(value)) return { wrong: `${s.title}: a whole number is needed` };
  if ((low !== undefined && value < low) || (high !== undefined && value > high)) return { wrong: `${s.title}: from ${low} to ${high}${u}` };
  return { value: unit === undefined ? value : `${value} ${unit}` };
}

/** The six ways an axis can point, as the body's directions. */
export const DIRECTIONS: [string, string][] = [
  ["", "Choose…"],
  ["S", "Up (head)"],
  ["I", "Down (feet)"],
  ["A", "Front"],
  ["P", "Back"],
  ["L", "Left"],
  ["R", "Right"],
];
const PAIR: Record<string, string> = { S: "SI", I: "SI", A: "AP", P: "AP", L: "LR", R: "LR" };

/** The three letters for z, y and x, or why they are not a direction yet. */
export function orientation(letters: string[]): { value: string } | { wrong: string } {
  if (letters.length !== 3 || letters.some((l) => PAIR[l] === undefined)) return { wrong: "Say which way the image points: this tool must know, and the image does not say." };
  if (new Set(letters.map((l) => PAIR[l])).size !== 3) return { wrong: "The three directions must be one of up or down, one of front or back, and one of left or right." };
  return { value: letters.join("") };
}

/** Whether the person must say which way the image points: a tool that has to know, and an image that is not a NIfTI. */
export function asksDirection(tool: InstalledTool | undefined, input: Input | undefined): boolean {
  return tool?.needs_orientation === true && input !== undefined && !isNifti(input.path ?? input.source ?? "") && !isNifti(input.label);
}

/** Whether a converter takes a file, by its ending; true for a tool that runs on images. */
export function takes(tool: InstalledTool | undefined, input: Input | undefined): boolean {
  if (input === undefined) return false;
  return !tool?.takes ? !isForeign(input) : input.path !== undefined && tool.takes.some((t) => input.path!.toLowerCase().endsWith(t));
}
/** A chosen file that is no image a tool can be run on. */
const isForeign = (input: Input) => input.path !== undefined && !isNifti(input.path) && !/\.zarr[\\/]*$/i.test(input.path);

/** Where the result is suggested to go: beside the image, named after the tool; a converted file keeps its name. */
export function suggested(path: string, tool: Pick<InstalledTool, "name" | "takes">, values: Values = {}): string {
  if (tool.takes) return `${folder(path)}/${base(path).replace(/\.[^.]+$/, "")}${Number(values.picture) > 1 ? `_${values.picture}` : ""}.ome.zarr`;
  const nifti = isNifti(path);
  const stem = base(path).replace(/(\.nii(\.gz)?|\.ome\.zarr|\.zarr)$/i, "");
  return `${folder(path)}/${stem}_${tool.name}${nifti ? ".nii.gz" : ".ome.zarr"}`;
}

/** The settings that differ from the card's: only these are sent. */
export function changedSettings(tool: InstalledTool, values: Values): Values {
  return Object.fromEntries(Object.entries(tool.settings ?? {}).filter(([name, s]) => values[name] !== undefined && values[name] !== s.default).map(([name]) => [name, values[name]]));
}

/** Where a warp is suggested to go: beside the image that moves, named after both. */
export function suggestedWarp(moving: string, fixed: string): string {
  const stem = (path: string) => base(path).replace(/(\.nii(\.gz)?|\.ome\.zarr|\.zarr)$/i, "");
  return `${folder(moving)}/${stem(moving)}_to_${stem(fixed)}_warp.nii.gz`;
}

/** What the job is started with. */
export function jobArgs(tool: InstalledTool, input: string, output: string, values: Values, direction?: string): Record<string, unknown> {
  return { tool: tool.name, input, output, settings: changedSettings(tool, values), ...(direction !== undefined ? { orientation: direction } : {}) };
}

/** What a run takes, in a few words: "about 2 min, 16 GB of memory, a graphics card". */
export function needsText(tool: InstalledTool): string {
  const parts = [
    tool.minutes ? `about ${tool.minutes} min` : "",
    tool.memory_gb ? `${tool.memory_gb} GB of memory` : "",
    tool.needs_card ? "a graphics card" : tool.can_use_card ? "a graphics card if there is one" : "",
  ].filter(Boolean);
  return [parts.length > 0 ? `Takes ${parts.join(", ")}.` : "", tool.at ? `Works at ${tool.at}; the result is laid over the full image.` : ""].filter(Boolean).join(" ");
}
