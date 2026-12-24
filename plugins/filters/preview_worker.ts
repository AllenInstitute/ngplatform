/**
 * The previews' worker: reads the voxels round the views' centre and
 * filters a patch of them (preview.ts), off the page's own thread.
 *
 * In:  { type: "open", id, url }
 *      { type: "read", id, key, url, level, box, margin }  (kept as `key`, the latest only, for the filters asked next)
 *      { type: "filter", id, key, step }
 *      { type: "values", id, url, level, box }             (a filtered layer's own voxels)
 *      { type: "cancel", id }
 * Out: { type: "opened", id, opened }
 *      { type: "values", id, values, split }               (for "read" and "values": the box as it is; the value that best splits what was read in two)
 *      { type: "filtered", id, values }                    (no values: a step not computed here, one that reads further than was read, or another block kept since)
 *      { type: "error", id, message }
 */
import { type Block, type Box, crop, filterPatch, marginOf, splitValue, type Three } from "./preview.js";
import { Region } from "./region.js";

const regions = new Map<string, Promise<Region>>();
const controllers = new Map<number, AbortController>();
let held: { key: string; block: Block; box: Box; margin: number } | undefined;

function regionOf(url: string): Promise<Region> {
  let region = regions.get(url);
  if (region === undefined) {
    regions.set(url, (region = Region.open(url)));
    region.catch(() => regions.delete(url));
    // A few images' descriptions: small, but a filtered layer's address changes with every setting.
    while (regions.size > 8) regions.delete(regions.keys().next().value!);
  }
  return region;
}

const reply = (message: object, values?: Float32Array) => postMessage({ ...message, values }, { transfer: values === undefined ? [] : [values.buffer] });

self.onmessage = (event: MessageEvent) => {
  const msg = event.data;
  if (msg.type === "cancel") return void controllers.get(msg.id)?.abort();
  const { id } = msg;
  const controller = new AbortController();
  controllers.set(id, controller);
  const { signal } = controller;
  const work = async (): Promise<void> => {
    if (msg.type === "open") postMessage({ type: "opened", id, opened: (await regionOf(msg.url)).opened });
    else if (msg.type === "read") {
      const m: number = msg.margin;
      const block = await (await regionOf(msg.url)).read(msg.level, msg.box, m, signal);
      const box: Box = { lo: [m, m, m], hi: block.shape.map((n) => n - m) as Three };
      held = { key: msg.key, block, box, margin: m };
      reply({ type: "values", id, split: splitValue(block.data) }, crop(block, box));
    } else if (msg.type === "values") reply({ type: "values", id }, (await (await regionOf(msg.url)).read(msg.level, msg.box, 0, signal)).data);
    else if (msg.type === "filter") {
      const margin = marginOf(msg.step);
      const can = held !== undefined && held.key === msg.key && margin !== undefined && margin <= held.margin;
      reply({ type: "filtered", id }, can ? filterPatch(held!.block, held!.box, msg.step) : undefined);
    } else throw new Error(`unknown request ${msg.type}`);
  };
  work()
    .catch((e) => {
      if (!signal.aborted) postMessage({ type: "error", id, message: (e as Error).message });
    })
    .finally(() => controllers.delete(id));
};
