/**
 * What the object table shows: which table, the rows found, their order,
 * and what of it the views show (only these objects, their colours).  Kept
 * in the plugin's state, which the link carries; a table from a file is not
 * in the link, and is asked for again.  No drawing here: see ./panel.ts.
 */
import type { Disposer, PlatformContext } from "@ngplatform/sdk";
import { makeRecord, saveRecord } from "@ngplatform/sdk/record";
import { labelOf } from "@ngplatform/sdk/selected_value";
import { find, joined, matchIds, type ObjectTable, parseQuery, sortRows, tableCsv, type TableColumn, type Wanted } from "@ngplatform/sdk/table";
import { FollowSelection } from "@ngplatform/sdk/follow";
import { type Classes, classed, exampleKey, learn, LEARNT, type Learnt } from "./classes.js";
import { colouring } from "./colours.js";
import { type Dimensions, globalPosition, layerTable } from "./sources.js";

/** The state kept in the link. */
export interface Look {
  /** The layer the objects are of. */
  layer?: string;
  /** The file the rows come from, by its name; else the layer's own table. */
  file?: string;
  query?: string;
  sort?: { key: string; descending: boolean };
  /** Ranges and names picked in the plots, by column. */
  ranges?: Record<string, [number, number]>;
  picks?: Record<string, string[]>;
  /** Only the objects found show in the views. */
  only?: boolean;
  colour?: { key: string; map: string; span?: [number, number] };
  /** What a file's positions count. */
  unit?: string;
  /** The rows were measured here, in this way: whoever opens the link can measure them again. */
  measured?: { image?: string; level: number; imageLevel?: number; thickness: number };
  /** Classes given by example. */
  classes?: Classes;
  plot?: { kind: "values" | "scatter" | "boxes"; x?: string; y?: string };
}

/** No store has an object of this id: a set of it alone shows nothing (an empty set would show everything). */
const NOBODY = BigUint64Array.of(0xffffffffffffffffn);

/** The ids of these rows. */
function idsOf(ids: BigUint64Array, rows: Uint32Array): BigUint64Array {
  const out = new BigUint64Array(rows.length);
  for (let i = 0; i < rows.length; ++i) out[i] = ids[rows[i]];
  return out;
}

export class Objects {
  private readonly files = new Map<string, ObjectTable>();
  /** How the measured ones among them were. */
  private readonly ways = new Map<string, NonNullable<Look["measured"]>>();
  private readonly listeners = new Set<() => void>();
  private readonly tables = new Map<string, { from: object; table: ObjectTable }>();
  private view: { key: string; of: ObjectTable; found: Uint32Array; rows: Uint32Array } | undefined;
  private together: { a: ObjectTable; b: ObjectTable; table: ObjectTable } | undefined;
  /** What the views were last given, so that it is given once. */
  private shown: { layer: string; rows: Uint32Array } | undefined;
  private coloured: { layer: string; table: ObjectTable; key: string } | undefined;
  /** What was learnt from the examples: of which table, from which. */
  learnt: (Learnt & { of: ObjectTable; key: string }) | undefined;
  private learning: string | undefined;
  /** An example was given and nothing is learnt yet: the first answer is shown in the views. */
  private toShow = false;
  private withClasses: { of: ObjectTable; classes: Classes; learnt: Learnt | undefined; table: ObjectTable } | undefined;
  /** The row last gone to. */
  current: number | undefined;

  private readonly selection: FollowSelection;

  constructor(private readonly ctx: PlatformContext) {
    this.selection = new FollowSelection(ctx, (name) => this.layers().includes(name), () => this.changed());
  }

  /** The layer shown when no file is: the one selected since, while nothing set on the table would be lost by it; else the one kept, else the first. */
  private own(look: Look): string | undefined {
    if (look.file !== undefined) return look.layer;
    const selected = this.selection.layer();
    const kept = look.layer ?? this.layers()[0];
    const { layer: _layer, ...set } = look;
    return selected !== undefined && Object.keys(set).length === 0 ? selected : kept;
  }

  get look(): Look {
    return this.ctx.state.get<Look>() ?? {};
  }
  set(change: Partial<Look>): void {
    // A change made on the layer followed is kept with that layer.
    const { look } = this;
    const followed = look.file === undefined && this.selection.layer() !== undefined ? { layer: this.own(look) } : {};
    const next = { ...look, ...followed, ...change } as Record<string, unknown>;
    for (const [k, v] of Object.entries(next)) if (v === undefined || v === "" || v === false || (typeof v === "object" && v !== null && Object.keys(v).length === 0)) delete next[k];
    this.ctx.state.set(next);
    this.changed();
  }
  onChange(f: () => void): Disposer {
    this.listeners.add(f);
    return () => void this.listeners.delete(f);
  }
  changed(): void {
    this.teach();
    this.link();
    for (const f of [...this.listeners]) f();
  }

