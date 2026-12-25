/**
 * The project being proofread: where its service is, its layers in the
 * scene, its edits (this person's, one after another, and others' as they
 * come), its tasks.  The two editors (./skeleton_editor.ts,
 * ./segment_editor.ts) work through it.
 */
import type { LayerInfo, PlatformContext } from "@ngplatform/sdk";
import { chooseUndo } from "@ngplatform/sdk/undo";
import { type About, type Edit, type EditResult, type Place, placeText, ProofreadClient, type ProjectClient, type ProjectInfo, SERVICE, ServiceError, signInWindow, type Task, Tokens, type Vec3, type Windows } from "./client.js";
import { type Dimensions, type Space, spaceOf } from "./space.js";

/** What the link keeps. */
export interface Saved {
  place?: Place;
  project?: string;
}

export function readSaved(value: unknown): Saved {
  const v = (value ?? {}) as { place?: { host?: unknown; url?: unknown }; project?: unknown };
  const place = typeof v.place?.host === "string" ? { host: v.place.host } : typeof v.place?.url === "string" && /^https?:\/\//.test(v.place.url) ? { url: v.place.url } : undefined;
  return { ...(place ? { place } : {}), ...(place && typeof v.project === "string" ? { project: v.project } : {}) };
}

/** Edits listed, and looked at when others have edited. */
const LISTED = 50;
/** ms between looks at what others did, and how long after an edit the layer is read again. */
const POLL = 4000;
const SETTLE = 600;

