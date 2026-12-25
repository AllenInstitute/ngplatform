/**
 * Editing one skeleton in the views, a node at a time, as in CATMAID: a
 * click selects, adds, inserts or joins, by the mode; the selected node
 * can be dragged, and the panel and the keys do the rest.
 */
import { asJob } from "@ngplatform/sdk/work";
import type { ViewShapeHandle } from "@ngplatform/sdk";
import { downloadBlob, safeFileName } from "@ngplatform/sdk/dom";
import type { Edit, EditResult, Relation, Step, Synapse, Vec3 } from "./client.js";
import { type Drawing, type Look, under } from "./overlay.js";
import type { Session } from "./session.js";
import type { Traced, Tracer, TraceSettings } from "./tracer.js";
import { CLOSED, distance, ENDS, type Node, Skeleton } from "./skeleton.js";
import { labelOf } from "@ngplatform/sdk/selected_value";
import { CHECKED, type Warning, warningsOf } from "./warnings.js";

export type Mode = "off" | "select" | "add" | "trace" | "insert" | "join" | "synapse";

/** A path found in the image, shown until it is kept. */
export interface Trail {
  /** The node it goes on from, and the places it goes through, the last its end (nm). */
  from: number;
  places: Vec3[];
  found?: Traced;
  problem?: string;
}

/** Nodes whose width is read at once at most. */
export const WIDTHS = 5000;

/** Nodes drawn at most: of a larger skeleton, those nearest to the selected node. */
const DRAWN = 20_000;

export class SkeletonEditor {
  skeleton: Skeleton | undefined;
  active: number | undefined;
  /** Its name, when it has one. */
  name = "";
  private modeNow: Mode = "off";
  private picker: (() => void) | undefined;
  private handle: ViewShapeHandle | undefined;
  /** Where the selected node is being dragged to. */
  private dragged: Vec3 | undefined;
  private loading = 0;
  private near: { skeleton: Skeleton; op: number; size: number; centre: number | undefined; nodes: ReturnType<Skeleton["shown"]> } | undefined;

  trail: Trail | undefined;
  /** The synapse that clicks link nodes to. */
  synapse: number | undefined;
  /** What the node a synapse is made from is to it. */
  side: "pre" | "post" = "pre";
  private readonly known = new Map<number, Synapse | undefined>();
  readonly tracing: TraceSettings = {};
  /** What is being read from the image, in words. */
  reading: string | undefined;
  private stop: AbortController | undefined;
  private made: Promise<Tracer> | undefined;
  private seen: { skeleton: Skeleton; op: number; warnings: Warning[] } | undefined;

  constructor(
    private readonly session: Session,
    private readonly makeTracer?: () => Promise<Tracer>,
  ) {}

  private tracer(): Promise<Tracer> {
    const { ctx } = this.session;
    // Read when it is first used: most proofreading never reads an image here.
    const make = this.makeTracer ?? (async () => new (await import("./tracer.js")).Tracer(ctx, () => this.session.space(), () => this.session.position()));
    if (this.made === undefined) {
      const made = make();
      this.made = made;
      // One that could not be read is tried again.
      made.catch(() => this.made === made && (this.made = undefined));
    }
    return this.made;
  }

  get mode(): Mode {
    return this.modeNow;
  }

  set mode(mode: Mode) {
    if (mode === this.modeNow) return;
    if (mode === "trace") void this.tracer().then((t) => t.warm(this.tracing), () => undefined);
    this.modeNow = mode;
    if (mode !== "trace") this.drop();
    this.picker?.();
    this.picker = mode === "off" ? undefined : this.session.ctx.views.pick((at, view) => void this.click(at, view));
    this.placeHandle();
    this.session.changed();
  }

  get node() {
    return this.active === undefined ? undefined : this.skeleton?.nodes.get(this.active);
  }

  // -------------------------------------------------------- selecting

