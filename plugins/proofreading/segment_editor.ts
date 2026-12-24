/**
 * Merging and splitting segments by clicking on them: two places to merge,
 * a red and a blue group to split between, two places to find the way
 * between.  The layer then shows the segments the edit made in place of
 * those it changed.
 */
import type { Json } from "@ngplatform/sdk";
import type { Edit, EditResult, ObjectSummary, Picked, SplitPreview } from "./client.js";
import type { Drawing } from "./overlay.js";
import type { Session } from "./session.js";
import { distance } from "./skeleton.js";
import { labelOf } from "@ngplatform/sdk/selected_value";

export type Mode = "off" | "look" | "merge" | "split" | "path";
export type Side = "red" | "blue";

/** Segments shown at most that a click beside all of them is tried against. */
const TRIED = 30;

/** The segments a layer shows, those that are hidden but listed too. */
const chosen = (spec: Json | undefined): string[] => (Array.isArray(spec?.segments) ? spec.segments.map((s) => String(s).replace(/^!/, "")) : []);

export class SegmentEditor {
  /** Places picked to merge, or to find the way between: up to two. */
  ends: Picked[] = [];
  red: Picked[] = [];
  blue: Picked[] = [];
  side: Side = "red";
  preview: SplitPreview | undefined;
  /** The way found, x, y, z of each supervoxel along it, and its length in nm. */
  path: { points: number[]; length: number } | undefined;
  /** The segment last clicked. */
  about: ObjectSummary | undefined;
  private modeNow: Mode = "off";
  private picker: (() => void) | undefined;
  private asked = 0;

  constructor(private readonly session: Session) {}

  get mode(): Mode {
    return this.modeNow;
  }

  set mode(mode: Mode) {
    if (mode === this.modeNow) return;
    this.modeNow = mode;
    this.clear();
    this.picker?.();
    this.picker = mode === "off" ? undefined : this.session.ctx.views.pick((at, view) => void this.click(at, view));
    this.session.changed();
  }

  clear(): void {
    ++this.asked;
    this.ends = [];
    this.red = [];
    this.blue = [];
    this.side = "red";
    this.preview = undefined;
    this.path = undefined;
    this.session.changed();
  }

  /** The supervoxel under a click. */
  private async at(at: number[], view: "2d" | "3d"): Promise<Picked | undefined> {
    const { session } = this;
    const nm = session.toNm(at);
    if (nm === undefined || session.api === undefined) return undefined;
    // On a surface the click is seldom inside the supervoxel it means: the nearest of the segment under the mouse.
    let among: string[] | undefined;
    const { values } = session.ctx.viewer.cursor();
    const layers = session.layers();
    if (view === "3d" && layers.length > 0) {
      const over = layers.find((l) => labelOf(values[l.name]) !== undefined) ?? layers[0];
      const hovered = labelOf(values[over.name]);
      const shown = session.ctx.viewer.visibleSegments(over.name);
      among = hovered !== undefined ? [String(hovered)] : shown !== undefined && !shown.all && shown.size <= TRIED ? [...shown.ids()].map(String) : undefined;
      if (among?.length === 0) among = undefined;
    }
    try {
      return { ...(await session.api.at(nm, among)), clicked: nm };
    } catch (e) {
      session.ctx.ui.toast((e as Error).message, "error");
      return undefined;
    }
  }

  async click(at: number[], view: "2d" | "3d"): Promise<void> {
    const asked = this.asked;
    const mode = this.modeNow;
    const got = await this.at(at, view);
    if (got === undefined || asked !== this.asked) return;
    this.show([], [got.object]);
    void this.describe(got.object);
    if (mode === "merge" || mode === "path") {
      this.ends = [...(this.ends.length === 2 ? [] : this.ends), got];
      this.path = undefined;
      if (mode === "path" && this.ends.length === 2) void this.findPath();
    } else if (mode === "split") {
      const all = [...this.red, ...this.blue];
      if (all.length > 0 && all[0].object !== got.object) return this.session.ctx.ui.toast("Both groups must be on one segment: this place is on another.", "error");
      // One that lies in two cells can be marked on both sides, and is divided between them.
      const other = this.side === "red" ? this.blue : this.red;
      if (all.some((p) => p.node === got.node) && !(this.session.info?.layered && (other.some((p) => p.node === got.node) || this.divides)))
        return this.session.ctx.ui.toast("That supervoxel is in a group already.");
      this[this.side] = [...this[this.side], got];
      this.preview = undefined;
    }
    this.session.changed();
  }

  async describe(object: string): Promise<void> {
    const { api } = this.session;
    try {
      const about = await api?.object(object);
      if (api !== this.session.api) return;
      this.about = about;
      this.session.changed();
    } catch {
      // What was clicked may just have been edited.
    }
  }

  async rename(name: string): Promise<void> {
    const { about, session } = this;
    if (about === undefined || session.api === undefined) return;
    try {
      await session.api.note(about.id, "name", name.trim());
      await this.describe(about.id);
    } catch (e) {
      session.ctx.ui.toast((e as Error).message, "error");
    }
  }

  // ---------------------------------------------------------- editing

  get mayMerge(): boolean {
    return this.ends.length === 2 && this.ends[0].object !== this.ends[1].object;
  }

  get maySplit(): boolean {
    return this.red.length > 0 && this.blue.length > 0;
  }

  /** Whether a supervoxel has places of both sides. */
  get divides(): boolean {
    return this.red.some((p) => this.blue.some((q) => q.node === p.node));
  }

