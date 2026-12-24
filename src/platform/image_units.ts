/**
 * The unit of images whose file states none (src/core/image_units.ts): asked
 * for once an image, when a length is first needed, and remembered.  Every
 * layer of an image that was given one gets it as it loads, whatever scene
 * or link opens it, as part of what is shown and not as a change of the
 * user's (undo does not take it away).
 */
import { type GivenUnit, GivenUnits, type Giving, giveUnits, imageKey, metresNow, metresOf, noVoxelSize, type SourceSpace, statedVoxel } from "../core/image_units.js";
import { noteStep } from "../sdk/units.js";
import { decodePipeline, pipelineCode } from "../virtual/computed.js";
import type { Json } from "../core/workspace.js";

/** What the question says of an image. */
export interface UnitQuestion {
  layer: string;
  /** The file's own voxel size (x, y, z), without its unit; undefined when it gives none. */
  voxel?: number[];
  /** What was said before, to be changed. */
  given?: GivenUnit;
  /** An N5 image, which Neuroglancer reads in nanometres unless told. */
  n5: boolean;
  /** Other images that lie on it and state no unit either: they get the same. */
  others: string[];
}

export interface UnitsEngine {
  layers(): { name: string; type: string; visible: boolean }[];
  sourceSpaces(layer: string): SourceSpace[];
  onLayersChanged(callback: () => void): () => void;
}

export interface UnitsStore {
  patchState(edit: (ng: Json) => void, options?: { quiet?: boolean }): void;
}

interface Found {
  layer: string;
  image: boolean;
  visible: boolean;
  space: SourceSpace;
}

export class ImageUnits {
  private readonly given: GivenUnits;
  /** Asked for in this visit and not answered. */
  private readonly declined = new Set<string>();
  /** The image a computed one is made from, by the computed one's pipeline; undefined while it is read. */
  private readonly originals = new Map<string, string | undefined>();
  private readonly listeners = new Set<() => void>();
  private asking: Promise<boolean> | undefined;
  private last = "";
  /** The images without a unit, as of the layers' last change: asked for at every length shown. */
  private lacking: { layer: string; visible: boolean }[] = [];
  /** How often a source was given its unit without taking it: Neuroglancer left it as it was, so it is not tried for ever. */
  private readonly tries = new Map<string, number>();

  constructor(
    private readonly engine: UnitsEngine,
    private readonly store: UnitsStore,
    storage: Pick<Storage, "getItem" | "setItem"> | undefined,
    private readonly question: (about: UnitQuestion) => Promise<GivenUnit | undefined>,
  ) {
    this.given = new GivenUnits(storage);
    engine.onLayersChanged(() => this.follow());
  }

  /** The sources whose files state no unit; images among them are asked about. */
  private found(): Found[] {
    return this.engine.layers().flatMap(({ name, type, visible }) =>
      this.engine
        .sourceSpaces(name)
        // (Annotations kept in the state are in the scene's own dimensions, and go with them.)
        .filter((space) => space.noUnit !== undefined && !space.url.startsWith("local://"))
        .map((space) => ({ layer: name, image: type === "image" || type === "segmentation", visible, space })),
    );
  }

  /** The address an image is remembered by: a computed image by the one it is made from. */
  private addressOf(url: string): string | undefined {
    const code = pipelineCode(url);
    if (code === undefined) return url;
    if (!this.originals.has(code)) {
      this.originals.set(code, undefined);
      void decodePipeline(code).then(
        ({ source }) => {
          this.originals.set(code, source);
          this.follow();
        },
        () => {},
      );
    }
    const source = this.originals.get(code);
    return source === undefined || source === url ? undefined : this.addressOf(source);
  }

  private givenTo(space: SourceSpace): GivenUnit | undefined {
    const address = this.addressOf(space.url);
    return address === undefined ? undefined : this.given.get(address);
  }

  private told(space: SourceSpace): boolean {
    return metresNow(space) !== undefined || this.givenTo(space) !== undefined;
  }

  /** Whether lengths can be told in `layers`, or in the images shown. */
  known(layers?: readonly string[]): boolean {
    return !this.lacking.some((f) => (layers === undefined ? f.visible : layers.includes(f.layer)));
  }

  /** The images whose lengths cannot be told: of `layers`, or of those shown. */
  missing(layers?: readonly string[]): string[] {
    return [...new Set(this.found().filter((f) => f.image && (layers === undefined ? f.visible : layers.includes(f.layer)) && !this.told(f.space)).map((f) => f.layer))];
  }

  /** For an image whose file states no unit: its voxel's sides in mm along x, y and z once it was given one, and whether it is an N5 image, which Neuroglancer shows in nanometres until then; undefined for any other layer. */
  about(layer: string): { voxel?: number[]; n5: boolean } | undefined {
    const f = this.found().find((one) => one.image && one.layer === layer);
    if (f === undefined) return undefined;
    const given = this.givenTo(f.space);
    const metres = metresNow(f.space) ?? (given && metresOf(given));
    const n5 = f.space.noUnit !== 1;
    return metres === undefined ? { n5 } : { n5, voxel: statedVoxel(f.space).map((v, k) => v * metres[k] * 1000) };
  }