  /** Shows a skeleton to edit; `node` is selected, else its root. */
  async open(id: string, node?: number): Promise<void> {
    const { api } = this.session;
    if (api === undefined) return;
    const turn = ++this.loading;
    try {
      const data = await api.skeleton(id);
      if (turn !== this.loading || api !== this.session.api) return;
      if (this.skeleton?.id !== id) this.name = "";
      this.skeleton = new Skeleton(data);
      this.select(node !== undefined && this.skeleton.nodes.has(node) ? node : this.skeleton.root);
      void api.object(id).then((o) => {
        if (turn !== this.loading) return;
        this.name = o.name ?? "";
        this.session.changed();
      }, () => {});
    } catch (e) {
      if (turn !== this.loading) return;
      this.clear();
      this.session.ctx.ui.toast((e as Error).message, "error");
    }
  }

  private reload = (node = this.active) => (this.skeleton === undefined ? Promise.resolve() : this.open(this.skeleton.id, node));

  /** Lets go of the skeleton: the next node added begins a new one. */
  clear(): void {
    ++this.loading;
    this.drop();
    this.skeleton = undefined;
    this.name = "";
    this.select(undefined);
  }

  select(node: number | undefined, go = false): void {
    if (this.trail !== undefined && this.trail.from !== node) this.drop();
    if (node !== this.active) this.synapse = undefined;
    this.active = node;
    this.dragged = undefined;
    this.placeHandle();
    if (go && this.node !== undefined) this.session.goTo(this.node.xyz);
    this.session.changed();
  }

  /** Moves the selection within the skeleton, and the views with it. */
  go(where: "parent" | "child" | "branch" | "back" | "root" | "open" | "here"): void {
    const { skeleton, active } = this;
    if (skeleton === undefined) return;
    const next =
      active === undefined || where === "root" ? (where === "open" ? skeleton.nextOpenEnd(undefined) : skeleton.root)
      : where === "parent" ? skeleton.nodes.get(active)?.parent || active
      : where === "child" ? (skeleton.children(active)[0] ?? active)
      : where === "branch" ? skeleton.nextBranch(active, true)
      : where === "back" ? skeleton.nextBranch(active, false)
      : where === "open" ? skeleton.nextOpenEnd(active)
      : active;
    if (next === undefined) this.session.ctx.ui.toast("Every end of this skeleton is marked.");
    else this.select(next, true);
  }

  /** What is under a click: a node of this skeleton, or the nearest of another. */
  private async at(at: number[], view: "2d" | "3d"): Promise<{ skeleton: string; node: number } | undefined> {
    const { session, skeleton } = this;
    const here = this.hit(at, view);
    if (here !== undefined) return { skeleton: skeleton!.id, node: here };
    const nm = session.toNm(at);
    if (nm === undefined || session.api === undefined) return undefined;
    const layer = session.layer();
    const id = layer && labelOf(session.ctx.viewer.cursor().values[layer.name]);
    try {
      if (id !== undefined) {
        const found = skeleton?.id === String(id) ? skeleton : new Skeleton(await session.api.skeleton(String(id)));
        const node = found.nearest(nm);
        if (node !== undefined) return { skeleton: found.id, node: node.id };
      }
      const got = await session.api.nearest(nm);
      return { skeleton: got.skeleton, node: got.id };
    } catch {
      return undefined;
    }
  }

  private hit(at: number[], view: "2d" | "3d", reach?: number): number | undefined {
    const space = this.session.space();
    if (space === undefined) return undefined;
    const base = this.session.position();
    return under(this.session.ctx.viewer.panels(), view, at, this.drawn().map((n) => ({ id: n.id, at: space.toGlobal(n.xyz, base) })), reach);
  }

  /** A click in a view (not on the selected node, which is a handle), by the mode. */
  click(at: number[], view: "2d" | "3d"): Promise<void> {
    return this.modeNow === "off" ? Promise.resolve() : this.act(this.modeNow, at, view);
  }

