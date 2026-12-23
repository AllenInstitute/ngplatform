/**
 * Small pictures of a look, a cut or a light, drawn on the processor from a small copy of the image (at most a few
 * million voxels): for choosing by eye in the panel, where the GPU's picture (../live.ts) would need the whole level
 * read and the 3-D view's own context. Pure, so it runs in a worker (./worker.ts) and in the tests.
 *
 * Drawn as the live object is (live.ts, FS): the same table, extinction, surface shading and tone curve, a ray a
 * pixel. The light is simpler: how much of the key light and of the surroundings reaches each cell of a coarse grid
 * comes from sweeping the tissue's extinction once along each of 15 directions, with light scattered more than once
 * put in as a share of it. It is a likeness, not the path tracer's picture.
 */

type V3 = [number, number, number];

/** The small copy of an image that pictures are drawn from: values 0..255, x fastest, then y, then z. */
export interface QuickVolume {
  data: Uint8Array;
  size: [number, number, number];
}

/** What one picture is drawn with. The world is millimetres, its axes the 3-D view's. */
export interface QuickSpec {
  width: number;
  height: number;
  /** Voxels to the world (row-major). */
  worldFromVox: number[];
  /** The camera (looking along -back, with no perspective): its axes in the world, what it looks at, and half the height it sees (mm). */
  right: V3;
  up: V3;
  back: V3;
  centre: V3;
  halfHeight: number;
  /** Colour and opacity (RGBA) over the values 0..255, evenly spaced. */
  table: Float32Array;
  /** Extinction (per mm) where the table is opaque. */
  density: number;
  shadeMix: number;
  /** How fast a rise of the value makes a surface: per voxel of this copy. */
  gradScale: number;
  roughness: number;
  specular: number;
  phaseG: number;
  albedo: number;
  exposure: number;
  lightDir: V3;
  lightRgb: V3;
  envTop: V3;
  envHorizon: V3;
  envBottom: V3;
  envScale: number;
  /** Planes cutting it (nx, ny, nz, d: kept where n.x + d >= 0, mm). */
  clips: [number, number, number, number][];
  /** Boxes in voxels: what is outside every one that keeps, or inside one that cuts out, is left out. */
  boxes: { lo: number[]; hi: number[]; keep: boolean }[];
}

/** Cells of the light's grid along the longest side. */
const LIGHT_CELLS = 56;
/** The surroundings are sampled along these directions: the 6 axes and 8 diagonals of the camera. */
const SKY: V3[] = (() => {
  const d = 1 / Math.sqrt(3);
  const out: V3[] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  for (const x of [-d, d]) for (const y of [-d, d]) for (const z of [-d, d]) out.push([x, y, z]);
  return out;
})();

const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** The inverse of the 3 × 3 part of a row-major 4 × 4 matrix, row-major. */
function invert3(m: readonly number[]): number[] {
  const [a, b, c, d, e, f, g, h, i] = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
  const k = 1 / (a * A + b * B + c * C || 1e-30);
  return [A * k, (c * h - b * i) * k, (b * f - c * e) * k, B * k, (a * i - c * g) * k, (c * d - a * f) * k, C * k, (b * g - a * h) * k, (a * e - b * d) * k];
}

/** The box of the voxels above `floor` (0..255), a voxel out; the whole volume when there is none. */
export function tissueBox(v: QuickVolume, floor: number): { lo: V3; hi: V3 } {
  const [nx, ny, nz] = v.size;
  const lo: V3 = [nx, ny, nz], hi: V3 = [-1, -1, -1];
  for (let z = 0, i = 0; z < nz; ++z)
    for (let y = 0; y < ny; ++y)
      for (let x = 0; x < nx; ++x, ++i) {
        if (v.data[i] < floor) continue;
        if (x < lo[0]) lo[0] = x;
        if (x > hi[0]) hi[0] = x;
        if (y < lo[1]) lo[1] = y;
        if (y > hi[1]) hi[1] = y;
        if (z < lo[2]) lo[2] = z;
        if (z > hi[2]) hi[2] = z;
      }
  if (hi[0] < 0) return { lo: [0, 0, 0], hi: [nx - 1, ny - 1, nz - 1] };
  return { lo: lo.map((x) => Math.max(0, x - 1)) as V3, hi: hi.map((x, a) => Math.min(v.size[a] - 1, x + 1)) as V3 };
}

