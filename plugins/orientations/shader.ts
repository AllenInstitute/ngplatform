/**
 * What an orientation image itself shows, behind the glyphs: Neuroglancer
 * shaders written from the components, since a tensor's or a spherical
 * harmonic's first component means little by itself.
 *
 * - "strength": how directional each voxel is, in grey. Tensors: their FA.
 *   Spherical harmonics: the size of all but the first coefficient (the
 *   root of their sum of squares), over the image's strongest; their GFA is
 *   high nearly everywhere in a sharp ODF, noise included. Vectors: length.
 * - "direction": the principal direction as colour (|x| red, |y| green,
 *   |z| blue, in RAS), as bright as "strength", as Freeview shows a tensor
 *   fit's V1 with its FA (`-dti vector FA`).
 * - "none": nothing, so another image shows beneath the glyphs.
 * - "stored": the first component, as Neuroglancer shows any image.
 *
 * Both maps need every component of a voxel at once, so the layer's
 * component axis becomes a channel dimension (`c^`); the plugin renames it
 * when it sets the shader. Where a voxel holds nothing they are black, as an
 * image is. They are dimmer than the glyphs over them, which `brightness`
 * (in the layer's Display tab) changes.
 *
 * The principal direction: a vector's own; a tensor's principal eigenvector
 * (power iteration on the traceless part, shifted to be positive); for
 * spherical harmonics the order-2 terms are a quadratic form dᵀQd, and Q's
 * principal eigenvector is the ODF's dominant direction (exact for one
 * fibre, the mean direction for crossings).
 */
import type { GlyphOptions } from "./glyphs.js";
import { lmaxOf, quadraticForms } from "./sh.js";
import { eigenSymmetric, fractionalAnisotropy, TENSOR_POSITIONS, tensorMatrix } from "./tensor.js";

const f = (v: number) => {
  const s = Number(v.toPrecision(7)).toString();
  return /[.e]/.test(s) ? s : `${s}.0`;
};

const mat3 = (m: ArrayLike<number>) => `mat3(${Array.from(m, f).join(", ")})`;

/** The principal eigenvector of a symmetric matrix, by power iteration on its traceless part. */
const PRINCIPAL = `
vec3 principal(mat3 m) {
  float t = (m[0][0] + m[1][1] + m[2][2]) / 3.0;
  mat3 a = m - t * mat3(1.0);
  float n = sqrt(dot(a[0], a[0]) + dot(a[1], a[1]) + dot(a[2], a[2]));
  if (n <= 0.0) return vec3(0.0);
  mat3 b = a / n + mat3(1.0);
  b = b * b;
  // Start from b's longest column: never at right angles to the answer.
  vec3 e = b[0];
  if (dot(b[1], b[1]) > dot(e, e)) e = b[1];
  if (dot(b[2], b[2]) > dot(e, e)) e = b[2];
  for (int i = 0; i < 12; ++i) e = normalize(b * e);
  return e;
}
`;

/** What the image shows behind the glyphs; "own": a shader the plugin did not write. */
export type Background = "strength" | "direction" | "none" | "stored";

/** How bright the maps are at first: glyphs read well over them, and a colour map does not swallow glyphs of its own colours. */
const DIMMED = { strength: 0.6, direction: 0.5 };

/** The comment each shader starts with, by which it is known again. */
const MARKS: Record<Background, string> = {
  strength: "// How directional each voxel is (orientations plugin).",
  direction: "// Direction colour (orientations plugin)",
  none: "// Nothing: only the glyphs show (orientations plugin).",
  stored: "// The first component, as stored (orientations plugin).",
};

/** Which of the plugin's shaders a layer has; "stored" for none of its own, "own" for one written elsewhere. */
export function backgroundOf(shader: unknown): Background | "own" {
  if (typeof shader !== "string" || shader.trim() === "") return "stored";
  return (Object.keys(MARKS) as Background[]).find((k) => shader.includes(MARKS[k])) ?? "own";
}

/**
 * The GLSL that finds, for an image of `components` per voxel read as
 * `options` says, whether the voxel holds anything (`has`), its principal
 * direction in the data's frame (`d`) and its strength; undefined when
 * there is no direction to show.
 */