  /** What `mode` does at a place. */
  async act(mode: Exclude<Mode, "off">, at: number[], view: "2d" | "3d"): Promise<void> {
    const { session } = this;
    if (mode === "synapse") return this.toSynapse(at, view);
    if (mode === "add" || mode === "insert" || mode === "trace") {
      const on = this.trail === undefined ? this.hit(at, view, 7) : undefined;
      if (on !== undefined) return this.select(on);
      // In the 3-D view a click has the place of what is drawn there: never where a new node was meant.
      if (view === "3d") return session.ctx.ui.toast("Add nodes in a section: a place in the 3-D view has no depth of its own.");
      const nm = session.toNm(at);
      if (nm === undefined) return session.ctx.ui.toast("This scene has no x, y and z with a unit of length.", "error");
      return mode === "add" ? this.add(nm) : mode === "insert" ? this.insert(nm) : this.trace(nm);
    }
    const found = await this.at(at, view);
    if (found === undefined) return;
    if (mode === "join") return this.join(found.node);
    if (found.skeleton === this.skeleton?.id) this.select(found.node);
    else await this.open(found.skeleton, found.node);
  }

  // ---------------------------------------------------------- editing

  private make(kind: string, step: () => Step | undefined): Promise<void> {
    let made: Step | undefined;
    return this.session.edit(
      async (api) => {
        made = step();
        return made && api.edit(kind, [made]);
      },
      (r) => this.done(made!, r),
    );
  }

  private async done(step: Step, r: EditResult): Promise<void> {
    if (step.do === "create" && step.parent === undefined) return this.open(r.skeleton!, r.node);
    if (step.do === "join") return this.open(r.skeleton!, step.child);
    const skeleton = this.skeleton;
    if (skeleton === undefined) return;
    if (r.skeleton_removed) return this.clear();
    const next = step.do === "create" || step.do === "insert" ? r.node : step.do === "delete" ? (r.parent ?? r.children?.[0]) : step.do === "split" ? (r.parent ?? undefined) : this.active;
    if (step.do === "split") this.session.ctx.ui.toast(`Cut: what was below is skeleton ${r.new_skeleton}.`);
    if (skeleton.apply(step, r)) this.select(next);
    else await this.reload(next);
  }

  /** A new node, a child of the selected one; without one, the first of a new skeleton. */
  add(xyz: Vec3): Promise<void> {
    const starting = this.skeleton === undefined;
    return this.make("add node", () => {
      const from = this.node;
      if (from === undefined && !starting) return undefined;
      return { do: "create", xyz, ...(from ? { parent: from.id, radius: from.radius } : {}) };
    });
  }

  // ----------------------------------------------- paths in the image

  /**
   * Finds the way from the selected node to a place, and shows it.  With one
   * shown already, the place is one it should have gone through: it is found
   * again by way of it.
   */
  async trace(xyz: Vec3): Promise<void> {
    const { node, trail } = this;
    // The first place of a new skeleton: there is nothing to go on from yet.
    if (node === undefined) return this.skeleton === undefined ? this.add(xyz) : this.session.ctx.ui.toast("Select the node to go on from first.", "error");
    if (trail === undefined) this.trail = { from: node.id, places: [xyz] };
    else {
      // Between the two places whose stretch of the path is nearest.
      const stops = [node.xyz, ...trail.places];
      const line = trail.found?.line ?? stops;
      const nearest = (p: Vec3) => line.reduce((best, q, i) => (distance(p, q) < distance(p, line[best]) ? i : best), 0);
      const at = nearest(xyz);
      const after = trail.places.findIndex((p) => nearest(p) >= at);
      const places = [...trail.places];
      places.splice(after === -1 ? places.length - 1 : after, 0, xyz);
      this.trail = { from: trail.from, places, found: trail.found };
    }
    await this.find(node.xyz, this.trail!);
  }