/** The camera's centre and half height that show a box of voxels whole at a picture's shape (width / height), with a little room. */
export function frameBox(box: { lo: readonly number[]; hi: readonly number[] }, worldFromVox: readonly number[], right: V3, up: V3, aspect: number): { centre: V3; halfHeight: number } {
  const m = worldFromVox;
  const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
  const centre: V3 = [0, 0, 0];
  for (let c = 0; c < 8; ++c) {
    const v = [0, 1, 2].map((a) => ((c >> a) & 1 ? box.hi[a] : box.lo[a]));
    const w = [0, 1, 2].map((r) => m[4 * r] * v[0] + m[4 * r + 1] * v[1] + m[4 * r + 2] * v[2] + m[4 * r + 3]);
    for (let a = 0; a < 3; ++a) centre[a] += w[a] / 8;
    [right, up].forEach((d, k) => {
      const p = dot(d, w);
      lo[k] = Math.min(lo[k], p);
      hi[k] = Math.max(hi[k], p);
    });
  }
  return { centre, halfHeight: 0.52 * Math.max((hi[0] - lo[0]) / aspect, hi[1] - lo[1], 1e-6) };
}

/** The light in a coarse grid over the volume: the key light's share reaching each cell, and the surroundings' colour there. */
interface Light {
  cell: number;
  grid: V3;
  key: Float32Array;
  around: Float32Array;
  /** The greatest extinction in each cell: 0, nothing there to draw. */
  most: Float32Array;
}

/** What is cut away at a voxel point: planes (made for voxels) and boxes. */
function cutter(spec: QuickSpec): (x: number, y: number, z: number) => boolean {
  const m = spec.worldFromVox;
  const planes = spec.clips.map((c) => [0, 1, 2].map((a) => c[0] * m[a] + c[1] * m[4 + a] + c[2] * m[8 + a]).concat(c[0] * m[3] + c[1] * m[7] + c[2] * m[11] + c[3]));
  const keep = spec.boxes.filter((b) => b.keep), out = spec.boxes.filter((b) => !b.keep);
  const inside = (b: { lo: number[]; hi: number[] }, x: number, y: number, z: number) => x >= b.lo[0] && x <= b.hi[0] && y >= b.lo[1] && y <= b.hi[1] && z >= b.lo[2] && z <= b.hi[2];
  if (planes.length === 0 && spec.boxes.length === 0) return () => false;
  return (x, y, z) => {
    for (const p of planes) if (p[0] * x + p[1] * y + p[2] * z + p[3] < 0) return true;
    if (keep.length > 0 && !keep.some((b) => inside(b, x, y, z))) return true;
    return out.some((b) => inside(b, x, y, z));
  };
}

/**
 * How much of a light far away toward `d` (cells) reaches each cell: the grid swept a layer at a time from the
 * light's side, each cell taking what reaches the point one layer nearer the light along `d`, dimmed by what is there.
 */