  // -------------------------------------------------------------- tables

  /** Layers with a table of their own. */
  layers(): string[] {
    return this.ctx.viewer
      .layers()
      .filter((l) => l.type === "segmentation" && this.ownTable(l.name) !== undefined)
      .map((l) => l.name);
  }
  segmentations(): string[] {
    return this.ctx.viewer.layers().filter((l) => l.type === "segmentation").map((l) => l.name);
  }
  fileNames(): string[] {
    return [...this.files.keys()];
  }

  /** A layer's own table, made once from its properties as they are. */
  ownTable(layer: string): ObjectTable | undefined {
    const p = this.ctx.viewer.segmentProperties(layer);
    if (p === undefined || p.ids.length === 0) return undefined;
    const known = this.tables.get(layer);
    if (known?.from === p.ids) return known.table;
    const table = layerTable(layer, p);
    this.tables.set(layer, { from: p.ids, table });
    return table;
  }

  /** The table shown, with the classes given and learnt here. */
  table(): ObjectTable | undefined {
    const of = this.plain();
    const { classes } = this.look;
    if (of === undefined || classes === undefined) return of;
    const learnt = this.learnt?.of === of && this.learnt.held.classes.length === classes.names.length ? this.learnt : undefined;
    const last = this.withClasses;
    if (last?.of !== of || last.learnt !== learnt || JSON.stringify(last.classes) !== JSON.stringify(classes)) this.withClasses = { of, classes, learnt, table: classed(of, classes, learnt) };
    return this.withClasses!.table;
  }
  /** The table as it came: a file's with its layer's columns beside its own, or the layer's. */
  plain(): ObjectTable | undefined {
    const { look } = this;
    const layer = this.own(look);
    const own = layer === undefined ? undefined : this.ownTable(layer);
    if (look.file === undefined) return own;
    const file = this.files.get(look.file);
    if (file === undefined || own === undefined || file.ids === undefined) return file;
    if (this.together?.a !== file || this.together.b !== own) this.together = { a: file, b: own, table: joined(file, own) };
    return this.together.table;
  }
  /** The layer whose objects the rows are. */
  layer(): string | undefined {
    const { look } = this;
    const layer = this.own(look);
    return layer !== undefined && this.segmentations().includes(layer) ? layer : undefined;
  }

  /** Adds a table read from a file, or measured, and shows it: beside its layer, else the one most of whose objects it has. */
  add(table: ObjectTable, of?: { layer: string; measured: Look["measured"] }): void {
    this.files.set(table.name, table);
    if (of?.measured === undefined) this.ways.delete(table.name);
    else this.ways.set(table.name, of.measured);
    let best: { layer: string; hits: number } | undefined;
    if (table.ids !== undefined && of === undefined) {
      for (const layer of this.layers()) {
        const hits = matchIds(table.ids, this.ownTable(layer)!.ids!).reduce((n, r) => n + (r >= 0 ? 1 : 0), 0);
        if (hits > (best?.hits ?? 0)) best = { layer, hits };
      }
    }
    const chosen = this.ctx.workspace.selectedLayer();
    const seg = this.segmentations();
    const layer = of?.layer ?? best?.layer ?? (chosen !== undefined && seg.includes(chosen) ? chosen : seg[0]);
    this.current = undefined;
    const [was, now] = [this.layer(), table.ids === undefined ? undefined : layer];
    // Examples are of a layer's objects: another table of the same ones keeps them.
    const classes = now !== undefined && now === was ? this.look.classes : undefined;
    this.set({ file: table.name, layer: now, classes, query: undefined, sort: undefined, ranges: undefined, picks: undefined, only: undefined, colour: undefined, plot: undefined, unit: table.place?.unit, measured: of?.measured });
  }
  choose(source: { file?: string; layer?: string }): void {
    this.selection.chosen();
    this.current = undefined;
    const of = source.file === undefined ? undefined : this.ways.get(source.file);
    const classes = source.layer !== undefined && source.layer === this.layer() ? this.look.classes : undefined;
    this.set({ file: source.file, layer: source.layer, classes, query: undefined, sort: undefined, ranges: undefined, picks: undefined, only: undefined, colour: undefined, plot: undefined, unit: source.file === undefined ? undefined : this.files.get(source.file)?.place?.unit, measured: of });
  }

  // ------------------------------------------------------------- classes

