/**
 * The Annotations plugin: one panel (./panel.ts) with the drawing tools,
 * the list of what is drawn and everything about the one selected; and the
 * annotation table (./table_panel.ts, in the Activity dock).
 */
import type { PlatformContext, PluginModule } from "@ngplatform/sdk";
import { Annotate } from "./annotate.js";
import { AnnotatePanel } from "./annotate_panel.js";
import { Drawing } from "./drawing.js";
import { Labels, STYLE as LABELS_STYLE } from "./labels.js";
import { ANNOTATIONS_PANEL, TABLE_PANEL } from "./manifest.js";
import { MainPanel } from "./panel.js";
import { saveMeasurements } from "./readings.js";
import { Statistics } from "./statistics_panel.js";
import { STYLE } from "./style.js";
import { TablePanel } from "./table_panel.js";
import type { Tool } from "./tools.js";
import { Voxels } from "./voxels.js";

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const style = document.createElement("style");
    style.textContent = LABELS_STYLE + STYLE;
    document.head.append(style);
    // One worker reads images for every part.
    const voxels = new Voxels();
    const model = new Annotate(ctx);
    const labels = new Labels(ctx, (layer, id) => model.nameOrSize({ layer, id }));
    const drawing = new Drawing(ctx, model, (at) => panel.selectLabel(labels.add({ kind: "point", position: at }, "Label").id, true));
    const statistics = new Statistics(ctx, voxels);
    const panel = new MainPanel(ctx, { model, drawing, labels, voxels, setup: new AnnotatePanel(ctx, model), statistics });
    const table = new TablePanel(ctx, model);
    ctx.subscriptions.push(() => {
      panel.dispose();
      drawing.dispose();
      labels.dispose();
      statistics.dispose();
      model.dispose();
      voxels.dispose();
      style.remove();
    });
    ctx.ui.panel(ANNOTATIONS_PANEL, (host) => panel.render(host));
    ctx.ui.panel(TABLE_PANEL, (host) => table.render(host));
    ctx.commands.register("annotations.tool", ({ tool }: { tool: Tool }) => {
      ctx.ui.showPanel(ANNOTATIONS_PANEL);
      drawing.set(tool);
    });
    ctx.commands.register("annotations.takeBack", () => drawing.takeBack());
    ctx.commands.register("annotations.showTable", () => ctx.ui.showPanel(TABLE_PANEL));
    ctx.commands.register("annotations.exportMeasurements", () => saveMeasurements(ctx));
    ctx.commands.register("annotations.exportStatistics", () => panel.saveStatistics());
  },
};