export function sweep(sigma: Float32Array, grid: V3, d: V3, mmPerCell: number): Float32Array {
  const out = new Float32Array(sigma.length);
  const a = Math.abs(d[0]) >= Math.abs(d[1]) && Math.abs(d[0]) >= Math.abs(d[2]) ? 0 : Math.abs(d[1]) >= Math.abs(d[2]) ? 1 : 2;
  const b = (a + 1) % 3, c = (a + 2) % 3;
  const stride = [1, grid[0], grid[0] * grid[1]];
  const s = d[a] > 0 ? 1 : -1;
  const db = d[b] / Math.abs(d[a]), dc = d[c] / Math.abs(d[a]);
  const step = (mmPerCell * Math.hypot(d[0], d[1], d[2])) / Math.abs(d[a]);
  const [nb, nc] = [grid[b], grid[c]];
  // What leaves the layer nearer the light: outside the grid, all of it.
  const layer = new Float32Array(nb * nc).fill(1);
  const at = (i: number, j: number) => (i < 0 || j < 0 || i >= nb || j >= nc ? 1 : layer[i + nb * j]);
  for (let n = 0; n < grid[a]; ++n) {
    const k = s > 0 ? grid[a] - 1 - n : n;
    const base = k * stride[a];
    for (let j = 0; j < nc; ++j)
      for (let i = 0; i < nb; ++i) {
        const u = i + db, v = j + dc;
        const i0 = Math.floor(u), j0 = Math.floor(v), fu = u - i0, fv = v - j0;
        out[base + i * stride[b] + j * stride[c]] = (at(i0, j0) * (1 - fu) + at(i0 + 1, j0) * fu) * (1 - fv) + (at(i0, j0 + 1) * (1 - fu) + at(i0 + 1, j0 + 1) * fu) * fv;
      }
    for (let j = 0; j < nc; ++j)
      for (let i = 0; i < nb; ++i) {
        const o = base + i * stride[b] + j * stride[c];
        layer[i + nb * j] = out[o] * Math.exp(-sigma[o] * step);
      }
  }
  return out;
}

/** The light the surroundings send from direction `d`: as live.ts's `env`. */
function sky(spec: QuickSpec, d: readonly number[]): V3 {
  const u = dot(d, spec.up);
  const [a, b] = u > 0 ? [spec.envHorizon, spec.envTop] : [spec.envHorizon, spec.envBottom];
  const w = Math.abs(u);
  return [0, 1, 2].map((k) => (a[k] * (1 - w) + b[k] * w) * spec.envScale) as V3;
}

function lightOf(v: QuickVolume, spec: QuickSpec, opacity: Float32Array, cut: ReturnType<typeof cutter>, inv: number[], mmPerVoxel: number): Light {
  const [nx, ny, nz] = v.size;
  const cell = Math.max(1, Math.max(nx, ny, nz) / LIGHT_CELLS);
  const grid = [nx, ny, nz].map((n) => Math.max(1, Math.ceil(n / cell))) as V3;
  const count = grid[0] * grid[1] * grid[2];
  const sigma = new Float32Array(count), most = new Float32Array(count), n = new Uint32Array(count);
  const uncut = spec.clips.length === 0 && spec.boxes.length === 0;
  for (let z = 0, i = 0; z < nz; ++z) {
    const cz = Math.floor(z / cell) * grid[0] * grid[1];
    for (let y = 0; y < ny; ++y) {
      const cy = cz + Math.floor(y / cell) * grid[0];
      for (let x = 0; x < nx; ++x, ++i) {
        const c = cy + Math.floor(x / cell);
        n[c]++;
        const o = opacity[v.data[i]];
        if (o <= 0 || (!uncut && cut(x, y, z))) continue;
        const s = o * spec.density;
        sigma[c] += s;
        if (s > most[c]) most[c] = s;
      }
    }
  }
  for (let c = 0; c < count; ++c) sigma[c] /= n[c] || 1;
  // The samples between two cells may meet a neighbour's tissue: a cell counts as empty only when its neighbours are too.
  const filled = most.slice();
  for (let z = 0, c = 0; z < grid[2]; ++z)
    for (let y = 0; y < grid[1]; ++y)
      for (let x = 0; x < grid[0]; ++x, ++c) {
        if (most[c] <= 0) continue;
        for (let k = Math.max(0, z - 1); k <= Math.min(grid[2] - 1, z + 1); ++k)
          for (let j = Math.max(0, y - 1); j <= Math.min(grid[1] - 1, y + 1); ++j)
            for (let h = Math.max(0, x - 1); h <= Math.min(grid[0] - 1, x + 1); ++h) filled[h + grid[0] * (j + grid[1] * k)] ||= 1e-9;
      }
  const mm = cell * mmPerVoxel;
  // A world direction in cells (the grid's cells are as the voxels are).
  const toCells = (d: readonly number[]): V3 => {
    const u = [0, 1, 2].map((r) => inv[3 * r] * d[0] + inv[3 * r + 1] * d[1] + inv[3 * r + 2] * d[2]) as V3;
    const l = Math.hypot(...u) || 1;
    return u.map((x) => (Math.abs(x / l) < 1e-6 ? 1e-6 : x / l)) as V3;
  };
  const key = sweep(sigma, grid, toCells(spec.lightDir), mm);
  const around = new Float32Array(3 * count);
  for (const q of SKY) {
    const d = [0, 1, 2].map((a) => q[0] * spec.right[a] + q[1] * spec.up[a] + q[2] * spec.back[a]);
    const T = sweep(sigma, grid, toCells(d), mm), e = sky(spec, d);
    for (let c = 0; c < count; ++c) for (let k = 0; k < 3; ++k) around[3 * c + k] += (T[c] * e[k]) / SKY.length;
  }
  return { cell, grid, key, around, most: filled };
}

