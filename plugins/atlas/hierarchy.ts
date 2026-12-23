/**
 * An atlas as a tree of regions, made from a segmentation's lookup table:
 *
 * - a table with parents (the Allen ontology's structure graph): its own
 *   hierarchy, each structure under the one it is part of;
 * - FreeSurfer's labels: grouped by what their codes and names say (cortex,
 *   white matter, subcortical grey matter, cerebellum, brain stem,
 *   ventricles);
 * - Schaefer's parcellations: by network, then hemisphere;
 * - any other table: flat, in the table's order;
 * - no table: the values found in the image, the largest first.
 *
 * Two labels whose names differ only in their side ("Left-Hippocampus",
 * "Right-Hippocampus") are one region, with the two under it, so that the
 * left and the right can be read side by side.
 *
 * A group the table does not number (FreeSurfer's "Cerebral cortex") has no
 * value; a region's labels are its own value and its descendants'.  Pure
 * functions, no DOM: tested in ./tests.
 */
import type { LookupEntry, LookupTable } from "@ngplatform/sdk";

export type Side = "left" | "right";

export interface Region {
  /** Unique in its atlas: the value, or `group:<path>` for a group the table does not number. */
  key: string;
  /** The label's value in the image; undefined for a group. */
  value?: bigint;
  /** The full name. */
  name: string;
  /** A short name, when the table gives a full name too (the Allen ontology's acronyms). */
  acronym?: string;
  colour?: [number, number, number];
  /** The side of the body its name (or FreeSurfer code) says it is on. */
  side?: Side;
  parent?: Region;
  children: Region[];
}

/** How the tree was made, for saying so. */
export type AtlasKind = "hierarchy" | "freesurfer" | "schaefer" | "flat" | "values";

export const KIND_TEXT: Record<AtlasKind, string> = {
  hierarchy: "the table's own hierarchy",
  freesurfer: "FreeSurfer's labels grouped by their codes and names",
  schaefer: "Schaefer's parcels by network and hemisphere",
  flat: "a list in the table's order (the table has no hierarchy)",
  values: "the values in the image, the largest first",
};

export class Atlas {
  private readonly byValue = new Map<bigint, Region>();
  private readonly byKey = new Map<string, Region>();

  constructor(
    readonly roots: Region[],
    readonly kind: AtlasKind,
  ) {
    for (const r of this.all()) {
      this.byKey.set(r.key, r);
      if (r.value !== undefined) this.byValue.set(r.value, r);
    }
  }

  /** The tree a table makes (see the top of this file). */
  static fromTable(table: LookupTable): Atlas {
    const { entries } = table;
    if (entries.some((e) => e.parent !== undefined)) return new Atlas(hierarchy(entries), "hierarchy");
    if (isFreeSurfer(entries)) return new Atlas(freeSurferGroups(entries), "freesurfer");
    if (isSchaefer(entries)) return new Atlas(schaeferGroups(entries), "schaefer");
    return new Atlas(paired(entries.map((e) => sided(regionOf(e), nameSide(e.name)?.side))), "flat");
  }

  /** With no table: a region for each value found in the image, named by its number. */
  static fromValues(values: readonly bigint[]): Atlas {
    return new Atlas(values.map(unnamed), "values");
  }

  /** Lists values the table does not name under a group of their own, at the end; returns whether any was new. */
  addUnnamed(values: readonly bigint[]): boolean {
    const added = values.filter((v) => !this.byValue.has(v));
    if (added.length === 0) return false;
    let group = this.byKey.get(UNNAMED);
    if (group === undefined) {
      group = { key: UNNAMED, name: "Values not in the table", children: [] };
      this.roots.push(group);
      this.byKey.set(group.key, group);
    }
    for (const v of added) {
      const r = unnamed(v);
      adopt(group, r);
      this.byKey.set(r.key, r);
      this.byValue.set(v, r);
    }
    return true;
  }