  private async find(from: Vec3, trail: Trail): Promise<void> {
    this.stop?.abort();
    const stop = (this.stop = new AbortController());
    this.reading = "Finding the path…";
    this.session.changed();
    try {
      const found = await (await this.tracer()).trace([from, ...trail.places], this.tracing, stop.signal);
      if (this.trail === trail) Object.assign(trail, { found, problem: undefined });
    } catch (e) {
      if (stop.signal.aborted) return;
      Object.assign(trail, { found: undefined, problem: (e as Error).message });
    } finally {
      if (this.stop === stop) [this.stop, this.reading] = [undefined, undefined];
      this.session.changed();
    }
  }

  /** Other settings: the path shown is found again. */
  setTracing(settings: TraceSettings): void {
    Object.assign(this.tracing, settings);
    if (this.trail !== undefined && this.node !== undefined) void this.find(this.node.xyz, this.trail);
    this.session.changed();
  }

  /** Stops what is being read from the image. */
  stopReading = (): void => this.stop?.abort();

  /** Lets go of the path shown. */
  drop = (): void => {
    if (this.trail === undefined) return;
    this.stop?.abort();
    this.stop = this.reading = this.trail = undefined;
    this.session.changed();
  };

  /** Keeps the path shown, as nodes; its end is selected, to go on from. */
  keep = async (): Promise<void> => {
    const { trail } = this;
    const nodes = trail?.found?.nodes;
    // (It stays until the service has it: an edit that is refused loses nothing.)
    if (trail === undefined || nodes === undefined) return this.session.ctx.ui.toast(this.reading ?? "There is no path to keep: click where the branch goes, with a click set to Trace.");
    const had = this.skeleton?.nodes.get(trail.from)?.radius ?? 0;
    // A width that could not be read is that of the node before.
    let radius = had;
    const steps = nodes.map((n, i): Step => ({ do: "create", xyz: n.xyz, parent: i === 0 ? trail.from : "last", radius: (radius = n.radius ?? radius) }));
    await this.session.edit(
      async (api) => (this.trail === trail ? api.edit("trace", steps) : undefined),
      (r) => {
        this.trail = undefined;
        return this.open(r.skeleton!, r.node);
      },
    );
  };

  /** Finds the way to the mouse; one shown before is kept first. */
  async traceOn(xyz: Vec3): Promise<void> {
    if (this.session.older !== undefined) return this.session.ctx.ui.toast(this.session.older);
    if (this.trail?.found !== undefined) await this.keep();
    await this.trace(xyz);
  }

  /** Reads the width of the selected node's branch from the image, or of every node. */
  async measure(all: boolean): Promise<void> {
    const { skeleton, node, session } = this;
    if (skeleton === undefined || (!all && node === undefined)) return;
    const nodes = all ? [...skeleton.nodes.values()] : [node!];
    if (nodes.length > WIDTHS) return session.ctx.ui.toast(`This skeleton has ${nodes.length} nodes; at most ${WIDTHS} are read at once.`, "error");
    this.stop?.abort();
    const stop = (this.stop = new AbortController());
    this.reading = "Reading widths…";
    session.changed();
    try {
      const along = (n: Node): Vec3 => {
        const a = skeleton.nodes.get(skeleton.children(n.id)[0]) ?? n;
        const b = skeleton.nodes.get(n.parent) ?? n;
        const size = distance(a.xyz, b.xyz);
        return size === 0 ? [1, 0, 0] : (a.xyz.map((v, k) => (b.xyz[k] - v) / size) as Vec3);
      };
      const tracer = await this.tracer();
      const widths = await asJob(session.ctx, `Reading ${nodes.length === 1 ? "a width" : `${nodes.length} widths`} from the image`, stop, (progress) => tracer.widths(nodes.map((n) => ({ xyz: n.xyz, along: along(n) })), this.tracing, stop.signal, (done) => {
        progress(done, nodes.length);
        this.reading = `Reading widths: ${done} of ${nodes.length}`;
        session.changed();
      }));
      const steps = nodes.flatMap((n, i): Step[] => (widths[i] === undefined ? [] : [{ do: "set", id: n.id, radius: widths[i].radius }]));
      if (steps.length === 0) return session.ctx.ui.toast("The image shows no edge there: is this the image the skeleton was traced in?", "error");
      await session.edit(
        (api) => api.edit("set radius", steps),
        () => this.open(skeleton.id, this.active),
      );
      if (all && steps.length < nodes.length) session.ctx.ui.toast(`${nodes.length - steps.length} of ${nodes.length} nodes keep their radius: the image shows no edge there.`);
    } catch (e) {
      if (!stop.signal.aborted) session.ctx.ui.toast((e as Error).message, "error");
    } finally {
      if (this.stop === stop) [this.stop, this.reading] = [undefined, undefined];
      session.changed();
    }
  }

