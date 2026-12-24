/**
 * Editing one skeleton in the views, a node at a time, as in CATMAID: a
 * click selects, adds, inserts or joins, by the mode; the selected node
 * can be dragged, and the panel and the keys do the rest.
 */
import type { ViewShapeHandle } from "@ngplatform/sdk";
import type { Edit, EditResult, Step, Vec3 } from "./client.js";
import { type Drawing, type Look, under } from "./overlay.js";
import type { Session } from "./session.js";
import { CLOSED, ENDS, Skeleton } from "./skeleton.js";
import { labelOf } from "@ngplatform/sdk/selected_value";

export type Mode = "off" | "select" | "add" | "insert" | "join";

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

  constructor(private readonly session: Session) {}

  get mode(): Mode {
    return this.modeNow;
  }

  set mode(mode: Mode) {
    if (mode === this.modeNow) return;
    this.modeNow = mode;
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
    this.skeleton = undefined;
    this.name = "";
    this.select(undefined);
  }

  select(node: number | undefined, go = false): void {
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
    if (mode === "add" || mode === "insert") {
      const on = this.hit(at, view, 7);
      if (on !== undefined) return this.select(on);
      // In the 3-D view a click has the place of what is drawn there: never where a new node was meant.
      if (view === "3d") return session.ctx.ui.toast("Add nodes in a section: a place in the 3-D view has no depth of its own.");
      const nm = session.toNm(at);
      if (nm === undefined) return session.ctx.ui.toast("This scene has no x, y and z with a unit of length.", "error");
      return mode === "add" ? this.add(nm) : this.insert(nm);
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
    if (this.skeleton !== undefined && (all || edits.some((e) => e.objects.includes(this.skeleton!.id)))) void this.reload();
  }

  async reverted(r: EditResult): Promise<void> {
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
    return { places, links, marks };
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
    this.handle?.dispose();
    this.handle = undefined;
    this.skeleton = undefined;
  }
}
