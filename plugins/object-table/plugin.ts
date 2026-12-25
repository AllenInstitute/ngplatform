/** The object table: ./model.ts keeps what is shown and links it to the views, ./panel.ts draws it. */
import type { PlatformContext, PluginModule } from "@ngplatform/sdk";
import { OBJECTS_PANEL } from "./manifest.js";
import { Measuring } from "./measuring.js";
import { Objects } from "./model.js";
import { renderPanel } from "./panel.js";
import { STYLE } from "./style.js";

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const style = document.createElement("style");
    style.textContent = STYLE;
    document.head.append(style);
    const model = new Objects(ctx);
    const measuring = new Measuring(ctx);
    ctx.ui.panel(OBJECTS_PANEL, (host) => renderPanel(ctx, model, host, measuring));
    ctx.commands.register("objects.show", () => ctx.ui.showPanel(OBJECTS_PANEL));
    // A layer's table comes when its source has been read; and a layer may go, or come back by an undo.
    const watched = new Map<string, () => void>();
    const watch = () => {
      const now = new Set(model.segmentations());
      for (const [name, off] of watched) {
        if (now.has(name)) continue;
        off();
        watched.delete(name);
      }
      for (const name of now) if (!watched.has(name)) watched.set(name, ctx.viewer.onSegmentPropertiesChanged(name, () => model.changed()));
    };
    watch();
    const offs = [
      ctx.viewer.onLayersChanged(() => {
        watch();
        model.changed();
      }),
      ctx.state.onChanged(() => model.changed()),
    ];
    model.changed();
    ctx.subscriptions.push(() => {
      offs.forEach((off) => off());
      watched.forEach((off) => off());
      model.dispose();
      measuring.dispose();
      style.remove();
    });
  },
};
