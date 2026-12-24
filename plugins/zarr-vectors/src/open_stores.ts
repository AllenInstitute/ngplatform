/**
 * @file The stores the chunk worker has open, and reading one again after it
 * was edited.
 */

import type { ZarrVectorsGeometryDescription } from "./base.js";
import { seedObjectTable, type ZarrVectorsObjectTable } from "./objects.js";
import {
  openZarrVectorsStore,
  type ZarrVectorsLevel,
  type ZarrVectorsStore,
  type ZarrVectorsStoreAccess,
} from "./store.js";
import { warnOnce } from "./util.js";

/** What a store's metadata says of its geometry and of some of its levels. */
export interface StoreMetadata {
  description: ZarrVectorsGeometryDescription;
  levels: ZarrVectorsLevel[];
}

/**
 * One store: one access, whose caches (shard indexes, object tables, decoded
 * cells) every source of the store shares.
 */
export class OpenStore {
  access: ZarrVectorsStoreAccess;
  users = 0;
  /** The store opened again since an edit, by the attributes asked for. */
  private opened = new Map<string, Promise<ZarrVectorsStore>>();

  constructor(
    private openAccess: () => ZarrVectorsStoreAccess,
    private edited: boolean,
  ) {
    this.access = openAccess();
  }

  /** Forgets everything read from the store. */
  reload() {
    this.edited = true;
    this.access = this.openAccess();
    this.opened.clear();
  }

  /**
   * What the store says now about what `known` (the main thread's reading of
   * it) describes: `known` itself, unless the store was edited since. An edit
   * may add chunks and arrays, and store links the row order used to imply.
   */
  async metadata(known: StoreMetadata): Promise<StoreMetadata> {
    if (!this.edited) return known;
    const { access, opened } = this;
    const names = known.description.attributes
      .filter((a) => a.objectValue === undefined)
      .map((a) => a.name);
    const key = JSON.stringify(names);
    let store = opened.get(key);
    if (store === undefined) {
      opened.set(key, (store = openZarrVectorsStore(access, names)));
      // Not kept when it failed: the next chunk tries again.
      store.catch(() => opened.delete(key));
    }
    return asItIsNow(known, names, await store, access.url);
  }
}

/** `known`, with what an edit may have changed taken from `store`. */
function asItIsNow(
  known: StoreMetadata,
  names: readonly string[],
  store: ZarrVectorsStore,
  url: string | undefined,
): StoreMetadata {
  for (const w of store.warnings) warnOnce(w, url);
  const { linksConvention, linkWidth, element, skeletonLayout, attributes } =
    store.description;
  // The attributes stay the layer's, in its order: its shader is made for them.
  const columns = names.map((n) => attributes.findIndex((a) => a.name === n));
  return {
    description: {
      ...known.description,
      linksConvention,
      linkWidth,
      element,
      skeletonLayout,
    },
    levels: known.levels.map(({ path }) => {
      const level = store.levels.find((l) => l.path === path);
      if (level === undefined) {
        throw new Error(`level ${path} cannot be read since the store was edited`);
      }
      const { arrays } = level;
      return {
        ...level,
        arrays: { ...arrays, attributes: columns.map((i) => arrays.attributes[i]) },
      };
    }),
  };
}

/** The stores open on this thread, by URL. */
export class OpenStores {
  private stores = new Map<string, OpenStore>();
  /** Object tables the main thread sent, by store URL then level path. */
  private tables = new Map<string, Map<string, ZarrVectorsObjectTable>>();
  /**
   * Stores edited since the page opened. Kept once their layers are gone: a
   * source made later may still carry metadata from before the edit.
   */
  private edited = new Set<string>();

  /**
   * The store at `url`, for one more user, to be given back with `close`.
   * Dropped with its last user.
   */
  open(url: string, openAccess: () => ZarrVectorsStoreAccess): OpenStore {
    let store = this.stores.get(url);
    if (store === undefined) {
      store = new OpenStore(openAccess, this.edited.has(url));
      this.stores.set(url, store);
      for (const [levelPath, table] of this.tables.get(url) ?? []) {
        seedObjectTable(store.access, levelPath, table);
      }
    }
    ++store.users;
    return store;
  }

  close(url: string, store: OpenStore) {
    if (--store.users > 0 || this.stores.get(url) !== store) return;
    this.stores.delete(url);
    this.tables.delete(url);
  }

  /** A level's object table, as the main thread read it. */
  seed(url: string, levelPath: string, table: ZarrVectorsObjectTable) {
    let tables = this.tables.get(url);
    if (tables === undefined) this.tables.set(url, (tables = new Map()));
    tables.set(levelPath, table);
    const store = this.stores.get(url);
    if (store !== undefined) seedObjectTable(store.access, levelPath, table);
  }

  /** The store at `url` was edited: what is read from now on is read afresh. */
  reload(url: string) {
    this.edited.add(url);
    this.tables.delete(url);
    this.stores.get(url)?.reload();
  }
}

/** What a source reads its store with, made again once the store is reloaded. */
export class MadeFromStore<T> {
  private made: { access: ZarrVectorsStoreAccess; value: Promise<T> } | undefined;

  constructor(
    private store: OpenStore,
    private known: StoreMetadata,
    private make: (access: ZarrVectorsStoreAccess, metadata: StoreMetadata) => T,
  ) {}

  get(): Promise<T> {
    const { store } = this;
    const { access } = store;
    if (this.made?.access !== access) {
      const value = store.metadata(this.known).then((m) => this.make(access, m));
      const made = (this.made = { access, value });
      value.catch(() => {
        if (this.made === made) this.made = undefined;
      });
    }
    return this.made!.value;
  }
}
