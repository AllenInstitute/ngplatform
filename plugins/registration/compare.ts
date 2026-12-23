/**
 * Two images compared in the 2-D views, to check an alignment: blended, in
 * the squares of a checkerboard, or either side of a line that is dragged
 * (./wipe_line.ts).  Neuroglancer draws images over one another, so only
 * the upper of the two is changed: its opacity for a blend, and for the
 * others a few lines round its own shader that leave it out where the other
 * is to be seen.  They use what every image shader has in the sections
 * (`gl_FragCoord`, and `uProjectionMatrix`, which gives the place across
 * the view).  The shader as it was is all there, so taking them off gives it
 * back exactly, edits made meanwhile included; and the comparison is in the
 * link.
 *
 * Text only, no Neuroglancer: tested in Node.
 */

export type CompareMode = "blend" | "checker" | "wipe";

export const COMPARE_MODES: CompareMode[] = ["blend", "checker", "wipe"];

/** The shader controls a comparison adds: where the line is (0 to 1 across the view), and a square's side (pixels). */
export const SPLIT = "compare_line";
export const SQUARE = "compare_square";
export const DEFAULT_SQUARE = 48;

/** The shader of an image whose link gives none (Neuroglancer's own). */
const DEFAULT_SHADER = "#uicontrol invlerp normalized\nvoid main() {\n  emitGrayscale(normalized());\n}\n";

const HEAD = "// Compared with another image by Registration; Compare › Off takes these lines away: ";
const TAIL = "// Registration, Compare:";

const MAIN = /(\bvoid\s+)main(\s*\()/;
const RENAMED = /(\bvoid\s+)comparedMain(\s*\()/;

interface Head {
  mode: "checker" | "wipe";
  /** The layer had no shader of its own. */
  plain?: boolean;
}

/**
 * `shader` (undefined: Neuroglancer's own) left out of the squares, or of
 * the side of the line, where the other image shows: `moving` says whether
 * this is the moving image, which has the left side.  Undefined when it has
 * no `main` to go round.
 */
export function compared(shader: string | undefined, mode: Head["mode"], moving: boolean): string | undefined {
  const code = shader ?? DEFAULT_SHADER;
  if (!MAIN.test(code) || modeOf(code) !== undefined) return undefined;
  const head: Head = { mode, ...(shader === undefined ? { plain: true } : {}) };
  const control = mode === "wipe" ? `#uicontrol float ${SPLIT} slider(min=0, max=1, default=0.5, step=0.001)` : `#uicontrol float ${SQUARE} slider(min=8, max=256, default=${DEFAULT_SQUARE}, step=1)`;
  const here =
    mode === "wipe"
      ? `  vec4 at = uProjectionMatrix * vec4(vChunkPosition + uTranslation, 1.0);\n  bool movingHere = 0.5 + 0.5 * at.x / at.w < ${SPLIT};`
      : `  vec2 square = floor(gl_FragCoord.xy / ${SQUARE});\n  bool movingHere = mod(square.x + square.y, 2.0) < 0.5;`;
  // Volume rendering compiles the same shader and has no section to compare in: it draws the image as it was.
  // Neuroglancer defines VOLUME_RENDERING as `true` or `false`, which #if reads only as numbers.
  return `${HEAD}${JSON.stringify(head)}
${control}
${code.replace(MAIN, "$1comparedMain$2")}
${TAIL}
#define true 1
#define false 0
#if VOLUME_RENDERING
#undef true
#undef false
void main() { comparedMain(); }
#else
#undef true
#undef false
void main() {
${here}
  if (${moving ? "movingHere" : "!movingHere"}) comparedMain();
  else emitTransparent();
}
#endif
`;
}

function headOf(shader: string | undefined): Head | undefined {
  if (shader === undefined || !shader.startsWith(HEAD)) return undefined;
  try {
    const head = JSON.parse(shader.slice(HEAD.length, shader.indexOf("\n"))) as Head;
    return head.mode === "wipe" || head.mode === "checker" ? head : undefined;
  } catch {
    return undefined;
  }
}

/** How a shader is compared; undefined when it is not. */
export function modeOf(shader: string | undefined): Head["mode"] | undefined {
  return headOf(shader)?.mode;
}

/** The shader as it was before `compared` (null: the layer had none); unchanged when it is not compared. */
export function uncompared(shader: string | undefined): string | null {
  const head = headOf(shader);
  if (shader === undefined) return null;
  if (head === undefined) return shader;
  const from = shader.indexOf("\n", shader.indexOf("\n") + 1) + 1;
  const to = shader.lastIndexOf(`\n${TAIL}`);
  const code = shader.slice(from, to === -1 ? undefined : to).replace(RENAMED, "$1main$2");
  return head.plain && code === DEFAULT_SHADER ? null : code;
}
