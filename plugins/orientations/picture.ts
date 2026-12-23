/**
 * One voxel's glyph, large, for the panel: drawn in plain code (a mesh and
 * a depth buffer), as the views draw it: the same surface (the glyph set's
 * own), colours and light.  Without WebGL, so the panel asks the browser
 * for no context of its own (it keeps only so many).
 */
import { type GlyphSet, odfRadius } from "./glyphs.js";
import { icosphere } from "./sphere.js";

/** The way a view is looked at: unit RAS directions to its right, down, and into it. */
export interface Look {
  right: ArrayLike<number>;
  down: ArrayLike<number>;
  into: ArrayLike<number>;
}

/** Positions (x, y, z a vertex), colours (r, g, b, 0 to 1) and triangles. */
interface Mesh {
  at: Float32Array;
  colour: Float32Array;
  faces: ArrayLike<number>;
}

const abs = (v: number) => Math.abs(v);

/** The surface with one point along each of the sphere's vertices' directions. */
function overSphere(point: (d: number[]) => number[], colour: (p: number[], d: number[]) => number[]): Mesh {
  const sphere = icosphere(5);
  const at = new Float32Array(3 * sphere.count);
  const colours = new Float32Array(3 * sphere.count);
  for (let v = 0; v < sphere.count; ++v) {
    const d = [sphere.vertices[3 * v], sphere.vertices[3 * v + 1], sphere.vertices[3 * v + 2]];
    const p = point(d);
    at.set(p, 3 * v);
    colours.set(colour(p, d), 3 * v);
  }
  return { at, colour: colours, faces: sphere.faces };
}