  images = async (): Promise<string[]> => (await this.tracer()).images();

  /** What in the skeleton is worth a look; found again after each edit. */
  warnings(): Warning[] {
    const { skeleton } = this;
    if (skeleton === undefined) return [];
    if (this.seen?.skeleton !== skeleton || this.seen.op !== skeleton.lastOp) this.seen = { skeleton, op: skeleton.lastOp, warnings: warningsOf(skeleton) };
    return this.seen.warnings;
  }

  /** Says that what is odd at a node is right. */
  async check(node: number): Promise<void> {
    this.select(node, true);
    await this.tag(CHECKED, true);
  }

  /** A new node on the link nearest to a place. */
  insert(xyz: Vec3): Promise<void> {
    return this.make("insert node", () => {
      const link = this.skeleton?.nearestLink(xyz);
      if (link === undefined) throw new Error("there is no link to put a node on: choose a skeleton first");
      return { do: "insert", xyz, parent: link.parent, children: [link.child], radius: this.skeleton!.nodes.get(link.child)!.radius };
    });
  }

  /** Joins the skeleton of `other` to the selected node. */
  join(other: number): Promise<void> {
    if (this.node === undefined) {
      this.session.ctx.ui.toast("Select the node to join to first.", "error");
      return Promise.resolve();
    }
    return this.make("join", () => {
      if (this.skeleton?.nodes.has(other)) throw new Error("both nodes are in this skeleton already");
      return { do: "join", child: other, parent: this.active! };
    });
  }

  private onNode(kind: string, step: (id: number) => Step | undefined): Promise<void> {
    if (this.node === undefined) {
      this.session.ctx.ui.toast("Select a node first.", "error");
      return Promise.resolve();
    }
    return this.make(kind, () => (this.active === undefined ? undefined : step(this.active)));
  }

  remove = () => this.onNode("delete node", (id) => ({ do: "delete", id }));
  reroot = () => this.onNode("reroot", (id) => (this.skeleton?.root === id ? undefined : { do: "reroot", id }));
  /** Cuts above the selected node: it and what is below become a skeleton of their own. */
  split = () =>
    this.onNode("split", (id) => {
      if (this.skeleton?.root === id) throw new Error("the root has nothing above it to cut from");
      return { do: "split", id };
    });
  setRadius = (radius: number) => this.onNode("set radius", (id) => ({ do: "set", id, radius }));
  setConfidence = (confidence: number) => this.onNode("set confidence", (id) => ({ do: "set", id, confidence }));
  tag = (label: string, on: boolean) => this.onNode(on ? "tag" : "untag", (id) => (label.trim() === "" ? undefined : { do: "tag", id, label: label.trim(), on }));
  toggleEnd = () => this.tag(ENDS, !this.node?.tags.includes(ENDS));

  // --------------------------------------------------------- synapses