function measure(options: GlyphOptions, components: number): string | undefined {
  if (options.kind === "vector" || options.kind === "peaks") {
    if (components < 3) return undefined;
    return `  vec3 v = vec3(component(0), component(1), component(2));
  float n = length(v);
  bool has = n > 0.0;
  vec3 d = v / max(n, 1e-30);
  float strength = n / strongest;`;
  }
  if (options.kind === "tensor") {
    if (components !== 6) return undefined;
    const [xx, xy, xz, yy, yz, zz] = TENSOR_POSITIONS[options.tensorOrder];
    return `  float xx = component(${xx}), xy = component(${xy}), xz = component(${xz});
  float yy = component(${yy}), yz = component(${yz}), zz = component(${zz});
  mat3 m = mat3(xx, xy, xz, xy, yy, yz, xz, yz, zz);
  // To about 1, so squares of small diffusivities keep their digits.
  float largest = max(max(max(abs(xx), abs(yy)), abs(zz)), max(max(abs(xy), abs(xz)), abs(yz)));
  bool has = largest > 0.0;
  m = m / max(largest, 1e-30);
  float nd = sqrt(dot(m[0], m[0]) + dot(m[1], m[1]) + dot(m[2], m[2]));
  mat3 a = m - (m[0][0] + m[1][1] + m[2][2]) / 3.0 * mat3(1.0);
  float strength = clamp(sqrt(1.5) * sqrt(dot(a[0], a[0]) + dot(a[1], a[1]) + dot(a[2], a[2])) / max(nd, 1e-30), 0.0, 1.0);
  vec3 d = principal(m);`;
  }
  const lmax = lmaxOf(components);
  if (lmax === undefined || lmax < 2) return undefined;
  const q = quadraticForms(options.basis);
  // The MRtrix 0.2 basis is not orthonormal: its m ≠ 0 terms count twice in the norm.
  const legacy = options.basis === "tournier07-legacy";
  const zonal: number[] = [];
  for (let l = 2; l <= lmax; l += 2) zonal.push(((l - 1) * l) / 2 + l);
  return `  mat3 q = component(1) * ${mat3(q[0])}
    + component(2) * ${mat3(q[1])}
    + component(3) * ${mat3(q[2])}
    + component(4) * ${mat3(q[3])}
    + component(5) * ${mat3(q[4])};
  float total = 0.0;
  for (int i = 1; i < ${components}; ++i) { float c = component(i); total += ${legacy ? "2.0 * " : ""}c * c; }
${legacy ? zonal.map((j) => `  total -= component(${j}) * component(${j});\n`).join("") : ""}  bool has = total > 0.0 || component(0) != 0.0;
  float strength = sqrt(max(total, 0.0)) / strongest;
  vec3 d = principal(q);`;
}

/**
 * The shader for a background, for an image of `components` per voxel read
 * as `options` says. `strongest` is the strength shown as white (tensors:
 * their FA is shown as it is). Undefined when there is no direction to show.
 */
export function backgroundShader(background: Background, options: GlyphOptions, components: number, strongest = 1): string | undefined {
  if (background === "none") return `${MARKS.none}\nvoid main() { emitTransparent(); }\n`;
  if (background === "stored") return `${MARKS.stored}\n#uicontrol invlerp normalized\nvoid main() { emitGrayscale(normalized()); }\n`;
  const body = measure(options, components);
  if (body === undefined) return undefined;
  // Data directions to RAS: toData's transpose; GLSL fills a mat3 by columns, which are toData's rows.
  const emit = background === "strength" ? "emitGrayscale(clamp(strength * brightness, 0.0, 1.0));" : `emitRGB(clamp(abs(${mat3(options.toData)} * d) * min(strength, 1.0) * brightness, 0.0, 1.0));`;
  return `${MARKS[background]}${background === "direction" ? ": |x| red, |y| green, |z| blue, as bright as it is directional." : ""}
#uicontrol float brightness slider(min=0.2, max=4, default=${DIMMED[background]})
const float strongest = ${f(strongest)};
float component(int i) { return float(toRaw(getDataValue(i))); }
${options.kind === "vector" || options.kind === "peaks" ? "" : PRINCIPAL}
void main() {
${body}
  if (!has) strength = 0.0;
  ${emit}
}
`;
}

/** How directional a voxel is, as the maps show it before scaling to the strongest. */
export function strengthOf(values: ArrayLike<number>, offset: number, components: number, options: Pick<GlyphOptions, "kind" | "basis" | "tensorOrder">): number {
  if (options.kind === "tensor") return fractionalAnisotropy(eigenSymmetric(tensorMatrix(values, offset, options.tensorOrder)).values);
  if (options.kind !== "sh") return Math.hypot(values[offset], values[offset + 1], values[offset + 2]);
  const legacy = options.basis === "tournier07-legacy";
  let total = 0;
  let l = 2;
  // l's coefficients end at (l + 1)(l + 2) / 2; its m = 0 term is l + 1 before that.
  for (let i = 1; i < components; ++i) {
    if (i >= ((l + 1) * (l + 2)) / 2) l += 2;
    const zonal = i === ((l + 1) * (l + 2)) / 2 - l - 1;
    total += (legacy && !zonal ? 2 : 1) * values[offset + i] ** 2;
  }
  return Math.sqrt(total);
}
