/** A column played through: a window moves along it, and only what lies in the window is shown. */
import { button, el } from "@ngplatform/sdk/dom";
import type { Networks } from "./model.js";

const STEP = 100;
/** From end to end, in this many milliseconds. */
const WHOLE = 15000;

export class Timeline {
  private playing: { which: "points" | "links"; key: string; timer: ReturnType<typeof setInterval> } | undefined;
  /** What is playing, and what stops it: the same element throughout, as the charts are drawn again each time the range moves. */
  readonly element: HTMLElement;
  private readonly name = el("span", { class: "nw-grow" });
  constructor(private readonly model: Networks) {
    this.element = el("div", { class: "row", hidden: true }, this.name, button("Stop", () => this.stop(), undefined, "btn small primary"));
  }

  key(): string {
    return this.playing === undefined ? "" : `${this.playing.which}|${this.playing.key}`;
  }

  /** For a column's chart; none while it plays. */
  button(which: "points" | "links", key: string): HTMLButtonElement | null {
    return this.key() === `${which}|${key}` ? null : button("Play", () => this.play(which, key), "Moves the range chosen along the column; without one, a tenth of it");
  }

  play(which: "points" | "links", key: string): void {
    this.stop();
    const { model } = this;
    const table = which === "points" ? model.data?.points : model.data?.linkTable;
    const c = table?.column(key);
    if (c?.kind !== "number") return;
    let [lo, hi] = [Infinity, -Infinity];
    for (const v of c.values) if (Number.isFinite(v)) [lo, hi] = [Math.min(lo, v), Math.max(hi, v)];
    if (!(hi > lo)) return;
    const now = model.look[which]?.ranges?.[key];
    const wide = now === undefined || now[1] - now[0] >= hi - lo ? (hi - lo) / 10 : now[1] - now[0];
    let at = now === undefined || now[1] >= hi ? lo : now[0];
    const data = model.data;
    const show = () => model.ask(which, { ranges: { ...model.look[which]?.ranges, [key]: [at, at + wide] } }, true);
    this.playing = {
      which,
      key,
      timer: setInterval(() => {
        if (model.data !== data) return this.stop();
        at += ((hi - lo) * STEP) / WHOLE;
        if (at + wide > hi) at = lo;
        show();
      }, STEP),
    };
    this.name.textContent = `Playing ${c.title}`;
    this.element.hidden = false;
    show();
  }

  stop(): void {
    if (this.playing === undefined) return;
    clearInterval(this.playing.timer);
    this.playing = undefined;
    this.element.hidden = true;
    // Where it stopped is what the link keeps.
    if (this.model.data !== undefined) this.model.save();
    this.model.changed();
  }
  dispose(): void {
    if (this.playing !== undefined) clearInterval(this.playing.timer);
    this.playing = undefined;
  }
}