const tone = (c: number) => {
  const x = Math.min(1, Math.max(0, (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14)));
  return x < 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
};

/**
 * Of the light that falls on tissue, how much more comes back after scattering again: what the path tracer's later
 * bounces add, as a share of its colour. One share for every look: against path-traced pictures of a T1 brain (8
 * paths a pixel), a Translucent one is 1.4 times as bright, HiP-CT brain 0.64 and Glass 0.77 (mean light, before the
 * tone curve); less of it suits the first and leaves the others darker still.
 */
const SECOND = 0.35;

/** The small steps to a step, on the way into tissue. */
const FINE = 12;

/** Draws the picture: RGBA rows from the top, clear where the rays meet nothing. */
export function quickPicture(v: QuickVolume, spec: QuickSpec): Uint8ClampedArray<ArrayBuffer> {
  const { width: W, height: H, table } = spec;
  const [nx, ny, nz] = v.size;
  const data = v.data;
  const out = new Uint8ClampedArray(W * H * 4);
  const last = table.length / 4 - 1;
  const opacity = new Float32Array(256);
  for (let i = 0; i < 256; ++i) opacity[i] = table[4 * Math.round((i / 255) * last) + 3];
  const m = spec.worldFromVox;
  const inv = invert3(m);
  const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) + m[2] * (m[4] * m[9] - m[5] * m[8]);
  const mmPerVoxel = Math.cbrt(Math.abs(det)) || 1;
  const cut = cutter(spec);
  const isCut = spec.clips.length > 0 || spec.boxes.length > 0;
  const light = lightOf(v, spec, opacity, cut, inv, mmPerVoxel);
  const [gx, gy, gz] = light.grid;

  const sx = nx, sxy = nx * ny;
  const value = (x: number, y: number, z: number): number => {
    x = x < 0 ? 0 : x > nx - 1 ? nx - 1 : x;
    y = y < 0 ? 0 : y > ny - 1 ? ny - 1 : y;
    z = z < 0 ? 0 : z > nz - 1 ? nz - 1 : z;
    const x0 = Math.min(x | 0, Math.max(0, nx - 2)), y0 = Math.min(y | 0, Math.max(0, ny - 2)), z0 = Math.min(z | 0, Math.max(0, nz - 2));
    const fx = x - x0, fy = y - y0, fz = z - z0;
    const i = x0 + sx * y0 + sxy * z0;
    const dx = nx > 1 ? 1 : 0, dy = ny > 1 ? sx : 0, dz = nz > 1 ? sxy : 0;
    const a = data[i] * (1 - fx) + data[i + dx] * fx, b = data[i + dy] * (1 - fx) + data[i + dy + dx] * fx;
    const c = data[i + dz] * (1 - fx) + data[i + dz + dx] * fx, d = data[i + dz + dy] * (1 - fx) + data[i + dz + dy + dx] * fx;
    return (a * (1 - fy) + b * fy) * (1 - fz) + (c * (1 - fy) + d * fy) * fz;
  };
  // The light at a voxel point, from the grid (between its cells' centres).
  const held = new Float64Array(4);
  const lightAt = (x: number, y: number, z: number) => {
    const u = Math.min(Math.max((x + 0.5) / light.cell - 0.5, 0), gx - 1), w = Math.min(Math.max((y + 0.5) / light.cell - 0.5, 0), gy - 1), t = Math.min(Math.max((z + 0.5) / light.cell - 0.5, 0), gz - 1);
    const i0 = u | 0, j0 = w | 0, k0 = t | 0;
    held.fill(0);
    for (let c = 0; c < 8; ++c) {
      const i = Math.min(gx - 1, i0 + (c & 1)), j = Math.min(gy - 1, j0 + ((c >> 1) & 1)), k = Math.min(gz - 1, k0 + (c >> 2));
      const f = (c & 1 ? u - i0 : 1 - u + i0) * (c & 2 ? w - j0 : 1 - w + j0) * (c & 4 ? t - k0 : 1 - t + k0);
      if (f <= 0) continue;
      const o = i + gx * (j + gy * k);
      held[0] += f * light.around[3 * o];
      held[1] += f * light.around[3 * o + 1];
      held[2] += f * light.around[3 * o + 2];
      held[3] += f * light.key[o];
    }
  };
  // Along the ray, in voxels a millimetre.
  const dw = spec.back.map((x) => -x);
  const dv = [0, 1, 2].map((r) => inv[3 * r] * dw[0] + inv[3 * r + 1] * dw[1] + inv[3 * r + 2] * dw[2]);
  const cosL = dot(dw, spec.lightDir), g = spec.phaseG;
  const phase = (1 - g * g) / (12.566371 * Math.pow(1 + g * g - 2 * g * cosL, 1.5));
  const e = Math.max(1, 2 / Math.max(spec.roughness * spec.roughness, 1e-4) - 2);
  const half = [0, 1, 2].map((a) => spec.back[a] + spec.lightDir[a]);
  const hl = Math.hypot(...half) || 1;
  for (let a = 0; a < 3; ++a) half[a] /= hl;
  const dt = 0.5 * mmPerVoxel;
  const reach = Math.hypot(nx, ny, nz) * mmPerVoxel;
  const t0 = [spec.centre[0] - m[3], spec.centre[1] - m[7], spec.centre[2] - m[11]];
  const lo = [-0.5, -0.5, -0.5], hi = [nx - 0.5, ny - 0.5, nz - 0.5];
  const cellMm = light.cell * mmPerVoxel;
  for (let py = 0; py < H; ++py) {
    for (let px = 0; px < W; ++px) {
      const sxw = ((px + 0.5) / W - 0.5) * 2 * spec.halfHeight * (W / H), syw = (0.5 - (py + 0.5) / H) * 2 * spec.halfHeight;
      const p = [0, 1, 2].map((a) => t0[a] + spec.right[a] * sxw + spec.up[a] * syw + spec.back[a] * reach);
      const o = [0, 1, 2].map((r) => inv[3 * r] * p[0] + inv[3 * r + 1] * p[1] + inv[3 * r + 2] * p[2]);
      let tin = 0, tout = 2 * reach;
      for (let a = 0; a < 3; ++a) {
        const d = Math.abs(dv[a]) < 1e-12 ? 1e-12 : dv[a];
        const ta = (lo[a] - o[a]) / d, tb = (hi[a] - o[a]) / d;
        tin = Math.max(tin, Math.min(ta, tb));
        tout = Math.min(tout, Math.max(ta, tb));
      }
      if (tout <= tin) continue;
      // Each ray starts at its own phase, so steps do not show as bands.
      const f = 0.06711056 * px + 0.00583715 * py;
      const n1 = 52.9829189 * (f - Math.floor(f));
      let t = tin + dt * (n1 - Math.floor(n1));
      let T = 1, r = 0, gr = 0, b = 0;
      // Small steps on the way into tissue: a dense surface's colour is that of its first fraction of a voxel, and
      // steps as long as half a voxel would take it at a different depth in every pixel (speckle).
      let fine = 0, empty = true;
      while (t < tout && T > 0.02) {
        const x = o[0] + dv[0] * t, y = o[1] + dv[1] * t, z = o[2] + dv[2] * t;
        const ci = Math.min(gx - 1, Math.max(0, Math.floor((x + 0.5) / light.cell))), cj = Math.min(gy - 1, Math.max(0, Math.floor((y + 0.5) / light.cell))), ck = Math.min(gz - 1, Math.max(0, Math.floor((z + 0.5) / light.cell)));
        if (light.most[ci + gx * (cj + gy * ck)] <= 0) {
          // Nothing in this cell nor beside it.
          t += Math.max(dt, 0.9 * cellMm);
          empty = true;
          continue;
        }
        const at = 4 * Math.round((value(x, y, z) / 255) * last);
        const s = spec.density * table[at + 3];
        const none = s <= 0 || (isCut && cut(x, y, z));
        if (!none && empty && fine === 0 && s * dt > 0.1) {
          // Tissue after nothing: back to the last sample, and on from there in small steps.
          fine = 2 * FINE;
          t = Math.max(tin, t - dt);
          empty = false;
          continue;
        }
        const step = fine > 0 ? dt / FINE : dt;
        if (fine > 0) --fine;
        t += step;
        if (fine === 0) empty = none;
        if (none) continue;
        // The way the value rises, in voxels and in the world.
        const ga = (value(x + 1, y, z) - value(x - 1, y, z)) / 510, gb = (value(x, y + 1, z) - value(x, y - 1, z)) / 510, gc = (value(x, y, z + 1) - value(x, y, z - 1)) / 510;
        const edge = 1 - Math.exp(-spec.gradScale * Math.hypot(ga, gb, gc));
        const wx = inv[0] * ga + inv[3] * gb + inv[6] * gc, wy = inv[1] * ga + inv[4] * gb + inv[7] * gc, wz = inv[2] * ga + inv[5] * gb + inv[8] * gc;
        const wl = Math.hypot(wx, wy, wz);
        const gl = Math.hypot(ga, gb, gc);
        // Half a cell out from a surface, so the tissue beneath does not shade it.
        const h = gl > 1e-9 ? (0.5 * light.cell * edge) / gl : 0;
        lightAt(x - ga * h, y - gb * h, z - gc * h);
        let nx_ = 0, ny_ = 0, nz_ = 0;
        const mix = wl > 1e-12 ? spec.shadeMix * edge : 0;
        if (mix > 0) {
          const q = (-wx * dw[0] - wy * dw[1] - wz * dw[2] > 0 ? 1 : -1) / wl;
          nx_ = q * wx;
          ny_ = q * wy;
          nz_ = q * wz;
        }
        const nl = mix > 0 ? Math.max(0, nx_ * spec.lightDir[0] + ny_ * spec.lightDir[1] + nz_ * spec.lightDir[2]) : 0;
        const nh = mix > 0 ? Math.max(0, nx_ * half[0] + ny_ * half[1] + nz_ * half[2]) : 0;
        const shine = nl > 0 ? ((spec.specular * (e + 8)) / 25.132741) * Math.pow(nh, e) : 0;
        const w = T * (1 - Math.exp(-s * step));
        for (let k = 0; k < 3; ++k) {
          const al = table[at + k] * spec.albedo;
          const L = spec.lightRgb[k] * held[3];
          // Light that has scattered once already, on its way here.
          const amb = held[k] + SECOND * al * (held[k] + L * 0.31830989 * 0.5);
          const inner = al * (L * phase + amb);
          const surface = mix > 0 ? (al * (1 - spec.specular) * 0.31830989 + shine) * nl * L + al * amb * (1 - spec.specular) : 0;
          const c = w * (inner + (surface - inner) * mix);
          if (k === 0) r += c;
          else if (k === 1) gr += c;
          else b += c;
        }
        T *= Math.exp(-s * step);
      }
      const cover = 1 - T;
      if (cover < 0.004) continue;
      const q = 4 * (py * W + px), x = spec.exposure / cover;
      out[q] = 255 * tone(r * x);
      out[q + 1] = 255 * tone(gr * x);
      out[q + 2] = 255 * tone(b * x);
      out[q + 3] = 255 * Math.min(1, cover * 1.02);
    }
  }
  return out;
}
