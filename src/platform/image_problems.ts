/**
 * What is wrong with the images that are open, by image: what was found of
 * their descriptions when they were opened, the damaged files the views and
 * the tools have met since, and how someone said an image is to be read,
 * which this browser remembers.
 */
import { addressOf } from "../core/image_address.js";
import { type Choices, noteChoices } from "../sdk/choices.js";
import { keepProblemsIn, type Problem, sentence, sorted, told, worst } from "../sdk/data_problems.js";
import type { Examined } from "../sdk/examine.js";
import type { PieceNotes } from "../sdk/pieces.js";
import { Described } from "./described.js";

const KEPT = "ngplatform.readings";
/** Images whose reading is remembered: the last ones chosen. */
const REMEMBER = 300;

export interface ProblemsHost {
  layers(): { name: string; sources: string[] }[];
  /** Opens an image's sources again, descriptions and all. */
  reopen(source: string): void;
  /** Says something on the line `key` names, with the sheet to show. */
  say(key: string, message: string, level: "info" | "error", source: string): void;
  /** Says that an image is in doubt and a choice is waiting. */
  ask(name: string, message: string, source: string): void;
}

interface Remembered {
  choices?: Choices;
  /** Problems the user has seen and left as they are: not asked about again. */
  left?: string[];
}

export class ImageProblems {
  /** By address. */
  private readonly examined = new Map<string, { base: string; seen: Examined }>();
  /** By the image's address: its damaged files and what is wrong with each, and what the tools found of the whole. */
  private readonly pieces = new Map<string, Map<string, Problem>>();
  private readonly noted = new Map<string, Map<string, Problem>>();
  private readonly said = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private remembered: Record<string, Remembered> = {};
  readonly described: Described;

  constructor(
    private readonly host: ProblemsHost,
    private readonly storage: Pick<Storage, "getItem" | "setItem"> | undefined,
    plain: typeof fetch,
  ) {
    try {
      this.remembered = JSON.parse(storage?.getItem(KEPT) ?? "{}") as Record<string, Remembered>;
    } catch {
      // Nothing remembered.
    }
    keepProblemsIn((source) => this.of(source));
    this.described = new Described(plain, {
      choicesFor: (base) => this.remembered[addressOf(base)]?.choices,
      found: (base, seen) => {
        this.examined.set(addressOf(base), { base, seen });
        this.changed();
      },
    });
  }

  onChange(callback: () => void): () => void {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  /** The layers changed: tells the tools' readers what was chosen for the images now open, and says what is wrong with them. */
  follow(): void {
    for (const { sources } of this.host.layers()) for (const source of sources) noteChoices(source, this.remembered[addressOf(source)]?.choices);
    this.tell();
  }

  /** What is wrong with an image, the most serious first. */
  of(source: string | undefined): Problem[] {
    if (source === undefined) return [];
    const key = addressOf(source);
    const found = this.examined.get(key)?.seen.problems ?? [];
    const list = [...found, ...[...(this.noted.get(key)?.values() ?? [])].filter((p) => !found.some((f) => f.code === p.code))];
    const kinds = new Map<string, Problem>();
    for (const problem of this.pieces.get(key)?.values() ?? []) {
      const first = kinds.get(problem.code);
      kinds.set(problem.code, first === undefined || problem.where === undefined ? { ...problem, more: 0 } : { ...first, more: first.more! + 1 });
    }
    // (One found on opening is among the damaged files met since.)
    const left = this.remembered[key]?.left ?? [];
    return sorted([...list.filter((p) => !kinds.has(p.code) && !(p.offer !== undefined && left.includes(p.code))), ...kinds.values()]);
  }

  seen(source: string): Examined | undefined {
    return this.examined.get(addressOf(source))?.seen;
  }

  /** The address its files are read at. */
  baseOf(source: string): string | undefined {
    return this.examined.get(addressOf(source))?.base;
  }

  choices(source: string): Choices {
    return this.remembered[addressOf(source)]?.choices ?? {};
  }

  /** Reads an image as `choices` say from now on (undefined: as it is found to be), and opens it again. */
  async choose(source: string, choices: Choices | undefined): Promise<void> {
    const key = addressOf(source);
    this.remember(key, { ...this.remembered[key], choices });
    const base = this.examined.get(key)?.base;
    this.examined.delete(key);
    this.pieces.delete(key);
    this.noted.delete(key);
    if (base !== undefined) await this.described.forget(base);
    this.follow();
    this.host.reopen(source);
    this.changed();
  }

  /** Leaves an image as it is read, though it is in doubt: it is not asked about again. */
  leave(source: string, code: string): void {
    const key = addressOf(source);
    const now = this.remembered[key];
    this.remember(key, { ...now, left: [...new Set([...(now?.left ?? []), code])] });
    this.changed();
  }

  /** What a worker told of the files it read. */
  note(notes: Pick<PieceNotes, "damaged" | "problems">): void {
    if (notes.damaged.length === 0 && notes.problems.length === 0) return;
    const open = [...new Set(this.host.layers().flatMap((l) => l.sources.map(addressOf)))];
    for (const [file, problem] of notes.damaged) {
      const at = addressOf(file);
      const key = open.filter((o) => at === o || at.startsWith(`${o}/`)).sort((a, b) => b.length - a.length)[0];
      if (key === undefined) continue;
      if (!this.pieces.has(key)) this.pieces.set(key, new Map());
      this.pieces.get(key)!.set(at, problem);
    }
    for (const [store, problem] of notes.problems) {
      const key = addressOf(store);
      if (!this.noted.has(key)) this.noted.set(key, new Map());
      this.noted.get(key)!.set(problem.code, problem);
    }
    this.changed();
  }

  /** How many of the images open have parts that cannot be shown. */
  failing(): number {
    return new Set(this.host.layers().filter((l) => worst(this.of(l.sources[0])) === "missing").map((l) => addressOf(l.sources[0]))).size;
  }

  private remember(key: string, value: Remembered): void {
    const { [key]: _, ...rest } = this.remembered;
    const empty = (value.choices === undefined || Object.keys(value.choices).length === 0) && (value.left ?? []).length === 0;
    const entries = [...Object.entries(rest), ...(empty ? [] : [[key, value] as const])].slice(-REMEMBER);
    this.remembered = Object.fromEntries(entries);
    try {
      this.storage?.setItem(KEPT, JSON.stringify(this.remembered));
    } catch {
      // Storage is full or refused: remembered for this visit.
    }
  }

  private changed(): void {
    this.tell();
    for (const callback of this.listeners) callback();
  }

  /** One line an image in the Activity log, changed in place; a question once. */
  private tell(): void {
    for (const { name, sources } of this.host.layers()) {
      const source = sources[0];
      if (source === undefined) continue;
      const key = addressOf(source);
      const problems = this.of(source).filter((p) => told(p).level !== "note");
      const text = problems.map(sentence).join(" ");
      if ((this.said.get(key) ?? "") === text) continue;
      this.said.set(key, text);
      if (problems.length === 0) continue;
      const [first] = problems;
      const more = problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
      const level = told(first).level;
      this.host.say(`data:${key}`, `${name}: ${sentence(first)}${more}`, level === "stopped" || level === "missing" ? "error" : "info", source);
      const doubt = problems.find((p) => p.offer !== undefined);
      if (doubt !== undefined && this.remembered[key]?.choices === undefined) this.host.ask(name, `${name}: ${told(doubt).what}`, source);
    }
  }
}