/** A round bar through the centre, `half` its half length and direction. */
function bar(half: number[], colour: number[], radius: number): Mesh {
  const n = Math.hypot(half[0], half[1], half[2]) || 1;
  const w = half.map((v) => v / n);
  const a = abs(w[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  let u = [w[1] * a[2] - w[2] * a[1], w[2] * a[0] - w[0] * a[2], w[0] * a[1] - w[1] * a[0]];
  const un = Math.hypot(u[0], u[1], u[2]);
  u = u.map((v) => v / un);
  const v = [w[1] * u[2] - w[2] * u[1], w[2] * u[0] - w[0] * u[2], w[0] * u[1] - w[1] * u[0]];
  // A sphere pulled out along the bar: round ends.
  return overSphere(
    (d) => {
      const along = d[0] * w[0] + d[1] * w[1] + d[2] * w[2];
      const du = d[0] * u[0] + d[1] * u[1] + d[2] * u[2];
      const dv = d[0] * v[0] + d[1] * v[1] + d[2] * v[2];
      const s = (along > 0 ? 1 : along < 0 ? -1 : 0) * Math.max(0, n - radius) + radius * along;
      return [0, 1, 2].map((r) => w[r] * s + radius * (u[r] * du + v[r] * dv));
    },
    () => colour,
  );
}

function meshes(set: GlyphSet): Mesh[] {
  if (set.shape === "odfs") {
    return [
      overSphere(
        (d) => {
          const r = odfRadius(set, 0, d);
          return d.map((v) => v * r);
        },
        (_, d) => d.map(abs),
      ),
    ];
  }
  if (set.shape === "ellipsoids") {
    const a = set.axes!;
    const c = Array.from(set.colours!.subarray(0, 3));
    return [overSphere((d) => [0, 1, 2].map((r) => a[r] * d[0] + a[3 + r] * d[1] + a[6 + r] * d[2]), () => c)];
  }
  return Array.from({ length: set.count }, (_, k) => bar(Array.from(set.dirs!.subarray(3 * k, 3 * k + 3)), Array.from(set.colours!.subarray(3 * k, 3 * k + 3)), 0.045));
}

/**
 * The first glyph (for lines, every line) of a set of one voxel as RGBA
 * pixels, `size` across, a radius of 1 reaching `fill` of the way to the
 * edge, looked at as `look` says.  Transparent where there is no glyph.
 */
export function drawGlyph(set: GlyphSet, look: Look, size: number, fill = 0.94): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(4 * size * size);
  const depth = new Float32Array(size * size).fill(Infinity);
  if (set.count === 0) return out;
  const half = (size / 2) * fill;
  const { right, down, into } = look;
  const dot = (m: ArrayLike<number>, p: ArrayLike<number>, i: number) => m[0] * p[i] + m[1] * p[i + 1] + m[2] * p[i + 2];
  for (const mesh of meshes(set)) {
    const n = mesh.at.length / 3;
    const xyz = new Float32Array(3 * n);
    for (let v = 0; v < n; ++v) {
      xyz[3 * v] = size / 2 + half * dot(right, mesh.at, 3 * v);
      xyz[3 * v + 1] = size / 2 + half * dot(down, mesh.at, 3 * v);
      xyz[3 * v + 2] = half * dot(into, mesh.at, 3 * v);
    }
    // Each vertex's normal: its triangles', by their area.
    const normals = new Float32Array(3 * n);
    const f = mesh.faces;
    for (let t = 0; t < f.length; t += 3) {
      const [a, b, c] = [3 * f[t], 3 * f[t + 1], 3 * f[t + 2]];
      const ux = xyz[b] - xyz[a], uy = xyz[b + 1] - xyz[a + 1], uz = xyz[b + 2] - xyz[a + 2];
      const vx = xyz[c] - xyz[a], vy = xyz[c + 1] - xyz[a + 1], vz = xyz[c + 2] - xyz[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      for (const i of [a, b, c]) {
        normals[i] += nx;
        normals[i + 1] += ny;
        normals[i + 2] += nz;
      }
    }
    // The light is the viewer's, as in the views.
    const shade = new Float32Array(n);
    for (let v = 0; v < n; ++v) {
      const l = Math.hypot(normals[3 * v], normals[3 * v + 1], normals[3 * v + 2]) || 1;
      shade[v] = abs(normals[3 * v + 2]) / l;
    }
    for (let t = 0; t < f.length; t += 3) {
      const [a, b, c] = [f[t], f[t + 1], f[t + 2]];
      const [ax, ay, bx, by, cx, cy] = [xyz[3 * a], xyz[3 * a + 1], xyz[3 * b], xyz[3 * b + 1], xyz[3 * c], xyz[3 * c + 1]];
      const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (abs(area) < 1e-9) continue;
      const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5)), x1 = Math.min(size - 1, Math.floor(Math.max(ax, bx, cx) - 0.5));
      const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5)), y1 = Math.min(size - 1, Math.floor(Math.max(ay, by, cy) - 0.5));
      for (let y = y0; y <= y1; ++y) {
        for (let x = x0; x <= x1; ++x) {
          const px = x + 0.5, py = y + 0.5;
          const wb = ((px - ax) * (cy - ay) - (py - ay) * (cx - ax)) / area;
          const wc = ((bx - ax) * (py - ay) - (by - ay) * (px - ax)) / area;
          const wa = 1 - wb - wc;
          if (wa < 0 || wb < 0 || wc < 0) continue;
          const z = wa * xyz[3 * a + 2] + wb * xyz[3 * b + 2] + wc * xyz[3 * c + 2];
          const i = y * size + x;
          if (z >= depth[i]) continue;
          depth[i] = z;
          const s = wa * shade[a] + wb * shade[b] + wc * shade[c];
          const light = 0.3 + 0.7 * s;
          const shine = 0.18 * s ** 24;
          for (let r = 0; r < 3; ++r) out[4 * i + r] = 255 * ((wa * mesh.colour[3 * a + r] + wb * mesh.colour[3 * b + r] + wc * mesh.colour[3 * c + r]) * light + shine);
          out[4 * i + 3] = 255;
        }
      }
    }
  }
  return out;
}
