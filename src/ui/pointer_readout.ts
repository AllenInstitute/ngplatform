/**
 * The pointer's position over the views, after the position's copy button:
 * Neuroglancer writes it as one line of text ("x 12  y 34  z 5"), in the
 * global coordinates, without units.  Shown here as readouts, each value
 * with its dimension's unit after a 1 px line, the units read from the
 * position bar's own scale fields beside it ("mm", "4nm", as it shows them
 * in brackets).  Additive: Neuroglancer's element is left as it is (hidden
 * by the stylesheet) and this one follows it.  After it, what the layers hold
 * there: the selected layer first, three at most.
 */
import { el, readout } from "../sdk/dom.js";

/** "x 12  y 34  z 5" as names and values; anything else as nothing. */
export function parsePointerText(text: string): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  for (const part of text.trim().split(/\s{2,}/)) {
    const m = /^(\S+)\s+(\S+)$/.exec(part);
    if (m === null) return [];
    out.push({ name: m[1], value: m[2].replace(/^-/, "−") });
  }
  return out;
}

/** A layer's value as Neuroglancer tells it, as a short text; undefined where it has none. */
export function valueText(value: unknown, colour = false): string | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const { key, value: inner, label } = value as { key?: unknown; value?: unknown; label?: unknown };
    const id = valueText(key ?? inner, colour);
    return typeof label === "string" && label !== "" ? `${id === undefined ? "" : `${id} `}${label}` : id;
  }
  if (Array.isArray(value)) return value.length === 0 ? undefined : value.length === 1 ? valueText(value[0], colour) : value.slice(0, 4).map((v) => valueText(v) ?? "–").join(" ");
  if (typeof value === "number") return colour ? [0, 8, 16].map((s) => (value >>> s) & 255).join(" ") : Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(5)));
  if (typeof value === "string" || typeof value === "bigint") return String(value) || undefined;
  return undefined;
}

export interface UnderPointer {
  /** Where it is, in whole steps; else as Neuroglancer writes it. */
  place?(): { name: string; value: string }[] | undefined;
  /** Each layer's name and value there, the most wanted first. */
  values(): { name: string; text: string }[];
  onChanged(callback: () => void): () => void;
}

/** Follows Neuroglancer's pointer position under `host` (the views); returns a function that stops. */
export function pointerReadout(host: HTMLElement, under?: UnderPointer): () => void {
  const out = el("div", { class: "pointer-readout", "aria-hidden": "true" });
  let widget: Element | null = null;
  let follow: MutationObserver | undefined;

  /** Each dimension's unit, by name, from the position bar's scale fields. */
  const units = (): Map<string, string> => {
    const map = new Map<string, string>();
    for (const d of host.querySelectorAll(".neuroglancer-position-dimension")) {
      const name = d.querySelector<HTMLInputElement>(".neuroglancer-position-dimension-name")?.value;
      const unit = d.querySelector<HTMLInputElement>(".neuroglancer-position-dimension-scale")?.value;
      if (name) map.set(name, unit ?? "");
    }
    return map;
  };

  const render = () => {
    const written = parsePointerText(widget?.textContent ?? "");
    const parts = written.length === 0 ? written : (under?.place?.()?.map(({ name, value }) => ({ name, value: value.replace(/^-/, "−") })) ?? written);
    const unitOf = units();
    out.replaceChildren(
      ...parts.map(({ name, value }) => el("span", { class: "pointer-dim" }, el("span", { class: "pointer-name" }, name), " ", readout(value, unitOf.get(name) || undefined))),
      ...(parts.length === 0 ? [] : (under?.values() ?? []).slice(0, 3)).map(({ name, text }) => el("span", { class: "pointer-dim pointer-value", title: name }, el("span", { class: "pointer-name" }, name), " ", readout(text))),
    );
  };

  const attach = () => {
    if (widget?.isConnected) return;
    follow?.disconnect();
    widget = host.querySelector(".neuroglancer-mouse-position-widget");
    if (widget === null) return;
    widget.after(out);
    follow = new MutationObserver(render);
    follow.observe(widget, { childList: true, characterData: true, subtree: true });
    render();
  };

  const off = under?.onChanged(render);

  // The viewer's DOM is built (and may be built again) after the shell: found when it appears.
  const watch = new MutationObserver(attach);
  watch.observe(host, { childList: true, subtree: true });
  attach();
  return () => {
    watch.disconnect();
    follow?.disconnect();
    off?.();
    out.remove();
  };
}