  /** The images whose files state no unit. */
  unstated(): string[] {
    return [...new Set(this.found().filter((f) => f.image).map((f) => f.layer))];
  }

  /**
   * Asks for the unit of each image that needs one (of `layers`, or of those
   * shown), once in a visit; true when every length can be told after.
   */
  async ask(layers?: readonly string[]): Promise<boolean> {
    // Two tools that need it at once ask once.
    while (this.asking !== undefined) await this.asking;
    const next = this.missing(layers).find((layer) => !this.declined.has(this.keyOf(layer)));
    if (next === undefined) return this.missing(layers).length === 0;
    this.asking = this.change(next).finally(() => (this.asking = undefined));
    if (!(await this.asking)) this.declined.add(this.keyOf(next));
    return this.ask(layers);
  }

  private keyOf(layer: string): string {
    return imageKey(this.found().find((f) => f.layer === layer)?.space.url ?? layer);
  }

  /** Asks for an image's unit, or for another than it was given; false when it was not answered. */
  async change(layer: string): Promise<boolean> {
    const found = this.found();
    const f = found.find((one) => one.image && one.layer === layer);
    if (f === undefined) return false;
    const names = f.space.transform.output.names;
    // Those on the same axes that have no unit yet, or were given the one now changed: they were shown the same size, and stay so.
    const was = this.givenTo(f.space);
    const others = found.filter((o) => o.image && o.layer !== layer && (!this.told(o.space) || (was !== undefined && this.givenTo(o.space)?.unit === was.unit)) && o.space.transform.output.names.some((n) => /^[xyz]$/.test(n) && names.includes(n)));
    const answer = await this.question({ layer, voxel: noVoxelSize(f.space) ? undefined : statedVoxel(f.space), given: was, n5: f.space.noUnit !== 1, others: [...new Set(others.map((o) => o.layer))] });
    if (answer === undefined) return false;
    for (const { space } of [f, ...others]) {
      const address = this.addressOf(space.url);
      if (address !== undefined) this.given.set(address, noVoxelSize(space) || answer.voxel === undefined ? answer : { unit: answer.unit });
    }
    this.last = "";
    this.follow();
    return true;
  }

  /** Calls back when an image was given a unit, or one that states none was opened or closed. */
  onChanged(callback: () => void): () => void {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  /** Gives the layers now open the units said, and tells the readers. */
  private follow(): void {
    const found = this.found();
    const giving: Giving[] = [];
    // One image's unit decides for the rest of a scene's layers that have none and are no images (tracts, say).
    const first = found.find((f) => f.image && this.givenTo(f.space) !== undefined);
    for (const { layer, image, space } of found) {
      const said = this.givenTo(space);
      const now = metresNow(space);
      const metres = said !== undefined ? metresOf(noVoxelSize(space) ? said : { unit: said.unit }) : now;
      // Until it is said, an N5 image's own numbers are read as Neuroglancer shows them, so that tools and views agree on where things are.
      const step = metres ?? (space.noUnit !== 1 ? ([space.noUnit!, space.noUnit!, space.noUnit!] as const) : undefined);
      if (image) noteStep(space.url, step && { mm: [step[0] * 1000, step[1] * 1000, step[2] * 1000], taken: space.noUnit !== 1 ? 1e-3 : 1 });
      const wanted = metres ?? (image || first === undefined ? undefined : metresOf({ unit: this.givenTo(first.space)!.unit }));
      const has = now ?? [space.noUnit!, space.noUnit!, space.noUnit!];
      const untold = now === undefined && space.noUnit === 1;
      const key = `${layer}|${space.index}|${space.url}`;
      if (wanted === undefined || !(untold || wanted.some((v, k) => Math.abs(v - has[k]) > 1e-9 * v))) this.tries.delete(key);
      else if ((this.tries.get(key) ?? 0) < 3) {
        this.tries.set(key, (this.tries.get(key) ?? 0) + 1);
        giving.push({ layer, space, metres: wanted });
      }
    }
    if (giving.length > 0) {
      const stated = new Set(
        this.engine.layers().flatMap(({ name }) =>
          this.engine
            .sourceSpaces(name)
            .filter((s) => (s.noUnit === undefined || metresNow(s) !== undefined) && !s.url.startsWith("local://") && !giving.some((g) => g.layer === name && g.space.index === s.index))
            .flatMap((s) => s.transform.output.names.filter((n) => /^[xyz]$/.test(n))),
        ),
      );
      this.store.patchState((ng) => giveUnits(ng, giving, stated), { quiet: true });
    }
    this.lacking = found.filter((f) => f.image && !this.told(f.space)).map(({ layer, visible }) => ({ layer, visible }));
    const key = JSON.stringify([this.lacking, found.filter((f) => f.image).map((f) => [f.layer, f.visible, metresNow(f.space)]), giving.length]);
    if (key === this.last) return;
    this.last = key;
    for (const listener of this.listeners) listener();
  }
}