  /** Whether the table names a value (not one added by `addUnnamed`). */
  names(value: bigint): boolean {
    const r = this.byValue.get(value);
    return r !== undefined && r.parent?.key !== UNNAMED;
  }

  /** Every region, depth first. */
  all(): Region[] {
    const out: Region[] = [];
    const visit = (r: Region) => {
      out.push(r);
      r.children.forEach(visit);
    };
    this.roots.forEach(visit);
    return out;
  }

  get size(): number {
    return this.byKey.size;
  }

  region(key: string): Region | undefined {
    return this.byKey.get(key);
  }

  /** The region a label value is, if the table has it. */
  regionOf(value: bigint): Region | undefined {
    return this.byValue.get(value);
  }

  /** A region and everything above it, the root first. */
  path(region: Region): Region[] {
    const out: Region[] = [];
    for (let r: Region | undefined = region; r !== undefined; r = r.parent) out.unshift(r);
    return out;
  }

  /** "Isocortex › Somatomotor areas › Primary motor area". */
  pathText(region: Region, separator = " › "): string {
    return this.path(region)
      .map((r) => r.name)
      .join(separator);
  }

  /** A region and all its descendants, depth first. */
  descendants(region: Region): Region[] {
    const out: Region[] = [];
    const visit = (r: Region) => {
      out.push(r);
      r.children.forEach(visit);
    };
    visit(region);
    return out;
  }

  /** The label values of a region and its descendants, or of those on one side. */
  values(region: Region, side?: Side): bigint[] {
    return this.descendants(region)
      .filter((r) => side === undefined || r.side === side)
      .map((r) => r.value)
      .filter((v): v is bigint => v !== undefined);
  }

  /** Each region's total on the left and on the right (as `totals`); regions with labels on neither are left out. */
  sides(perValue: ReadonlyMap<bigint, number>): Map<Region, Record<Side, number>> {
    const out = new Map<Region, Record<Side, number>>();
    const visit = (r: Region): Record<Side, number> => {
      const sum = { left: 0, right: 0 };
      if (r.side !== undefined && r.value !== undefined) sum[r.side] += perValue.get(r.value) ?? 0;
      for (const c of r.children) {
        const s = visit(c);
        sum.left += s.left;
        sum.right += s.right;
      }
      if (sum.left > 0 || sum.right > 0) out.set(r, sum);
      return sum;
    };
    this.roots.forEach(visit);
    return out;
  }

  /**
   * The regions whose name, acronym or value match every word of `query`
   * (case aside), and those to show for them: the matches, their ancestors
   * (to reach them) and, with `descendants`, everything under a match.
   */
  search(query: string, descendants = false): { matches: Set<Region>; shown: Set<Region> } {
    const words = query.toLowerCase().split(/\s+/).filter((w) => w !== "");
    const matches = new Set<Region>();
    const shown = new Set<Region>();
    if (words.length === 0) return { matches, shown };
    for (const r of this.all()) {
      const text = `${r.name} ${r.acronym ?? ""}`.toLowerCase();
      const value = r.value?.toString();
      if (!words.every((w) => text.includes(w) || w === value)) continue;
      matches.add(r);
      for (const a of this.path(r)) shown.add(a);
      // A region of two sides brings both.
      if (isPair(r)) for (const c of r.children) shown.add(c);
      if (descendants) for (const d of this.descendants(r)) shown.add(d);
    }
    return { matches, shown };
  }

  /**
   * Each region's total over itself and its descendants, of a number per
   * label value (voxel counts); regions with none are left out.
   */
  totals(perValue: ReadonlyMap<bigint, number>): Map<Region, number> {
    const out = new Map<Region, number>();
    const visit = (r: Region): number => {
      let sum = r.value === undefined ? 0 : (perValue.get(r.value) ?? 0);
      for (const c of r.children) sum += visit(c);
      if (sum > 0) out.set(r, sum);
      return sum;
    };
    this.roots.forEach(visit);
    return out;
  }
}

