/**
 * How an image is to be read where someone said so, in place of what its
 * description says: chosen on the page (src/platform/readings.ts), and told
 * to workers and to the render computer in the store's address.
 */

/** How an image is to be read, where someone said so: it goes before both its description and what its files look like. */
export interface Choices {
  /** The name of each dimension of its arrays, in their order. */
  axes?: string[];
  /** The type of its numbers. */
  type?: string;
  /** Whether each number is stored low byte first. */
  bytes?: "little" | "big";
  /** Exactly as its description says, whatever its files look like. */
  asDescribed?: true;
}

/** By the image's address, as its layer has it.  The page's alone: a worker is told with the store's address. */
const chosen = new Map<string, Choices>();
const keyOf = (source: string) => source.trim().replace(/\/+$/, "");

/** Notes how an image is to be read; undefined: as it is found to be. */
export function noteChoices(source: string, choices: Choices | undefined): void {
  if (choices === undefined || Object.keys(choices).length === 0) chosen.delete(keyOf(source));
  else chosen.set(keyOf(source), choices);
}

export function choicesOf(source: string | undefined): Choices | undefined {
  return source === undefined ? undefined : chosen.get(keyOf(source));
}

const AS = "#as=";

/** A store's address with how it is to be read after it: how a worker, or the render computer, is told. */
export function withChoices(store: string, choices: Choices | undefined): string {
  const { store: plain } = withoutChoices(store);
  return choices === undefined || Object.keys(choices).length === 0 ? plain : `${plain}${AS}${encodeURIComponent(JSON.stringify(choices))}`;
}

/** The two apart again. */
export function withoutChoices(store: string): { store: string; choices?: Choices } {
  const at = store.indexOf(AS);
  if (at === -1) return { store };
  const rest = store.slice(at + AS.length);
  const end = rest.indexOf("#");
  const text = end === -1 ? rest : rest.slice(0, end);
  try {
    return { store: store.slice(0, at) + (end === -1 ? "" : rest.slice(end)), choices: JSON.parse(decodeURIComponent(text)) as Choices };
  } catch {
    return { store: store.slice(0, at) };
  }
}
