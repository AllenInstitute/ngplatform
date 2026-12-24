// @vitest-environment dom
/**
 * The plain text box that turns into CodeMirror when it is first shown
 * (src/engine/code_editor/stand_in.ts): what is typed, set and asked of it
 * before the editor is there is the editor's afterwards.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import standIn, { type CodeMirror, type Editor, fetchCodeMirrorBy } from "../src/engine/code_editor/stand_in.js";

/** CodeMirror as far as it is used: the editors it made, and what it was told. */
function fakeCodeMirror() {
  const told: unknown[][] = [];
  const made: { options: Record<string, unknown>; editor: Editor; fire: () => void }[] = [];
  const make = (place: HTMLElement, options: Record<string, unknown>): Editor => {
    let value = String(options.value);
    const handlers: (() => void)[] = [];
    const element = document.createElement("div");
    element.className = "CodeMirror";
    place.append(element);
    const editor: Editor = {
      getWrapperElement: () => element,
      getValue: () => value,
      setValue: (v) => ((value = v), handlers.forEach((h) => h())),
      setOption: (...a) => told.push(["option", ...a]),
      on: (name, h) => void (name === "change" && handlers.push(h)),
      refresh: () => told.push(["refresh"]),
      focus: () => told.push(["focus"]),
      setCursor: (at) => told.push(["cursor", at.line, at.ch]),
      posFromIndex: (i) => ({ line: 0, ch: i }),
      execCommand: (name) => told.push(["command", name]),
    };
    made.push({ options, editor, fire: () => handlers.forEach((h) => h()) });
    return editor;
  };
  const api = Object.assign(make, {
    Pos: (line: number, ch: number | null = null) => ({ line, ch, itself: true }),
    defineMode: (...a: unknown[]) => told.push(["mode", ...a]),
    defineMIME: (...a: unknown[]) => told.push(["mime", ...a]),
  }) as unknown as CodeMirror;
  return { api, told, made };
}

const box = (editor: Editor) => editor.getWrapperElement().querySelector("textarea");

describe("the code box", () => {
  let fake: ReturnType<typeof fakeCodeMirror>;
  let fetched: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    document.body.replaceChildren();
    fake = fakeCodeMirror();
    fetched = vi.fn(async () => fake.api);
    fetchCodeMirrorBy(fetched as never);
  });

  it("fetches nothing until it is shown, and is a text box that works", () => {
    const editor = standIn(document.body, { value: "void main() {}" });
    const changed = vi.fn();
    editor.on("change", changed);
    expect(box(editor)!.value).toBe("void main() {}");
    box(editor)!.value = "typed";
    box(editor)!.dispatchEvent(new Event("input"));
    expect(editor.getValue()).toBe("typed");
    editor.setValue("set");
    expect(box(editor)!.value).toBe("set");
    expect(changed).toHaveBeenCalledTimes(2);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("becomes the editor when it is shown, with everything it was given", async () => {
    const editor = standIn(() => {}, { value: "a", mode: "glsl" });
    const changed = vi.fn();
    editor.on("change", changed);
    editor.setOption("extraKeys", { Tab: false });
    editor.execCommand("foldAll");
    editor.setValue("b");
    standIn.defineMode("glsl", "the mode");
    const element = editor.getWrapperElement();
    document.body.append(element);
    editor.refresh();
    editor.refresh();
    await vi.waitFor(() => expect(box(editor)).toBeNull());
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(fake.made).toHaveLength(1);
    expect(fake.made[0].options).toEqual({ value: "b", mode: "glsl", extraKeys: { Tab: false } });
    // The mode first: the editor asks for it as it is made.
    expect(fake.told[0]).toEqual(["mode", "glsl", "the mode"]);
    expect(fake.told).toContainEqual(["command", "foldAll"]);
    // The element Neuroglancer holds is the same one.
    expect(editor.getWrapperElement()).toBe(element);
    expect(element.querySelector(".CodeMirror")).not.toBeNull();
    changed.mockClear();
    fake.made[0].editor.setValue("typed in the editor");
    expect(changed).toHaveBeenCalledTimes(1);
    expect(editor.getValue()).toBe("typed in the editor");
    expect(standIn.Pos(3)).toMatchObject({ line: 3, itself: true });
    standIn.defineMIME("text/x", {});
    expect(fake.told.at(-1)).toEqual(["mime", "text/x", {}]);
  });

  it("keeps the cursor and the focus of someone typing", async () => {
    const editor = standIn(document.body, { value: "abcdef" });
    box(editor)!.focus();
    box(editor)!.setSelectionRange(4, 4);
    await vi.waitFor(() => expect(box(editor)).toBeNull());
    expect(fake.told).toContainEqual(["focus"]);
    expect(fake.told).toContainEqual(["cursor", 0, 4]);
  });

  it("stays a text box when the editor cannot be fetched, and tries again", async () => {
    fetched.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const editor = standIn(document.body, { value: "a" });
    editor.refresh();
    await new Promise((r) => setTimeout(r, 0));
    expect(box(editor)!.value).toBe("a");
    editor.refresh();
    await vi.waitFor(() => expect(box(editor)).toBeNull());
    expect(fetched).toHaveBeenCalledTimes(2);
  });
});
