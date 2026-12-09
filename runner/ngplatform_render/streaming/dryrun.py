"""How many 16³ pages of each level a view would need (phase 0 b), without the renderer.

For a view (eye, target, up, vertical field of view, image size, an optional clip that keeps one side of a
plane), on a grid of every `stride`-th pixel:

1. Where the pixel's ray first meets tissue: marched through a coarse level (on the GPU, trilinear, half a
   voxel a step, then refined between the last two steps), tissue being a value above `threshold` (raw).
   The coarse level is cropped first: nothing counts as tissue where x or y is below 2 % of the extent or y
   above 94 % (the jar's wall in the HiP-CT heart).
2. The level that ray uses there: the finest level whose voxel is at least 0.7 of the pixel's footprint
   (the angle between neighbouring pixels' rays times the distance), as detail.plan chooses.
3. The pages of that level the ray passes through from 2 coarse voxels before the hit to `depth` mm behind
   it (sampled every half voxel of that level). Points the clip removes, or outside the volume, count for
   nothing.

Counted per level: unique pages; the GPU bytes they take (18³ uint16 a page: 16 and a one-voxel apron
each side); of them, pages with tissue in the coarse level within them or one coarse voxel around (the
rest would be empty under the transfer function, roughly); the 64³ store chunks the pages lie in, and with
their aprons; the cells of a top table that holds 8 or 16 pages a side (how many sub-tables a two-level
page table would need).

World coordinates are mm, x, y, z = voxel index × voxel size (array axes x, y, z of the HiP-CT stores).

    python -m ngplatform_render.streaming.dryrun [--coarse 4] [--stride 4] [--depth 0.1 0.3]
"""

from __future__ import annotations

import argparse
import json
import math
import time

import numpy as np

from . import reader
from .bench import HEART, tissue_mask

PAGE = 16
BRICK_BYTES = (PAGE + 2) ** 3 * 2
CHUNK = 64

VIEWS = {
    "surface wide": dict(eye=[156.53, -237.91, 15.74], target=[57.2, 45.9, 72.5], size=(2880, 3840), clip=None),
    "surface close": dict(eye=[68.08, -38.43, 53.35], target=[57, 5.9, 60], size=(3840, 2160), clip=None),
    "cut wide": dict(eye=[116.8, -252.1, 36.74], target=[57.2, 45.9, 72.5], size=(2880, 3840), clip=(1, 45.9)),
    "cut close": dict(eye=[77.9, 6.53, 88.06], target=[72, 45.9, 92], size=(3840, 2160), clip=(1, 45.9)),
}

