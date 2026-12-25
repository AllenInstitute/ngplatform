/** The Slab panel: which image, in which views, how thick, and the value shown. */
import type { Disposer, PlatformContext } from "@ngplatform/sdk";
import { checkbox, el, emptyState, field, info, region, select, slider } from "@ngplatform/sdk/dom";
import { FollowSelection } from "@ngplatform/sdk/follow";
import { lengthUnit, physicalText } from "@ngplatform/sdk/format";
import { HOW, type How, type Slabs, voxelsFor } from "./slabs.js";

export function renderSlabPanel(ctx: PlatformContext, slabs: Slabs, host: HTMLElement): Disposer {
  let chosen = "";
  /** What is asked for before there is a slab, and once the last is taken away. */
  let how: How = "max";
  const thick = new Map<string, number>();
  let problem = "";
  const current = () => {
    const images = slabs.images();
    if (!images.includes(chosen)) {
      const selected = ctx.workspace.selectedLayer();
      const of = slabs.layers.find((l) => l.visible && images.some((n) => slabs.of(n).get(l.slab.axis) === l));
      chosen = selected !== undefined && images.includes(selected) ? selected : ((of && images.find((n) => slabs.of(n).get(of.slab.axis) === of)) ?? images[0] ?? "");
    }
    const views = chosen === "" ? [] : slabs.views(chosen);
    const there = chosen === "" ? new Map() : slabs.of(chosen);
    const first = [...there.values()][0];
    if (first !== undefined) {
      how = first.slab.how;
      const v = views.find((x) => x.axis === first.slab.axis);
      if (v !== undefined) thick.set(chosen, first.slab.voxels * v.voxel);
    }
    const least = Math.min(...views.map((v) => v.voxel));
    const most = Math.max(...views.map((v) => v.voxel * v.count));
    // To begin with, about ten voxels.
    const mm = thick.get(chosen) ?? (Number.isFinite(least) ? Number((10 * least).toPrecision(2)) : 1);
    return { images, chosen, views, on: views.filter((v) => there.has(v.axis)).map((v) => v.axis), how, mm, least, most };
  };
  const set = (axes: string[], mm: number, value: How) => {
    how = value;
    thick.set(chosen, mm);
    problem = "";
    void slabs.set(chosen, axes, mm, value).catch((e) => {
      problem = `Could not make the slab: ${(e as Error).message}`;
      draw();
    });
    draw();
  };
  const page = region((s: ReturnType<typeof current> & { problem: string; unit: boolean }) => {
    if (s.images.length === 0) return emptyState("A slab is taken through a 3-D image with one channel and one time point. Open one first.", { label: "Open data…", run: () => void ctx.commands.invoke("dataset.add") });
    // Thickness in the unit that suits the image, 1 mm being a step's name where it has no unit.
    const [unit, per] = s.unit ? lengthUnit(s.most / 4) : ["voxels", s.least];
    const step = Number((s.least / per).toPrecision(2));
    const tilted = s.views.filter((v) => s.on.includes(v.axis) && v.tilt > 1);
    return [
      field("Image", select(s.images.map((n) => [n, n]), s.chosen, (v) => { follow.chosen(); chosen = v; draw(); }, "Image")),
      el(
        "div",
        { class: "field" },
        el("span", {}, "Shown in"),
        el("div", { class: "stack" }, ...s.views.map((v) =>
          checkbox(`the ${v.title} view`, s.on.includes(v.axis), (on) => set(on ? [...s.on, v.axis] : s.on.filter((a) => a !== v.axis), s.mm, s.how)))),
      ),
      field("Value", select(HOW.map(([id, name]) => [id, name]), s.how, (v) => set(s.on, s.mm, v as How), "Value through the slab")),
      field(`Thickness, ${unit}`, slider(s.mm / per, { min: step, max: Number((Math.min(s.most, 200 * s.least) / per).toPrecision(3)), step, label: `Thickness, ${unit}`, onchange: (v) => set(s.on, v * per, s.how) })),
      s.on.length === 0
        ? el("p", { class: "hint" }, "Tick a view to show the slab in it.")
        : el("p", { class: "hint" }, `${s.views.filter((v) => s.on.includes(v.axis)).map((v) => {
            const n = voxelsFor(s.mm, v.voxel, v.count);
            return `${v.title}: ${n} ${n === 1 ? "section" : "sections"}${s.unit ? `, ${physicalText(n * v.voxel)}` : ""}`;
          }).join("; ")}, half in front of the section and half behind.`, info("Zoomed out, the views read a coarser level, whose voxels are averages already: a small bright thing is then less bright than at full detail. Zoom in for the exact values.", "About the values")),
      tilted.length > 0 ? el("p", { class: "hint" }, `The slab is along the image's own axis, ${Math.round(Math.max(...tilted.map((v) => v.tilt)))}° from the way the view looks.`) : null,
      s.problem ? el("p", { class: "hint error", role: "alert" }, s.problem) : null,
    ];
  }, { class: "stack" });
  const follow = new FollowSelection(ctx, (name) => slabs.images().includes(name), () => ((chosen = follow.layer() ?? chosen), draw()));
  const draw = () => page.update({ ...current(), problem, unit: ctx.viewer.hasUnit?.() !== false });
  host.replaceChildren(page);
  const offs = [slabs.onChange(draw), ctx.viewer.onLayersChanged(draw)];
  draw();
  return () => {
    offs.forEach((off) => off());
    follow.dispose();
  };
}
