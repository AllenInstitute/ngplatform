/**
 * CodeMirror, as Neuroglancer's shader box and state editor import it
 * (vite.config.ts puts this in its place): a plain text box that turns into
 * CodeMirror the first time it is shown.  CodeMirror is a tenth of what the
 * page would otherwise download before it starts; now it comes after, when a
 * layer's settings with its shader's code are on the page.
 *
 * It has the parts of CodeMirror's API those two files use.  If CodeMirror
 * cannot be fetched the plain box goes on working, and showing or clicking
 * it tries again.
 */
interface Position {
  line: number;
  ch: number | null;
}

/** What is used of a CodeMirror editor. */
export interface Editor {
  getWrapperElement(): HTMLElement;
  getValue(): string;
  setValue(value: string): void;
  setOption(name: string, value: unknown): void;
  on(name: string, handler: () => void): void;
  refresh(): void;
  focus(): void;
  setCursor(at: Position): void;
  posFromIndex(index: number): Position;
  execCommand(name: string): void;
}

export interface CodeMirror {
  (place: HTMLElement, options: Record<string, unknown>): Editor;
  Pos(line: number, ch?: number | null): Position;
  defineMode(name: string, mode: unknown): void;
  defineMIME(mime: string, mode: unknown): void;
}

let itself: CodeMirror | undefined;
let fetching: Promise<CodeMirror | undefined> | undefined;
/** What was defined before CodeMirror was here (Neuroglancer's GLSL). */
const defined: ((to: CodeMirror) => void)[] = [];

/** CodeMirror itself; undefined when it could not be fetched, and asked for again the next time. */
let fetchIt = async (): Promise<CodeMirror> => (await import("./codemirror.js")).default;

function codeMirror(): Promise<CodeMirror | undefined> {
  fetching ??= fetchIt().then(
    (found) => {
      for (const define of defined.splice(0)) define(found);
      return (itself = found);
    },
    () => (fetching = undefined),
  );
  return fetching;
}

/** Tests give their own. */
export function fetchCodeMirrorBy(by: () => Promise<CodeMirror>): void {
  fetchIt = by;
  itself = fetching = undefined;
}

class BoxThenEditor implements Editor {
  private readonly host = document.createElement("div");
  private readonly box = document.createElement("textarea");
  private readonly handlers: [string, () => void][] = [];
  /** Commands given to the plain box, for the editor. */
  private readonly commands: string[] = [];
  private editor: Editor | undefined;

  constructor(private readonly options: Record<string, unknown>) {
    this.host.className = "code-editor";
    this.box.className = "code-editor-box";
    this.box.spellcheck = false;
    this.box.setAttribute("aria-label", "Code");
    this.box.value = String(options.value ?? "");
    this.box.addEventListener("input", () => this.changed());
    this.box.addEventListener("focus", () => void this.become());
    this.host.append(this.box);
  }

  /** The editor in the box's place, with its text, cursor and focus. */
  private async become(): Promise<void> {
    const make = itself ?? (await codeMirror());
    if (make === undefined || this.editor !== undefined) return;
    const { box } = this;
    const focused = document.activeElement === box;
    const editor = make(this.host, { ...this.options, value: box.value });
    this.editor = editor;
    for (const [name, handler] of this.handlers) editor.on(name, handler);
    for (const name of this.commands.splice(0)) editor.execCommand(name);
    const at = box.selectionStart;
    box.remove();
    editor.refresh();
    if (focused) {
      editor.focus();
      editor.setCursor(editor.posFromIndex(at));
    }
  }

  private changed(): void {
    for (const [name, handler] of this.handlers) if (name === "change") handler();
  }

  getWrapperElement(): HTMLElement {
    return this.host;
  }

  getValue(): string {
    return this.editor?.getValue() ?? this.box.value;
  }

  setValue(value: string): void {
    if (this.editor !== undefined) return this.editor.setValue(value);
    this.box.value = value;
    this.changed();
  }

  setOption(name: string, value: unknown): void {
    this.options[name] = value;
    this.editor?.setOption(name, value);
  }

  on(name: string, handler: () => void): void {
    this.handlers.push([name, handler]);
    this.editor?.on(name, handler);
  }

  /** Called when it is shown, by both files that use it: the moment to fetch the editor. */
  refresh(): void {
    if (this.editor !== undefined) this.editor.refresh();
    else void this.become();
  }

  focus(): void {
    if (this.editor !== undefined) this.editor.focus();
    else this.box.focus();
  }

  setCursor(at: Position): void {
    this.editor?.setCursor(at);
  }

  posFromIndex(index: number): Position {
    return this.editor?.posFromIndex(index) ?? { line: 0, ch: index };
  }

  execCommand(name: string): void {
    if (this.editor !== undefined) this.editor.execCommand(name);
    else this.commands.push(name);
  }
}

const later = (define: (to: CodeMirror) => void): void => {
  if (itself === undefined) defined.push(define);
  else define(itself);
};

/** `place` puts the editor on the page, as CodeMirror's first argument does. */
function standIn(place: HTMLElement | ((element: HTMLElement) => void) | undefined, options: Record<string, unknown> = {}): Editor {
  const editor = new BoxThenEditor({ ...options });
  const element = editor.getWrapperElement();
  if (typeof place === "function") place(element);
  else place?.append(element);
  return editor;
}

export default Object.assign(standIn, {
  Pos: (line: number, ch: number | null = null): Position => itself?.Pos(line, ch) ?? { line, ch },
  defineMode: (name: string, mode: unknown) => later((to) => to.defineMode(name, mode)),
  defineMIME: (mime: string, mode: unknown) => later((to) => to.defineMIME(mime, mode)),
});