_SRC = r"""
__device__ float sample(const unsigned short* v, int nx, int ny, int nz, float x, float y, float z) {
  x = fminf(fmaxf(x, 0.f), nx - 1.f); y = fminf(fmaxf(y, 0.f), ny - 1.f); z = fminf(fmaxf(z, 0.f), nz - 1.f);
  int x0 = min((int)x, nx - 2 < 0 ? 0 : nx - 2), y0 = min((int)y, ny - 2 < 0 ? 0 : ny - 2), z0 = min((int)z, nz - 2 < 0 ? 0 : nz - 2);
  float fx = x - x0, fy = y - y0, fz = z - z0;
  #define V(a, b, c) (float)v[((long long)(x0 + a) * ny + (y0 + b)) * nz + (z0 + c)]
  float c00 = V(0,0,0) * (1 - fz) + V(0,0,1) * fz, c01 = V(0,1,0) * (1 - fz) + V(0,1,1) * fz;
  float c10 = V(1,0,0) * (1 - fz) + V(1,0,1) * fz, c11 = V(1,1,0) * (1 - fz) + V(1,1,1) * fz;
  #undef V
  return ((c00 * (1 - fy) + c01 * fy) * (1 - fx)) + ((c10 * (1 - fy) + c11 * fy) * fx);
}

// The span of a ray inside the volume's box [0, n * vs) and on the kept side (coordinate >= clip) of a plane.
__device__ bool span(const float* o, const float* d, int nx, int ny, int nz, float vs, int clip_axis, float clip,
                     float* t0, float* t1) {
  float n[3] = {nx * vs, ny * vs, nz * vs};
  float a = 0.f, b = 1e30f;
  for (int k = 0; k < 3; ++k) {
    if (fabsf(d[k]) < 1e-12f) { if (o[k] < 0.f || o[k] > n[k]) return false; continue; }
    float ta = (0.f - o[k]) / d[k], tb = (n[k] - o[k]) / d[k];
    a = fmaxf(a, fminf(ta, tb)); b = fminf(b, fmaxf(ta, tb));
  }
  if (clip_axis >= 0) {
    int k = clip_axis;
    if (fabsf(d[k]) < 1e-12f) { if (o[k] < clip) return false; }
    else { float tp = (clip - o[k]) / d[k]; if (d[k] > 0.f) a = fmaxf(a, tp); else b = fminf(b, tp); }
  }
  *t0 = a; *t1 = b;
  return b > a;
}

extern "C" __global__ void march(const unsigned short* v, int nx, int ny, int nz, float vs, const float* O, const float* D, int m,
                                 float thr, int clip_axis, float clip, float* out) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= m) return;
  const float* o = O + 3 * i; const float* d = D + 3 * i;
  out[i] = -1.f;
  float t0, t1;
  if (!span(o, d, nx, ny, nz, vs, clip_axis, clip, &t0, &t1)) return;
  float step = 0.5f * vs, prev_t = t0, prev_v = -1.f;
  for (float t = t0; t <= t1; t += step) {
    float val = sample(v, nx, ny, nz, (o[0] + t * d[0]) / vs, (o[1] + t * d[1]) / vs, (o[2] + t * d[2]) / vs);
    if (val > thr) {
      float th = t;
      if (prev_v >= 0.f) {  // the crossing, between the last two samples
        float a = prev_t, b = t;
        for (int k = 0; k < 6; ++k) {
          float c = 0.5f * (a + b);
          float vc = sample(v, nx, ny, nz, (o[0] + c * d[0]) / vs, (o[1] + c * d[1]) / vs, (o[2] + c * d[2]) / vs);
          if (vc > thr) b = c; else a = c;
        }
        th = b;
      }
      out[i] = th;
      return;
    }
    prev_t = t; prev_v = val;
  }
}

// Page keys along each hit ray's shell: (level, px, py, pz) as ((level * 2048 + px) * 2048 + py) * 2048 + pz; -1 for none.
extern "C" __global__ void shell(const float* O, const float* D, const float* T, const int* L, int m, float vs0, float pre, float post,
                                 int nx0, int ny0, int nz0, int clip_axis, float clip, int maxs, long long* out) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= m) return;
  long long* o_ = out + (long long)i * maxs;
  int lv = L[i];
  int j = 0;
  if (lv >= 0 && T[i] >= 0.f) {
    const float* o = O + 3 * i; const float* d = D + 3 * i;
    float vs = vs0 * (float)(1 << lv);
    float step = 0.5f * vs;
    int n[3] = {(nx0 + (1 << lv) - 1) >> lv, (ny0 + (1 << lv) - 1) >> lv, (nz0 + (1 << lv) - 1) >> lv};
    long long last = -1;
    for (float t = T[i] - pre; t <= T[i] + post && j < maxs; t += step) {
      float p[3] = {o[0] + t * d[0], o[1] + t * d[1], o[2] + t * d[2]};
      if (clip_axis >= 0 && p[clip_axis] < clip) continue;
      int q[3]; bool ok = true;
      for (int k = 0; k < 3; ++k) { float x = p[k] / vs; if (x < 0.f || x >= n[k]) ok = false; q[k] = (int)floorf(x) / 16; }
      if (!ok) continue;
      long long key = (((long long)lv * 2048 + q[0]) * 2048 + q[1]) * 2048 + q[2];
      if (key != last) { o_[j++] = key; last = key; }
    }
  }
  for (; j < maxs; ++j) o_[j] = -1;
}

// Whether the coarse level has tissue within each page or one coarse voxel around it.
extern "C" __global__ void tissue(const unsigned short* v, int nx, int ny, int nz, int coarse, const long long* keys, int m, float thr,
                                  unsigned char* out) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= m) return;
  long long k = keys[i];
  int pz = k % 2048; k /= 2048; int py = k % 2048; k /= 2048; int px = k % 2048; int lv = (int)(k / 2048);
  // The page's voxels in level-0 units: 16 p 2^lv .. 16 (p + 1) 2^lv; in coarse voxels: / 2^coarse.
  double s = 16.0 * (double)(1 << lv) / (double)(1 << coarse);
  int lo[3] = {(int)floor(px * s) - 1, (int)floor(py * s) - 1, (int)floor(pz * s) - 1};
  int hi[3] = {(int)ceil((px + 1) * s) + 1, (int)ceil((py + 1) * s) + 1, (int)ceil((pz + 1) * s) + 1};
  int n[3] = {nx, ny, nz};
  for (int a = 0; a < 3; ++a) { lo[a] = max(lo[a], 0); hi[a] = min(hi[a], n[a]); }
  unsigned char hit = 0;
  for (int x = lo[0]; x < hi[0] && !hit; ++x)
    for (int y = lo[1]; y < hi[1] && !hit; ++y)
      for (int z = lo[2]; z < hi[2]; ++z)
        if ((float)v[((long long)x * ny + y) * nz + z] > thr) { hit = 1; break; }
  out[i] = hit;
}
"""


