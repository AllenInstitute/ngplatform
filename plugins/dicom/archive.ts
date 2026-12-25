/**
 * An archive of scans reached over DICOMweb (PS3.18): searched (QIDO-RS),
 * read (WADO-RS) and written to (STOW-RS).
 */
export interface Study {
  uid: string;
  patient: string;
  patientId: string;
  date: string;
  description: string;
  kinds: string[];
  images?: number;
}

export interface Series {
  uid: string;
  kind: string;
  number?: number;
  description: string;
  images?: number;
}

export interface Search {
  patient?: string;
  patientId?: string;
  /** Dates as a date field gives them, 2026-01-31. */
  from?: string;
  to?: string;
  /** CT, MR, SEG… */
  kind?: string;
}

/** How a request goes: `path` under the archive's address. */
export type Ask = (path: string, init?: RequestInit) => Promise<Response>;

type Json = Record<string, { vr?: string; Value?: unknown[] } | undefined>;

const values = (o: Json, tag: string): string[] =>
  (o[tag]?.Value ?? []).flatMap((v) => (v === null || v === undefined ? [] : typeof v === "object" ? [(v as { Alphabetic?: string }).Alphabetic ?? ""] : [String(v)]));
const first = (o: Json, tag: string) => values(o, tag)[0] ?? "";
const count = (o: Json, tag: string) => (first(o, tag) === "" ? undefined : Number(first(o, tag)));

/** "Smith^Anna" as it is read: "Smith Anna". */
export const nameText = (v: string) => v.replace(/=.*$/s, "").replace(/\^+/g, " ").trim();
const dateText = (v: string) => v.replace(/^(\d{4})\.?(\d\d)\.?(\d\d)$/, "$1-$2-$3");

export const PAGE = 50;

/** The words of a search, as an archive asks for them. */
export function searchQuery(s: Search, offset = 0): string {
  const q: [string, string][] = [];
  // (A name is looked for anywhere in it, unless it holds its own * or ?.)
  const name = s.patient?.trim().replace(/[\s,^]+/g, "*");
  if (name) q.push(["PatientName", /[*?]/.test(s.patient!) ? name : `*${name}*`]);
  if (s.patientId?.trim()) q.push(["PatientID", s.patientId.trim()]);
  const [from, to] = [s.from, s.to].map((d) => (d ?? "").replace(/-/g, ""));
  if (from !== "" || to !== "") q.push(["StudyDate", from === to ? from : `${from}-${to}`]);
  if (s.kind) q.push(["ModalitiesInStudy", s.kind]);
  q.push(["includefield", "00081030"], ["includefield", "00080061"], ["includefield", "00201208"], ["limit", String(PAGE)]);
  if (offset > 0) q.push(["offset", String(offset)]);
  return q.map(([k, v]) => `${k}=${encodeURIComponent(v).replace(/%2A/gi, "*")}`).join("&");
}

/** What an archive's refusal means. */
async function check(response: Response, doing: string): Promise<Response> {
  if (response.ok) return response;
  if (response.status === 401 || response.status === 403) throw new SignInNeeded(response.status === 401 ? "The archive asks for a sign-in." : "The archive does not allow this with this sign-in.");
  const said = (await response.text().catch(() => "")).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  throw new Error(`The archive could not ${doing} (${response.status}${said === "" ? "" : `: ${said}`}).`);
}

export class SignInNeeded extends Error {}

export class Archive {
  constructor(private readonly ask: Ask) {}

  private async list(path: string, doing: string): Promise<Json[]> {
    const r = await check(await this.ask(path, { headers: { Accept: "application/dicom+json" } }), doing);
    // (Nothing found: no content.)
    const text = r.status === 204 ? "" : await r.text();
    if (text.trim() === "") return [];
    let list: unknown;
    try {
      list = JSON.parse(text);
    } catch {
      throw new Error("What answers there is not a DICOMweb archive: check the address.");
    }
    if (!Array.isArray(list)) throw new Error("What answers there is not a DICOMweb archive: check the address.");
    return list as Json[];
  }

  async studies(search: Search, offset = 0): Promise<Study[]> {
    return (await this.list(`studies?${searchQuery(search, offset)}`, "search"))
      .map((o) => ({
        uid: first(o, "0020000D"), patient: nameText(first(o, "00100010")), patientId: first(o, "00100020"), date: dateText(first(o, "00080020")),
        description: first(o, "00081030"), kinds: values(o, "00080061").flatMap((k) => k.split("\\")), images: count(o, "00201208"),
      }))
      .filter((s) => s.uid !== "");
  }

