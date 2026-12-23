/**
 * The words the panel uses: what a region asks of the streamlines as one
 * plain choice ("Through it", "An end in it", "Not through it"), a region's
 * name ("Sphere A"), and a bundle's rule as a sentence that can be read back
 * ("Streamlines through sphere A and sphere B, not through box C.").  Pure,
 * so it is tested without a viewer.
 */
import type { FilterSpec } from "./filter.js";
import type { Roi } from "./roi.js";

/** What a group and its objects are called, by what the dataset holds. */
export interface Nouns {
  group: string;
  groups: string;
  object: string;
  objects: string;
}

const BUNDLE: Nouns = { group: "bundle", groups: "bundles", object: "streamline", objects: "streamlines" };
const group = (object: string): Nouns => ({ group: "group", groups: "groups", object, objects: `${object}s` });

/** The words for a dataset: `geometry` is a Zarr Vectors store's, once open (until then it is taken for a tractogram). */
export function nounsOf(kind: string | undefined, geometry: string | undefined): Nouns {
  if (kind === "segmentation") return group("segment");
  if (kind === "annotations" || kind === "precomputed-annotations") return group("annotation");
  if (geometry === undefined || /^(streamline|polyline|line)s?$/.test(geometry)) return BUNDLE;
  return group(/skeleton/.test(geometry) ? "skeleton" : "object");
}

/** A count with its noun: "1 streamline", "3,900 streamlines". */
export function counted(n: number, nouns: Nouns): string {
  return `${n.toLocaleString()} ${n === 1 ? nouns.object : nouns.objects}`;
}

export const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * What a region asks, as one choice: which part of a streamline (any of it,
 * either end, both ends) and whether that is needed ("and"), needed of one
 * region among several ("or"), or not allowed ("not").
 */
export type Role = `${Roi["op"]}` | `${Roi["op"]}-either` | `${Roi["op"]}-both`;

export function roleOf(roi: Pick<Roi, "op" | "ends">): Role {
  return roi.ends === undefined ? roi.op : `${roi.op}-${roi.ends}`;
}

export function rolePatch(role: Role): Pick<Roi, "op" | "ends"> {
  const [op, ends] = role.split("-") as [Roi["op"], Roi["ends"]];
  return { op, ends };
}

const ROLES: [Role, string][] = [
  ["and", "Through it"],
  ["not", "Not through it"],
  ["and-either", "An end in it"],
  ["and-both", "Both ends in it"],
  ["not-either", "No end in it"],
  ["not-both", "Not both ends in it"],
  ["or", "Or through it"],
  ["or-either", "Or an end in it"],
  ["or-both", "Or both ends in it"],
];

/** The choices for a region; those about ends only where the objects have ends and the region is not a plane. */
export function roleOptions(ends: boolean): [Role, string][] {
  return ends ? ROLES : ROLES.filter(([role]) => !role.includes("-"));
}

/** A region's letter: A to Z, then AA, AB… */
export function letter(index: number): string {
  return (index >= 26 ? letter(Math.floor(index / 26) - 1) : "") + String.fromCharCode(65 + (index % 26));
}

/** A region's name: "Sphere A"; a label by its own name; a mask by its image. */
export function regionName(roi: Roi, index: number): string {
  if (roi.shape !== "mask") return `${capital(roi.shape)} ${letter(index)}`;
  const m = roi.mask;
  if (m?.label !== undefined) return m.name ?? `Label ${m.label}`;
  return `Mask ${letter(index)} (${m?.layer ?? "no image"})`;
}

/** A region's name within a sentence: its shape in small letters, a label's own name as it is. */
function inSentence(roi: Roi, index: number): string {
  const name = regionName(roi, index);
  return roi.shape === "mask" && roi.mask?.name !== undefined && roi.mask.label !== undefined ? name : name.charAt(0).toLowerCase() + name.slice(1);
}

const list = (words: string[], last: string) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} ${last} ${words[words.length - 1]}`);

/**
 * What a group holds, as a sentence.  One "or" region alone is needed as an
 * "and" region is (at least one of one), and is said so.
 */
export function ruleText(rois: Roi[], filter: FilterSpec, nouns: Nouns): string {
  const named = rois.map((roi, i) => ({ roi, name: inSentence(roi, i) }));
  const ors = named.filter((r) => r.roi.op === "or");
  const needed = named.filter((r) => r.roi.op === "and" || (r.roi.op === "or" && ors.length === 1));
  const not = named.filter((r) => r.roi.op === "not");
  const of = (from: typeof named, ends: Roi["ends"]) => from.filter((r) => r.roi.ends === ends).map((r) => r.name);
  const parts: string[] = [];
  const say = (names: string[], before: string, last = "and") => {
    if (names.length > 0) parts.push(before + list(names, last));
  };
  say(of(needed, undefined), "through ");
  for (const name of of(needed, "either")) parts.push(`with an end in ${name}`);
  for (const name of of(needed, "both")) parts.push(`with both ends in ${name}`);
  if (ors.length > 1) {
    const said = [of(ors, undefined), of(ors, "either"), of(ors, "both")];
    const words = [said[0].length > 0 ? `through ${list(said[0], "or")}` : "", ...said[1].map((n) => `with an end in ${n}`), ...said[2].map((n) => `with both ends in ${n}`)].filter((w) => w !== "");
    parts.push(list(words, "or"));
  }
  say(of(not, undefined), "not through ", "or");
  say(of(not, "either"), "with no end in ", "or");
  for (const name of of(not, "both")) parts.push(`not with both ends in ${name}`);
  const number = (v: number) => String(Number(v.toPrecision(4)));
  for (const [id, [lo, hi]] of Object.entries(filter.ranges)) parts.push(`with ${id} from ${number(lo)} to ${number(hi)}`);
  say(filter.includeTags, "in stored group ", "or");
  say(filter.excludeTags, "not in stored group ", "or");
  if (parts.length === 0) return "";
  return `${capital(nouns.objects)} ${parts.join(", ")}.`;
}

/** A length in millimetres as the panel shows it: "111 mm", "8.4 mm", "0.35 mm". */
export function lengthText(mm: number): string {
  return `${mm >= 100 ? Math.round(mm) : Number(mm.toPrecision(mm >= 10 ? 3 : 2))} mm`;
}
