/** The looks (presets) in the groups the panel lists them in, with the names and the colour bars it shows. Pure. */
import { type DataStop, visibleEnds } from "./editor.js";

export interface Look {
  /** The preset's own name: what is saved and sent. */
  preset: string;
  /** The name shown beside its colours. */
  name: string;
  about: string;
  /** Its colourmap, where the renderer gives it. */
  stops?: readonly DataStop[];
}

export interface LookGroup {
  id: string;
  title: string;
  looks: Look[];
}

/** The looks for any scan, the most natural first; others that come without a group follow under Other. */
const ANY = ["HiP-CT brain", "MR T1 brain", "General: anatomy", "General: soft tissue and bone", "General: glass", "Translucent tissue", "General: greyscale", "General: greyscale, inverted", "Histology (BigBrain)", "General: thermal", "General: viridis"];
const SHORT: Record<string, string> = { "Histology (BigBrain)": "Histology", "General: soft tissue and bone": "Tissue and bone", "Translucent tissue": "Translucent", "General: greyscale, inverted": "Grey, inverted", "Regions (labels)": "Regions" };
const PREFIXES: [string, string][] = [["HiP-CT organ: ", "organs"], ["Cinematic: ", "cinematic"], ["General: ", "any"]];

function shortName(preset: string): string {
  if (SHORT[preset]) return SHORT[preset];
  const prefix = PREFIXES.find(([p]) => preset.startsWith(p))?.[0] ?? "";
  const rest = preset.slice(prefix.length);
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/** The looks a renderer has (`list`) and those loaded from files, grouped; groups with none are left out. */
export function lookGroups(list: readonly { name: string; description?: unknown; stops?: unknown }[], custom: readonly { name: string; description?: unknown; stops?: unknown }[] = []): LookGroup[] {
  const groups: LookGroup[] = [
    { id: "any", title: "Any scan", looks: [] },
    { id: "organs", title: "Organs", looks: [] },
    { id: "cinematic", title: "Cinematic", looks: [] },
    { id: "other", title: "Other", looks: [] },
    { id: "mine", title: "From files", looks: [] },
  ];
  const look = (p: { name: string; description?: unknown; stops?: unknown }): Look => ({ preset: p.name, name: shortName(p.name), about: typeof p.description === "string" ? p.description : "", ...(Array.isArray(p.stops) ? { stops: p.stops as DataStop[] } : {}) });
  const own = new Set(custom.map((p) => p.name));
  for (const p of list) {
    if (own.has(p.name)) continue;
    const id = ANY.includes(p.name) ? "any" : (PREFIXES.find(([prefix]) => p.name.startsWith(prefix))?.[1] ?? "other");
    groups.find((g) => g.id === id)!.looks.push(look(p));
  }
  const rank = (l: Look) => (ANY.includes(l.preset) ? ANY.indexOf(l.preset) : ANY.length);
  groups[0].looks.sort((a, b) => rank(a) - rank(b));
  // Named by their maker: as written.
  groups[4].looks = custom.map((p) => ({ ...look(p), name: p.name }));
  return groups.filter((g) => g.looks.length > 0);
}

/** Colours this near the last one (0 to 1, each of red, green and blue) count as it. */
const SAME = 0.05;

/** A colour of a bar, and how far along it lies (0 to 1). */
export type BarStop = [at: number, colour: string];

/**
 * A look's colourmap as the colours of its bar (each with its place, 0 to 1), its own colours, left to right from the lowest value it shows to where the
 * colours stop changing (many hold one colour far above the tissue's values); none when it has none. Between two stops
 * the colours go straight from one to the other, as they do in the render.
 */
export function lookBar(stops: readonly DataStop[] | undefined): BarStop[] {
  if (!stops?.length) return [];
  const sorted = [...stops].sort((a, b) => a.value - b.value);
  const [lo, top] = visibleEnds(sorted);
  const seen = sorted.filter((s) => s.value >= lo && s.value <= top);
  const last = seen[seen.length - 1];
  while (seen.length > 2 && seen[seen.length - 2].color.every((k, i) => Math.abs(k - last.color[i]) <= SAME)) seen.pop();
  const hi = seen[seen.length - 1].value;
  const css = (s: DataStop) => `rgb(${s.color.map((k) => Math.round(255 * Math.min(1, Math.max(0, k)))).join(" ")})`;
  if (seen.length === 1 || hi <= lo) return [[0, css(seen[0])]];
  return seen.map((s) => [(s.value - lo) / (hi - lo), css(s)]);
}