/** A table's entry as a region: a full name with its acronym, when the table gives both. */
function regionOf(e: LookupEntry): Region {
  const full = e.description !== undefined && e.description !== e.name;
  return { key: e.value.toString(), value: e.value, name: full ? e.description! : e.name, ...(full ? { acronym: e.name } : {}), colour: e.colour, children: [] };
}

function adopt(parent: Region, child: Region): void {
  child.parent = parent;
  parent.children.push(child);
}

/** The key of the group `addUnnamed` makes. */
const UNNAMED = "group:unnamed";

const unnamed = (value: bigint): Region => ({ key: value.toString(), value, name: `Value ${value}`, children: [] });

// ---------------------------------------------------------- left and right

const sided = (r: Region, side: Side | undefined): Region => (side === undefined ? r : { ...r, side });

const LEFT_RIGHT: Record<string, Side> = { left: "left", lh: "left", l: "left", right: "right", rh: "right", r: "right" };

/**
 * The side a label's name says it is on, and the name without it:
 * "Left-Hippocampus", "ctx_lh_G_precentral", "Left Thalamus",
 * "7Networks_LH_Vis_1"; a lone capital L or R at either end ("Precentral_L").
 */
export function nameSide(name: string): { side: Side; stem: string } | undefined {
  const m = /(^|[-_. ])(left|right|lh|rh)(?=[-_. ]|$)/i.exec(name) ?? /(^)([LR])(?=[-_. ])/.exec(name) ?? /([-_. ])([LR])$/.exec(name);
  if (m === null) return undefined;
  return { side: LEFT_RIGHT[m[2].toLowerCase()], stem: name.slice(0, m.index) + m[1] + name.slice(m.index + m[0].length) };
}

/** Whether a region is a left label and its right counterpart, made by `paired`. */
export const isPair = (r: Region): boolean => r.key.startsWith("pair:");

/** Regions with each left label and its right counterpart (the same name but for the side) made one region, where the first of them was. */
function paired(regions: Region[]): Region[] {
  const left = new Map<string, Region>();
  const right = new Map<string, Region>();
  const stems = new Map<Region, string>();
  for (const r of regions) {
    // The table's own short name: a full name need not say the side.
    const s = r.side === undefined ? undefined : nameSide(r.acronym ?? r.name);
    if (s === undefined || r.children.length > 0) continue;
    const map = s.side === "left" ? left : right;
    if (map.has(s.stem)) continue;
    map.set(s.stem, r);
    stems.set(r, s.stem);
  }
  const done = new Set<Region>();
  const out: Region[] = [];
  for (const r of regions) {
    if (done.has(r)) continue;
    const stem = stems.get(r);
    const l = stem === undefined ? undefined : left.get(stem);
    const twin = stem === undefined ? undefined : right.get(stem);
    if (l === undefined || twin === undefined) {
      out.push(r);
      continue;
    }
    const pair: Region = { key: `pair:${l.key}`, name: plainName(stem!), colour: l.colour, children: [] };
    adopt(pair, l);
    adopt(pair, twin);
    done.add(l).add(twin);
    out.push(pair);
  }
  return out;
}

/** Words FreeSurfer's cortical names run together ("rostralanteriorcingulate"). */
const JOINED = /^(caudal|rostral|inferior|superior|middle|medial|lateral|anterior|posterior|isthmus|transverse|pars|frontal(?=pole)|temporal(?=pole))(?=[a-z]{4})/;

/** FreeSurfer's short forms, in full. */
const IN_FULL: Record<string, string> = {
  ventraldc: "Ventral diencephalon",
  "inf lat vent": "Inferior lateral ventricle",
  bankssts: "Banks of the superior temporal sulcus",
};