const bare = (source: string) => source.replace(/^graphene:\/\//, "").replace(/^middleauth\+/, "").replace(/\|.*$/, "").replace(/\/+$/, "");

export class Session {
  place: Place | undefined;
  about: About | undefined;
  info: ProjectInfo | undefined;
  api: ProjectClient | undefined;
  history: Edit[] = [];
  tasks: Task[] = [];
  /** The task this person is on. */
  task: Task | undefined;
  problem: string | undefined;
  /** The service wants a token (none was given, or it was refused). */
  wantsToken = false;
  /** The account the service lets people sign in with ("AWS", say), once it wants a token. */
  signInWith: string | undefined;
  connecting = false;
  /** Edits asked for and not yet answered. */
  pending = 0;
  /** Called with edits by others, and with every edit when more were made than are looked at. */
  onEdits: ((edits: Edit[], all: boolean) => void) | undefined;
  /** Called after an undo or redo from anywhere. */
  onReverted: ((result: EditResult) => void) | undefined;

  private client: ProofreadClient | undefined;
  private lastOp = 0;
  private queue: Promise<unknown> = Promise.resolve();
  /** Raised when an edit fails: those asked for after it, which counted on it, are dropped. */
  private batch = 0;
  private attempt = 0;
  private readonly listeners = new Set<() => void>();
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly tokens: Tokens;

  constructor(
    readonly ctx: PlatformContext,
    storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
    readonly fetchImpl?: typeof fetch,
    private readonly windows?: Windows,
  ) {
    this.tokens = new Tokens(storage);
  }

  onChanged(callback: () => void): () => void {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  changed(): void {
    for (const f of [...this.listeners]) f();
  }

  get mayEdit(): boolean {
    return this.info !== undefined && this.info.role === "edit" && !this.info.read_only;
  }

  /** Whether the service is one that keeps synapses, takes files, and takes a traced way as one edit. */
  get keepsSynapses(): boolean {
    return this.info?.synapses !== undefined;
  }

  /** A project of skeletons in a service from before all that: what it lacks, and what to do. */
  get older(): string | undefined {
    if (this.info === undefined || this.info.kind !== "skeletons" || this.keepsSynapses) return undefined;
    return "This service is older than the app: tracing, synapses and SWC files need a newer zarr-vectors-tools where it runs. The rest works.";
  }

  // ------------------------------------------------------- connecting

  /** The project's layers cannot be read, though it can be edited. */
  get layersShut(): boolean {
    return this.client !== undefined && this.about !== undefined && this.client.layersShut(this.about);
  }

  /** The paired computers whose runner has the service running. */
  hosts(): string[] {
    return this.ctx.hosts.list().filter((h) => h.available && h.info?.services[SERVICE]?.ready).map((h) => h.name);
  }

  async connect(place: Place, token?: string): Promise<boolean> {
    const attempt = ++this.attempt;
    this.close();
    this.place = place;
    this.about = undefined;
    this.problem = undefined;
    this.wantsToken = false;
    this.signInWith = undefined;
    this.connecting = true;
    this.changed();
    if ("url" in place && token !== undefined) this.tokens.set(place.url, token.trim());
    const kept = "url" in place ? this.tokens.get(place.url) : undefined;
    let client = new ProofreadClient(place, this.ctx.hosts, kept, this.fetchImpl);
    try {
      const about = await client.about().catch(async (e: unknown) => {
        // A sign-in from before that has ended: where anybody may look, go on without it.
        if ((e as ServiceError).status !== 401 || kept === undefined || token !== undefined || !("url" in place)) throw e;
        const without = new ProofreadClient(place, this.ctx.hosts, undefined, this.fetchImpl);
        const open = await without.about();
        if (attempt === this.attempt) this.tokens.set(place.url, undefined);
        client = without;
        return open;
      });
      if (attempt !== this.attempt) return false;
      this.client = client;
      this.about = about;
      // Who only looks may have a token that lets them edit.
      this.wantsToken = "url" in place && about.role === "view";
    } catch (e) {
      if (attempt !== this.attempt) return false;
      this.wantsToken = (e as ServiceError).status === 401;
      this.problem = this.wantsToken && token === undefined ? undefined : `${placeText(place)}: ${(e as Error).message}`;
    }
    if (this.wantsToken) {
      const name = await client.signInName();
      if (attempt !== this.attempt) return false;
      this.signInWith = name;
    }
    this.connecting = false;
    this.changed();
    return this.about !== undefined;
  }

  /**
   * Signs in at the service's own page (call it from a click), then goes on
   * with the project that was open.
   */
  async signIn(): Promise<boolean> {
    const place = this.place;
    if (place === undefined || !("url" in place)) return false;
    const attempt = this.attempt;
    try {
      const token = await signInWindow(place.url, this.windows);
      // Another service was gone to meanwhile: this one's token is kept all the same.
      if (attempt === this.attempt) return await this.connectAgain(place, token);
      this.tokens.set(place.url, token);
      return false;
    } catch (e) {
      if ((e as Error).name !== "AbortError") this.ctx.ui.toast((e as Error).message, "error");
      return false;
    }
  }

  /** Connects, then opens the project that was open, or the only one there is. */
  async connectAgain(place: Place, token?: string): Promise<boolean> {
    const same = this.place !== undefined && placeText(this.place) === placeText(place);
    const had = same ? (this.info?.name ?? readSaved(this.ctx.state.get()).project) : undefined;
    if (!(await this.connect(place, token))) return false;
    const names = this.about!.projects.map((p) => p.name);
    const name = had !== undefined && names.includes(had) ? had : names.length === 1 ? names[0] : undefined;
    return name === undefined || (await this.open(name));
  }

  /** A call was refused for want of a sign-in: it has ended. */
  private refused(e: unknown): void {
    const client = this.client;
    if ((e as ServiceError).status !== 401 || this.wantsToken || client === undefined || !("url" in client.place)) return;
    this.wantsToken = true;
    void client.signInName().then((name) => {
      if (client !== this.client) return;
      this.signInWith = name;
      this.changed();
    });
  }

  /** Works on a project; `show` puts its layers in the scene. */
  async open(name: string, show = true): Promise<boolean> {
    const client = this.client;
    if (client === undefined) return false;
    const attempt = ++this.attempt;
    this.close();
    const api = client.project(name);
    try {
      const [info, history, tasks] = await Promise.all([api.info(), api.log({ limit: LISTED }), api.tasks()]);
      if (attempt !== this.attempt) return false;
      Object.assign(this, { api, info, history, tasks, lastOp: info.last_op, problem: undefined });
      this.task = this.mine();
      this.ctx.state.set<Saved>({ place: this.place, project: name });
      if (show) this.showLayers();
    } catch (e) {
      if (attempt !== this.attempt) return false;
      this.problem = (e as Error).message;
    }
    this.changed();
    this.pollLater();
    return this.api !== undefined;
  }

  /** Lets go of the project (its layers stay). */
  close(): void {
    clearTimeout(this.pollTimer);
    clearTimeout(this.reloadTimer);
    ++this.batch;
    this.api = this.info = this.task = undefined;
    this.history = [];
    this.made = this.unmade = [];
    this.tasks = [];
    this.pending = 0;
  }

  dispose(): void {
    ++this.attempt;
    this.close();
    this.listeners.clear();
  }

  // ----------------------------------------------------------- layers

  private link(kind: "store" | "graphene" | "image"): string | undefined {
    return this.info?.links[kind];
  }

  /** The scene's layers that show what is edited: segments in sections, and as surfaces. */
  layers(): LayerInfo[] {
    const links = [this.link("graphene"), this.link("store")].filter((l) => l !== undefined).map(bare);
    const changes = this.surfaces()?.changes;
    return this.ctx.viewer.layers().filter((l) => l.sources.some((s) => links.includes(bare(s)) || (changes !== undefined && s.includes(changes))));
  }

  /** The first of them, which clicks are read from. */
  layer(): LayerInfo | undefined {
    return this.layers()[0];
  }

  /**
   * The surfaces that were made beforehand, as a layer that reads them where
   * they lie and asks the service only for what edits changed.
   */
  private surfaces(): { source: string; changes: string } | undefined {
    const { info, client } = this;
    const { surfaces, changes: address } = info?.links ?? {};
    if (client === undefined || surfaces === undefined || address === undefined) return undefined;
    const changes = `#changes=${encodeURIComponent(client.layerUrl(address))}`;
    // In a bucket they are not the service's to sign in to.
    const source = surfaces.startsWith(new URL(address).origin) ? client.layerUrl(surfaces) : surfaces;
    return { source: `${source}|zarr-vectors:${changes}`, changes };
  }

  get hasSurfaces(): boolean {
    return this.surfaces() !== undefined;
  }

  /** Shows the segments as surfaces read from their own store, with the edits on top. */
  showSurfaces(): void {
    const found = this.surfaces();
    if (found === undefined || this.ctx.viewer.layers().some((l) => l.sources.some((s) => s.includes(found.changes)))) return;
    const segments = this.layer() && this.ctx.viewer.layerSpec(this.layer()!.name)?.segments;
    const name = `${this.info!.name} surfaces`;
    this.ctx.workspace.addDataset({ source: found.source, name, kind: "segmentation" });
    if (!Array.isArray(segments) || segments.length === 0) return;
    this.ctx.viewer.patchState(
      (ng) => {
        const spec = (ng.layers as { source?: unknown; segments?: unknown }[]).find((l) => JSON.stringify(l.source ?? "").includes(found.changes));
        if (spec !== undefined) spec.segments = [...segments];
      },
      { quiet: true },
    );
  }

  showLayers(): void {
    const { info, client } = this;
    if (info === undefined || client === undefined) return;
    const shown = new Set(this.ctx.viewer.layers().flatMap((l) => l.sources.map(bare)));
    const image = info.links.image ?? (info.image && /^[a-z0-9+]+:\/\//i.test(info.image) ? info.image : undefined);
    if (image !== undefined && !shown.has(bare(image))) {
      this.ctx.workspace.addDataset({ source: image.includes("|") || !/^https?:/.test(image) ? image : `${client.layerUrl(image)}|zarr3:`, name: "image", kind: "image" });
    }
    if (this.layer() !== undefined) return;
    const source = info.links.graphene !== undefined ? `graphene://${client.layerUrl(info.links.graphene)}` : `${client.layerUrl(info.links.store)}|zarr-vectors:`;
    this.ctx.workspace.addDataset({ source, name: info.name, kind: "segmentation" });
  }

  space(): Space | undefined {
    return spaceOf((this.ctx.viewer.statePart?.("dimensions") ?? (this.ctx.viewer.getState() as { dimensions?: unknown }).dimensions) as Dimensions | undefined);
  }

  position(): number[] {
    return ((this.ctx.viewer.statePart?.("position") ?? (this.ctx.viewer.getState() as { position?: unknown }).position) as number[] | undefined) ?? [];
  }

  toNm(global: ArrayLike<number>): Vec3 | undefined {
    return this.space()?.toNm(global);
  }

  goTo(nm: Vec3): void {
    const at = this.space()?.toGlobal(nm, this.position());
    if (at !== undefined) this.ctx.viewer.setPosition(at, { quiet: true });
  }

  // ------------------------------------------------------------ edits

  /**
   * Makes an edit after those asked for before it.  `work` starts when its
   * turn comes, so it can count on what they did; when one fails, those
   * waiting behind it are dropped.
   */
  edit(work: (api: ProjectClient) => Promise<EditResult | undefined>, then: (result: EditResult) => void | Promise<void>): Promise<void> {
    if (!this.mayEdit) {
      this.ctx.ui.toast(this.info === undefined ? "Open a project to proofread first." : "You can look at this project but not change it.", "error");
      return Promise.resolve();
    }
    const batch = this.batch;
    ++this.pending;
    this.changed();
    const run = async () => {
      const api = this.api;
      if (batch !== this.batch || api === undefined) return;
      try {
        const result = await work(api);
        if (result !== undefined && api === this.api) {
          await then(result);
          this.edited(result);
        }
      } catch (e) {
        if (batch !== this.batch) return;
        ++this.batch;
        this.pending = 0;
        this.refused(e);
        this.ctx.ui.toast(`Not done: ${(e as Error).message}`, "error");
        this.onEdits?.([], true);
      } finally {
        if (batch === this.batch) --this.pending;
        this.changed();
      }
    };
    const done = this.queue.then(run);
    this.queue = done;
    return done;
  }

  /** This person's edits since the project was opened, and those of them undone, with when each was made. */
  private made: { op: number; time: number }[] = [];
  private unmade: { op: number; time: number }[] = [];

  private keepTime({ op, undone, redone }: EditResult): void {
    const move = (from: { op: number; time: number }[], to: { op: number; time: number }[], which: number) => {
      const i = from.findIndex((e) => e.op === which);
      if (i !== -1) to.push(...from.splice(i, 1));
    };
    if (undone !== undefined) move(this.made, this.unmade, undone);
    else if (redone !== undefined) move(this.unmade, this.made, redone);
    else {
      this.made.push({ op, time: Date.now() });
      this.unmade = [];
    }
  }

  /**
   * Ctrl+Z and Ctrl+Y: takes back whichever came last, this person's last
   * edit or the workspace's last change (redo: the one undone first).  An
   * edit made before the project was opened here is older than any change
   * since.
   */
  async undoLast(redo: boolean): Promise<void> {
    // After the edits asked for before it.
    await this.queue;
    const earlier = !redo && this.history.some((e) => e.user === this.info?.user && !e.undone && e.kind !== "undo" && e.kind !== "redo");
    const own = redo ? this.unmade.at(-1)?.time : (this.made.at(-1)?.time ?? (earlier ? 0 : undefined));
    const steps = this.ctx.workspace.undoSteps();
    const which = chooseUndo(own, (redo ? steps.redo : steps.undo)?.time, redo);
    if (which === "own") return redo ? this.redo() : this.undo();
    if (which === "workspace") return void (await this.ctx.commands.invoke(redo ? "edit.redo" : "edit.undo"));
    this.ctx.ui.toast(redo ? "Nothing to redo." : "Nothing to undo.");
  }

  private edited(result: EditResult): void {
    this.keepTime(result);
    if (result.divided?.length || result.kind === "divide" || result.redone !== undefined) this.reload();
    // With an edit of somebody else in between, the next look at the log finds both.
    if (result.op === this.lastOp + 1) this.lastOp = result.op;
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadLayer();
      void this.refresh();
    }, SETTLE);
  }

  /** Has the sections read their supervoxels again: one was divided, or put together. */
  reload(): void {
    if (this.info?.kind === "segments") this.ctx.viewer.reloadData(`/labels/${encodeURIComponent(this.info.name)}/`);
  }

  /** Has the store's layer read what changed. */
  reloadLayer(): void {
    const store = this.info?.kind === "skeletons" ? this.link("store") : undefined;
    if (store !== undefined) this.ctx.viewer.reloadData(store);
  }

  undo(op?: number): Promise<void> {
    return this.edit(
      (api) => api.undo(op),
      (r) => this.onReverted?.(r),
    );
  }

  redo(): Promise<void> {
    return this.edit(
      (api) => api.redo(),
      (r) => this.onReverted?.(r),
    );
  }

  private pollLater(): void {
    clearTimeout(this.pollTimer);
    if (this.api !== undefined) this.pollTimer = setTimeout(() => void this.poll(), POLL);
  }

  /** Looks at what others did since. */
  async poll(): Promise<void> {
    const { api } = this;
    if (api === undefined) return;
    try {
      // An edit of this person's on its way would look like somebody else's.
      if (this.pending === 0 && !globalThis.document?.hidden) {
        const since = this.lastOp;
        const edits = await api.log({ after: since, limit: LISTED });
        if (api === this.api && this.pending === 0 && since === this.lastOp && edits.length > 0) {
          this.lastOp = edits[0].op;
          this.onEdits?.(edits, edits.length === LISTED);
          this.reloadLayer();
          if (edits.some((e) => e.kind === "divide" || e.kind === "redo" || e.detail.of === "divide")) this.reload();
          await this.refresh();
        }
        if (this.problem !== undefined && api === this.api) {
          this.problem = undefined;
          this.changed();
        }
      }
    } catch (e) {
      this.refused(e);
      if (api === this.api) {
        this.problem = (e as Error).message;
        this.changed();
      }
    }
    if (api === this.api) this.pollLater();
  }

  /** The history and the tasks, as they are now. */
  async refresh(): Promise<void> {
    const { api } = this;
    if (api === undefined) return;
    try {
      const [history, tasks] = await Promise.all([api.log({ limit: LISTED }), api.tasks()]);
      if (api !== this.api) return;
      this.history = history;
      this.tasks = tasks;
      this.task = tasks.find((t) => t.id === this.task?.id && t.status === "assigned") ?? this.mine();
      this.changed();
    } catch (e) {
      this.ctx.log.error(`Proofreading: ${(e as Error).message}`);
    }
  }

  // ------------------------------------------------------------ tasks

  private mine(): Task | undefined {
    return this.tasks.find((t) => t.status === "assigned" && t.assignee === this.info?.user);
  }

  /** Takes the next task (or the one this person is on). */
  async nextTask(): Promise<Task | undefined> {
    if (this.api === undefined) return undefined;
    try {
      const task = await this.api.nextTask();
      if (task === null) this.ctx.ui.toast("There are no open tasks.");
      this.task = task ?? undefined;
      await this.refresh();
      return this.task;
    } catch (e) {
      this.ctx.ui.toast((e as Error).message, "error");
      return undefined;
    }
  }

  async endTask(status: "done" | "skipped" | "open"): Promise<void> {
    const { task, api } = this;
    if (task === undefined || api === undefined) return;
    try {
      await api.updateTask(task.id, { status });
      this.task = undefined;
      await this.refresh();
    } catch (e) {
      this.ctx.ui.toast((e as Error).message, "error");
    }
  }
}
