/** Networks: ./model.ts holds the network, ./view.ts draws and moves it, ./panel.ts has the controls. */
import type { PlatformContext, PluginModule } from "@ngplatform/sdk";
import { button, el, region } from "@ngplatform/sdk/dom";
import { STYLE as TABLE_STYLE } from "../object-table/style.js";
import { NETWORKS_PANEL } from "./manifest.js";
import { Networks } from "./model.js";
import { legend, renderPanel } from "./panel.js";
import { NETWORKS_STYLE } from "./style.js";

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const style = document.createElement("style");
    style.textContent = TABLE_STYLE + NETWORKS_STYLE;
    document.head.append(style);
    const model = new Networks(ctx);

    // Over the picture: what the colours mean, and the few things wanted beside it.
    const key = region(() => legend(model), { class: "nw-legend" });
    const speed = el("span");
    const run = button("Pause", () => model.view.toggle(), "Space");
    const tools = el("div", { class: "nw-tools" }, run, button("Fit", () => model.view.fit(), "F"), button("Full screen", () => model.view.whole(), "Escape ends it"), button("Hide", () => model.hideView(), "The network stays open in its panel"));
    model.view.element.append(key, tools);
    const drop = ctx.ui.statusItem(speed, { order: 60, label: "The network's layout" });
    const follow = () => {
      const { data, look, view } = model;
      key.update(JSON.stringify([data?.name, data?.points.rows, look.legend, look.colour, look.size, look.points?.picks]) as never);
      run.textContent = view.running ? "Pause" : "Run";
      run.hidden = look.places !== undefined;
      speed.textContent = data !== undefined && model.showing && view.running ? `layout ${Math.round(100 * view.progress)} %${view.speed > 0 ? `, ${Math.round(view.speed)} steps/s` : ""}` : "";
    };
    follow();
    model.again();

    ctx.ui.panel(NETWORKS_PANEL, (host) => renderPanel(ctx, model, host));
    ctx.commands.register("networks.show", () => ctx.ui.showPanel(NETWORKS_PANEL));
    ctx.commands.register("networks.fit", () => model.view.fit());
    ctx.commands.register("networks.run", () => model.view.toggle());
    const offs = [model.onChanged(follow), ctx.viewer.onLayersChanged(() => model.again()), ctx.state.onChanged(() => model.restore()), drop];
    ctx.subscriptions.push(() => {
      offs.forEach((off) => off());
      model.dispose();
      style.remove();
    });
  },
};