/** A name as words, for a region of two labels (whose own names stay under it): "ctx--precentral" → "Precentral". */
export function plainName(stem: string): string {
  const wm = /^wm[-_. ]/i.test(stem);
  const text = stem.replace(/^(ctx|wm)(?=[-_. ])/i, "").replace(/[-_. ]+/g, " ").trim();
  const full = IN_FULL[text.toLowerCase()];
  const words = (full ?? text).split(" ").flatMap((w) => {
    const parts: string[] = [];
    for (let m = JOINED.exec(w); m !== null; m = JOINED.exec(w)) {
      parts.push(m[1]);
      w = w.slice(m[1].length);
    }
    return [...parts, w];
  });
  // Capitals only at the start, but those within a word (an abbreviation) stay.
  const plain = words.map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : /^[A-Z][a-z]+$/.test(w) ? w.toLowerCase() : w)).join(" ");
  return (plain === "" ? stem : plain) + (wm ? " (white matter)" : "");
}

/** Entries with parents: each under its parent; those whose parent the table lacks are roots. */
function hierarchy(entries: LookupEntry[]): Region[] {
  const regions = new Map(entries.map((e) => [e.value, regionOf(e)]));
  const roots: Region[] = [];
  for (const e of entries) {
    const r = regions.get(e.value)!;
    const parent = e.parent === undefined ? undefined : regions.get(e.parent);
    if (parent === undefined || parent === r) roots.push(r);
    else adopt(parent, r);
  }
  return roots;
}

// ------------------------------------------------------------ FreeSurfer

export const FREESURFER_CLASSES = ["Cerebral cortex", "Cerebral white matter", "Subcortical grey matter", "Cerebellum", "Brain stem", "Ventricles and CSF", "Other"] as const;
type FreeSurferClass = (typeof FREESURFER_CLASSES)[number];

/** Names only FreeSurfer's tables have (aseg's, aparc's). */
const FREESURFER_NAME = /^(Left|Right)-(Cerebral-White-Matter|Lateral-Ventricle|Thalamus|Hippocampus|Cerebellum-Cortex)$|^ctx[-_][lr]h[-_]/;

function isFreeSurfer(entries: LookupEntry[]): boolean {
  return entries.some((e) => FREESURFER_NAME.test(e.name));
}

/** The hemisphere a FreeSurfer label is in, from its code or its name. */
function freeSurferSide(value: number, name: string): Side | undefined {
  // aparc (1000s, 2000s), wmparc (3000s, 4000s), Destrieux (11100s, 12100s) and its white matter (13100s, 14100s).
  if ((value >= 1000 && value < 2000) || (value >= 3000 && value < 4000) || (value >= 11000 && value < 12000) || (value >= 13000 && value < 14000)) return "left";
  if ((value >= 2000 && value < 3000) || (value >= 4000 && value < 5000) || (value >= 12000 && value < 13000) || (value >= 14000 && value < 15000)) return "right";
  if (value === 5001) return "left";
  if (value === 5002) return "right";
  return nameSide(name)?.side;
}

/** The kind of tissue a FreeSurfer label is, from its code or its name. */
export function freeSurferClass(value: number, name: string): FreeSurferClass {
  if ((value >= 1000 && value < 3000) || (value >= 11000 && value < 13000)) return "Cerebral cortex";
  if ((value >= 3000 && value < 5000) || value === 5001 || value === 5002 || (value >= 13000 && value < 15000)) return "Cerebral white matter";
  if (/non-WM/i.test(name)) return "Other";
  if (/Ventricle|Inf-Lat-Vent|Inf_Lat_Vent|^CSF|choroid-plexus/i.test(name)) return "Ventricles and CSF";
  if (/Cerebellum|Vermis|Floculus|CblumNodulus/i.test(name)) return "Cerebellum";
  if (/Cerebral-White-Matter|Cerebral_White_Matter|WM-hypointensities|Cerebral-WM|IntCapsule|WMCrowns|WMSA|^CC_|Corpus_Callosum|Optic-Chiasm|Fornix|wm-intensity/i.test(name)) return "Cerebral white matter";
  if (/Cerebral-Cortex|Cerebral_Cortex|Insula|Operculum|^ctx/i.test(name)) return "Cerebral cortex";
  if (/Brain-Stem|brainstem|Midbrain|Pons|Medulla|^SCP$|Locus-Coeruleus|Substancia-Nigra/i.test(name)) return "Brain stem";
  if (/Thalamus|Caudate|Putamen|Pallidum|Hippocampus|Amygdala|Accumbens|VentralDC|Claustrum|Basal-Ganglia|Subcortical-Gray/i.test(name)) return "Subcortical grey matter";
  return "Other";
}

