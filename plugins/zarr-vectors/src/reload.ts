/**
 * @file The stores open on the main thread, and reading one again after it
 * was edited. The platform's `viewer.reloadData(url)` calls
 * `invalidateCache()` on every chunk source whose store's address contains
 * `url`; Neuroglancer then has the worker download their chunks again. The
 * sources here first have both threads forget what they keep of the store
 * (`reloadStore`), so that the downloads read it and not the copies.
 *
 * Only a store of a format that is edited in place (0.11 on) is forgotten
 * so. Of an older one, as before, the chunks alone are read again, from
 * vertices and links that may be kept: enough for the stores ngplatform
 * serves itself, whose values change many times a second when a time series
 * plays on a surface, and twice as fast.
 */

import { ZARR_VECTORS_RELOAD_STORE_RPC_ID } from "./base.js";
import { kvStoreAccess, type ZarrVectorsStoreAccess } from "./store.js";
import type { SharedKvStoreContext } from "neuroglancer/unstable/kvstore/frontend.js";
import { Signal } from "neuroglancer/unstable/util/signal.js";
import type { RPC } from "neuroglancer/unstable/worker_rpc.js";

/**
 * Each open store's access on this thread, by URL: the worker asks for the
 * object values its shaders read here, where the Segments tab reads the same
 * columns, so that each column is downloaded once.
 */
const stores = new Map<
  string,
  {
    access: ZarrVectorsStoreAccess;
    open: () => ZarrVectorsStoreAccess;
    editable: boolean;
  }
>();
const reloads = new Map<string, number>();
/** Stores reloaded in the turn that is running: once does for all their sources. */
const reloadedNow = new Set<string>();

/** A store was reloaded (its URL). */
export const storeReloaded = new Signal<(storeUrl: string) => void>();

/** Opens the store at `storeUrl` afresh. */
export function openStoreAccess(
  context: SharedKvStoreContext,
  storeUrl: string,
): ZarrVectorsStoreAccess {
  const open = () => kvStoreAccess(context.kvStoreContext, storeUrl);
  const access = open();
  const editable = stores.get(storeUrl)?.editable ?? false;
  stores.set(storeUrl, { access, open, editable });
  return access;
}

/** Notes what the store's metadata says, once it is read. */
export function noteEditable(storeUrl: string, editable: boolean) {
  const store = stores.get(storeUrl);
  if (store !== undefined) store.editable = editable;
}

/** The access of a store that is open on this thread. */
export function openedStoreAccess(storeUrl: string) {
  return stores.get(storeUrl)?.access;
}

/** How many times the store was reloaded. */
export function reloadCount(storeUrl: string): number {
  return reloads.get(storeUrl) ?? 0;
}

/** Has both threads forget what they keep of a store that may have been edited. */
export function reloadStore(rpc: RPC, storeUrl: string) {
  const store = stores.get(storeUrl);
  if (store === undefined || !store.editable || reloadedNow.has(storeUrl)) return;
  reloadedNow.add(storeUrl);
  queueMicrotask(() => reloadedNow.delete(storeUrl));
  reloads.set(storeUrl, reloadCount(storeUrl) + 1);
  store.access = store.open();
  rpc.invoke(ZARR_VECTORS_RELOAD_STORE_RPC_ID, { storeUrl });
  storeReloaded.dispatch(storeUrl);
}
