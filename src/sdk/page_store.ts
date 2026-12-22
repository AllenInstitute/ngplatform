/**
 * A store this page makes as it is read (a `VirtualStore`: Zarr keys answered with bytes made when asked), served to
 * the viewer and its workers at an address of the app's own, `<app>/virtual/page/<id>/`. The service worker relays
 * each request under `<app>/virtual/` to the open pages (src/sw.ts, chunkmirage's relay); this page answers the ones
 * under its store's address and declines the rest. The store lives as long as the page does, or until `close`.
 *
 *     import { servePageStore } from "@ngplatform/sdk/page_store";
 *     const served = servePageStore(myStore);
 *     ctx.workspace.addLayer(dataset, { type: "image", source: `zarr3://${served.url}` });
 *
 * Keys are answered as local data's are (`answer`): whole, or the part a single range asks for (206), HEAD with no
 * body, 404 for a key the store has not got.
 */
import { route } from "chunkmirage-web/routes";
import type { Ask } from "chunkmirage-web/types";
import { parseRange } from "../sw_parts.js";
import { answer, type VirtualStore } from "../virtual/images/store.js";

/** Where page stores are served, under the app's address. */
export const PAGE_STORE_PATH = "virtual/page/";

/** This page's own part of the addresses (so two tabs' stores never answer for each other). */
const PAGE = Math.random().toString(36).slice(2, 10);
let next = 0;

/** What a page sends back to the relay (chunkmirage's Reply, whole). */
export interface PageReply {
  status: number;
  body: ArrayBuffer | string;
  type: string;
  range?: string;
}

/** The answer to one relayed request for a key of `store` (`key`: its path under the store's address). */
export async function replyFor(store: VirtualStore, key: string, ask: Pick<Ask, "range" | "method">): Promise<PageReply> {
  const range = parseRange(ask.range);
  const head = ask.method === "HEAD";
  const a = await answer(store, key, range, head);
  if (a.status !== 200) return { status: a.status, body: a.message ?? "", type: "text/plain" };
  const size = a.size ?? 0;
  const start = a.start ?? 0;
  const body = a.body ?? new ArrayBuffer(0);
  const type = a.contentType ?? (key.endsWith(".json") ? "application/json" : "application/octet-stream");
  if (range === undefined) return { status: 200, body, type };
  const end = head ? size : start + body.byteLength;
  return { status: 206, body, type, range: `bytes ${start}-${Math.max(start, end - 1)}/${size}` };
}

/** A store being served: its address (ending in "/"), and what stops it. */
export interface PageServer {
  url: string;
  close(): void;
}

/**
 * Serves `store` from this page until `close`; returns its address (ending in "/": a layer reads it as
 * `zarr3://<url>`). `base`: the app's address (this page's folder).
 */
export function servePageStore(store: VirtualStore, base = new URL(".", location.href).href): PageServer {
  const id = `${PAGE}-${++next}`;
  const prefix = `/${PAGE_STORE_PATH}${id}/`;
  const off = route(prefix, (ask, port) => {
    const key = decodeURIComponent(ask.path.slice(ask.path.indexOf(prefix) + prefix.length));
    void replyFor(store, key, ask).then(
      (reply) => port.postMessage(reply, typeof reply.body === "string" ? [] : [reply.body]),
      (e: unknown) => port.postMessage({ status: 500, body: e instanceof Error ? e.message : String(e), type: "text/plain" }),
    );
  });
  return {
    url: `${base}${PAGE_STORE_PATH}${id}/`,
    close: () => {
      off();
      store.close?.();
    },
  };
}