  async series(study: string): Promise<Series[]> {
    return (await this.list(`studies/${encodeURIComponent(study)}/series?includefield=0008103E&includefield=00201209`, "list the study"))
      .map((o) => ({ uid: first(o, "0020000E"), kind: first(o, "00080060"), number: count(o, "00200011"), description: first(o, "0008103E"), images: count(o, "00201209") }))
      .filter((s) => s.uid !== "")
      .sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity));
  }

  /** A series' files, as the archive keeps them. */
  async files(study: string, series: string, progress?: (files: number, bytes: number) => void, signal?: AbortSignal): Promise<File[]> {
    const path = `studies/${encodeURIComponent(study)}/series/${encodeURIComponent(series)}`;
    const accept = 'multipart/related; type="application/dicom"';
    // As kept, compressed or not; an archive that does not know the word for it gives them its own way.
    let r = await this.ask(path, { headers: { Accept: `${accept}; transfer-syntax=*` }, signal });
    if (r.status === 406 || r.status === 400) r = await this.ask(path, { headers: { Accept: accept }, signal });
    r = await check(r, "send the series");
    const type = r.headers.get("Content-Type") ?? "";
    const named = (part: Blob, i: number) => new File([part], `${String(i + 1).padStart(5, "0")}.dcm`);
    if (/^application\/dicom\b(?!\+)/i.test(type)) return [named(await r.blob(), 0)];
    const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
    if (boundary === undefined || r.body === null) throw new Error("The archive's answer holds no DICOM files.");
    const files: File[] = [];
    const parts = new PartReader(boundary.trim(), (part) => files.push(named(part, files.length)));
    const reader = r.body.getReader();
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      parts.push(value);
      progress?.(files.length, bytes);
    }
    if (!parts.ended) throw new Error(`The archive's answer broke off after ${files.length} files.`);
    if (files.length === 0) throw new Error("The archive's answer holds no DICOM files.");
    return files;
  }

  /** Sends a DICOM file to be kept. */
  async send(file: Blob): Promise<void> {
    const boundary = `ngplatform${crypto.randomUUID().replace(/-/g, "")}`;
    // (As bytes: a body of parts whose length the request can say.)
    const body = await new Blob([`--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`, file, `\r\n--${boundary}--\r\n`]).arrayBuffer();
    const r = await this.ask("studies", { method: "POST", headers: { "Content-Type": `multipart/related; type="application/dicom"; boundary=${boundary}`, Accept: "application/dicom+json" }, body });
    const said = (await (r.status === 409 ? r : await check(r, "take the file")).json().catch(() => ({}))) as Json;
    const failed = said["00081198"]?.Value;
    if (r.status === 409 || (failed !== undefined && failed.length > 0)) throw new Error(`The archive refused the file${failed?.[0] === undefined ? "" : ` (reason ${first(failed[0] as Json, "00081197")})`}.`);
  }
}

/** Cuts a multipart answer into its parts as it comes, without keeping more than a part's end in hand. */
export class PartReader {
  private readonly mark: Uint8Array;
  private held: Uint8Array = new Uint8Array([13, 10]);
  private pieces: Uint8Array[] = [];
  private inPart = false;
  ended = false;

  constructor(boundary: string, private readonly found: (content: Blob) => void) {
    this.mark = new TextEncoder().encode(`\r\n--${boundary}`);
  }

  push(chunk: Uint8Array): void {
    if (this.ended) return;
    let data = new Uint8Array(this.held.length + chunk.length);
    data.set(this.held);
    data.set(chunk, this.held.length);
    for (;;) {
      const at = indexOf(data, this.mark);
      if (at < 0) break;
      // (Its line's end, or the two dashes that end them all, must have come too.)
      if (data.length < at + this.mark.length + 2) break;
      if (this.inPart) this.finish(data.subarray(0, at));
      this.inPart = true;
      const after = at + this.mark.length;
      if (data[after] === 45 && data[after + 1] === 45) {
        this.ended = true;
        return;
      }
      data = data.subarray(after);
    }
    // What may be the start of the next mark is kept in hand.
    const at = indexOf(data, this.mark);
    const keep = at >= 0 ? at : Math.max(0, data.length - this.mark.length + 1);
    if (this.inPart && keep > 0) this.pieces.push(data.slice(0, keep));
    this.held = data.slice(keep);
  }

  private finish(rest: Uint8Array): void {
    const pieces = [...this.pieces, rest.slice()];
    this.pieces = [];
    // Its own headers end at the first empty line.
    let head = new Uint8Array(0);
    for (let i = 0; i < pieces.length; ++i) {
      const joined = new Uint8Array(head.length + pieces[i].length);
      joined.set(head);
      joined.set(pieces[i], head.length);
      const end = indexOf(joined, new Uint8Array([13, 10, 13, 10]));
      if (end >= 0) {
        this.found(new Blob([joined.slice(end + 4), ...(pieces.slice(i + 1) as Uint8Array<ArrayBuffer>[])]));
        return;
      }
      head = joined;
    }
  }
}

function indexOf(data: Uint8Array, what: Uint8Array): number {
  for (let i = data.indexOf(what[0]); i >= 0 && i + what.length <= data.length; i = data.indexOf(what[0], i + 1)) {
    let j = 1;
    while (j < what.length && data[i + j] === what[j]) ++j;
    if (j === what.length) return i;
  }
  return -1;
}
