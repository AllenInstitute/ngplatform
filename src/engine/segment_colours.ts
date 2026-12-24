/**
 * Colours a plugin gives a segmentation layer's segments for a while (a
 * table's column as colours), over the layer's own.  Neuroglancer keeps
 * segment colours in one table, which it also writes in the link: while a
 * plugin's are there, the layer's own are kept aside and written instead, so
 * a million colours neither lengthen the link nor slow down each save.
 */

import { fillTable, type HashTable } from "./large_sets.js";

/** Neuroglancer's Uint64Map, as far as it is used here. */
interface ColourMap extends Iterable<[bigint, bigint]> {
  readonly size: number;
  hashTable: HashTable & { set(key: bigint, value: bigint): boolean };
  changed: { add(f: (key: bigint | null, add: boolean) => void): () => void; dispatch(key: bigint | null, add: boolean): void };
}
/** Neuroglancer's SegmentationUserLayerColorGroupState, as far as it is used here. */
export interface ColourGroup {
  segmentStatedColors: ColourMap;
  toJSON(): Record<string, unknown>;
}

export interface SegmentColours {
  ids: BigUint64Array;
  /** Red, green and blue (0 to 255) for each id. */
  rgb: Uint8Array;
}

const KEY = "segmentColors";
const hex = (packed: bigint) => {
  const c = Number(packed);
  return `#${[c & 0xff, (c >> 8) & 0xff, (c >> 16) & 0xff].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
};

interface Claim {
  colours: SegmentColours;
  group: ColourGroup | undefined;
  /** The layer's own colours. */
  own: Map<bigint, bigint>;
  off(): void;
}

export class TemporarySegmentColours {
  private readonly claims = new Map<string, Claim>();
  constructor(private readonly groupOf: (layer: string) => ColourGroup | undefined) {}

  set(layer: string, colours: SegmentColours | undefined): void {
    this.release(layer);
    if (colours === undefined) return;
    this.claims.set(layer, { colours, group: undefined, own: new Map(), off: () => {} });
    this.apply(layer);
  }

  /** Colours again the layers made afresh (an undo, a source changed). */
  reapply(): void {
    for (const [layer, claim] of this.claims) {
      const now = this.groupOf(layer);
      if (now !== undefined && now !== claim.group) this.apply(layer);
    }
  }

  private apply(layer: string): void {
    const claim = this.claims.get(layer)!;
    claim.off();
    const group = this.groupOf(layer);
    claim.group = group;
    if (group === undefined) return;
    const map = group.segmentStatedColors;
    const own = (claim.own = new Map(map));
    const table = map.hashTable;
    fillTable(table, claim.colours.ids, claim.colours.rgb);
    // The user's own colours still show for segments the plugin says nothing of (set does not replace).
    for (const [id, c] of own) table.set(id, c);
    // A colour the user gives or takes meanwhile is the layer's own.
    const offChanged = map.changed.add((key, add) => {
      if (key === null) return;
      if (!add) own.delete(key);
      else for (const c of [(map as unknown as { get(k: bigint): bigint | undefined }).get(key)]) if (c !== undefined) own.set(key, c);
    });
    const written = group.toJSON;
    group.toJSON = () => {
      // Without the table, which would be written whole and thrown away.
      const all = map.hashTable;
      map.hashTable = { size: 0, entries: () => [][Symbol.iterator]() } as unknown as ColourMap["hashTable"];
      try {
        const json = written.call(group);
        if (own.size > 0) json[KEY] = Object.fromEntries(Array.from(own, ([id, c]) => [String(id), hex(c)]));
        return json;
      } finally {
        map.hashTable = all;
      }
    };
    claim.off = () => {
      offChanged();
      // Back to the class's own.
      delete (group as { toJSON?: unknown }).toJSON;
      claim.off = () => {};
    };
    map.changed.dispatch(null, true);
  }

  private release(layer: string): void {
    const claim = this.claims.get(layer);
    if (claim === undefined) return;
    claim.off();
    this.claims.delete(layer);
    const map = claim.group?.segmentStatedColors;
    if (map === undefined) return;
    map.hashTable.clear();
    for (const [id, c] of claim.own) map.hashTable.set(id, c);
    map.changed.dispatch(null, true);
  }

  /** A layer's own colours while a plugin's are over them. */
  own(group: ColourGroup): Map<bigint, bigint> | undefined {
    for (const claim of this.claims.values()) if (claim.group === group) return claim.own;
    return undefined;
  }
}
