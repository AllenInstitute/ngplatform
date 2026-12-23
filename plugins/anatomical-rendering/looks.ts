/** The looks (presets) in the groups the gallery shows them in, with the names it shows. Pure. */

export interface Look {
  /** The preset's own name: what is saved and sent. */
  preset: string;
  /** The name shown under its picture. */
  name: string;
  about: string;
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
export function lookGroups(list: readonly { name: string; description?: unknown }[], custom: readonly { name: string; description?: unknown }[] = []): LookGroup[] {
  const groups: LookGroup[] = [
    { id: "any", title: "Any scan", looks: [] },
    { id: "organs", title: "Organs", looks: [] },
    { id: "cinematic", title: "Cinematic", looks: [] },
    { id: "other", title: "Other", looks: [] },
    { id: "mine", title: "From files", looks: [] },
  ];
  const look = (p: { name: string; description?: unknown }): Look => ({ preset: p.name, name: shortName(p.name), about: typeof p.description === "string" ? p.description : "" });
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
