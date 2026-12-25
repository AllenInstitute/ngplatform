/** The network written out: the points as CSV, the whole as GraphML, or as a Zarr Vectors layer of the scene. */
import type { PlatformContext } from "@ngplatform/sdk";
import { downloadBlob, safeFileName } from "@ngplatform/sdk/dom";
import { type NumberColumn, tableCsv } from "@ngplatform/sdk/table";
import { graphmlFile } from "@ngplatform/sdk/graph_out";
import { makeRecord, pngWithRecord, type ResultRecord, saveRecord } from "@ngplatform/sdk/record";
import { savedLook } from "./look.js";
import type { Networks } from "./model.js";

const axis = (k: number, at: Float32Array): NumberColumn => ({ key: `layout:${"xyz"[k]}`, title: `layout ${"xyz"[k]}`, kind: "number", values: Float32Array.from({ length: at.length / 3 }, (_, i) => at[3 * i + k]) });

function placed(model: Networks) {
  const at = model.view.positions();
  if (model.data === undefined || at === undefined) throw new Error("there is no network to save");
  return { data: model.data, at, name: safeFileName(model.data.name, "network") };
}

/** What the network was read from, and how it was laid out and shown. */
function record(ctx: PlatformContext, model: Networks, what: string): Promise<ResultRecord> {
  const { data, look } = model;
  return makeRecord(ctx, {
    tool: `Networks: ${what}`,
    settings: { network: data?.name, points: data?.points.rows, links: data === undefined ? undefined : data.links.length / 2, look: savedLook(look) },
    images: look.layer === undefined ? undefined : [{ layer: look.layer.name, level: look.layer.level }],
  });
}

export function saveCsv(ctx: PlatformContext, model: Networks): void {
  const { data, at, name } = placed(model);
  const table = data.points.with([0, 1, ...(model.look.dimensions === 3 ? [2] : [])].map((k) => axis(k, at)));
  const file = `${name} points.csv`;
  downloadBlob(new Blob(tableCsv(table, model.shownPoints()), { type: "text/csv" }), file);
  void saveRecord(ctx, record(ctx, model, "points"), file);
}

function graphml(model: Networks): { bytes: Uint8Array; name: string } {
  const { data, at, name } = placed(model);
  const columns = data.points.columns.flatMap((c) => (c.kind === "number" && c.key !== "count:links" ? [{ name: c.title, values: c.values }] : []));
  return { bytes: graphmlFile(at, data.links, columns.filter((c) => !/^[xyz]$/i.test(c.name))), name };
}

export function saveGraphml(ctx: PlatformContext, model: Networks): void {
  const { bytes, name } = graphml(model);
  downloadBlob(new Blob([bytes as BlobPart]), `${name}.graphml`);
  void saveRecord(ctx, record(ctx, model, "layout"), `${name}.graphml`);
}

/** The picture as shown, with its record inside. */
export async function savePicture(ctx: PlatformContext, model: Networks): Promise<void> {
  const png = await model.view.picture();
  if (png !== undefined) downloadBlob(await pngWithRecord(png, await record(ctx, model, "picture")), `${safeFileName(model.data?.name ?? "", "network")}.png`);
}

export async function saveLayer(ctx: PlatformContext, model: Networks): Promise<void> {
  const { bytes, name } = graphml(model);
  const [made] = await ctx.workspace.local.open(new File([bytes as BlobPart], `${name} layout.graphml`), { derived: true });
  if (made === undefined) throw new Error("the page could not read it back");
  // Shown as it is added.
  ctx.workspace.addDataset({ name: `${model.data!.name} layout`, source: made.source, kind: made.kind });
}

/** A made-up network: groups with many links inside and few between, a weight and a day on each. */
export function exampleFile(points = 3000, groups = 12): File {
  let seed = 11;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const nodes = Array.from({ length: points }, (_, i) => ({ id: `p${i}`, group: `Group ${String.fromCharCode(65 + (i % groups))}`, score: Math.round(1000 * random()) / 10 }));
  const links: object[] = [];
  for (let i = groups; i < points; ++i) {
    // Each joins earlier ones of its group, the earliest most: a few points get many links.
    for (let k = 0; k < 2; ++k) {
      const other = random() < 0.03 ? Math.floor(random() * i) : Math.floor((random() ** 2 * i) / groups) * groups + (i % groups);
      if (other < i) links.push({ source: `p${i}`, target: `p${other}`, weight: 1 + Math.floor(9 * random() ** 3), day: Math.floor((365 * i) / points) });
    }
  }
  return new File([JSON.stringify({ nodes, links })], "example network.json", { type: "application/json" });
}