  /** The first click puts a synapse in place, from the selected node; each after it links the node there to it. */
  private async toSynapse(at: number[], view: "2d" | "3d"): Promise<void> {
    const { session, node, synapse, side } = this;
    const say = (text: string) => session.ctx.ui.toast(text, "error");
    if (synapse === undefined) {
      if (node === undefined) return say("Select the node that the synapse belongs to first.");
      if (view === "3d") return say("Put it in a section: a place in the 3-D view has no depth of its own.");
      const nm = session.toNm(at);
      if (nm === undefined) return say("This scene has no x, y and z with a unit of length.");
      return session.edit(
        (api) => api.edit("add synapse", [{ do: "synapse", xyz: nm }, { do: "link", synapse: "last", node: node.id, relation: side }]),
        async (r) => {
          await this.linked();
          if (this.active === node.id) this.synapse = r.synapse;
        },
      );
    }
    const found = await this.at(at, view);
    if (found === undefined) return say("There is no node near that place to link to the synapse.");
    return this.link(synapse, found.node, side === "pre" ? "post" : "pre");
  }

  private linked(): Promise<void> {
    this.known.clear();
    return this.reload();
  }

  link(synapse: number, node: number, relation: Relation, on = true): Promise<void> {
    return this.session.edit(
      (api) => api.edit(on ? "link synapse" : "unlink synapse", [{ do: on ? "link" : "unlink", synapse, node, relation }]),
      () => this.linked(),
    );
  }

  removeSynapse(id: number): Promise<void> {
    return this.session.edit(
      (api) => api.edit("delete synapse", [{ do: "delete_synapse", id }]),
      () => {
        if (this.synapse === id) this.synapse = undefined;
        return this.linked();
      },
    );
  }

  /** A synapse with all its nodes; undefined until it is read. */
  about(id: number): Synapse | undefined {
    const { api } = this.session;
    if (!this.known.has(id) && api !== undefined) {
      this.known.set(id, undefined);
      void api.synapse(id).then((s) => {
        this.known.set(id, s);
        this.session.changed();
      }, () => {});
    }
    return this.known.get(id);
  }

  // ------------------------------------------------------------ files

  /** Adds SWC files as new skeletons, an edit each, and shows the last. */
  async addFiles(files: Iterable<File>, unitNm: number): Promise<void> {
    for (const file of files) {
      const text = await file.text();
      const said = /^#.*\bin (nano|micro)met(re|er)s?\b/im.exec(text)?.[1].toLowerCase();
      await this.session.edit(
        (api) => api.addSwc(text, file.name.replace(/\.[^.]*$/, ""), said === "nano" ? 1 : said === "micro" ? 1000 : unitNm),
        async (r) => {
          await this.open(r.skeleton!, r.node);
          this.go("here");
        },
      );
    }
  }

  async save(): Promise<void> {
    const { skeleton, session, name } = this;
    if (skeleton === undefined || session.api === undefined) return;
    try {
      const text = await session.api.swc(skeleton.id);
      downloadBlob(new Blob([text], { type: "text/plain" }), `${safeFileName(name || `skeleton ${skeleton.id}`)}.swc`);
    } catch (e) {
      session.ctx.ui.toast((e as Error).message, "error");
    }
  }

  async rename(name: string): Promise<void> {
    const { api } = this.session;
    if (api === undefined || this.skeleton === undefined) return;
    try {
      await api.note(this.skeleton.id, "name", name.trim());
      this.name = name.trim();
    } catch (e) {
      this.session.ctx.ui.toast((e as Error).message, "error");
    }
    this.session.changed();
  }

  /** Marks everything from the selected node to the root as looked at. */
  async reviewed(): Promise<void> {
    const { skeleton, active, session } = this;
    if (skeleton === undefined || active === undefined || session.api === undefined) return;
    const path = skeleton.pathToRoot(active);
    try {
      await session.api.review(path);
      for (const n of path) skeleton.reviewed.add(n);
    } catch (e) {
      session.ctx.ui.toast((e as Error).message, "error");
    }
    session.changed();
  }

  /** Others edited, or an edit was undone: what is held may be out of date. */
  outdated(edits: Edit[], all: boolean): void {
    this.known.clear();
    if (this.skeleton !== undefined && (all || edits.some((e) => e.objects.includes(this.skeleton!.id)))) void this.reload();
  }

