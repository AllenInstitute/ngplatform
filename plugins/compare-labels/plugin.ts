/** Compare labels: ./comparing.ts reads and works out, ./panel.ts asks and shows. */
import type { PlatformContext, PluginModule } from "@ngplatform/sdk";
import { Comparing } from "./comparing.js";
import { COMPARE_PANEL } from "./manifest.js";
import { renderPanel } from "./panel.js";
import { STYLE } from "./style.js";

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const style = document.createElement("style");
    style.textContent = STYLE;
    document.head.append(style);
    const comparing = new Comparing(ctx);
    ctx.ui.panel(COMPARE_PANEL, (host) => renderPanel(ctx, comparing, host));
    ctx.commands.register("compare-labels.show", () => ctx.ui.showPanel(COMPARE_PANEL));
    ctx.subscriptions.push(() => {
      comparing.dispose();
      style.remove();
    });
  },
};
