/** Annotations saved as a CSV table and read back from one (its columns and rules: ./table.ts). */
import type { LayerTransform, PlatformContext } from "@ngplatform/sdk";
import { downloadBlob } from "@ngplatform/sdk/dom";
import { csv, physicalText } from "@ngplatform/sdk/format";
import { makeRecord, saveRecord } from "@ngplatform/sdk/record";
import type { Annotate } from "./annotate.js";
import { drawnOver } from "./readings.js";
import { importCsv, type Row, tableCsv, type TableLayer } from "./table.js";
import { fileName } from "./ui.js";
import { emptyMeta, type Field, fieldsOf } from "./values.js";

/** What one of a layer's coordinates is along each axis: "x 1 mm, y 1 mm, z 1.3 mm". */
export function stepsOf(t: LayerTransform | undefined): string {
  return (t?.input.names ?? []).map((n, i) => `${n} ${t!.input.units[i] === "m" ? physicalText(t!.input.scales[i] * 1000) : `${t!.input.scales[i]} ${t!.input.units[i]}`.trim()}`).join(", ");
}

/** Saves rows of these layers, with every field's column (and a record of the images shown, which they were drawn over). */
export function saveCsv(ctx: PlatformContext, rows: Row[], layers: TableLayer[]): void {
  const titles = [...new Set(layers.flatMap((l) => fieldsOf(l.spec, l.meta)).map((f) => f.title))];
  const name = `${fileName(layers.length === 1 ? layers[0].spec.name : "annotations")}.csv`;
  const record = makeRecord(ctx, { tool: "Annotations: table", settings: { layers: layers.map((l) => l.spec.name), rows: rows.length }, images: drawnOver(ctx) });
  downloadBlob(new Blob([csv(tableCsv(rows, titles, (layer) => stepsOf(ctx.viewer.layerTransform(layer))))], { type: "text/csv" }), name);
  void saveRecord(ctx, record, name);
}

/** Reads a CSV into the scene's layers; rows of a layer the scene has not go to `into`, or to a layer made for them when there is none. */
export async function openCsv(ctx: PlatformContext, model: Annotate, file: File, into = model.chosen()): Promise<void> {
  const terms = (f: Field) => {
    const list = model.termList(f);
    return typeof list === "string" ? undefined : list;
  };
  const known = () => new Map(model.layers().map((l) => [l.spec.name, l]));
  const id = () => crypto.randomUUID().replace(/-/g, "");
  let result: ReturnType<typeof importCsv>;
  try {
    const text = await file.text();
    if (into === undefined) {
      // A layer is made only when the file has something for it.
      const trial = importCsv(text, new Map([["annotations", { spec: { name: "annotations", annotations: [] }, meta: emptyMeta(), managed: false }]]), "annotations", id, terms);
      if (trial.added > 0) into = model.newLayer();
    }
    result = importCsv(text, known(), into, id, terms);
  } catch (e) {
    ctx.ui.toast(`Could not read ${file.name}: ${(e as Error).message}`, "error");
    return;
  }
  for (const [name, l] of result.layers) model.write(name, l.spec, l.meta);
  const message = `${file.name}: ${result.added} added, ${result.updated} updated${result.skipped ? `, ${result.skipped} skipped` : ""}.`;
  ctx.ui.toast([message, ...result.notes.slice(0, 3)].join(" "), result.skipped && !result.added && !result.updated ? "error" : "info");
  for (const n of result.notes) ctx.log.info(n);
}

/** A button's file chooser for a CSV: put `input` in the panel, and `click()` it. */
export function csvChooser(open: (file: File) => void): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".csv,text/csv";
  input.hidden = true;
  input.addEventListener("change", () => {
    const f = input.files?.[0];
    input.value = "";
    if (f) open(f);
  });
  return input;
}
