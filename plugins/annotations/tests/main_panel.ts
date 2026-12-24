/** The Annotations panel and its parts, set up as the plugin sets them up, without a worker. */
import type { PlatformContext } from "@ngplatform/sdk";
import { Annotate } from "../annotate.js";
import { AnnotatePanel } from "../annotate_panel.js";
import { Drawing } from "../drawing.js";
import { Labels } from "../labels.js";
import { MainPanel } from "../panel.js";
import { Statistics } from "../statistics_panel.js";
import type { Voxels } from "../voxels.js";

export function mainPanel(ctx: PlatformContext, voxels = {} as Voxels, then?: (panel: MainPanel) => void) {
  const model = new Annotate(ctx);
  const labels = new Labels(ctx, (layer, id) => model.nameOrSize({ layer, id }));
  const drawing = new Drawing(ctx, model, (at) => panel.selectLabel(labels.add({ kind: "point", position: at }, "Label").id));
  const panel = new MainPanel(ctx, { model, drawing, labels, voxels, setup: new AnnotatePanel(ctx, model), statistics: new Statistics(ctx, voxels) });
  then?.(panel);
  return { model, labels, drawing, panel };
}
