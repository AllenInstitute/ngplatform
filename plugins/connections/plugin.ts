/** Connections: ./connecting.ts reads and works out, ./model.ts holds what is shown, ./panel.ts asks and shows. */
import type { PlatformContext, PluginModule } from "@ngplatform/sdk";
import { Connecting } from "./connecting.js";
import { CONNECTIONS_PANEL } from "./manifest.js";
import { Model } from "./model.js";
import { renderPanel } from "./panel.js";
import { STYLE } from "./style.js";

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const style = document.createElement("style");
    style.textContent = STYLE;
    document.head.append(style);
    const connecting = new Connecting(ctx);
    const model = new Model(ctx, connecting);
    ctx.ui.panel(CONNECTIONS_PANEL, (host) => renderPanel(ctx, connecting, model, host));
    ctx.commands.register("connections.show", () => ctx.ui.showPanel(CONNECTIONS_PANEL));
    ctx.subscriptions.push(() => {
      model.dispose();
      connecting.dispose();
      style.remove();
    });
  },
};
