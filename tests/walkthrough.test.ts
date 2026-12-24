// @vitest-environment dom
/**
 * Show me round (src/ui/walkthrough.ts): its steps, the keyboard, the left
 * column put back as it was, and the two ways it ends.  That every step's
 * control exists in the shell is checked against the shell's own layout.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  // Neuroglancer's modules, which the shell imports, read WebGL's constants as they load.
  const constants = new Proxy(function () {}, { get: (t, k) => (typeof k === "string" && /^[A-Z][A-Z0-9_]*$/.test(k) ? 0x1000 : Reflect.get(t, k)) });
  Object.assign(globalThis, { WebGL2RenderingContext: constants, WebGLRenderingContext: constants });
});

import { EXAMPLES } from "../src/builtins/examples.js";
import { closeMenu, sheetIsOpen } from "../src/ui/overlays.js";
import { Shell } from "../src/ui/shell.js";
import { cardPlace, startWalkthrough, steps } from "../src/ui/walkthrough.js";

const view = { width: 1280, height: 800 };
const card = { width: 360, height: 200 };

describe("cardPlace", () => {
  it("puts the card below a control in the top bar", () => {
    expect(cardPlace({ left: 127, top: 7, width: 72, height: 28 }, card, view)).toEqual({ left: 127, top: 47 });
  });
  it("keeps it in the window at the right edge", () => {
    expect(cardPlace({ left: 1200, top: 7, width: 72, height: 28 }, card, view).left).toBe(1280 - 360 - 8);
  });
  it("puts it beside a column", () => {
    expect(cardPlace({ left: 0, top: 43, width: 300, height: 722 }, card, view)).toEqual({ left: 312, top: 55 });
  });
  it("lays it over the lower part of what fills the window, and of a column on a phone", () => {
    const over = cardPlace({ left: 0, top: 43, width: 281, height: 562 }, { width: 304, height: 230 }, { width: 320, height: 640 });
    expect(over).toEqual({ left: 8, top: 363 });
  });
  it("puts it in the middle when it is about nothing", () => {
    expect(cardPlace(undefined, card, view)).toEqual({ left: 460, top: 200 });
  });
});

describe("the walk", () => {
  let shell: Shell;
  let root: HTMLElement;
  const run = vi.fn();
  const docks = () => (shell as unknown as { docks: Parameters<typeof startWalkthrough>[0]["docks"] }).docks;
  const start = () => startWalkthrough({ docks: docks(), examples: { list: () => EXAMPLES } as never, run });
  const walk = () => document.querySelector<HTMLElement>(".walk-card");
  const title = () => walk()!.querySelector(".sheet-title")!.textContent;
  const button = (text: string) => [...walk()!.querySelectorAll("button")].find((b) => b.textContent === text)!;

  beforeEach(() => {
    localStorage.clear();
    run.mockClear();
    root = document.body.appendChild(document.createElement("div"));
    shell = new Shell(root);
    (shell as unknown as { wb: unknown }).wb = { run };
    for (const [id, name] of [["layers", "Layers"], ["plugins", "Plugins"]]) docks().addTab({ id, title: name, slot: "left", order: 1, render: () => {} });
  });
  afterEach(() => {
    if (walk() !== null) walk()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
    closeMenu();
    document.body.replaceChildren();
  });

  it("does not start by itself; the ? by the GitHub logo and the Help menu start it", () => {
    expect(walk()).toBeNull();
    const logo = root.querySelector('.topbar a[aria-label="ngplatform on GitHub"]')!;
    const help = logo.nextElementSibling as HTMLButtonElement;
    expect(help.getAttribute("aria-label")).toBe("Show me round");
    help.click();
    expect(run).toHaveBeenLastCalledWith("help.walkthrough");
    run.mockClear();
    root.querySelector<HTMLButtonElement>('.topbar button[aria-label="Help"]')!.click();
    document.querySelector<HTMLButtonElement>(".menu .menu-item")!.click();
    expect(run).toHaveBeenLastCalledWith("help.walkthrough");
  });

  it("points only at what is in the window", () => {
    for (const { target } of [...steps(false), ...steps(true)]) if (target !== undefined) expect(root.querySelector(target), target).not.toBeNull();
  });

  it("goes on and back, opening the panel a step is about, and says where it is", () => {
    start();
    expect([title(), walk()!.querySelector(".detected")!.textContent]).toEqual(["Open data", "1 of 6"]);
    expect(document.activeElement).toBe(button("Next"));
    expect(button("Back").disabled).toBe(true);
    const seen = [title()];
    for (let i = 0; i < 5; ++i) {
      button("Next").click();
      seen.push(title());
      if (title() === "Plugins") expect(docks().selected("left")).toBe("plugins");
      if (title() === "Save and share") expect(docks().selected("left")).toBe("layers");
    }
    expect(seen).toEqual(["Open data", "Layers", "The views", "Plugins", "Save and share", "Where to start"]);
    for (let i = 0; i < 5; ++i) button("Back").click();
    expect(title()).toBe("Open data");
    // Back is gone from under the keyboard, which goes to Next.
    button("Next").click();
    button("Back").focus();
    button("Back").click();
    expect(document.activeElement).toBe(button("Next"));
  });

  it("leaves on Escape or Close, not on a click beside it, and puts the left column back", () => {
    docks().show("plugins");
    docks().setCollapsed("left", true);
    start();
    button("Next").click();
    expect([docks().selected("left"), docks().isCollapsed("left")]).toEqual(["layers", false]);
    document.querySelector(".walk-veil")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(walk()).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(walk()).toBeNull();
    expect(sheetIsOpen()).toBe(false);
    expect([docks().selected("left"), docks().isCollapsed("left")]).toEqual(["plugins", true]);
    expect([localStorage.getItem("ngplatform.left.tab"), localStorage.getItem("ngplatform.left.collapsed")]).toEqual(["plugins", "1"]);
  });

  it("ends with the page as it is, or an example the app lists", () => {
    start();
    for (let i = 0; i < 5; ++i) button("Next").click();
    expect([...walk()!.querySelectorAll(".example .title")].map((e) => e.textContent)).toEqual(EXAMPLES.filter((e) => e.listed !== false).map((e) => e.title));
    button("Go to the page").click();
    expect(walk()).toBeNull();
    expect(run).not.toHaveBeenCalled();
    start();
    for (let i = 0; i < 5; ++i) button("Next").click();
    walk()!.querySelectorAll<HTMLButtonElement>(".example button")[1].click();
    expect(walk()).toBeNull();
    expect(run).toHaveBeenCalledWith("workspace.example", { id: "microns" });
  });
});