def decode_keys(keys: np.ndarray) -> np.ndarray:
    """(level, px, py, pz) rows from page keys."""
    k = keys.astype(np.int64)
    return np.stack([k // 2048 ** 3, (k // 2048 ** 2) % 2048, (k // 2048) % 2048, k % 2048], 1)


def rays(view: dict, stride: int):
    """Origins (the eye), unit directions and pixel angle for every stride-th pixel of a view (fovy 30°, up -z)."""
    from ..renderer import look_at
    from ..detail import pixel_rays

    W, H = view["size"]
    vp = look_at(view["eye"], view["target"], view.get("up", [0, 0, -1]), view.get("fov", 30.0), W / H, 0.1, 2000.0)
    inv = np.linalg.inv(vp)
    ys, xs = np.meshgrid(np.arange(stride // 2, H, stride), np.arange(stride // 2, W, stride), indexing="ij")
    _, d = pixel_rays(inv, W, H, xs.ravel().astype(np.float64), ys.ravel().astype(np.float64))
    _, dd = pixel_rays(inv, W, H, np.array([W / 2, W / 2 + 1.0]), np.array([H / 2, H / 2]))
    angle = float(np.linalg.norm(dd[1] - dd[0]))
    o = np.broadcast_to(np.asarray(view["eye"], np.float64), d.shape)
    return np.ascontiguousarray(o, np.float32), np.ascontiguousarray(d, np.float32), angle


def run(views: dict, coarse_data: np.ndarray, coarse_level: int, full_shape: tuple[int, int, int], vs0: float, threshold: float,
        stride: int, depths: list[float], levels: int, batch: int = 65536) -> dict:
    import cupy as cp

    mod = cp.RawModule(code=_SRC)
    march, shell, tissue = (mod.get_function(n) for n in ("march", "shell", "tissue"))
    nx, ny, nz = coarse_data.shape
    vol = cp.asarray(coarse_data)
    vsc = vs0 * 2 ** coarse_level
    out: dict = {}
    for name, view in views.items():
        t0 = time.perf_counter()
        o, d, angle = rays(view, stride)
        m = len(o)
        clip_axis, clip = view["clip"] if view["clip"] else (-1, 0.0)
        th = cp.empty(m, cp.float32)
        og, dg = cp.asarray(o), cp.asarray(d)
        march(((m + 127) // 128,), (128,), (vol, np.int32(nx), np.int32(ny), np.int32(nz), np.float32(vsc), og, dg, np.int32(m),
                                           np.float32(threshold), np.int32(clip_axis), np.float32(clip), th))
        t = cp.asnumpy(th)
        hit = t >= 0
        fp = angle * t
        # The finest level whose voxel is at least 0.7 of the pixel's footprint.
        lvl = np.where(hit, np.clip(np.ceil(np.log2(np.maximum(0.7 * fp, 1e-9) / vs0)), 0, levels - 1), -1).astype(np.int32)
        res: dict = {"rays": m, "hits": int(hit.sum()), "pixel_mm_at_nearest_hit": round(float(angle * t[hit].min()), 5) if hit.any() else None,
                     "pixel_mm_median": round(float(np.median(fp[hit])), 5) if hit.any() else None,
                     "level_share": {int(k): round(float((lvl == k).sum() / max(1, hit.sum())), 3) for k in np.unique(lvl[hit])}, "depths": {}}
        lg = cp.asarray(lvl)
        for depth in depths:
            pre, post = 2 * vsc, float(depth)
            maxs = int(math.ceil((pre + post) / (0.5 * vs0))) + 2
            keys_all = []
            for b0 in range(0, m, batch):
                b1 = min(m, b0 + batch)
                # Rays of fine levels take many steps: a batch's rows sized by its finest level.
                lmin = int(lvl[b0:b1][lvl[b0:b1] >= 0].min()) if (lvl[b0:b1] >= 0).any() else levels - 1
                ms_ = min(maxs, int(math.ceil((pre + post) / (0.5 * vs0 * 2 ** lmin))) + 2)
                buf = cp.empty((b1 - b0) * ms_, cp.int64)
                shell(((b1 - b0 + 127) // 128,), (128,), (og[b0:b1], dg[b0:b1], th[b0:b1], lg[b0:b1], np.int32(b1 - b0), np.float32(vs0),
                                                         np.float32(pre), np.float32(post), np.int32(full_shape[0]), np.int32(full_shape[1]),
                                                         np.int32(full_shape[2]), np.int32(clip_axis), np.float32(clip), np.int32(ms_), buf))
                u = cp.unique(buf)
                keys_all.append(u[u >= 0])
                del buf
            keys = cp.unique(cp.concatenate(keys_all)) if keys_all else cp.zeros(0, cp.int64)
            has = cp.zeros(len(keys), cp.uint8)
            if len(keys):
                tissue(((len(keys) + 127) // 128,), (128,), (vol, np.int32(nx), np.int32(ny), np.int32(nz), np.int32(coarse_level), keys,
                                                            np.int32(len(keys)), np.float32(threshold), has))
            pk = decode_keys(cp.asnumpy(keys))
            has = cp.asnumpy(has).astype(bool)
            per: dict = {}
            for lv in np.unique(pk[:, 0]):
                sel = pk[:, 0] == lv
                p = pk[sel, 1:]
                chunks = np.unique(p // (CHUNK // PAGE), axis=0)
                # With the apron: the chunks holding voxels 16 p - 1 .. 16 p + 16 of each page.
                lo = (PAGE * p - 1) // CHUNK
                hi = (PAGE * p + PAGE) // CHUNK
                ap = set()
                for dx in (0, 1):
                    for dy in (0, 1):
                        for dz in (0, 1):
                            c = np.stack([np.where(dx, hi[:, 0], lo[:, 0]), np.where(dy, hi[:, 1], lo[:, 1]), np.where(dz, hi[:, 2], lo[:, 2])], 1)
                            c = c[(c >= 0).all(1)]
                            ap.update(map(tuple, c.tolist()))
                per[int(lv)] = {"pages": int(sel.sum()), "pages_with_tissue": int(has[sel].sum()),
                                "gpu_GB": round(int(sel.sum()) * BRICK_BYTES / 1e9, 2),
                                "gpu_GB_tissue_pages": round(int(has[sel].sum()) * BRICK_BYTES / 1e9, 2),
                                "chunks": int(len(chunks)), "chunks_with_apron": len(ap),
                                "decoded_GB_chunks_with_apron": round(len(ap) * CHUNK ** 3 * 2 / 1e9, 1),
                                "top_cells_8": int(len(np.unique(p // 8, axis=0))), "top_cells_16": int(len(np.unique(p // 16, axis=0)))}
            res["depths"][str(depth)] = per
        res["seconds"] = round(time.perf_counter() - t0, 1)
        out[name] = res
        print(name, json.dumps(res), flush=True)
    del vol
    cp.get_default_memory_pool().free_all_blocks()
    return out


def main(argv: list[str] | None = None) -> dict:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default=HEART)
    ap.add_argument("--coarse", type=int, default=4)
    ap.add_argument("--stride", type=int, default=4)
    ap.add_argument("--depth", nargs="+", type=float, default=[0.1, 0.3])
    ap.add_argument("--threshold", type=float, default=20940.0)
    ap.add_argument("--views", nargs="*")
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    r = reader.ChunkReader(a.url, str(a.coarse), workers=128, disk=reader.DiskCache())
    lv = r.level
    t0 = time.perf_counter()
    data = r.read_box((0, 0, 0), lv.shape)
    print(f"coarse level {a.coarse} {lv.shape} read in {time.perf_counter() - t0:.1f} s", flush=True)
    data[~tissue_mask(lv, data, -1)] = 0  # the crop only: x, y near 0 and y near the top
    full = reader.open_level(a.url, "0")
    n_levels = 9
    views = {k: v for k, v in VIEWS.items() if not a.views or k in a.views}
    out = {"threshold": a.threshold, "coarse": a.coarse, "stride": a.stride,
           "views": run(views, data, a.coarse, full.shape, 0.00801, a.threshold, a.stride, a.depth, n_levels)}
    if a.out:
        with open(a.out, "w") as fh:
            json.dump(out, fh, indent=1)
    return out


if __name__ == "__main__":
    main()
