/**
 * The tools that are off, as answers to a command search: typing "measure"
 * finds Annotations while it is off.  Only ever an answer to words typed.
 * Nothing here looks at the data open or lists a tool unasked: tools were
 * once recommended for the data, and that was taken out.
 */
import type { Manifest } from "../sdk/index.js";

/** A word or a letter less is not a question yet. */
const SHORTEST = 2;

export interface Searched {
  manifest: Manifest;
  summary: string;
}

/**
 * The tools of `off` that `query` finds: every word is in the tool's name,
 * its one line and description, or the titles of its commands and panels.
 * Those named so come first, then those with such a command or panel.
 */
export function findTools<T extends Searched>(off: readonly T[], query: string): T[] {
  const text = query.trim().toLowerCase();
  if (text.length < SHORTEST) return [];
  const words = text.split(/\s+/);
  const scored: [number, T][] = [];
  for (const entry of off) {
    const { name, description, contributes } = entry.manifest;
    const titles = [...(contributes?.commands ?? []), ...(contributes?.panels ?? [])].map((c) => c.title).join("\n");
    const places = [name, titles, `${entry.summary}\n${description ?? ""}`].map((p) => p.toLowerCase());
    if (!words.every((w) => places.some((p) => p.includes(w)))) continue;
    scored.push([places.findIndex((p) => p.includes(words[0])), entry]);
  }
  return scored.sort((a, b) => a[0] - b[0] || a[1].manifest.name.localeCompare(b[1].manifest.name)).map(([, entry]) => entry);
}
