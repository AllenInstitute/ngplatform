/**
 * The bookmarks over a view's bottom left: a bar (Play or Pause, Keep this
 * view, which of how many, folding the pictures away) that never moves, and
 * above it a card for each view kept, its picture and name.  A press goes
 * there; a drag puts it elsewhere in the order; its menu (the button that
 * appears on it, a right press) renames, replaces, moves or deletes it, or
 * has it bring back the layers shown too.  Before the first view is kept
 * there is only Keep this view.
 */
import { button, el, icon, iconButton, roving } from "@ngplatform/sdk/dom";
import type { Bookmark } from "./state.js";

export interface StripActions {
  go(id: string): void;
  rename(id: string, name: string): void;
  update(id: string): void;
  /** Whether going there brings back which layers are shown. */
  keepLayers(id: string, keep: boolean): void;
  /** Puts it before the one at `to` in the order shown (the count of them for the end). */
  move(id: string, to: number): void;
  remove(id: string): void;
  keep(): void;
  playPause(): void;
  fold(folded: boolean): void;
}

export interface StripShown {
  bookmarks: readonly Bookmark[];
  /** The bookmark last gone to, and whether the views stand there still (or are on their way). */
  current: { id: string; there: boolean } | undefined;
  playing: boolean;
  folded: boolean;
  /** Names without their pictures: a view with little height. */
  compact: boolean;
  /** Little width: Keep this view as its icon, once there is more in the bar. */
  narrow: boolean;
}

/** A press that moves less than this (px) is a click. */
const DRAG_FROM = 5;

export class BookmarkStrip {
  readonly element: HTMLElement;
  private readonly list: HTMLElement;
  private readonly bar: HTMLElement;
  /** Where a card being dragged would go. */
  private readonly marker = el("div", { class: "view-aids-marker", hidden: true });
  /** What the cards and the bar were last drawn from, and the card marked as shown. */
  private drawn = "";
  private drawnBar = "";
  private marked: string | undefined;
  private shown: StripShown | undefined;
  private menu: HTMLElement | undefined;
  /** A card being dragged or renamed: the strip is not drawn anew under it. */
  private busy = false;
  private endDrag: (() => void) | undefined;
  private readonly closeMenuOnOutside = (e: Event) => {
    if (this.menu && !this.menu.contains(e.target as Node)) this.closeMenu();
  };

