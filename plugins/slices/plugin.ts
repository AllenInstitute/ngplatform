/** Slabs and curves: ./slabs.ts keeps the slab layers, ./straightening.ts reads along a line; ./slab_panel.ts and ./curve_panel.ts ask and show. */
import type { PlatformContext, PluginModule } from "@ngplatform/sdk";
import { renderCurvePanel } from "./curve_panel.js";
import { CURVE_PANEL, SLAB_PANEL } from "./manifest.js";
import { renderSlabPanel } from "./slab_panel.js";
import { Slabs } from "./slabs.js";
import { Straightening } from "./straightening.js";
import { STYLE } from "./style.js";

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const style = document.createElement("style");
    style.textContent = STYLE;
    document.head.append(style);
    const slabs = new Slabs(ctx);
    const straightening = new Straightening(ctx);
    ctx.ui.panel(SLAB_PANEL, (host) => renderSlabPanel(ctx, slabs, host));
    ctx.ui.panel(CURVE_PANEL, (host) => renderCurvePanel(ctx, straightening, host));
    ctx.commands.register("slices.slab", () => ctx.ui.showPanel(SLAB_PANEL));
    ctx.commands.register("slices.curve", () => ctx.ui.showPanel(CURVE_PANEL));
    ctx.subscriptions.push(() => {
      slabs.dispose();
      straightening.dispose();
      style.remove();
    });
  },
};
