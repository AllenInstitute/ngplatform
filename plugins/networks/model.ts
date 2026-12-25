/** The network open, how it is shown, what is found and chosen: between the files, the picture and the panel. */
import { storeUrlOfSource } from "neuroglancer-zarr-vectors/source-url";
import type { PlatformContext } from "@ngplatform/sdk";
import { el } from "@ngplatform/sdk/dom";
import { cellText, type ObjectTable } from "@ngplatform/sdk/table";
import { short } from "../object-table/plots.js";
import { guess, readTables, type Tables, together } from "./files.js";
import { type Asked, asked, linkLengths, linkLook, type Look, LOOK, pointLook, readLook, savedLook, states } from "./look.js";
import { groupsOf, guessId, guessLinks, Neighbours, network, type NetworkData, pointsOnly, startPlaces } from "./network.js";
import { levelFor, storeNetwork, type StoreLevels, StoreReader } from "./store_client.js";
import { crowd, spaceFor } from "./simulation.js";
import { type Host, NetworkView, picture } from "./view.js";

/** Pictures kept on the card at once. */
const PICTURES = 256;

const EMPTY: Uint32Array = new Uint32Array(0);

export class Networks implements Host {
  look: Look;
  tables: Tables = {};
  data: NetworkData | undefined;
  message: { text: string; error: boolean } | undefined;
  busy = false;
  /** What is being read, while busy. */
  reading: string | undefined;
  /** The levels of the layer it came from. */
  levels: StoreLevels | undefined;
  private readonly stores = new StoreReader();
  /** A layer the link asks for, tried once. */
  private tried: string | undefined;
  /** Points chosen by hand. */
  chosen: Uint32Array | undefined;
  readonly view: NetworkView;
  private close: (() => void) | undefined;
  private readonly listeners = new Set<() => void>();
  private neighbours: Neighbours | undefined;
  private pictures: { key: string; of: Map<string, number>; canvases: HTMLCanvasElement[] } | undefined;
  private groups: { key: string | undefined; names: string[] } | undefined;
  private drawn = "";
  private pointsShown: { key: string; look: ReturnType<typeof pointLook> } | undefined;
  private linksShown: { key: string; look: ReturnType<typeof linkLook> } | undefined;
  private chosenCount = 0;

  constructor(readonly ctx: PlatformContext) {
    this.look = readLook(ctx.state.get());
    this.view = new NetworkView(this);
  }

  onChanged(f: () => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }
  changed(): void {
    for (const f of [...this.listeners]) f();
  }

  // -------------------------------------------------------------- opening

  async open(files: File[]): Promise<void> {
    if (files.length === 0) return;
    this.busy = true;
    this.message = undefined;
    this.changed();
    try {
      const found: Tables[] = [];
      for (const f of files) {
        try {
          found.push(await readTables(f));
        } catch (e) {
          throw new Error(`${f.name} was not opened: ${(e as Error).message}`);
        }
      }
      let tables = together(found);
      // Points for links that are open, and the other way round.
      const alone = this.data === undefined || (this.tables.links === undefined) === (this.tables.points === undefined) ? undefined : this.tables.links === undefined ? "points" : "links";
      if (alone === "links" && tables.unsure === true) tables = { points: tables.links };
      const both = alone !== undefined && files.length === 1 && tables[alone] === undefined;
      const names = files.map((f) => f.name);
      // The files a link asks for: shown as the link says.
      const asIs = this.data === undefined && this.look.files !== undefined && names.every((n) => this.look.files!.includes(n));
      this.use(both ? { ...this.tables, ...tables } : tables, both ? [...(this.look.files ?? []), ...names] : names, asIs);
    } catch (e) {
      this.message = { text: (e as Error).message, error: true };
    }
    this.busy = false;
    this.changed();
  }

  /** The scene's Zarr Vectors layers. */
  layers(): string[] {
    return this.ctx.viewer.layers().filter((l) => l.sources.some((s) => storeUrlOfSource(s) !== undefined)).map((l) => l.name);
  }