  async reverted(r: EditResult): Promise<void> {
    this.known.clear();
    // What was undone is what to look at now.
    if (r.skeleton_removed) this.clear();
    else if (r.skeleton !== undefined) await this.open(r.skeleton, r.node);
    else await this.reload();
  }

  // ---------------------------------------------------------- drawing

  /** The nodes drawn and clicked, kept until the skeleton changes or the selection leaves for another part. */
  private drawn(): ReturnType<Skeleton["shown"]> {
    const { skeleton } = this;
    if (skeleton === undefined) return [];
    const large = skeleton.nodes.size > DRAWN;
    const centre = large ? this.active : undefined;
    const n = this.near;
    if (n === undefined || n.skeleton !== skeleton || n.op !== skeleton.lastOp || n.size !== skeleton.nodes.size || n.centre !== centre) {
      this.near = { skeleton, op: skeleton.lastOp, size: skeleton.nodes.size, centre, nodes: skeleton.shown(DRAWN, this.node?.xyz) };
    }
    return this.near!.nodes;
  }

  drawing(): Drawing | undefined {
    const space = this.session.space();
    const { skeleton } = this;
    if (space === undefined || skeleton === undefined) return undefined;
    const base = this.session.position();
    const nodes = this.drawn();
    const row = new Map(nodes.map((n, i) => [n.id, i]));
    const places = nodes.map((n) => space.toGlobal(n.id === this.active && this.dragged ? this.dragged : n.xyz, base));
    const links: Drawing["links"] = [];
    const open = new Set(skeleton.openEnds());
    const marks: Drawing["marks"] = nodes.map((n, i) => {
      const p = row.get(n.parent);
      if (p !== undefined) links.push([i, p]);
      const shown = n.tags.filter((t) => !CLOSED.has(t.toLowerCase()));
      const look: Look = n.id === this.active ? "active" : n.tags.length > 0 ? "tagged" : open.has(n.id) ? "open" : "node";
      return { at: i, look, ...(shown.length > 0 ? { label: shown.join(", ") } : {}) };
    });
    // The selected node last, over the others.
    const active = this.active === undefined ? undefined : row.get(this.active);
    if (active !== undefined) marks.push(marks[active]);
    const add = (nm: Vec3) => places.push(space.toGlobal(nm, base)) - 1;
    const thin: [number, number][] = [];
    for (const s of skeleton.synapses) {
      const of = row.get(s.node);
      if (of === undefined) continue;
      const at = add(s.xyz);
      thin.push([of, at]);
      marks.push({ at, look: s.relation === "post" ? "in" : "out", ...(s.synapse === this.synapse ? { label: "linking" } : {}) });
    }
    const { trail } = this;
    if (trail === undefined) return { places, links, marks, thin };
    // The places it was asked to go through, and the way found.
    for (const p of trail.places) marks.push({ at: add(p), look: "tagged" });
    return { places, links, marks, thin, trail: trail.found?.line.map(add) };
  }

  /** The selected node as a point that can be dragged. */
  placeHandle(): void {
    const { session, node } = this;
    const at = node && session.space()?.toGlobal(node.xyz, session.position());
    if (at === undefined || this.modeNow === "off" || !session.mayEdit) {
      this.handle?.dispose();
      this.handle = undefined;
      return;
    }
    if (this.handle !== undefined) return this.handle.update({ at });
    this.handle = session.ctx.views.add({
      id: "node",
      kind: "point",
      views: "2d",
      at,
      onChange: ({ at: to }, done) => {
        const nm = session.toNm(to);
        if (nm === undefined) return;
        this.dragged = nm;
        session.changed();
        if (done) void this.onNode("move node", (id) => ({ do: "move", id, xyz: nm }));
      },
    });
  }

  dispose(): void {
    this.mode = "off";
    this.stop?.abort();
    void this.made?.then((t) => t.dispose(), () => undefined);
    this.handle?.dispose();
    this.handle = undefined;
    this.skeleton = undefined;
  }
}
