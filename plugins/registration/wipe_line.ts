/**
 * The line between two images compared side by side, over each 2-D view: a
 * handle drags it (or the arrow keys move it), and the images' names stand
 * either side of it.  It only says where it is put; ./plugin.ts keeps it.
 */
import type { Disposer, PlatformContext } from "@ngplatform/sdk";
import { el } from "@ngplatform/sdk/dom";

interface Line {
  root: HTMLElement;
  handle: HTMLElement;
  left: HTMLElement;
  right: HTMLElement;
}

export class WipeLine {
  private readonly overlay: { element: HTMLElement; dispose(): void };
  private readonly lines = new Map<HTMLElement, Line>();
  private readonly offRendered: Disposer;
  private at = 0.5;
  private names: [string, string] = ["", ""];
  private endDrag: (() => void) | undefined;

  /** `onMove` gets the line's place, 0 to 1 across a view: `done` when it is let go. */
  constructor(
    private readonly ctx: PlatformContext,
    private readonly onMove: (at: number, done: boolean) => void,
  ) {
    this.overlay = ctx.ui.overlay();
    this.offRendered = ctx.viewer.onRendered(() => this.place());
  }

  /** Puts the line at `at`, with the names of the images left and right of it. */
  set(at: number, names: [string, string]): void {
    if (this.endDrag === undefined) this.at = at;
    this.names = names;
    this.place();
  }

  private place(): void {
    const origin = this.overlay.element.getBoundingClientRect();
    const panels = this.ctx.viewer.panels().filter((p) => p.kind === "2d");
    for (const [element, line] of this.lines) {
      if (panels.some((p) => p.element === element)) continue;
      line.root.remove();
      this.lines.delete(element);
    }
    for (const { element } of panels) {
      let line = this.lines.get(element);
      if (line === undefined) this.lines.set(element, (line = this.make(element)));
      const r = element.getBoundingClientRect();
      const { style } = line.root;
      style.left = `${r.left - origin.left}px`;
      style.top = `${r.top - origin.top}px`;
      style.width = `${r.width}px`;
      style.height = `${r.height}px`;
      style.setProperty("--at", `${100 * this.at}%`);
      line.handle.setAttribute("aria-valuenow", String(Math.round(100 * this.at)));
      if (line.left.textContent !== this.names[0]) line.left.textContent = this.names[0];
      if (line.right.textContent !== this.names[1]) line.right.textContent = this.names[1];
    }
  }

  private make(panel: HTMLElement): Line {
    const handle = el("div", {
      class: "rg-wipe-handle",
      role: "slider",
      tabindex: "0",
      "aria-label": "Line between the two images",
      "aria-valuemin": "0",
      "aria-valuemax": "100",
    });
    const left = el("span", { class: "rg-wipe-left" });
    const right = el("span", { class: "rg-wipe-right" });
    const root = el("div", { class: "rg-wipe" }, el("div", { class: "rg-wipe-line" }), left, right, handle);
    const move = (at: number, done: boolean) => {
      this.at = Math.min(1, Math.max(0, at));
      this.place();
      this.onMove(this.at, done);
    };
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      handle.focus();
      handle.setPointerCapture(e.pointerId);
      const to = (event: PointerEvent, done: boolean) => {
        const r = panel.getBoundingClientRect();
        if (r.width > 0) move((event.clientX - r.left) / r.width, done);
      };
      const onDrag = (event: PointerEvent) => to(event, false);
      const end = () => {
        handle.removeEventListener("pointermove", onDrag);
        handle.removeEventListener("pointerup", up);
        handle.removeEventListener("pointercancel", cancel);
        this.endDrag = undefined;
      };
      const up = (event: PointerEvent) => {
        end();
        to(event, true);
      };
      const cancel = () => {
        end();
        move(this.at, true);
      };
      this.endDrag = end;
      handle.addEventListener("pointermove", onDrag);
      handle.addEventListener("pointerup", up);
      handle.addEventListener("pointercancel", cancel);
    });
    handle.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 0.1 : 0.02;
      const to = e.key === "ArrowLeft" ? this.at - step : e.key === "ArrowRight" ? this.at + step : e.key === "Home" ? 0 : e.key === "End" ? 1 : undefined;
      if (to === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      move(to, true);
    });
    this.overlay.element.append(root);
    return { root, handle, left, right };
  }

  dispose(): void {
    this.endDrag?.();
    this.offRendered();
    this.overlay.dispose();
    this.lines.clear();
  }
}