  /** A layer's points and links, where they are in it; `asIs`: shown as the link says. */
  async openLayer(name: string, level?: number, asIs = false): Promise<void> {
    const source = this.ctx.viewer.layers().find((l) => l.name === name)?.sources.map((s) => storeUrlOfSource(s)).find((s) => s !== undefined);
    if (source === undefined || this.busy) return;
    this.busy = true;
    this.message = undefined;
    this.changed();
    try {
      const levels = await this.stores.levels(source);
      if (!levels.objects) throw new Error("its points belong to no objects, which is how links are found");
      const at = Math.min(levels.levels.length - 1, level ?? levelFor(levels));
      const got = await this.stores.read(source, at, (done, total) => {
        this.reading = `Reading ${done.toLocaleString()} of ${total.toLocaleString()} parts…`;
        this.changed();
      });
      const data = storeNetwork(name, got);
      this.tables = {};
      this.levels = levels;
      const same = this.look.layer?.name === name;
      if (!asIs) this.look = same ? { ...this.look, layer: { name, level: at }, points: undefined, links: undefined } : { ...this.fresh(true), layer: { name, level: at }, places: { x: "x", y: "y", z: "z" }, dimensions: 3 };
      this.build(data);
    } catch (e) {
      this.message = { text: `${name} was not opened as a network: ${(e as Error).message}`, error: true };
    }
    this.busy = false;
    this.reading = undefined;
    this.changed();
  }
  /** Opens the layer a link shows as a network, once it is there. */
  again(): void {
    const { layer } = this.look;
    if (this.data !== undefined || this.busy || layer === undefined || this.tried === JSON.stringify(layer) || !this.layers().includes(layer.name)) {
      this.changed();
      return;
    }
    this.tried = JSON.stringify(layer);
    void this.openLayer(layer.name, layer.level, true);
  }

  /** The look for another network: what is of its columns is let go, the rest kept. */
  private fresh(linked: boolean): Look {
    return { ...this.look, files: undefined, layer: undefined, columns: undefined, places: undefined, colour: { ...LOOK.colour, map: this.look.colour.map }, size: { ...this.look.size, by: linked ? LOOK.size.by : undefined }, shape: LOOK.shape, image: undefined, label: undefined, group: undefined, linkLength: undefined, linkColour: LOOK.linkColour, linkWidth: LOOK.linkWidth, points: undefined, links: undefined, charts: [], linkCharts: [] };
  }

  /** Shows these tables as a network; `asIs`: as the link says, else as a new one. */
  use(tables: Tables, files: string[], asIs = false): void {
    const first = guess(tables);
    this.tables = tables;
    const place = first.points.place;
    // Points with places and no links: an embedding, which stays as it is.
    const places = tables.links === undefined && place !== undefined ? { x: place.x, y: place.y, ...(place.z && { z: place.z }) } : undefined;
    if (!asIs) this.look = { ...this.fresh(tables.links !== undefined), files, places, dimensions: places?.z !== undefined ? 3 : places !== undefined ? 2 : this.look.dimensions };
    this.levels = undefined;
    this.build(first);
  }

  /** The network from the tables and what their columns are said to be. */
  build(ready?: NetworkData): void {
    const { links, points } = this.tables;
    const c = this.look.columns;
    this.message = undefined;
    try {
      const ends = links && guessLinks(links);
      if (ready !== undefined && c === undefined) this.data = ready;
      else if (links === undefined) this.data = pointsOnly(points!, c?.id ?? guessId(points!));
      else this.data = network(points?.name ?? links.name, links, { source: c?.source ?? ends!.source, target: c?.target ?? ends!.target, ...(points && { id: c?.id ?? guessId(points) }) }, points);
    } catch (e) {
      this.message = { text: `This is not a network yet: ${(e as Error).message}.`, error: true };
      return this.changed();
    }
    this.chosen = undefined;
    this.neighbours = undefined;
    this.show();
    this.lay();
    this.save();
  }

  forget(): void {
    this.data = undefined;
    this.tables = {};
    this.chosen = undefined;
    this.view.clear();
    this.close?.();
    this.close = undefined;
    this.look = readLook(undefined);
    this.save();
    this.changed();
  }

  /** The picture beside the views. */
  show(): void {
    if (this.close !== undefined) return;
    this.close = this.ctx.ui.view((host) => {
      host.append(this.view.element);
      this.view.redraw();
      return () => {
        this.view.element.remove();
        this.close = undefined;
        this.changed();
      };
    });
  }
  hideView(): void {
    this.close?.();
    this.close = undefined;
    this.changed();
  }
  get showing(): boolean {
    return this.close !== undefined;
  }

  // -------------------------------------------------------------- the layout

  /** Puts the network on the card; `keep`: from where its points are. */
  lay(keep = false): void {
    const { data, look } = this;
    if (data === undefined) return;
    const g = data.points.column(look.group);
    const groups = g && groupsOf(g);
    this.groups = groups && { key: look.group, names: groups.names };
    const space = spaceFor(data.points.rows, look.dimensions);
    let positions: Float32Array;
    try {
      positions = startPlaces(data, look.dimensions, space, look.places);
    } catch (e) {
      this.message = { text: (e as Error).message, error: true };
      positions = startPlaces(data, look.dimensions, space);
    }
    this.view.set({ points: data.points.rows, links: data.links, dimensions: look.dimensions, space, positions, lengths: linkLengths(data, look.linkLength), groups: groups?.groups }, keep);
    this.drawn = "";
    this.pointsShown = this.linksShown = undefined;
    this.pictures = undefined;
    this.refresh();
    if (look.places === undefined) this.view.start(keep ? 0.5 : 1);
  }
  restart(): void {
    this.lay();
  }