  /** Gives a row a class, by its place among the names; the one it has already takes it back. */
  give(row: number, k: number): void {
    const { classes } = this.look;
    const of = this.plain();
    if (classes === undefined || of === undefined || k >= classes.names.length) return;
    if (this.learnt === undefined || this.learnt.examples === 0) this.toShow = true;
    const { [exampleKey(of, row)]: had, ...examples } = classes.examples;
    this.set({ classes: { ...classes, examples: had === k ? examples : { ...examples, [exampleKey(of, row)]: k } } });
  }
  /** Takes a class away, with its examples; the last one takes the classes with it. */
  dropClass(k: number): void {
    const { classes } = this.look;
    if (classes === undefined) return;
    this.learnt = undefined;
    const names = classes.names.filter((_n, i) => i !== k);
    const examples = Object.fromEntries(Object.entries(classes.examples).filter(([, c]) => c !== k).map(([id, c]) => [id, c > k ? c - 1 : c]));
    this.set(names.length === 0 ? this.unclassed() : { classes: { ...classes, names, examples } });
  }
  /** The state without the classes, and without what was asked of their columns. */
  unclassed(): Partial<Look> {
    const { ranges = {}, picks = {}, sort, colour, plot } = this.look;
    const ours = (key: string | undefined) => key?.startsWith("class:") === true;
    const rest = <T>(of: Record<string, T>) => Object.fromEntries(Object.entries(of).filter(([k]) => !ours(k)));
    return { classes: undefined, ranges: rest(ranges), picks: rest(picks), sort: ours(sort?.key) ? undefined : sort, colour: ours(colour?.key) ? undefined : colour, plot: ours(plot?.x) || ours(plot?.y) ? undefined : plot };
  }
  /** Learns from the examples when they, or the table, are others than last time. */
  private teach(): void {
    const { classes } = this.look;
    const of = classes === undefined ? undefined : this.plain();
    if (classes === undefined || of === undefined) return void (this.learning = this.learnt = undefined);
    // Their names do not matter to what is learnt.
    const key = JSON.stringify([classes.names.length, classes.examples, classes.without]);
    if (this.learning === key || (this.learnt?.of === of && this.learnt.key === key)) return;
    this.learning = key;
    void learn(of, classes, () => this.learning !== key).then((learnt) => {
      if (this.learning !== key) return;
      this.learning = undefined;
      const { colour } = this.look;
      this.learnt = { of, key, ...(learnt ?? { codes: new Uint8Array(0), sure: new Float64Array(0), examples: 0, held: { judged: 0, right: 0, classes: [] } }) };
      if (learnt === undefined) return this.changed();
      const show = this.toShow && colour === undefined;
      this.toShow = false;
      if (show) this.set({ colour: { key: LEARNT, map: "viridis" } });
      else this.changed();
    });
  }

  // ---------------------------------------------------------------- rows

  /** The rows found: in the table's order, and in the order asked for. */
  rows(): { found: Uint32Array; rows: Uint32Array } {
    const table = this.table();
    if (table === undefined) return { found: new Uint32Array(0), rows: new Uint32Array(0) };
    const { query, ranges, picks, sort } = this.look;
    const key = JSON.stringify([query, ranges, picks]);
    const order = JSON.stringify(sort);
    if (this.view?.of !== table || this.view.key !== key + order) {
      const same = this.view?.of === table && this.view.key.startsWith(key);
      const found = same ? this.view!.found : find(table, this.wanted());
      const by = table.column(sort?.key);
      this.view = { key: key + order, of: table, found, rows: by === undefined ? found : sortRows(found, by, sort!.descending) };
    }
    return this.view;
  }
  /** What is asked for, but not of the column a plot is of (so that the plot shows what the range leaves out). */
  wanted(but?: string): Wanted {
    const { query, ranges = {}, picks = {} } = this.look;
    const without = <T>(of: Record<string, T>) => Object.fromEntries(Object.entries(of).filter(([k]) => k !== but));
    return { terms: parseQuery(query ?? ""), ranges: without(ranges), picks: without(picks) };
  }

  // --------------------------------------------------------------- views

  /** What a file's positions count: as chosen, else as its titles say, else nothing. */
  unit(): string {
    return this.look.unit ?? this.table()?.place?.unit ?? "";
  }