  merge(): Promise<void> {
    if (!this.mayMerge) return Promise.resolve();
    const ends = this.ends;
    return this.session.edit(
      (api) => api.merge(ends),
      (r) => this.edited(r),
    );
  }

  split(): Promise<void> {
    if (!this.maySplit) return Promise.resolve();
    const { red, blue, divides } = this;
    return this.session.edit(
      (api) => api.split(red, blue, divides),
      (r) => this.edited(r),
    );
  }

  /** Shows what the split would leave on each side, without making it. */
  async look(): Promise<void> {
    const { session, red, blue } = this;
    if (!this.maySplit || this.divides || session.api === undefined) return;
    const asked = ++this.asked;
    try {
      const preview = await session.api.preview(red, blue);
      if (asked === this.asked) this.preview = preview;
    } catch (e) {
      session.ctx.ui.toast((e as Error).message, "error");
    }
    session.changed();
  }

  private async findPath(): Promise<void> {
    const { session, ends } = this;
    const asked = this.asked;
    if (ends[0].object !== ends[1].object) return session.ctx.ui.toast("The two places are on different segments.", "error");
    try {
      const got = await session.api!.path(ends[0].object, ends);
      if (asked !== this.asked || ends !== this.ends) return;
      let length = 0;
      for (let i = 3; i < got.points.length; i += 3) length += distance(got.points.slice(i - 3, i), got.points.slice(i, i + 3));
      this.path = { points: got.points, length };
    } catch (e) {
      session.ctx.ui.toast((e as Error).message, "error");
    }
    session.changed();
  }

  private edited(r: EditResult): void {
    this.show(r.old_roots ?? [], r.new_roots ?? []);
    this.clear();
    if (r.new_roots?.[0] !== undefined) void this.describe(r.new_roots[0]);
  }

  reverted(r: EditResult): void {
    this.edited(r);
  }

  /** Others edited: the segments shown that they changed are shown as they are now. */
  outdated(edits: Edit[], all: boolean): void {
    if (all) return void this.latest();
    // Oldest first, so a segment changed twice is followed to the end.
    for (const e of [...edits].reverse()) if (this.shown().some((s) => e.old_roots?.includes(s))) this.show(e.old_roots ?? [], e.new_roots ?? []);
    if (edits.some((e) => e.old_roots?.some((old) => [...this.ends, ...this.red, ...this.blue].some((p) => p.object === old)))) this.clear();
  }

  /** The segments shown in any of the project's layers. */
  private shown(): string[] {
    const { viewer } = this.session.ctx;
    return [...new Set(this.session.layers().flatMap((l) => chosen(viewer.layerSpec(l.name))))];
  }

  /** Replaces every segment shown that is no longer current. */
  async latest(): Promise<void> {
    const { api } = this.session;
    for (const id of this.shown()) {
      try {
        const o = await api?.object(id);
        if (api !== this.session.api) return;
        if (o?.current === false) this.show([id], o.latest ?? []);
      } catch {
        // Not one of this project's.
      }
    }
  }

  /** In the layers, `add` in place of `remove`: where none of those is shown, nothing changes. */
  private show(remove: string[], add: string[]): void {
    const { viewer } = this.session.ctx;
    const names = this.session
      .layers()
      .map((l) => l.name)
      .filter((name) => {
        const now = chosen(viewer.layerSpec(name));
        return remove.some((r) => now.includes(r)) || (remove.length === 0 && !add.every((a) => now.includes(a)));
      });
    if (names.length === 0) return;
    this.session.ctx.viewer.patchState(
      (ng) => {
        for (const spec of (ng.layers as Json[]).filter((l) => names.includes(l.name as string))) {
          const kept = ((spec.segments as unknown[] | undefined) ?? []).map(String).filter((s) => ![...remove, ...add].includes(s.replace(/^!/, "")));
          spec.segments = [...kept, ...add];
        }
      },
      { quiet: true },
    );
  }

  /** Shows a segment, and what is known of it. */
  reveal(object: string): void {
    this.show([], [object]);
    void this.describe(object);
  }

  // ---------------------------------------------------------- drawing

  drawing(): Drawing | undefined {
    const space = this.session.space();
    if (space === undefined) return undefined;
    const base = this.session.position();
    const d: Drawing = { places: [], links: [], marks: [] };
    const put = (nm: ArrayLike<number>) => d.places.push(space.toGlobal(nm, base)) - 1;
    for (const part of this.preview?.parts ?? []) {
      if (part.side === null) continue;
      const look = part.side === "sources" ? "redPart" : "bluePart";
      for (let i = 0; i < part.points.length; i += 3) d.marks.push({ at: put(part.points.slice(i, i + 3)), look });
    }
    for (let i = 0; i < (this.path?.points.length ?? 0); i += 3) {
      const at = put(this.path!.points.slice(i, i + 3));
      if (i > 0) d.links.push([at - 1, at]);
    }
    this.ends.forEach((p, i) => d.marks.push({ at: put(p.xyz), look: "active", label: String(i + 1) }));
    if (this.modeNow === "merge" && this.ends.length === 2) d.links.push([d.places.length - 2, d.places.length - 1]);
    for (const [look, side] of [["red", this.red], ["blue", this.blue]] as const) for (const p of side) d.marks.push({ at: put((this.divides && p.clicked) || p.xyz), look });
    return d.places.length > 0 ? d : undefined;
  }

  dispose(): void {
    this.mode = "off";
  }
}