  constructor(private readonly actions: StripActions) {
    this.list = el("div", { class: "view-aids-views", role: "toolbar", "aria-label": "Bookmarks" });
    this.bar = el("div", { class: "view-aids-bar" });
    this.element = el("div", { class: "view-aids-strip view-aids-control over-3d" }, this.list, this.bar);
    roving(this.list, { items: () => this.cards(), orientation: "horizontal", tabStop: true });
    // The wheel moves along the cards: most mice scroll one way only.
    this.list.addEventListener("wheel", (e) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault();
      this.list.scrollLeft += e.deltaY;
    }, { passive: false });
  }

  private cards(): HTMLElement[] {
    return [...this.list.querySelectorAll<HTMLElement>(".view-aids-go")];
  }

  /** Shows the bookmarks (drawn again only when something shown changed). */
  update(shown: StripShown): void {
    this.shown = shown;
    if (this.busy) return;
    const { bookmarks, current, playing, folded, compact, narrow } = shown;
    const bar = JSON.stringify([bookmarks.length, current && bookmarks.findIndex((b) => b.id === current.id), playing, folded, narrow]);
    if (bar !== this.drawnBar) {
      this.drawnBar = bar;
      this.drawBar(shown);
    }
    this.list.hidden = folded || bookmarks.length === 0;
    this.list.classList.toggle("compact", compact);
    const cards = JSON.stringify([bookmarks.map((b) => [b.id, b.name, b.thumbnail?.length ?? 0, b.thumbnail?.slice(-24), b.layers !== undefined]), folded]);
    const anew = cards !== this.drawn;
    if (anew) {
      this.drawn = cards;
      const active = document.activeElement;
      const focused = this.list.contains(active) ? (active as HTMLElement).closest<HTMLElement>("[data-id]")?.dataset.id : undefined;
      const scroll = this.list.scrollLeft;
      this.list.replaceChildren(...(folded ? [] : bookmarks.map((b, i) => this.card(b, i))), this.marker);
      this.list.scrollLeft = scroll;
      const go = this.cards();
      const of = (id: string | undefined) => go.find((c) => c.parentElement!.dataset.id === id);
      const stop = of(focused) ?? of(current?.id) ?? go[0];
      for (const c of go) c.setAttribute("tabindex", c === stop ? "0" : "-1");
      if (focused !== undefined) of(focused)?.focus({ preventScroll: true });
    }
    // Which is shown is marked in place, so the second press of a double click finds the card it began on.
    const here = current?.there ? current.id : undefined;
    if (!anew && here === this.marked) return;
    this.marked = here;
    for (const card of this.list.querySelectorAll<HTMLElement>(".view-aids-view")) {
      const on = card.dataset.id === here;
      card.classList.toggle("current", on);
      const go = card.querySelector(".view-aids-go")!;
      if (on) go.setAttribute("aria-current", "true");
      else go.removeAttribute("aria-current");
      if (on) this.reveal(card);
    }
  }

  /** Scrolls the list (never the page) so a card shows whole. */
  private reveal(card: HTMLElement): void {
    const { offsetLeft: left, offsetWidth: width } = card;
    if (left < this.list.scrollLeft) this.list.scrollLeft = left;
    else if (left + width > this.list.scrollLeft + this.list.clientWidth) this.list.scrollLeft = left + width - this.list.clientWidth;
  }

  private drawBar({ bookmarks, current, playing, folded, narrow }: StripShown): void {
    const n = bookmarks.length;
    const at = current === undefined ? -1 : bookmarks.findIndex((b) => b.id === current.id);
    const active = this.bar.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.part : undefined;
    const worded = (part: string, name: Parameters<typeof icon>[0], label: string, title: string, run: () => void) => {
      const b = button(label, run, title, "btn outline small");
      b.prepend(icon(name));
      b.dataset.part = part;
      return b;
    };
    const parts: HTMLElement[] = [];
    if (n > 1 || playing) {
      const play = playing
        ? worded("play", "pause", "Pause", "Pause the tour here (so does a click, a scroll or a key in the views)", () => this.actions.playPause())
        : worded("play", "play", "Play", "Go through the views in order, resting at each", () => this.actions.playPause());
      play.classList.toggle("on", playing);
      parts.push(play);
    }
    const keep = worded("keep", "bookmark", "Keep this view", "Keeps the position, zoom, turn and layout, with a picture, in the scene and its link; press the picture to come back", () => this.actions.keep());
    if (narrow && n > 1) {
      keep.replaceChildren(icon("bookmark"));
      keep.classList.add("icon");
      keep.title = `Keep this view: ${keep.title.charAt(0).toLowerCase()}${keep.title.slice(1)}`;
      keep.setAttribute("aria-label", "Keep this view");
    }
    parts.push(keep);
    if (n > 0) {
      parts.push(el("span", { class: "view-aids-count" }, at < 0 || n === 1 ? `${n} view${n === 1 ? "" : "s"}` : narrow ? `${at + 1}/${n}` : `${at + 1} of ${n}`));
      parts.push(iconButton("chevron-down", folded ? "Show the views kept" : "Fold the views away", () => this.actions.fold(!folded), { "data-part": "fold", "aria-expanded": folded ? "false" : "true" }));
    }
    this.bar.replaceChildren(...parts);
    if (active !== undefined) this.bar.querySelector<HTMLElement>(`[data-part="${active}"]`)?.focus();
  }

  private card(b: Bookmark, i: number): HTMLElement {
    const go = el(
      "button",
      {
        class: "view-aids-go",
        type: "button",
        title: `Go to ${b.name}${b.layers ? ", with the layers shown then" : ""}. Drag to reorder; double-click the name to rename.`,
        "aria-label": `Bookmark ${i + 1}: ${b.name}`,
        "aria-keyshortcuts": "F2 Delete Alt+ArrowLeft Alt+ArrowRight",
      },
      el("span", { class: "view-aids-picture" }, b.thumbnail ? el("img", { src: b.thumbnail, alt: "", draggable: "false" }) : icon("bookmark")),
      el("span", { class: "view-aids-name" }, b.layers ? icon("layers") : null, el("span", {}, b.name)),
    );
    const more = iconButton("more", `More for ${b.name}`, () => this.openMenu(b.id, more), { class: "btn icon view-aids-more", tabindex: -1, "aria-haspopup": "menu" });
    const card = el("div", { class: "view-aids-view", "data-id": b.id }, go, more);
    go.addEventListener("click", () => this.actions.go(b.id));
    go.querySelector(".view-aids-name")!.addEventListener("dblclick", () => this.edit(b.id));
    card.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.openMenu(b.id, go);
    });
    go.addEventListener("pointerdown", (e) => this.pressed(e, b.id, card));
    go.addEventListener("keydown", (e) => {
      const at = this.shown!.bookmarks.findIndex((x) => x.id === b.id);
      if (e.key === "F2") this.edit(b.id);
      else if (e.key === "Delete") this.actions.remove(b.id);
      else if (e.altKey && e.key === "ArrowLeft" && at > 0) this.actions.move(b.id, at - 1);
      else if (e.altKey && e.key === "ArrowRight" && at < this.shown!.bookmarks.length - 1) this.actions.move(b.id, at + 2);
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    return card;
  }

  // ---------------------------------------------------------- reordering

  private pressed(down: PointerEvent, id: string, card: HTMLElement): void {
    // A finger scrolls the list; the menu moves cards then.
    if (down.button !== 0 || down.pointerType === "touch" || this.busy) return;
    const items = [...this.list.querySelectorAll<HTMLElement>(".view-aids-view")];
    if (items.length < 2) return;
    let to: number | undefined;
    const move = (e: PointerEvent) => {
      if (to === undefined) {
        if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < DRAG_FROM) return;
        this.busy = true;
        card.classList.add("dragged");
        this.list.classList.add("dragging");
      }
      const box = this.list.getBoundingClientRect();
      if (e.clientX < box.left + 16) this.list.scrollLeft -= 12;
      else if (e.clientX > box.right - 16) this.list.scrollLeft += 12;
      const x = e.clientX - box.left + this.list.scrollLeft;
      const after = items.findIndex((c) => x < c.offsetLeft + c.offsetWidth / 2);
      to = after < 0 ? items.length : after;
      const last = items[items.length - 1];
      this.marker.hidden = false;
      this.marker.style.left = `${to < items.length ? items[to].offsetLeft - 3 : last.offsetLeft + last.offsetWidth + 1}px`;
    };
    const finish = (drop: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      this.endDrag = undefined;
      if (to === undefined) return;
      this.busy = false;
      this.drawn = "";
      this.marker.hidden = true;
      card.classList.remove("dragged");
      this.list.classList.remove("dragging");
      const from = items.indexOf(card);
      // The click that ends a drag is not a press of the card.
      const swallow = (e: Event) => e.stopPropagation();
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallow, true), 0);
      if (drop && to !== from && to !== from + 1) this.actions.move(id, to);
      else if (this.shown) this.update(this.shown);
    };
    const up = () => finish(true);
    const cancel = () => finish(false);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      finish(false);
    };
    this.endDrag = cancel;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
  }

  // ------------------------------------------------------------ renaming

  /** The name typed in its place on the card: Enter or leaving it keeps it, Escape does not. */
  edit(id: string): void {
    const card = this.list.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
    const b = this.shown?.bookmarks.find((x) => x.id === id);
    if (card === null || b === undefined || this.busy) return;
    this.busy = true;
    const input = el("input", { type: "text", class: "text-input view-aids-rename", "aria-label": "Name", maxlength: 80 });
    input.value = b.name;
    let open = true;
    const done = (keep: boolean, refocus: boolean) => {
      if (!open) return;
      open = false;
      this.busy = false;
      this.drawn = "";
      const name = input.value.trim();
      input.remove();
      if (keep && name !== "" && name !== b.name) this.actions.rename(id, name);
      if (this.shown) this.update(this.shown);
      if (refocus) this.list.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"] .view-aids-go`)?.focus();
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key !== "Enter" && e.key !== "Escape") return;
      // (Else the key would go on to press the card it gives the focus to.)
      e.preventDefault();
      done(e.key === "Enter", true);
    });
    input.addEventListener("blur", () => done(true, false));
    card.append(input);
    input.focus();
    input.select();
  }

  // ------------------------------------------------------------ the menu

  private openMenu(id: string, anchor: HTMLElement): void {
    this.closeMenu();
    const list = this.shown?.bookmarks ?? [];
    const at = list.findIndex((b) => b.id === id);
    if (at < 0) return;
    const withLayers = list[at].layers !== undefined;
    const item = (label: string, run: () => void, attrs: Record<string, unknown> = {}) =>
      el(
        "button",
        {
          class: "menu-item",
          type: "button",
          role: "menuitem",
          tabindex: -1,
          ...attrs,
          onclick: () => {
            this.closeMenu();
            anchor.focus();
            run();
          },
        },
        label,
      );
    const menu = el(
      "div",
      { class: "menu view-aids-menu view-aids-control", role: "menu", "aria-label": `Bookmark ${list[at].name}` },
      item("Rename", () => this.edit(id)),
      item("Replace with this view", () => this.actions.update(id)),
      withLayers
        ? item("Leave the layers as they are", () => this.actions.keepLayers(id, false), { title: "Going there no longer changes which layers are shown" })
        : item("Bring back the layers shown now, too", () => this.actions.keepLayers(id, true), { title: "Going there also shows and hides the layers as they are now; layers added later are left alone" }),
      el("div", { class: "menu-sep", role: "separator" }),
      item("Move left", () => this.actions.move(id, at - 1), { disabled: at === 0 }),
      item("Move right", () => this.actions.move(id, at + 2), { disabled: at === list.length - 1 }),
      el("div", { class: "menu-sep", role: "separator" }),
      item("Delete", () => this.actions.remove(id), { class: "menu-item danger" }),
    );
    menu.addEventListener("keydown", (e) => {
      if (e.key === "Escape" || e.key === "Tab") {
        e.preventDefault();
        this.closeMenu();
        anchor.focus();
      }
    });
    roving(menu, { items: () => [...menu.querySelectorAll<HTMLElement>(".menu-item")], orientation: "vertical", typeahead: true });
    document.body.append(menu);
    const rect = anchor.getBoundingClientRect();
    const left = Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8);
    const top = rect.top - menu.offsetHeight - 4 >= 8 ? rect.top - menu.offsetHeight - 4 : Math.min(rect.bottom + 4, window.innerHeight - menu.offsetHeight - 8);
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;
    this.menu = menu;
    menu.querySelector<HTMLElement>(".menu-item")?.focus();
    window.addEventListener("pointerdown", this.closeMenuOnOutside, true);
  }

  private closeMenu(): void {
    this.menu?.remove();
    this.menu = undefined;
    window.removeEventListener("pointerdown", this.closeMenuOnOutside, true);
  }

  dispose(): void {
    this.endDrag?.();
    this.closeMenu();
    this.element.remove();
  }
}
