/**
 * Gives a label image someone adds, or shows as labels, its names and
 * colours: the table its values fit (../core/default_table.ts).  It is told
 * in a message that offers to take it off again, and is one undo step.  A
 * scene from a link is left as it was sent, and so is a layer with a table,
 * names or colours of its own.
 */
import { defaultTable, defaultsFirst, isAllen, mayBeAllen } from "../core/default_table.js";
import type { LookupTable } from "../core/lookup_table.js";
import type { Engine } from "../engine/engine.js";
import { layerSourceUrl } from "../sdk/sources.js";
import { toast } from "./overlays.js";

type Values = ReadonlyMap<bigint, { count: number; sum: readonly [number, number, number] }>;

export interface DefaultTableParts {
  engine: Pick<Engine, "plainLabels" | "layerSpec" | "setLookupTable" | "lookupTable">;
  /** Runs a change as one undo step of this name. */
  step(label: string, change: () => Promise<void>): Promise<void>;
  /** Which values an image has, from a small level of it. */
  look?(store: string): Promise<Values>;
  /** The tables there are; `fetched` ones come from their makers, not with the app. */
  tables: readonly { url: string; title: string; fetched: boolean }[];
  load(url: string): Promise<LookupTable>;
  say?: typeof toast;
}

export async function giveDefaultTable(layer: string, parts: DefaultTableParts): Promise<string | undefined> {
  const { engine, load, say = toast } = parts;
  if (!engine.plainLabels(layer)) return undefined;
  const spec = engine.layerSpec(layer);
  const source = layerSourceUrl(spec);
  if (source === undefined || /zarr-vectors:|graphene:/.test(source)) return undefined;
  const [{ storeOf }, { matchTables }] = await Promise.all([import("../../plugins/volume-view/sources.js"), import("../../plugins/atlas/match.js")]);
  const store = storeOf(source, spec);
  if (store === undefined) return undefined;
  const values = await (parts.look ?? look)(store);
  const tables = defaultsFirst(parts.tables).filter((t) => !t.fetched || (isAllen(t.url) && mayBeAllen(values)));
  const read = await Promise.all(tables.map(async (t) => ({ ...t, table: await load(t.url).catch(() => undefined) })));
  const { fits } = matchTables(values, read.flatMap(({ url, title, table }) => (table === undefined ? [] : [{ url, title, table }])), `${layer} ${store}`);
  const found = defaultTable(fits);
  // (The layer may have been given one, coloured or removed while it was read.)
  if (found === undefined || !engine.plainLabels(layer)) return undefined;
  await parts.step(`Names and colours from ${found.title}`, () => engine.setLookupTable(layer, found.url));
  say(`“${layer}” has names and colours from ${found.title}, which its values fit.`, "info", {
    label: "Take them off",
    run: () => {
      if (engine.lookupTable(layer) !== found.url) return;
      void parts.step("Names and colours taken off", () => engine.setLookupTable(layer, undefined));
    },
  });
  return found.url;
}

async function look(store: string): Promise<Values> {
  const { LabelClient } = await import("../../plugins/atlas/label_client.js");
  const client = new LabelClient();
  try {
    return (await client.look(store)).labels;
  } finally {
    client.dispose();
  }
}
