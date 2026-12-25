/** The archive in use: where it is, who signs in, and what was found in it. */
import type { PlatformContext } from "@ngplatform/sdk";
import { visitStorage, type VisitStorage } from "@ngplatform/sdk/visit_storage";
import { asJob } from "@ngplatform/sdk/work";
import { Archive, type Ask, PAGE, type Search, type Series, SignInNeeded, type Study } from "./archive.js";

/** The go-between's name on a paired computer (`--service dicomweb=…`). */
export const SERVICE = "dicomweb";

export type Place = { url: string } | { host: string };

/** An address as typed: a web address, without its last slash; undefined when it is none. */
export function archiveUrl(typed: string): string | undefined {
  try {
    const u = new URL(/^https?:\/\//i.test(typed.trim()) ? typed.trim() : `https://${typed.trim()}`);
    // (A sign-in written in the address would be kept with it.)
    if (u.username !== "" || u.password !== "" || !u.hostname) return undefined;
    return (u.origin + u.pathname).replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

export class ArchiveSession {
  place?: Place;
  search: Search = {};
  found?: Study[];
  more = false;
  /** Each study's series, once it was opened in the list. */
  readonly series = new Map<string, Series[]>();
  wantsSignIn = false;
  busy?: string;
  problem?: string;
  said?: string;
  private stopping?: AbortController;
  private asked = 0;
  private readonly listeners = new Set<() => void>();

  constructor(readonly ctx: PlatformContext, private readonly storage: Pick<VisitStorage, "getItem" | "setItem" | "removeItem"> = visitStorage(), private readonly fetchImpl: typeof fetch = (...a) => fetch(...a)) {
    const kept = ctx.settings.get<string>("archive");
    if (kept) this.place = kept.startsWith("host:") ? { host: kept.slice(5) } : { url: kept };
  }

  onChanged(f: () => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }
  changed(): void {
    this.listeners.forEach((f) => f());
  }

  /** Paired computers that stand between the page and an archive. */
  hosts(): string[] {
    return this.ctx.hosts.list().filter((h) => h.available && h.info?.services[SERVICE]?.ready).map((h) => h.name);
  }

  use(place: Place): void {
    if (JSON.stringify(place) === JSON.stringify(this.place)) return;
    this.place = place;
    this.ctx.settings.set("archive", "host" in place ? `host:${place.host}` : place.url);
    this.stop();
    this.found = undefined;
    this.series.clear();
    this.more = this.wantsSignIn = false;
    this.problem = this.said = undefined;
    this.changed();
  }

  private key(place: Place): string {
    return `dicom.signIn.${"host" in place ? `host:${place.host}` : place.url}`;
  }

  /** Signs in with a name and password, or a token; kept until this tab is closed. */
  signIn(name: string, secret: string): void {
    if (this.place === undefined) return;
    const basic = () => btoa(String.fromCharCode(...new TextEncoder().encode(`${name}:${secret}`)));
    this.storage.setItem(this.key(this.place), name === "" ? `Bearer ${secret}` : `Basic ${basic()}`);
    this.wantsSignIn = false;
    this.problem = undefined;
    this.changed();
  }

  signedIn(): boolean {
    return this.place !== undefined && this.storage.getItem(this.key(this.place)) !== null;
  }

  signOut(): void {
    if (this.place !== undefined) this.storage.removeItem(this.key(this.place));
    this.changed();
  }

  private archive(): Archive {
    const place = this.place;
    if (place === undefined) throw new Error("Give the archive's address first.");
    const who = this.storage.getItem(this.key(place));
    const ask: Ask =
      "host" in place
        ? (path, init) => {
            const host = this.ctx.hosts.list().some((h) => h.name === place.host) ? this.ctx.hosts.get(place.host) : undefined;
            if (host === undefined) throw new Error(`${place.host} is not paired.`);
            return host.fetch(`${SERVICE}/${path}`, { ...init, headers: { ...(init?.headers as Record<string, string>), ...(who === null ? {} : { "X-Archive-Authorization": who }) } });
          }
        : async (path, init) => {
            try {
              return await this.fetchImpl(`${place.url}/${path}`, { ...init, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", headers: { ...(init?.headers as Record<string, string>), ...(who === null ? {} : { Authorization: who }) } });
            } catch (e) {
              if ((e as Error).name === "AbortError") throw e;
              // (A browser does not say which of the two it was.)
              throw new Error("The archive does not answer, or does not let web pages read it. A paired computer can stand between: see About.");
            }
          };
    return new Archive(ask);
  }

  /** `long` work is listed in Activity by that name, and can be stopped there too. */
  private async run(what: string, work: (archive: Archive, current: () => boolean) => Promise<void>, long?: string): Promise<void> {
    const asked = ++this.asked;
    const current = () => asked === this.asked;
    this.busy = what;
    this.problem = this.said = undefined;
    const control = (this.stopping = new AbortController());
    control.signal.addEventListener("abort", () => current() && this.stop(), { once: true });
    this.changed();
    try {
      const archive = this.archive();
      await (long === undefined ? work(archive, current) : asJob(this.ctx, long, control, () => work(archive, current)));
    } catch (e) {
      if (!current() || (e as Error).name === "AbortError") return;
      if (e instanceof SignInNeeded) this.wantsSignIn = true;
      this.problem = (e as Error).message;
    } finally {
      if (current()) this.busy = undefined;
      this.changed();
    }
  }

  find(more = false): Promise<void> {
    return this.run("Searching…", async (archive, current) => {
      const before = more ? (this.found ?? []) : [];
      const page = await archive.studies(this.search, before.length);
      if (!current()) return;
      // (An archive that cannot start further on gives the same again.)
      const known = new Set(before.map((s) => s.uid));
      const fresh = page.filter((s) => !known.has(s.uid));
      if (!more) this.series.clear();
      this.found = [...before, ...fresh];
      this.more = page.length >= PAGE && fresh.length > 0;
      this.wantsSignIn = false;
    });
  }

  list(study: string): Promise<void> {
    if (this.series.has(study)) return Promise.resolve();
    return this.run("Reading the study…", async (archive, current) => {
      const series = await archive.series(study);
      if (current()) this.series.set(study, series);
    });
  }

  /** Reads series and shows them: together, so that a segmentation finds its scan. */
  open(study: Study, series: Series[]): Promise<void> {
    return this.run("Reading…", async (archive, current) => {
      const { signal } = this.stopping!;
      const total = series.reduce((n, s) => n + (s.images ?? NaN), 0);
      const files: File[] = [];
      let bytes = 0;
      let drawn = 0;
      for (const [i, s] of series.entries()) {
        let own = 0;
        const got = await archive.files(study.uid, s.uid, (n, size) => {
          own = size;
          if (!current() || performance.now() - drawn < 200) return;
          drawn = performance.now();
          this.busy = `Read ${files.length + n}${Number.isNaN(total) ? "" : ` of ${total}`} files, ${((bytes + size) / 1e6).toFixed(0)} MB`;
          this.changed();
        }, signal);
        bytes += own;
        files.push(...got.map((f) => new File([f], `${s.number ?? i + 1}_${i + 1}_${f.name}`)));
      }
      if (!current()) return;
      const name = series.length === 1 ? `${series[0].number ?? ""} ${series[0].description || series[0].kind}`.trim() : study.description || study.date || "Study";
      this.busy = "Opening…";
      this.changed();
      if (series.every((s) => s.kind === "SR")) {
        this.onReports?.(files);
        return;
      }
      if (await this.ctx.workspace.local.show(files, name)) this.said = `Opened ${name}: ${files.length} files.`;
    }, `Reading ${series.length === 1 ? series[0].description || "a series" : `${series.length} series`} from the archive`);
  }

  /** Reports read from the archive, for the panel to show. */
  onReports?: (files: File[]) => void;

  send(files: File[]): Promise<void> {
    return this.run("Sending…", async (archive, current) => {
      for (const [i, f] of files.entries()) {
        this.busy = files.length === 1 ? `Sending ${f.name}…` : `Sending ${i + 1} of ${files.length}…`;
        this.changed();
        await archive.send(f);
        if (!current()) return;
      }
      if (current()) this.said = files.length === 1 ? `The archive has ${files[0].name}.` : `The archive has the ${files.length} files.`;
      // (The studies listed may hold them now.)
      for (const study of [...this.series.keys()]) {
        const series = await archive.series(study);
        if (current()) this.series.set(study, series);
      }
    }, `Sending ${files.length === 1 ? files[0].name : `${files.length} files`} to the archive`);
  }

  stop(): void {
    ++this.asked;
    this.stopping?.abort();
    this.busy = undefined;
    this.changed();
  }
}
