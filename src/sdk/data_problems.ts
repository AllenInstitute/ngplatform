/**
 * What can be wrong with an image's files, in words: one list
 * (runner/ngplatform_render/data_problems.json) for every reader of the page
 * and for the render computer, so that the same fault is told the same way
 * everywhere: what is wrong, what was done about it, and what to do.
 */
import type { Choices } from "./choices.js";
import LIST from "../../runner/ngplatform_render/data_problems.json";

/**
 * How much a problem matters.  `stopped`: the image cannot be read.
 * `missing`: parts of it cannot be shown.  `unsure`: shown, but to be looked
 * at.  `changed`: read otherwise than its description says.  `note`: nothing
 * is wrong with the picture.
 */
export type ProblemLevel = "stopped" | "missing" | "unsure" | "changed" | "note";

/** The levels, the most serious first. */
export const LEVELS: readonly ProblemLevel[] = ["stopped", "missing", "unsure", "changed", "note"];

export interface Problem {
  /** Its name in the list. */
  code: string;
  /** The file, level or axis it is in. */
  where?: string;
  /** What the description says, and what the files hold. */
  said?: string;
  found?: string;
  /** How many more files or cells have it. */
  more?: number;
  /** The other way the image could be read, to choose. */
  offer?: Choices;
}

export interface Told {
  level: ProblemLevel;
  what: string;
  done?: string;
  todo?: string;
}

type Listed = { level: string; what: string; done?: string; todo?: string };
const PROBLEMS = LIST.problems as Record<string, Listed>;

/** Every problem's name. */
export const PROBLEM_CODES: readonly string[] = Object.keys(PROBLEMS);

/** A problem in words. */
export function told(problem: Problem): Told {
  const listed = PROBLEMS[problem.code] ?? PROBLEMS.unknown;
  const fill = (text: string) => text.replace(/\{(where|said|found)\}/g, (_, name: "where" | "said" | "found") => problem[name] ?? "?");
  const more = problem.more ? ` The same is true of ${problem.more.toLocaleString("en-GB")} more.` : "";
  return {
    level: listed.level as ProblemLevel,
    what: fill(listed.what) + more,
    ...(listed.done === undefined ? {} : { done: fill(listed.done) }),
    ...(listed.todo === undefined ? {} : { todo: fill(listed.todo) }),
  };
}

/** A file that ends before all it says it holds: `read` of `said` things (0: it does not say) called `what`. */
export function fileShort(read: number, said: number, what: string): Problem {
  const things = (n: number) => `${n.toLocaleString("en-GB")} ${what}${n === 1 ? "" : "s"}`;
  return { code: "file-short", found: said > read ? `${read.toLocaleString("en-GB")} of ${things(said)}` : things(read) };
}

/** What is known to be wrong with the images open (src/platform/image_problems.ts); nothing where no one keeps it, as in a worker. */
let known: (source: string) => Problem[] = () => [];
export function keepProblemsIn(of: (source: string) => Problem[]): void {
  known = of;
}
export const problemsOf = (source: string): Problem[] => known(source);

/** A problem in one line. */
export function sentence(problem: Problem): string {
  const { what, done, todo } = told(problem);
  return [what, done, todo].filter((s) => s !== undefined).join(" ");
}

/** The most serious level among them; undefined with none. */
export function worst(problems: readonly Problem[]): ProblemLevel | undefined {
  const levels = new Set(problems.map((p) => told(p).level));
  return LEVELS.find((level) => levels.has(level));
}

/** The most serious first; the order they were found in within a level. */
export function sorted(problems: readonly Problem[]): Problem[] {
  return [...problems].sort((a, b) => LEVELS.indexOf(told(a).level) - LEVELS.indexOf(told(b).level));
}

/** An image, or one file of it, that cannot be read as it is: an error whose message is the problem in words. */
export class BadData extends Error {
  constructor(
    readonly problem: Problem,
    cause?: unknown,
  ) {
    super(sentence(problem), cause === undefined ? undefined : { cause });
    this.name = "BadData";
  }
}

/** The problem an error is of, also when it came from a worker as its message alone; undefined for other errors. */
export function problemOf(error: unknown): Problem | undefined {
  if (error instanceof BadData) return error.problem;
  const problem = (error as { problem?: unknown } | null | undefined)?.problem as Problem | undefined;
  return typeof problem?.code === "string" ? problem : undefined;
}