/** FreeSurfer's labels by tissue, each left label with its right counterpart. */
function freeSurferGroups(entries: LookupEntry[]): Region[] {
  const kinds = new Map<FreeSurferClass, Region[]>();
  for (const e of entries) {
    const value = Number(e.value);
    const kind = freeSurferClass(value, e.name);
    let list = kinds.get(kind);
    if (list === undefined) kinds.set(kind, (list = []));
    list.push(sided(regionOf(e), freeSurferSide(value, e.name)));
  }
  return FREESURFER_CLASSES.filter((k) => kinds.has(k)).map((k) => {
    const group: Region = { key: `group:${k}`, name: k, children: [] };
    for (const r of paired(kinds.get(k)!)) adopt(group, r);
    return group;
  });
}

// -------------------------------------------------------------- Schaefer

/** "7Networks_LH_Vis_1", "17Networks_RH_DefaultA_PFCm_2". */
const SCHAEFER_NAME = /^\d+Networks_(LH|RH)_([A-Za-z]+)_/;

function isSchaefer(entries: LookupEntry[]): boolean {
  const named = entries.filter((e) => e.value !== 0n);
  return named.length > 0 && named.filter((e) => SCHAEFER_NAME.test(e.name)).length >= 0.9 * named.length;
}

/** The networks' short names in full (Yeo et al. 2011, Schaefer et al. 2018); a letter after one is its part. */
const NETWORKS: Record<string, string> = {
  Vis: "Visual",
  VisCent: "Visual, central",
  VisPeri: "Visual, peripheral",
  SomMot: "Somatomotor",
  DorsAttn: "Dorsal attention",
  SalVentAttn: "Salience and ventral attention",
  Limbic: "Limbic",
  Cont: "Control",
  Default: "Default",
  TempPar: "Temporal parietal",
};

function networkName(short: string): string {
  const part = /^(.*[a-z])([ABC])$/.exec(short);
  const name = NETWORKS[part?.[1] ?? short];
  return name === undefined ? short : part === null ? name : `${name} ${part[2]}`;
}

/** Schaefer's parcels by network, then side (parcels of the same number on the two sides are not counterparts; networks are). */
function schaeferGroups(entries: LookupEntry[]): Region[] {
  const roots: Region[] = [];
  const made = new Map<string, Region>();
  const group = (key: string, make: () => Region): Region => {
    let g = made.get(key);
    if (g === undefined) made.set(key, (g = make()));
    return g;
  };
  for (const e of entries) {
    const m = SCHAEFER_NAME.exec(e.name);
    if (m === null) {
      roots.push(regionOf(e));
      continue;
    }
    const side: Side = m[1] === "LH" ? "left" : "right";
    const network = group(m[2], () => {
      const name = networkName(m[2]);
      const g: Region = { key: `group:${m[2]}`, name, ...(name === m[2] ? {} : { acronym: m[2] }), children: [] };
      roots.push(g);
      return g;
    });
    const half = group(`${m[2]}/${side}`, () => {
      const g: Region = { key: `group:${m[2]}/${side}`, name: side === "left" ? "Left hemisphere" : "Right hemisphere", side, children: [] };
      adopt(network, g);
      return g;
    });
    adopt(half, sided(regionOf(e), side));
  }
  return roots;
}
