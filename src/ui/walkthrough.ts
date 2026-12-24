/**
 * A short walk through the window for someone new: Show me round, from the ?
 * beside the GitHub logo, the Help menu or the palette.  It never starts by
 * itself.  Each step rings the control it is about, opening the panel that
 * holds it, and the last offers the page as it is or an example.  Loaded the
 * first time it is asked for.
 *
 * It is a sheet as the others are (Escape closes it, Tab stays in it), but a
 * click outside does not close it: people press what is ringed.
 */
import { h, iconButton } from "./dom.js";
import { prefs } from "./docks.js";
import { showSheet } from "./overlays.js";
import type { Workbench } from "./workbench.js";

export interface Step {
  title: string;
  text: string;
  /** What it rings: the first of these on screen.  None: the card is in the middle. */
  target?: string;
  /** The panel of the left column it is about, open during the step. */
  panel?: string;
}

/** The steps, for a mouse or for fingers. */
export function steps(touch: boolean): Step[] {
  return [
    {
      title: "Open data",
      text: "Open a link here, or a file or folder on your computer. You can also drop files anywhere on the window. Files are read where they are, not uploaded.",
      target: '.topbar button[aria-label="Open"]',
    },
    {
      title: "Layers",
      text: "Each image or other data you open has a row here. The eye shows or hides it. Click the row for its colours and other settings.",
      target: "#dock-left",
      panel: "layers",
    },
    {
      title: "The views",
      text:
        "Three slices through the data, at right angles to each other, and one view in 3-D. " +
        (touch
          ? "In a slice, slide one finger to go through the data, two to move it, and pinch to zoom. In the 3-D view, slide one finger to turn it."
          : "In a slice, scroll to go through the data, drag to move it, and hold Ctrl and scroll to zoom. In the 3-D view, drag to turn it."),
      target: ".engine-host",
    },
    {
      title: "Plugins",
      text: "Tools for measuring, segmenting, comparing and more are here. Turn one on and it opens beside the layers.",
      target: "#dock-left",
      panel: "plugins",
    },
    {
      title: "Save and share",
      text: "Share copies a link to what you see, which opens the same view for someone else. Files on your computer are not in the link. The camera, further right, saves a picture or a movie.",
      target: '.topbar button[aria-label="Share"]',
    },
    { title: "Where to start", text: "Go on with the page as it is, or open an example to try." },
  ];
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Between the card and what it is about, and the edge of the window. */
const GAP = 12;
const EDGE = 8;

/**
 * Where the card goes: below what it is about, else to its right, left or
 * above it, wherever it fits whole; else over its lower part; and in the
 * middle of the window when it is about nothing in particular.
 */
export function cardPlace(about: Box | undefined, card: { width: number; height: number }, view: { width: number; height: number }): { left: number; top: number } {
  const within = (v: number, size: number, room: number) => Math.max(EDGE, Math.min(v, room - size - EDGE));
  const at = (left: number, top: number) => ({ left: within(left, card.width, view.width), top: within(top, card.height, view.height) });
  if (about === undefined) return at((view.width - card.width) / 2, (view.height - card.height) / 3);
  const right = about.left + about.width;
  const bottom = about.top + about.height;
  if (bottom + GAP + card.height + EDGE <= view.height) return at(about.left, bottom + GAP);
  if (right + GAP + card.width + EDGE <= view.width) return at(right + GAP, about.top + GAP);
  if (about.left - GAP - card.width >= EDGE) return at(about.left - GAP - card.width, about.top + GAP);
  if (about.top - GAP - card.height >= EDGE) return at(about.left, about.top - GAP - card.height);
  return at(about.left + (about.width - card.width) / 2, bottom - card.height - GAP);
}

let close: (() => void) | undefined;

export function startWalkthrough(wb: Pick<Workbench, "docks" | "examples" | "run">): void {
  close?.();
  const list = steps(window.matchMedia?.("(pointer: coarse)").matches ?? false);
  let step = 0;

  // The left column as it was, put back between the steps that need it and at the end.
  const { docks } = wb;
  const before = { tab: docks.selected("left"), collapsed: docks.isCollapsed("left") };
  const kept = ["left.tab", "left.collapsed"].map((key) => [key, prefs.get(key)] as const);
  const putBack = () => {
    if (before.tab !== undefined && docks.selected("left") !== before.tab) docks.show(before.tab);
    docks.setCollapsed("left", before.collapsed, false);
    for (const [key, value] of kept) if (value !== null) prefs.set(key, value);
  };

  const title = h("h2", { class: "sheet-title", id: "walk-title" });
  const text = h("p", { class: "walk-text" });
  const examples = h("div", { class: "examples" });
  const count = h("span", { class: "detected" });
  const back = h("button", { class: "btn", type: "button", onclick: () => go(step - 1) }, "Back") as HTMLButtonElement;
  const next = h("button", { class: "btn primary", type: "button", onclick: () => (step === list.length - 1 ? close?.() : go(step + 1)) }) as HTMLButtonElement;
  const ring = h("div", { class: "walk-ring", "aria-hidden": "true" });
  const card = h(
    "div",
    { class: "sheet walk-card", role: "dialog", "aria-labelledby": "walk-title" },
    h("div", { class: "sheet-head" }, title, iconButton("close", "Close", () => close?.())),
    h("div", { class: "sheet-body" }, h("div", { "aria-live": "polite" }, text), examples),
    h("div", { class: "sheet-foot" }, count, back, next),
  );

  const target = () => {
    const selector = list[step].target;
    const box = selector === undefined ? undefined : document.querySelector(selector)?.getBoundingClientRect();
    return box !== undefined && box.width > 0 && box.height > 0 ? box : undefined;
  };
  const place = () => {
    const about = target();
    const view = { width: window.innerWidth, height: window.innerHeight };
    ring.hidden = about === undefined;
    card.parentElement?.classList.toggle("walk-plain", about === undefined);
    if (about !== undefined) {
      // Round the control, and inside the window where the control reaches its edge.
      const left = Math.max(1, about.left - 3);
      const top = Math.max(1, about.top - 3);
      Object.assign(ring.style, {
        left: `${left}px`,
        top: `${top}px`,
        width: `${Math.min(view.width - 1, about.right + 3) - left}px`,
        height: `${Math.min(view.height - 1, about.bottom + 3) - top}px`,
      });
    }
    const at = cardPlace(about, { width: card.offsetWidth, height: card.offsetHeight }, view);
    card.style.left = `${at.left}px`;
    card.style.top = `${at.top}px`;
  };

  // A panel opening or a window resized moves what is ringed.
  const moved = typeof ResizeObserver === "function" ? new ResizeObserver(place) : undefined;
  const go = (to: number) => {
    step = to;
    const { title: name, text: words, panel, target: selector } = list[step];
    if (panel !== undefined) docks.show(panel);
    else putBack();
    title.textContent = name;
    text.textContent = words;
    const last = step === list.length - 1;
    examples.hidden = !last;
    examples.replaceChildren(
      ...(last ? wb.examples.list().filter((e) => e.listed !== false) : []).map((example) =>
        h(
          "div",
          { class: "example" },
          h("span", { class: "title" }, example.title),
          h("span", { class: "desc" }, example.description),
          h(
            "button",
            {
              class: "btn outline",
              type: "button",
              "aria-label": `Open ${example.title}`,
              onclick: () => {
                close?.();
                wb.run("workspace.example", { id: example.id });
              },
            },
            "Open",
          ),
        ),
      ),
    );
    count.textContent = `${step + 1} of ${list.length}`;
    next.textContent = last ? "Go to the page" : "Next";
    // Back is not there on the first step: the keyboard, if on it, goes to Next.
    back.disabled = step === 0;
    if (!card.contains(document.activeElement) || document.activeElement === back && back.disabled) next.focus({ preventScroll: true });
    moved?.disconnect();
    const about = selector === undefined ? null : document.querySelector(selector);
    if (about !== null) moved?.observe(about);
    moved?.observe(card);
    place();
  };

  const closed = showSheet(card, () => {
    window.removeEventListener("resize", place);
    moved?.disconnect();
    close = undefined;
    putBack();
  });
  close = closed;
  // Under the card: what takes the clicks outside it, and the ring, whose shadow dims the rest.
  card.parentElement!.classList.add("walk");
  card.before(h("div", { class: "walk-veil" }), ring);
  window.addEventListener("resize", place);
  go(0);
  next.focus({ preventScroll: true });
}