  // ------------------------------------------------------------ how it looks

  /** Changes the look; some changes lay the network out again.  `quiet`: a preview (a slider being dragged, the timeline), not yet in the link nor an undo step. */
  set(patch: Partial<Look>, quiet = false): void {
    const was = this.look;
    this.look = { ...was, ...patch };
    const now = this.look;
    if (this.data !== undefined) {
      if (JSON.stringify(was.columns) !== JSON.stringify(now.columns)) return this.build();
      // Let go from the table's places, points start from there.
      if (JSON.stringify(was.places) !== JSON.stringify(now.places)) this.lay(now.places === undefined);
      else if (was.dimensions !== now.dimensions || was.group !== now.group || was.linkLength !== now.linkLength) this.lay(true);
      else this.refresh();
      if (was.forces !== now.forces && !this.view.running && now.places === undefined) this.view.start(0.5);
    }
    if (!quiet) this.save();
    this.changed();
  }

  /** Puts the look in the link, as one undo step, when it is another. */
  save(): void {
    const now = savedLook(this.look);
    if (JSON.stringify(now) !== JSON.stringify(this.ctx.state.get() ?? {})) this.ctx.state.set(now);
  }
  /** Undo, or another link. */
  restore(): void {
    const next = readLook(this.ctx.state.get());
    if (JSON.stringify(savedLook(next)) === JSON.stringify(savedLook(this.look))) return;
    const same = JSON.stringify([next.files, next.layer]) === JSON.stringify([this.look.files, this.look.layer]);
    if (same) return this.set(next);
    this.data = undefined;
    this.tables = {};
    this.view.clear();
    this.look = next;
    this.tried = undefined;
    this.again();
  }

  found(but?: string): Uint32Array | undefined {
    return this.data && asked(this.data.points, this.look.points, but);
  }
  foundLinks(but?: string): Uint32Array | undefined {
    return this.data && asked(this.data.linkTable, this.look.links, but);
  }
  /** The points shown in full: found, and among those chosen. */
  shownPoints(): Uint32Array {
    const n = this.data?.points.rows ?? 0;
    const s = states(n, false, this.found(), this.chosen);
    const out = new Uint32Array(n);
    let k = 0;
    for (let i = 0; i < n; ++i) if (s[i] === 0) out[k++] = i;
    return out.subarray(0, k);
  }

  /** Gives the picture what has changed. */
  refresh(): void {
    const { data, look } = this;
    if (data === undefined) return;
    const chosen = this.chosen === undefined ? "" : String(this.chosenCount);
    const pointKey = JSON.stringify([look.colour, look.size, look.shape, look.image, look.points, look.hide, chosen]);
    if (this.pointsShown?.key !== pointKey) this.pointsShown = { key: pointKey, look: pointLook(data, look, states(data.points.rows, look.hide, this.found(), this.chosen), (name) => this.pictureOf(name)) };
    const linkKey = JSON.stringify([look.linkColour, look.linkWidth, look.links, look.hide]);
    if (this.linksShown?.key !== linkKey) this.linksShown = { key: linkKey, look: linkLook(data, look, states(data.links.length / 2, look.hide, this.foundLinks())) };
    const points = this.pointsShown.look;
    this.view.setForces({ ...look.forces, repulsion: look.forces.repulsion * crowd(data.points.rows, look.dimensions) }, look.steps, look.forces.collide > 0 ? points.sizes.map((s) => s / 2 + 0.5) : undefined);
    const key = JSON.stringify([pointKey, linkKey, look.labels]);
    if (key !== this.drawn) {
      this.drawn = key;
      this.labelled = this.largest(points.sizes, points.state, look.labels);
    }
    const ground = this.ground(getComputedStyle(this.view.element).backgroundColor);
    this.view.show(points, this.linksShown.look, { ...look.style, background: ground }, this.labelled, this.chosen !== undefined && this.chosen.length <= 200 ? this.chosen : EMPTY, look.groupLabels ? this.groups?.names : undefined);
  }
  private labelled = EMPTY;

  private ground(css: string): [number, number, number, number] {
    const m = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(css);
    if (m !== null) return [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255, 1];
    return [0, 0, 0, 1];
  }