  /** Lights a row's object up and brings it to the centre; says why when it cannot. */
  go(row: number): string | undefined {
    const table = this.table();
    if (table === undefined) return undefined;
    this.current = row;
    const layer = this.layer();
    const id = table.ids?.[row];
    const moved = layer !== undefined && id !== undefined && (this.ctx.viewer.showSegment?.(layer, id) ?? false);
    const dimensions = (this.ctx.viewer.statePart?.("dimensions") ?? {}) as Dimensions;
    const at = globalPosition(table, row, this.unit(), dimensions, layer === undefined ? undefined : this.ctx.viewer.layerTransform(layer));
    if (at !== undefined) this.ctx.viewer.setPosition(at);
    for (const f of [...this.listeners]) f();
    if (at !== undefined || moved) return undefined;
    if (table.place !== undefined) return "Say what the positions count (at the right) to go to an object.";
    return "Where this object is, is not known: the table has no x, y and z columns, and the layer has no mesh of it.";
  }

  /** The row of the object under the mouse, in the layer shown. */
  underMouse(): number | undefined {
    const layer = this.layer();
    const table = this.table();
    if (layer === undefined || table?.ids === undefined) return undefined;
    const id = labelOf(this.ctx.viewer.cursor().values[layer]);
    if (id === undefined) return undefined;
    this.places ??= new WeakMap();
    let rows = this.places.get(table);
    if (rows === undefined) {
      rows = new Map();
      for (let i = table.rows - 1; i >= 0; --i) rows.set(table.ids[i], i);
      this.places.set(table, rows);
    }
    return rows.get(id);
  }
  /** The row of the object at a place just clicked: what is under the mouse is known a moment after it moves, so that is waited for. */
  async clicked(at: readonly number[]): Promise<number | undefined> {
    const there = () => at.every((v, i) => !(Math.abs(v - this.ctx.viewer.cursor().position[i]) > 0.5));
    for (let i = 0; i < 25 && !there(); ++i) await new Promise((done) => setTimeout(done, 20));
    return this.underMouse();
  }
  private places: WeakMap<ObjectTable, Map<bigint, number>> | undefined;

  /** Gives the views what the table says: only these objects, in these colours. */
  link(): void {
    const { viewer } = this.ctx;
    const table = this.table();
    const layer = this.layer();
    const { only, colour } = this.look;
    const ids = table?.ids;
    const rows = only && ids !== undefined && layer !== undefined ? this.rows().found : undefined;
    if (this.shown !== undefined && (this.shown.layer !== layer || rows === undefined)) {
      viewer.setTemporaryVisibleSegments(this.shown.layer, undefined);
      this.shown = undefined;
    }
    if (rows !== undefined && this.shown?.rows !== rows) {
      viewer.setTemporaryVisibleSegments(layer!, rows.length === 0 ? NOBODY : idsOf(ids!, rows));
      this.shown = { layer: layer!, rows };
    }
    const key = JSON.stringify(colour);
    const can = colour !== undefined && table !== undefined && layer !== undefined;
    if (this.coloured !== undefined && (!can || this.coloured.layer !== layer || this.coloured.table !== table || this.coloured.key !== key)) {
      if (!can || this.coloured.layer !== layer) viewer.setTemporarySegmentColours?.(this.coloured.layer, undefined);
      this.coloured = undefined;
    }
    if (can && this.coloured === undefined) {
      viewer.setTemporarySegmentColours?.(layer, colouring(table, colour.key, colour.map, colour.span));
      this.coloured = { layer, table, key };
    }
  }

  /** Whether a column can colour the objects. */
  canColour(c: TableColumn): boolean {
    return c.kind !== "id" && this.layer() !== undefined && this.table()?.ids !== undefined;
  }

  // ---------------------------------------------------------------- file

  /** The rows found, in the order shown, as CSV; with the record of what was asked. */
  csv(): Blob | undefined {
    const table = this.table();
    return table === undefined ? undefined : new Blob(tableCsv(table, this.rows().rows), { type: "text/csv" });
  }
  record(name: string): void {
    const { layer: _l, file, plot: _p, colour: _c, only: _o, unit: _u, ...settings } = this.look;
    const layer = this.layer();
    const { measured } = this.look;
    const images = layer === undefined ? [] : [{ layer, ...(measured ? { level: measured.level } : {}) }, ...(measured?.image !== undefined ? [{ layer: measured.image, level: measured.imageLevel }] : [])];
    void saveRecord(this.ctx, makeRecord(this.ctx, { tool: "Object table", settings: { ...(file ? { file } : {}), ...settings, rows: this.rows().rows.length }, images }), name);
  }

  dispose(): void {
    this.selection.dispose();
    if (this.shown) this.ctx.viewer.setTemporaryVisibleSegments(this.shown.layer, undefined);
    if (this.coloured) this.ctx.viewer.setTemporarySegmentColours?.(this.coloured.layer, undefined);
    this.shown = this.coloured = undefined;
    this.learning = undefined;
  }
}
