/**
 * Addresses and text made fit to leave this browser: written into a file
 * beside a result (src/sdk/record.ts), or into a problem report
 * (src/ui/problem_report.ts).  Where the data is stays; what opens it goes:
 * the sign-in (source_auth.ts), a name and password before the host, and
 * the whole query and fragment, since a signed address, a token and a key
 * are all written there and no list of their names would be complete.
 * Pure functions of strings.
 */
import { withoutSignIn } from "./source_auth.js";

/** Written in place of what was taken out. */
const LEFT_OUT = "(left out)";

/** An address without its sign-in, name and password, query or fragment, its pipeline steps (`|zarr3:`) kept. */
export function cleanAddress(url: string): string {
  const parts = url
    .trim()
    .split("|")
    .map((part) => part.replace(/(:\/\/)[^/?#\s]*@/g, "$1").replace(/[?#].*$/s, ""));
  return (
    withoutSignIn(parts.join("|"))
      // A file the runner serves is opened by the random id in its address alone.
      .replace(/(\/stores\/)[0-9a-f]{32}(?=\/|$)/g, "$1…")
      // A computed view's path is its pipeline, packed: its source's address, as it was given, is in it.
      .replace(/(\/virtual\/ngp\/)[^/|]+/g, "$1…")
  );
}

/** The schemes before an address's host: `zarr3://https://`, `precomputed:https://`. */
const SCHEMES = /^(?:[a-z][a-z0-9+.-]*:(?=[a-z][a-z0-9+.-]*:\/\/)|[a-z][a-z0-9+.-]*:\/\/)*/i;

/** An address cut to its host.  A bucket's name goes too: it often names a project, or a person. */
export function hostOnly(url: string): string {
  const address = cleanAddress(url).replace(/\|.*$/, "");
  const schemes = SCHEMES.exec(address)![0];
  const [, host, rest] = /^([^/]*)(.*)$/s.exec(address.slice(schemes.length))!;
  if (/(?:gs|s3):\/\/$/i.test(schemes)) return `${schemes}…`;
  return schemes + host.replace(/^.+(?=\.s3[.-][\w.-]*amazonaws\.com$)/i, "…") + (rest.length > 1 ? "/…" : rest);
}

/** An address in a text, up to a space, a quote or a bracket. */
const ADDRESS = /(?:[a-z][a-z0-9+.-]*:\/\/)+[^\s"'<>`\\^{}]+/gi;

/** A script of the app with the line in it, as a stack names it: this build's (`assets/`), or the development server's. */
const SCRIPT = /^(https?:\/\/[^/?#]+\/(?:[^?#]*\/)?(?:assets\/[\w.-]+\.js|(?:src|plugins)\/[\w./-]+\.ts))(?:\?[^:]*)?((?::\d+){0,2})$/i;

/** Secrets written in a text itself, not in an address. */
const SECRETS: [RegExp, string][] = [
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{6,}/gi, `$1 ${LEFT_OUT}`],
  [/\b((?:\w*[_-])?(?:token|secret|signature|password|passwd|credentials?)|\w*(?:api|access|secret|private|pairing)[_ -]?key(?:[_ -]?id)?)(["']?\s*[:=]\s*["']?)(?!\(left out\))[^\s"',;&)]{6,}/gi, `$1$2${LEFT_OUT}`],
  // As they look, whatever is written before them: a JSON web token, Google's, AWS's and GitHub's.
  [/\beyJ[\w-]{10,}\.[\w-]+(?:\.[\w-]+)?/g, LEFT_OUT],
  [/\bya29\.[\w.-]+/g, LEFT_OUT],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, LEFT_OUT],
  [/\bgh[pousr]_\w{20,}/g, LEFT_OUT],
  // The account signed in with.
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, LEFT_OUT],
];

/**
 * A text with each address in it cleaned (with `hosts`, cut to its host;
 * the app's own scripts in a stack keep their path and line, which say
 * where an error was), and tokens, passwords and accounts taken out.
 */
export function cleanText(text: string, hosts = false): string {
  let out = text.replace(ADDRESS, (found) => {
    const script = SCRIPT.exec(found.replace(/\)$/, ""));
    if (script !== null) return script[1] + script[2] + (found.endsWith(")") ? ")" : "");
    // A full stop, a comma or a closing bracket after it is the sentence's (but not a pipeline step's own colon).
    const tail = /\|[a-z0-9-]+:$/i.test(found) ? "" : /[).,;:\]]*$/.exec(found)![0];
    const url = found.slice(0, found.length - tail.length);
    return (hosts ? hostOnly(url) : cleanAddress(url)) + tail;
  });
  for (const [pattern, instead] of SECRETS) out = out.replace(pattern, instead);
  return out;
}

/** Whether a setting of this name holds a secret (or the name of one). */
const SECRET_NAME = /token|secret|password|passwd|credential|signature|(?:api|access|private|pairing)[_-]?key|authorization/i;

/** A value as plain JSON, each text in it cleaned (`cleanText`), and what is named as a secret left out. */
export function cleanValue(value: unknown): unknown {
  if (typeof value === "string") return cleanText(value);
  if (typeof value === "bigint") return String(value);
  if (ArrayBuffer.isView(value)) return cleanValue(Array.from(value as unknown as ArrayLike<number>));
  if (Array.isArray(value)) return value.map(cleanValue);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [name, v] of Object.entries(value)) if (v !== undefined) out[name] = SECRET_NAME.test(name) ? LEFT_OUT : cleanValue(v);
  return out;
}