  /** The largest points among those shown in full. */
  private largest(sizes: Float32Array, state: Uint8Array, most: number): Uint32Array {
    if (most <= 0) return EMPTY;
    const best: number[] = [];
    let least = -Infinity;
    for (let i = 0; i < sizes.length; ++i) {
      if (state[i] !== 0 || (best.length >= most && sizes[i] <= least)) continue;
      let k = best.length;
      while (k > 0 && sizes[best[k - 1]] < sizes[i]) --k;
      best.splice(k, 0, i);
      if (best.length > most) best.pop();
      least = sizes[best[best.length - 1]];
    }
    return Uint32Array.from(best);
  }

  /** A picture's place among those on the card, asking for it the first time; -1 until it is there. */
  private pictureOf(url: string): number {
    const key = this.look.image ?? "";
    if (this.pictures?.key !== key) this.pictures = { key, of: new Map(), canvases: [] };
    const { of, canvases } = this.pictures;
    const known = of.get(url);
    if (known !== undefined) return known;
    of.set(url, -1);
    if (!/^(https?:|data:image\/|blob:)/i.test(url) || of.size > PICTURES) return -1;
    const mine = this.pictures;
    void picture(url).then((c) => {
      if (c === undefined || this.pictures !== mine) return;
      of.set(url, canvases.push(c) - 1);
      this.view.setPictures(canvases);
      this.pointsShown = undefined;
      this.refresh();
    });
    return -1;
  }

  // -------------------------------------------------- what the picture asks

  label(point: number): string {
    const { data, look } = this;
    const c = data?.points.column(look.label ?? data.nameKey);
    return c === undefined ? "" : cellText(c, point, 4);
  }

  describe(what: { point: number } | { link: number }): (Node | string)[] {
    const { data } = this;
    if (data === undefined) return [];
    const rows = (table: ObjectTable, row: number, but?: string) =>
      table.columns.filter((c) => c.key !== but).slice(0, 12).flatMap((c) => {
        const v = c.kind === "number" ? short(c.values[row]) : cellText(c, row);
        return v === "" ? [] : [el("dt", {}, c.title), el("dd", {}, v.slice(0, 80))];
      });
    if ("point" in what) return [el("strong", {}, this.label(what.point)), el("dl", {}, ...rows(data.points, what.point, data.nameKey))];
    const [a, b] = [data.links[2 * what.link], data.links[2 * what.link + 1]];
    return [el("strong", {}, `${this.label(a)} → ${this.label(b)}`), el("dl", {}, ...rows(data.linkTable, what.link).slice(4))];
  }

  chose(points: Uint32Array | undefined, how: "set" | "add"): void {
    this.chosen = points === undefined ? undefined : how === "add" && this.chosen !== undefined ? Uint32Array.from(new Set([...this.chosen, ...points])) : points;
    ++this.chosenCount;
    this.refresh();
    this.changed();
  }

  clicked(what: { point: number } | { link: number } | undefined, add: boolean): void {
    const { data } = this;
    if (data === undefined) return;
    if (what === undefined) {
      if (!add && this.chosen !== undefined) this.chose(undefined, "set");
      return;
    }
    if ("link" in what) return this.chose(data.links.slice(2 * what.link, 2 * what.link + 2), add ? "add" : "set");
    this.chose(this.look.neighbours ? Uint32Array.of(what.point, ...this.near().of(what.point)) : Uint32Array.of(what.point), add ? "add" : "set");
  }
  near(): Neighbours {
    return (this.neighbours ??= new Neighbours(this.data!.points.rows, this.data!.links));
  }
  /** The chosen points and all theirs. */
  grow(): void {
    if (this.chosen === undefined) return;
    const all = new Set(this.chosen);
    for (const p of this.chosen) for (const q of this.near().of(p)) all.add(q);
    this.chose(Uint32Array.from(all), "set");
  }
  invert(): void {
    if (this.chosen === undefined || this.data === undefined) return;
    const s = states(this.data.points.rows, false, this.chosen);
    this.chose(Uint32Array.from({ length: s.length }, (_, i) => i).filter((i) => s[i] !== 0), "set");
  }

  ask(which: "points" | "links", patch: Asked, quiet = false): void {
    this.set({ [which]: { ...this.look[which], ...patch } }, quiet);
  }

  status(): void {
    this.changed();
  }
  failed(message: string): void {
    this.message = { text: message, error: true };
    this.changed();
  }

  dispose(): void {
    this.close?.();
    this.view.dispose();
    this.stores.dispose();
    this.listeners.clear();
  }
}
