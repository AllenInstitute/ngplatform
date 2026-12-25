"""Pages of a multiscale volume on the GPU: a pool of page slots in one atlas texture, found through a page
table per level, filled from the store as they are asked for.

* A page is 16 voxels a side of one level, named (level, px, py, pz): voxels 16 p .. 16 p + 15 along each
  axis. It is held as a brick of 18³: the page and one voxel around it (the apron), so a trilinear sample
  anywhere in the page, and the gradient's central differences at its voxels, read only the brick. At the
  volume's edges the apron (and any part of a page past the edge) repeats the edge voxel, as a texture
  with clamped addressing reads it (renderer._tex_for).
* PageSource builds bricks of one level from the store's 64³ chunks (reader.ChunkReader): the pages asked
  for are grouped by the chunk they lie in, and each group's region (its pages and their aprons) is put
  together from that chunk and the neighbours the aprons reach into, through a memory cache of decoded
  chunks.
* HostPages keeps bricks in RAM (capped, least recently used out first) and every page's least and
  greatest value (incl. its apron) for as long as the pool lives, so a page found empty is not read again
  and a new threshold re-decides emptiness without reading.
* Atlas: a 3-D CUDA array of slots of 18³ uint16, read through a texture (0..1, trilinear, unnormalised
  coordinates) and written through a surface, a batch of bricks at a time by one kernel, which also keeps
  each slot's 4³ cells' least and greatest value (cell c: voxels 4 c - 1 .. 4 c + 4 of its page, which is
  what renderer.brick_bounds takes for a 4-voxel brick), for majorants under a transfer function later.
* PageTables: per level, a top table of cells of TOP pages a side, and a shared pool of sub-tables, one per
  cell that has a page loaded or known empty. A sub-table's entry for a page: its slot (>= 0), NOT_LOADED
  (-1) or EMPTY (-2); a top table's entry: its cell's sub-table, or -1 (every page of it not loaded).
  Two loads find a page; nothing is searched (a hash would need probing, and its worst case under a full
  table is long). With TOP = 8 the level-0 top table of the LADAF heart (850 × 741 × 1187 pages) is 1.48 M
  entries (5.9 MB) and a sub-table 2 KB; a flat table would be 3 GB. The tables are kept on the host
  too (the truth), and the GPU copy is written in batches.
* PagePool ties these together: request(pages) queues pages to load; a thread builds them (or finds them
  in RAM) and uploads them a batch at a time from pinned memory on a stream of its own, taking free slots
  or the least recently used pages' (never a page of the same request). freeze() stops every change on the
  GPU (bricks, tables, cells) until unfreeze(), so a render that accumulates sees one set of pages; pages
  asked for meanwhile are read into RAM and wait. wait() returns when everything asked for is done.

Order of writes on the upload stream for a reused slot: the old page's table entry is set NOT_LOADED, the
brick written, then the new page's entry: a kernel reading the tables while not frozen may sample a slot
mid-write for a frame (the interactive path starts its mean again when pages arrive), never a wrong page
once the stream is synchronised.
"""

from __future__ import annotations

import math
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Callable, Iterable

import numpy as np

from .reader import ChunkReader

PAGE = 16
APRON = 1
BRICK = PAGE + 2 * APRON  # 18
CELL = 4  # a majorant cell: 4 voxels a side, 4³ of them a page
CELLS = PAGE // CELL
TOP = 8  # pages a top-table cell holds, each side (see the module's notes)
NOT_LOADED = -1
EMPTY = -2
MAX_ATLAS_SIDE = 16384 // BRICK  # bricks along one side of the largest 3-D CUDA array (16384 voxels)

Page = tuple[int, int, int, int]  # (level, px, py, pz)

#: Decoded chunks a PageSource keeps (bytes; env NGP_STREAM_MEMO_GB, default 8): a find's rounds each ask for a few
#: pages of many chunks, so a chunk let go of is decoded again by a later round (the placenta's wide view at half size:
#: 16 s of reading with 2 GB, 6.5 s with 8).
MEMO_BYTES = int(float(__import__("os").environ.get("NGP_STREAM_MEMO_GB", 8)) * (1 << 30))


# ---------------------------------------------------------------- bricks from the store


class PageSource:
    """Bricks (18³, z, y, x, the level's dtype) of one level, from its store's chunks.

    spatial: the array axes of x, y, z (by the dimension names x, y, z when given; else the last three axes
    taken as z, y, x, as OME orders them). fixed: the index read on every other axis (0 when not given).
    transform: the values as the renderer holds them, uint16 (a block of the level's values to the coarse level's
    scale: volumes.onto_scale with Loaded.scale()); none: as stored (uint16 stores only).
    cylinder: volume.cylinder (volumes.hide_outside_cylinder): what lies outside it cleared in every brick, as in the
    coarse level, so a page wholly outside is empty."""

    def __init__(self, chunks: ChunkReader, spatial: tuple[int, int, int] | None = None, fixed: dict[int, int] | None = None,
                 memo_bytes: int | None = None, transform: Callable[[np.ndarray], np.ndarray] | None = None,
                 cylinder: float | tuple[float, float, float, float] | None = None):
        lv = chunks.level
        nd = len(lv.shape)
        if spatial is None:
            spatial = tuple(lv.names.index(n) for n in "xyz") if all(n in lv.names for n in "xyz") else (nd - 1, nd - 2, nd - 3)
        self.reader = chunks
        self.level = lv
        self.spatial = tuple(int(a) for a in spatial)
        # x, y, z (0, 1, 2) slowest first as a decoded chunk lies in memory (array order, C): build() makes its regions in
        # this order, so its copies from the chunks run along memory (across it, x, y, z regions of a store whose x is the
        # last axis took 70 ms a chunk, and z, y, x ones of a store whose x is the first did as badly).
        self._mem = tuple(int(v) for v in np.argsort(self.spatial))
        self.fixed = {a: int((fixed or {}).get(a, 0)) for a in range(nd) if a not in self.spatial}
        self.shape = tuple(int(lv.shape[a]) for a in self.spatial)  # x, y, z
        self.chunk = tuple(int(lv.chunk[a]) for a in self.spatial)
        if any(c % PAGE for c in self.chunk):
            raise ValueError(f"{lv.base}: chunks {self.chunk} are not whole pages of {PAGE}")
        self.pages = tuple(-(-n // PAGE) for n in self.shape)  # pages along x, y, z
        self.transform = transform
        self.cylinder = cylinder
        self.dtype = np.dtype(np.uint16) if transform is not None else lv.dtype
        # The fill value as the bricks hold it (a page all of it is empty).
        self.fill = float(transform(np.array([lv.fill], lv.dtype))[0]) if transform is not None else lv.fill
        self._memo: OrderedDict[tuple[int, int, int], np.ndarray | None] = OrderedDict()
        self._memo_bytes = 0
        self.memo_max = int(MEMO_BYTES if memo_bytes is None else memo_bytes)
        self._lock = threading.Lock()
        self.chunks_read = 0
        self.read_seconds = 0.0  # build(): reading the chunks its pages lie in (incl. decoding)
        self.cut_seconds = 0.0  # build(): cutting the bricks from them
        self.outside_pages = 0  # build(): pages wholly outside the cylinder (not read)

    def _array_coord(self, c: tuple[int, int, int]) -> tuple[int, ...]:
        out = [0] * len(self.level.shape)
        for k, a in enumerate(self.spatial):
            out[a] = int(c[k])
        for a, i in self.fixed.items():
            out[a] = i // self.level.chunk[a]
        return tuple(out)

    def _to_xyz(self, a: np.ndarray | None) -> np.ndarray | None:
        """A decoded chunk (array order) as x, y, z: other axes taken at their fixed index."""
        if a is None:
            return None
        sel = tuple(slice(None) if ax in self.spatial else self.fixed[ax] % self.level.chunk[ax] for ax in range(a.ndim))
        a = a[sel]
        kept = [ax for ax in range(len(self.level.shape)) if ax in self.spatial]
        return np.transpose(a, [kept.index(ax) for ax in self.spatial])

    def chunks_xyz(self, coords: Iterable[tuple[int, int, int]]) -> dict[tuple[int, int, int], np.ndarray | None]:
        """Chunks (x, y, z grid index) as x, y, z arrays of the whole chunk shape (None: the fill value), through
        the memory cache; the ones not there read at once."""
        coords = list(dict.fromkeys(coords))
        out: dict = {}
        with self._lock:
            for c in coords:
                if c in self._memo:
                    self._memo.move_to_end(c)
                    out[c] = self._memo[c]
        todo = [c for c in coords if c not in out]
        if todo:
            got = self.reader.read([self._array_coord(c) for c in todo])
            with self._lock:
                for c in todo:
                    a = self._to_xyz(got[self._array_coord(c)])
                    out[c] = a
                    self.chunks_read += 1
                    if c not in self._memo:
                        self._memo[c] = a
                        self._memo_bytes += a.nbytes if a is not None else 0
                while self._memo_bytes > self.memo_max and self._memo:
                    _, old = self._memo.popitem(last=False)
                    self._memo_bytes -= old.nbytes if old is not None else 0
        return out

    def _rspan(self, a: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """For pages (k, 3: px, py, pz): the least and greatest distance from the cylinder's axis, as a fraction of its
        radius (hide_outside_cylinder's r), over their brick's voxels (apron included; past the volume's edge clamped,
        as the apron there repeats the edge voxel)."""
        WX, WY = self.shape[0], self.shape[1]
        c = self.cylinder
        cx, cy, rx, ry = (0.5, 0.5, float(c) / 2, float(c) / 2) if np.isscalar(c) else c
        near, far = [], []
        for k, (W, cc, rr) in enumerate(((WX, cx, rx), (WY, cy, ry))):
            v0 = np.clip(a[:, k] * PAGE - APRON, 0, W - 1)
            v1 = np.clip((a[:, k] + 1) * PAGE + APRON - 1, 0, W - 1)
            ctr = cc * W - 0.5
            near.append(np.maximum(0.0, np.maximum(v0 - ctr, ctr - v1)) / (rr * W))
            far.append(np.maximum(np.abs(v0 - ctr), np.abs(v1 - ctr)) / (rr * W))
        return np.hypot(near[0], near[1]), np.hypot(far[0], far[1])

    def outside(self, a: np.ndarray) -> np.ndarray:
        """Which pages (k, 3: px, py, pz) lie wholly outside the cylinder, apron included (every voxel of their brick
        cleared by hide_outside_cylinder): the voxel of the brick's box nearest the ellipse's centre is outside it.
        All False without a cylinder."""
        if self.cylinder is None or not len(a):
            return np.zeros(len(a), bool)
        return self._rspan(a)[0] > 1

    def _inside(self, a: np.ndarray) -> np.ndarray:
        """(n, 18, 18) bool, y then x: whether each brick voxel column of pages `a` (n, 3) lies inside the cylinder, as
        volumes.hide_outside_cylinder decides it (in float64, cut where r > 1); a column of the apron past the
        volume's edge as the edge voxel it repeats."""
        WX, WY = self.shape[0], self.shape[1]
        c = self.cylinder
        cx, cy, rx, ry = (0.5, 0.5, float(c) / 2, float(c) / 2) if np.isscalar(c) else c
        j = np.arange(BRICK)
        xx = np.clip(a[:, 0:1] * PAGE - APRON + j, 0, WX - 1)  # (n, 18)
        yy = np.clip(a[:, 1:2] * PAGE - APRON + j, 0, WY - 1)
        dx = (xx - (cx * WX - 0.5)) / (rx * WX)
        dy = (yy - (cy * WY - 0.5)) / (ry * WY)
        return ~(np.hypot(dy[:, :, None], dx[:, None, :]) > 1)

    def build(self, pages: Iterable[tuple[int, int, int]], minmax: dict | None = None,
              skip_fill: bool = False) -> dict[tuple[int, int, int], np.ndarray]:
        """Bricks of pages (px, py, pz): {page: (18, 18, 18) z, y, x array}; with `minmax`, each page's least and
        greatest value put in it too. Pages are grouped by the chunk they lie in; a group's bricks are cut from its
        region in one strided copy (pages lie 16 voxels apart in it), not a page at a time, and the groups are cut on
        BUILD_THREADS threads at once (numpy lets go of the GIL while it copies and reduces).
        Pages wholly outside the cylinder (outside()) are not read: all 0. With `skip_fill` (and `minmax`), pages that
        are all the fill value are left out of what is returned (their least and greatest value is all a pool needs
        of them: they are empty)."""
        t0 = time.perf_counter()
        a_all = np.asarray(pages if isinstance(pages, np.ndarray) else list(pages), np.int64).reshape(-1, 3)
        if not len(a_all):
            return {}
        skip_fill = skip_fill and minmax is not None
        out: dict[tuple[int, int, int], np.ndarray] = {}
        gone = self.outside(a_all)
        if gone.any():
            self.outside_pages += int(gone.sum())
            keys = list(map(tuple, a_all[gone].tolist()))
            if minmax is not None:
                minmax.update(dict.fromkeys(keys, (0, 0)))
            if not (skip_fill and self.fill == 0):
                zero = np.zeros((BRICK, BRICK, BRICK), self.dtype)
                zero.flags.writeable = False
                out.update(dict.fromkeys(keys, zero))
            a_all = a_all[~gone]
            if not len(a_all):
                return out
        P = np.asarray(self.chunk) // PAGE  # pages a chunk holds, each side
        n = np.asarray(self.shape)
        C = np.asarray(self.chunk)
        gk = a_all // P
        order = np.lexsort((gk[:, 2], gk[:, 1], gk[:, 0]))
        a_all, gk = a_all[order], gk[order]
        groups = np.split(a_all, np.flatnonzero(np.any(np.diff(gk, axis=0) != 0, axis=1)) + 1)
        # The region a group needs (its pages with aprons, within the volume), and the chunks it touches.
        need = []
        all_chunks: set[tuple[int, int, int]] = set()
        for a in groups:
            lo_req = a.min(0) * PAGE - APRON
            hi_req = (a.max(0) + 1) * PAGE + APRON
            lo, hi = np.clip(lo_req, 0, n), np.clip(hi_req, 0, n)
            need.append((a, lo_req, hi_req, lo, hi))
            rng = [range(int(lo[k] // C[k]), int((hi[k] - 1) // C[k]) + 1) for k in range(3)]
            all_chunks.update((x, y, z) for x in rng[0] for y in rng[1] for z in rng[2])
        got = self.chunks_xyz(all_chunks)
        t1 = time.perf_counter()

        m = self._mem
        to_zyx = (0, 1 + m.index(2), 1 + m.index(1), 1 + m.index(0))  # a stack (n, axes m) as (n, z, y, x)
        offs = np.cumsum([0] + [len(it[0]) for it in need])
        N = int(offs[-1])
        raw = np.empty((N, BRICK, BRICK, BRICK), self.level.dtype)  # every brick, z, y, x, as read

        def one(i):
            """Group i's bricks into raw: its region (the chunks' memory order m, so the copies into it run along
            memory), every page of the region's box a view, the ones asked for taken. Only copies here: the rest
            (transform, cut, least and greatest) is done on all the bricks at once below, as a group's few numpy calls
            each, under the GIL, took longer than its copies (a find round's pages are few to a chunk)."""
            a, lo_req, hi_req, lo, hi = need[i]
            region = np.empty(tuple(int((hi - lo)[k]) for k in m), self.level.dtype)
            rng = [range(int(lo[k] // C[k]), int((hi[k] - 1) // C[k]) + 1) for k in range(3)]
            for cx in rng[0]:
                for cy in rng[1]:
                    for cz in rng[2]:
                        c0 = (cx * int(C[0]), cy * int(C[1]), cz * int(C[2]))
                        a0 = [max(int(lo[k]), c0[k]) for k in range(3)]
                        a1 = [min(int(hi[k]), c0[k] + int(C[k])) for k in range(3)]
                        dst = tuple(slice(a0[k] - int(lo[k]), a1[k] - int(lo[k])) for k in m)
                        ch = got[(cx, cy, cz)]
                        if ch is None:
                            region[dst] = self.level.fill
                        else:
                            region[dst] = ch.transpose(m)[tuple(slice(a0[k] - c0[k], a1[k] - c0[k]) for k in m)]
            pad = [(int(lo[k] - lo_req[k]), int(hi_req[k] - hi[k])) for k in m]
            if any(p for pp in pad for p in pp):
                region = np.ascontiguousarray(np.pad(region, pad, mode="edge"))  # the edge voxel repeated, as clamped addressing reads
            base = a.min(0)
            npg = (a.max(0) - base + 1)[list(m)]
            st = region.strides
            view = np.ndarray((*npg, BRICK, BRICK, BRICK), region.dtype, region, 0, (st[0] * PAGE, st[1] * PAGE, st[2] * PAGE, *st))
            rel = a - base
            got_m = view[rel[:, m[0]], rel[:, m[1]], rel[:, m[2]]]  # (n, axes m)
            raw[offs[i]:offs[i + 1]] = got_m if to_zyx == (0, 1, 2, 3) else got_m.transpose(to_zyx)

        pool = _build_pool()
        if len(need) > 1:
            list(pool.map(one, range(len(need))))
        else:
            one(0)
        a_cat = np.concatenate([it[0] for it in need])
        # The transform, the cut (where a brick crosses the cylinder's wall) and each brick's least and greatest value:
        # on all the bricks, in a few large slices across the threads.
        final = raw if self.transform is None else np.empty((N, BRICK, BRICK, BRICK), self.dtype)
        wall = np.flatnonzero(self._rspan(a_cat)[1] > 1) if self.cylinder is not None else None
        lo_v = np.empty(N, final.dtype)
        hi_v = np.empty(N, final.dtype)
        cuts = np.linspace(0, N, max(1, min(BUILD_THREADS, N // 256)) + 1).astype(int)

        def post(j):
            i0, i1 = int(cuts[j]), int(cuts[j + 1])
            if i1 <= i0:
                return
            if self.transform is not None:
                final[i0:i1] = self.transform(raw[i0:i1])
            if wall is not None:
                w = wall[(wall >= i0) & (wall < i1)]
                if len(w):
                    final[w] *= self._inside(a_cat[w])[:, None, :, :].astype(final.dtype)  # z: every one alike
            if minmax is not None:
                flat = final[i0:i1].reshape(i1 - i0, -1)
                lo_v[i0:i1] = flat.min(1)
                hi_v[i0:i1] = flat.max(1)

        if len(cuts) > 2:
            list(pool.map(post, range(len(cuts) - 1)))
        else:
            post(0)
        keys = list(map(tuple, a_cat.tolist()))
        if minmax is None:
            out.update(zip(keys, final))
        else:
            minmax.update(zip(keys, zip(lo_v.tolist(), hi_v.tolist())))
            if skip_fill:
                keep = np.flatnonzero(~((lo_v == hi_v) & (lo_v == self.fill)))
                out.update((keys[i], final[i]) for i in keep.tolist())
            else:
                out.update(zip(keys, final))
        self.read_seconds += t1 - t0
        self.cut_seconds += time.perf_counter() - t1
        return out


#: Pages prefetch() builds at a time (a request arriving meanwhile waits for at most this many).
PREFETCH_BATCH = 8192

#: Threads cutting a build's groups of pages (env NGP_STREAM_BUILD_THREADS).
BUILD_THREADS = int(__import__("os").environ.get("NGP_STREAM_BUILD_THREADS", 16))
_build_executor = None
_build_lock = threading.Lock()


def _build_pool():
    global _build_executor
    with _build_lock:
        if _build_executor is None:
            from concurrent.futures import ThreadPoolExecutor

            _build_executor = ThreadPoolExecutor(max_workers=BUILD_THREADS, thread_name_prefix="ngp-build")
        return _build_executor


# ---------------------------------------------------------------- the host cache


class HostPages:
    """Bricks in RAM by page, at most `max_bytes`, least recently used out first; and every page's least and
    greatest value (its brick's, apron included) for as long as this lives."""

    def __init__(self, max_bytes: int = 8 << 30):
        self.max_bytes = int(max_bytes)
        self.bytes = 0
        self._d: OrderedDict[Page, np.ndarray] = OrderedDict()
        self.minmax: dict[Page, tuple[int, int]] = {}
        self._lock = threading.Lock()
        self.hits = 0
        self.misses = 0

    def get(self, key: Page) -> np.ndarray | None:
        with self._lock:
            b = self._d.get(key)
            if b is None:
                self.misses += 1
                return None
            self._d.move_to_end(key)
            self.hits += 1
            return b

    def put(self, key: Page, brick: np.ndarray, minmax: tuple[int, int] | None = None, keep: bool = True) -> None:
        """The page's least and greatest value (given, or from the brick) kept; the brick too unless not `keep` (a
        page found empty: only its least and greatest are needed again)."""
        with self._lock:
            if key not in self.minmax:
                self.minmax[key] = minmax if minmax is not None else (int(brick.min()), int(brick.max()))
            if key in self._d or not keep:
                return
            # A copy: a brick built with others is a view of their one array (PageSource.build), which a view kept
            # here would keep whole, uncounted (RAM grew far past max_bytes).
            brick = brick.copy() if brick.base is not None else brick
            self._d[key] = brick
            self.bytes += brick.nbytes
            while self.bytes > self.max_bytes and len(self._d) > 1:
                _, old = self._d.popitem(last=False)
                self.bytes -= old.nbytes

    def __contains__(self, key: Page) -> bool:
        return key in self._d

    def __len__(self) -> int:
        return len(self._d)


# ---------------------------------------------------------------- GPU side


def _cupy():
    import cupy

    return cupy


_SRC = r"""
// Bricks (n, 18, 18, 18; z, y, x) into their slots of the atlas, through a surface; each slot's 4^3 cells' least
// and greatest value (cell c: brick voxels 4 c .. 4 c + 5 along each axis) into cmin/cmax (slot, z, y, x).
extern "C" __global__ void put_bricks(const unsigned short* src, const int* slots, int n, unsigned long long surf,
                                      int ax, int ay, unsigned short* cmin, unsigned short* cmax) {
  const int B = 18;
  int b = blockIdx.x;
  if (b >= n) return;
  int s = slots[b];
  int ox = (s % ax) * B, oy = ((s / ax) % ay) * B, oz = (s / (ax * ay)) * B;
  const unsigned short* v = src + (long long)b * B * B * B;
  for (int i = threadIdx.x; i < B * B * B; i += blockDim.x) {
    int x = i % B, y = (i / B) % B, z = i / (B * B);
    surf3Dwrite<unsigned short>(v[i], (cudaSurfaceObject_t)surf, (ox + x) * (int)sizeof(unsigned short), oy + y, oz + z);
  }
  int t = threadIdx.x;
  if (t < 64) {
    int cx = t % 4, cy = (t / 4) % 4, cz = t / 16;
    unsigned short lo = 65535, hi = 0;
    for (int z = 4 * cz; z < 4 * cz + 6; ++z)
      for (int y = 4 * cy; y < 4 * cy + 6; ++y)
        for (int x = 4 * cx; x < 4 * cx + 6; ++x) {
          unsigned short w = v[(z * B + y) * B + x];
          lo = min(lo, w); hi = max(hi, w);
        }
    cmin[(long long)s * 64 + t] = lo;
    cmax[(long long)s * 64 + t] = hi;
  }
}
"""

_mod = None


def _kernels():
    global _mod
    cp = _cupy()
    if _mod is None:
        _mod = cp.RawModule(code=_SRC)
    return _mod


def atlas_grid(slots: int) -> tuple[int, int, int]:
    """Bricks along x, y, z of an atlas of at least `slots` slots: as near a cube as the array's limit allows."""
    s = max(1, int(slots))
    side = min(MAX_ATLAS_SIDE, max(1, math.ceil(s ** (1 / 3))))
    ax = ay = min(side, s)
    az = -(-s // (ax * ay))
    if az > MAX_ATLAS_SIDE:
        ax = ay = MAX_ATLAS_SIDE
        az = -(-s // (ax * ay))
        if az > MAX_ATLAS_SIDE:
            raise ValueError(f"{slots} slots do not fit one 3-D CUDA array")
    return ax, ay, az


class Atlas:
    """The pool's bricks on the GPU (see the module's notes). `tex`: the texture object; `cmin`, `cmax`:
    (slots, 4, 4, 4) uint16 (z, y, x) cells' least and greatest raw value."""

    def __init__(self, slots: int, dtype=np.uint16, device: int = 0):
        cp = _cupy()
        from cupy.cuda import runtime, texture

        if np.dtype(dtype) != np.uint16:
            raise ValueError("the atlas holds uint16 bricks")
        self.device = device
        self.grid = atlas_grid(slots)
        ax, ay, az = self.grid
        self.slots = ax * ay * az
        with cp.cuda.Device(device):
            desc = texture.ChannelFormatDescriptor(16, 0, 0, 0, runtime.cudaChannelFormatKindUnsigned)
            self.arr = texture.CUDAarray(desc, ax * BRICK, ay * BRICK, az * BRICK, runtime.cudaArraySurfaceLoadStore)
            res = texture.ResourceDescriptor(runtime.cudaResourceTypeArray, cuArr=self.arr)
            tdesc = texture.TextureDescriptor(addressModes=(runtime.cudaAddressModeClamp,) * 3, filterMode=runtime.cudaFilterModeLinear,
                                              readMode=runtime.cudaReadModeNormalizedFloat, normalizedCoords=0)
            self.tex = texture.TextureObject(res, tdesc)
            self.surf = texture.SurfaceObject(res)
            self.cmin = cp.zeros((self.slots, CELLS, CELLS, CELLS), cp.uint16)
            self.cmax = cp.zeros((self.slots, CELLS, CELLS, CELLS), cp.uint16)
        self.nbytes = self.slots * BRICK ** 3 * 2 + 2 * self.cmin.nbytes

    @staticmethod
    def bytes_for(slots: int) -> int:
        ax, ay, az = atlas_grid(slots)
        n = ax * ay * az
        return n * BRICK ** 3 * 2 + 2 * n * CELL ** 3 * 2

    def put(self, bricks_dev, slots_dev, n: int, stream) -> None:
        """Bricks already on the GPU ((n, 18, 18, 18) uint16) into their slots, on `stream`."""
        if n == 0:
            return
        ax, ay, _ = self.grid
        _kernels().get_function("put_bricks")((n,), (256,), (bricks_dev, slots_dev, np.int32(n), np.uint64(self.surf.ptr), np.int32(ax),
                                                            np.int32(ay), self.cmin, self.cmax), stream=stream)

    def read(self) -> np.ndarray:
        """The whole atlas, (az * 18, ay * 18, ax * 18) on the host (for tests)."""
        ax, ay, az = self.grid
        out = np.empty((az * BRICK, ay * BRICK, ax * BRICK), np.uint16)
        self.arr.copy_to(out)
        return out

    def brick(self, slot: int, atlas: np.ndarray | None = None) -> np.ndarray:
        """Slot `slot`'s brick (z, y, x) from a copy of the atlas (read() when not given)."""
        a = self.read() if atlas is None else atlas
        ax, ay, _ = self.grid
        x, y, z = slot % ax, (slot // ax) % ay, slot // (ax * ay)
        return a[z * BRICK:(z + 1) * BRICK, y * BRICK:(y + 1) * BRICK, x * BRICK:(x + 1) * BRICK]


class PageTables:
    """Per-level two-level page tables (see the module's notes): the host's copy is the truth; set() writes
    entries there and queues them; flush(stream) writes the queued ones on the GPU.

    GPU arrays: top (all levels' top tables, flat, int32), top_offset (levels,) int32 where each level's
    starts, top_dims (levels, 3) int32 cells along x, y, z (a cell's index: offset + (cz * ty + cy) * tx + cx),
    sub (sub-tables, TOP, TOP, TOP) int32 (z, y, x within the cell)."""

    def __init__(self, page_dims: list[tuple[int, int, int]], top: int = TOP, subtables: int = 1024, device: int = 0):
        cp = _cupy()
        self.top_side = int(top)
        if self.top_side < 1 or self.top_side & (self.top_side - 1):
            raise ValueError(f"top {top}: a power of 2 (the kernels find a page's cell by shifts)")
        self.page_dims = [tuple(int(v) for v in d) for d in page_dims]
        self.cell_dims = [tuple(-(-v // self.top_side) for v in d) for d in self.page_dims]
        sizes = [math.prod(d) for d in self.cell_dims]
        self.offsets = np.concatenate([[0], np.cumsum(sizes)[:-1]]).astype(np.int64)
        self.device = device
        T3 = self.top_side ** 3
        self.h_top = np.full(int(sum(sizes)), -1, np.int32)
        self.h_sub = np.full((int(subtables), T3), NOT_LOADED, np.int32)
        self.sub_used = np.zeros(int(subtables), np.int32)  # entries not NOT_LOADED in each sub-table
        self.free_subs = list(range(int(subtables) - 1, -1, -1))
        with cp.cuda.Device(device):
            self.top = cp.asarray(self.h_top)
            self.sub = cp.asarray(self.h_sub)
            self.top_offset = cp.asarray(self.offsets.astype(np.int32))
            self.top_dims = cp.asarray(np.asarray(self.cell_dims, np.int32).reshape(-1, 3))
        self._top_q: dict[int, int] = {}
        self._sub_q: dict[int, int] = {}
        self._grown = False

    @property
    def nbytes(self) -> int:
        return self.h_top.nbytes + self.h_sub.nbytes + 16 * len(self.page_dims)

    def _where(self, key: Page) -> tuple[int, int]:
        lv, px, py, pz = key
        T = self.top_side
        tx, ty, _ = self.cell_dims[lv]
        cell = int(self.offsets[lv]) + ((pz // T) * ty + (py // T)) * tx + (px // T)
        local = ((pz % T) * T + (py % T)) * T + (px % T)
        return cell, local

    def get(self, key: Page) -> int:
        cell, local = self._where(key)
        s = self.h_top[cell]
        return NOT_LOADED if s < 0 else int(self.h_sub[s, local])

    def get_many(self, keys) -> np.ndarray:
        """get() of each of (k, 4) keys (level, px, py, pz) at once: int64 entries."""
        k = np.asarray(keys, np.int64).reshape(-1, 4)
        out = np.full(len(k), NOT_LOADED, np.int64)
        if not len(k):
            return out
        T = self.top_side
        lv, px, py, pz = k.T
        cd = np.asarray(self.cell_dims, np.int64).reshape(-1, 3)[lv]
        cell = self.offsets[lv] + ((pz // T) * cd[:, 1] + (py // T)) * cd[:, 0] + (px // T)
        local = ((pz % T) * T + (py % T)) * T + (px % T)
        sub = self.h_top[cell]
        has = sub >= 0
        out[has] = self.h_sub[sub[has], local[has]]
        return out

    def set(self, key: Page, value: int) -> None:
        cell, local = self._where(key)
        s = int(self.h_top[cell])
        if s < 0:
            if value == NOT_LOADED:
                return
            if not self.free_subs:
                self._grow()
            s = self.free_subs.pop()
            self.h_sub[s] = NOT_LOADED
            self.h_top[cell] = s
            self._top_q[cell] = s
            self._sub_q.update({s * self.h_sub.shape[1] + i: NOT_LOADED for i in range(self.h_sub.shape[1])})
        old = int(self.h_sub[s, local])
        if old == value:
            return
        self.h_sub[s, local] = value
        self._sub_q[s * self.h_sub.shape[1] + local] = value
        self.sub_used[s] += (value != NOT_LOADED) - (old != NOT_LOADED)
        if self.sub_used[s] == 0:
            # Nothing loaded or known in the cell: its sub-table back to the free list.
            self.h_top[cell] = -1
            self._top_q[cell] = -1
            self.free_subs.append(s)

    def _grow(self) -> None:
        n = self.h_sub.shape[0]
        self.h_sub = np.concatenate([self.h_sub, np.full_like(self.h_sub, NOT_LOADED)])
        self.sub_used = np.concatenate([self.sub_used, np.zeros(n, np.int32)])
        self.free_subs = list(range(2 * n - 1, n - 1, -1)) + self.free_subs
        self._grown = True

    def flush(self, stream=None) -> None:
        """The queued entries on the GPU (on `stream`); after a growth, the whole sub-table pool again."""
        cp = _cupy()
        with cp.cuda.Device(self.device):
            ctx = stream if stream is not None else cp.cuda.Stream.null
            with ctx:
                if self._grown:
                    self.sub = cp.asarray(self.h_sub)
                    self._sub_q.clear()
                    self._grown = False
                for arr, q in ((self.top, self._top_q), (self.sub.reshape(-1), self._sub_q)):
                    if q:
                        idx = np.fromiter(q.keys(), np.int64, len(q))
                        val = np.fromiter(q.values(), np.int32, len(q))
                        arr[cp.asarray(idx)] = cp.asarray(val)
                        q.clear()


# ---------------------------------------------------------------- the pool


@dataclass
class PoolStats:
    requested: int = 0  # pages asked for (each time)
    uploaded: int = 0
    evicted: int = 0
    empty: int = 0  # pages found empty (not uploaded)
    built: int = 0  # bricks built from the store
    from_host: int = 0  # bricks found in RAM
    overflow: int = 0  # pages of a request that did not fit the pool
    prefetched: int = 0  # pages built ahead into RAM (prefetch())
    upload_seconds: float = 0.0
    build_seconds: float = 0.0
    prefetch_seconds: float = 0.0
    extra: dict = field(default_factory=dict)


class PagePool:
    """Pages of a multiscale volume on the GPU (see the module's notes).

    sources: one PageSource a level (index = level number, finest first; a level may be None).
    slots: bricks the atlas holds. host_bytes: the RAM page cache's cap. empty_below: a page whose greatest
    value (apron included) is below this is empty; every page that is all the fill value is empty anyway.
    batch: bricks uploaded at a time (the pinned staging buffer holds two batches)."""

    def __init__(self, sources: list[PageSource | None], slots: int, host_bytes: int = 8 << 30, empty_below: float | None = None,
                 batch: int = 2048, device: int = 0, top: int = TOP):
        cp = _cupy()
        self.sources = sources
        self.device = device
        self.empty_below = empty_below
        self.batch = int(batch)
        dims = [s.pages if s is not None else (1, 1, 1) for s in sources]
        self.tables = PageTables(dims, top=top, device=device)
        self.atlas = Atlas(slots, device=device)
        self.host = HostPages(host_bytes)
        self.slot_page: list[Page | None] = [None] * self.atlas.slots
        self.page_slot: dict[Page, int] = {}
        # Each slot's page (level, px, py, pz; -1 for a free slot), kept as slots are filled and let go: slot_keys()
        # copies it (built from page_slot each time it took seconds a call with a million pages resident).
        self._keys = np.full((self.atlas.slots, 4), -1, np.int32)
        self.lru: OrderedDict[Page, None] = OrderedDict()  # resident pages, least recently used first
        self.free = list(range(self.atlas.slots - 1, -1, -1))
        self.empty: set[Page] = set()
        self.stats = PoolStats()
        self.version = 0  # counts changes of what is on the GPU (a renderer remakes its majorants when it moves)
        with cp.cuda.Device(device):
            self.stream = cp.cuda.Stream(non_blocking=True)
            nb = self.batch * BRICK ** 3 * 2
            self._pinned = [cp.cuda.alloc_pinned_memory(nb) for _ in range(2)]
            self._staging = [np.frombuffer(m, np.uint16, self.batch * BRICK ** 3).reshape(self.batch, BRICK, BRICK, BRICK) for m in self._pinned]
            self._events = [None, None]
            # The tables and the atlas's cells were filled on this thread's stream, the pages come on the pool's own, and
            # nothing orders the two: on a busy GPU the filling ran after the first pages' upload and wiped what they had
            # written (their cells 0: drawn as nothing there; their table entries: the coarse level drawn). So it is
            # waited for before the first upload can start.
            cp.cuda.get_current_stream().synchronize()
        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._queue: list[list[Page]] = []
        self._ahead: list[list[Page]] = []  # prefetch(): pages to build into RAM when no request waits
        self._busy = False  # a request is being worked on (reading, building or uploading)
        self._asked = 0  # requests made, and the last of them done: wait() waits for those made before it, not later ones
        self._finished = 0
        self._uploading = False  # the GPU's pages or tables are being changed
        self._frozen = False
        self._kept: set[Page] = set()  # pages not evicted (keep(): a find's pages, while it runs)
        self._closed = False
        self.error: BaseException | None = None
        self._thread = threading.Thread(target=self._run, daemon=True, name="ngp-pages")
        self._thread.start()

    # ------------------------------------------------------------ the API

    def request(self, pages) -> None:
        """Load these pages ((k, 4) level, px, py, pz) when they are not on the GPU or known empty."""
        ps = [tuple(int(v) for v in p) for p in np.asarray(pages, np.int64).reshape(-1, 4)]
        with self._cond:
            self.stats.requested += len(ps)
            self._asked += 1
            self._queue.append(ps)
            self._cond.notify_all()

    def prefetch(self, pages) -> None:
        """Build these pages ((k, 4)) into RAM (the host cache) ahead of a request for them, while the pool has
        nothing else to do (a still's next tile's pages, while this one samples: frozen, the pool takes no requests).
        Nothing goes on the GPU; requests come first (a request waits at most for the PREFETCH_BATCH being built);
        wait() does not wait for these."""
        ps = [tuple(int(v) for v in p) for p in np.asarray(pages, np.int64).reshape(-1, 4)]
        if not ps:
            return
        with self._cond:
            self._ahead.append(ps)
            self._cond.notify_all()

    def state(self, pages) -> np.ndarray:
        """Each page's table entry: its slot, NOT_LOADED or EMPTY (as the host's tables have it)."""
        with self._lock:
            return self.tables.get_many(pages)

    def resident(self, pages) -> np.ndarray:
        """Whether each page is on the GPU (or known empty: nothing to load)."""
        return self.state(pages) != NOT_LOADED

    def wait(self, timeout: float | None = None) -> bool:
        """Until every request so far is done (or, frozen, waiting only for the GPU), and the uploads are on
        the GPU; False on timeout. Requests made meanwhile (a live view of the same image asks after every pass) are
        not waited for. Raises what the loading thread raised."""
        end = None if timeout is None else time.monotonic() + timeout
        with self._cond:
            upto = self._asked
            while self._finished < upto and not self._frozen and self.error is None:
                left = None if end is None else end - time.monotonic()
                if left is not None and left <= 0:
                    return False
                self._cond.wait(left if left is not None else 1.0)
            if self.error is not None:
                raise self.error
        self.stream.synchronize()
        return True

    def freeze(self) -> None:
        """No change on the GPU until unfreeze(): what is being uploaded finishes first."""
        with self._cond:
            self._frozen = True
            while self._uploading and self.error is None:
                self._cond.wait(1.0)
        self.stream.synchronize()

    def unfreeze(self) -> None:
        with self._cond:
            self._frozen = False
            self.tables.flush(self.stream)  # what changed while frozen (set_empty_below)
            self.version += 1
            self._cond.notify_all()

    def keep(self, pages=None) -> None:
        """Pages that are not evicted to make room until the next keep() (None: none): a find keeps the pages it has
        asked for, so its later rounds do not push out its earlier ones and a view that needs more pages than the
        pool holds shows as overflow."""
        with self._lock:
            if pages is None:
                self._kept = set()
            elif isinstance(pages, (set, frozenset)):
                self._kept = pages  # a find's pages asked for (tuples), taken as they are: not copied each round
            else:
                self._kept = {tuple(int(v) for v in p) for p in pages}

    def slot_keys(self) -> np.ndarray:
        """(slots, 4) int32: each slot's page (level, px, py, pz), or -1 in every column for a free slot."""
        with self._lock:
            return self._keys.copy()

    def set_empty_below(self, threshold: float | None) -> None:
        """A new emptiness threshold (a new transfer function): pages on the GPU that are empty under it are
        let go and marked EMPTY; pages marked EMPTY that are not any more are marked NOT_LOADED (asked for again
        when needed). From each page's kept least and greatest value: nothing is read."""
        with self._cond:
            while self._uploading:
                self._cond.wait(1.0)
            self.empty_below = threshold
            for key in list(self.page_slot):
                if self._is_empty(key):
                    self._evict(key)
                    self.tables.set(key, EMPTY)
                    self.empty.add(key)
            for key in list(self.empty):
                if not self._is_empty(key):
                    self.empty.discard(key)
                    self.tables.set(key, NOT_LOADED)
            if not self._frozen:
                self.tables.flush(self.stream)
            self.version += 1

    def kernel_args(self) -> dict:
        """What a kernel needs to find and sample pages."""
        t = self.tables
        return {"tex": self.atlas.tex, "atlas_grid": self.atlas.grid, "brick": BRICK, "page": PAGE, "top_side": t.top_side,
                "top": t.top, "top_offset": t.top_offset, "top_dims": t.top_dims, "sub": t.sub,
                "cell_min": self.atlas.cmin, "cell_max": self.atlas.cmax}

    def info(self) -> dict:
        s = self.stats
        return {"slots": self.atlas.slots, "resident": len(self.page_slot), "empty_pages": len(self.empty),
                "gpu_bytes": self.atlas.nbytes + self.tables.nbytes, "host_bytes": self.host.bytes, "host_pages": len(self.host),
                "requested": s.requested, "uploaded": s.uploaded, "evicted": s.evicted, "built": s.built, "from_host": s.from_host,
                "overflow": s.overflow, "upload_s": round(s.upload_seconds, 3), "build_s": round(s.build_seconds, 3),
                "prefetched": s.prefetched, "prefetch_s": round(s.prefetch_seconds, 3),
                "frozen": self._frozen, "queued": sum(len(q) for q in self._queue)}

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._cond.notify_all()
        self._thread.join(timeout=10)
        self.stream.synchronize()

    # ------------------------------------------------------------ inside

    def _is_empty(self, key: Page) -> bool:
        lo, hi = self.host.minmax[key]
        src = self.sources[key[0]]
        fill = src.fill if src is not None else 0
        if lo == hi == fill:
            return True
        return self.empty_below is not None and hi < self.empty_below

    def _evict(self, key: Page) -> None:
        s = self.page_slot.pop(key)
        self.slot_page[s] = None
        self._keys[s] = -1
        self.lru.pop(key, None)
        self.free.append(s)
        self.tables.set(key, NOT_LOADED)
        self.stats.evicted += 1

    def _run(self) -> None:
        cp = _cupy()
        with cp.cuda.Device(self.device):
            while True:
                with self._cond:
                    while not self._closed and not self._queue and not self._ahead:
                        self._cond.wait(1.0)
                    if self._closed:
                        return
                    if not self._queue:
                        ahead = self._take_ahead()
                    else:
                        ahead = None
                        req = list(dict.fromkeys(p for q in self._queue for p in q))
                        self._queue.clear()
                        taken = self._asked
                        self._busy = True
                if ahead is not None:
                    try:
                        self._build_ahead(ahead)
                    except BaseException as e:  # noqa: BLE001 - raised again by wait()
                        self.error = e
                    continue
                try:
                    self._load(req)
                except BaseException as e:  # noqa: BLE001 - raised again by wait()
                    self.error = e
                finally:
                    with self._cond:
                        self._busy = False
                        self._finished = taken
                        self._cond.notify_all()

    def _take_ahead(self) -> list[Page]:
        """Up to PREFETCH_BATCH pages from the prefetch queue (the lock held)."""
        out: list[Page] = []
        while self._ahead and len(out) < PREFETCH_BATCH:
            q = self._ahead[0]
            take = PREFETCH_BATCH - len(out)
            out.extend(q[:take])
            if len(q) > take:
                self._ahead[0] = q[take:]
            else:
                self._ahead.pop(0)
        return out

    def _build_ahead(self, pages: list[Page]) -> None:
        """Pages not on the GPU, not known empty and not built before: built into RAM (their least and greatest value
        kept, their bricks when not empty)."""
        t0 = time.perf_counter()
        with self._lock:
            todo = [k for k in dict.fromkeys(pages) if k not in self.page_slot and k not in self.empty and k not in self.host.minmax]
        by_level: dict[int, list[tuple[int, int, int]]] = {}
        for k in todo:
            if self.sources[k[0]] is not None:
                by_level.setdefault(k[0], []).append(k[1:])
        for lv, ps in by_level.items():
            mm: dict = {}
            got = self.sources[lv].build(ps, mm, skip_fill=True)
            for p, m in mm.items():
                key = (lv, *p)
                b = got.get(p)
                self.host.put(key, b, m, keep=False)
                if b is not None and not self._is_empty(key):
                    self.host.put(key, b)
            self.stats.prefetched += len(mm)
        self.stats.prefetch_seconds += time.perf_counter() - t0

    def _load(self, req: list[Page]) -> None:
        # Pages already there: used now. Known empty: nothing to do.
        with self._lock:
            todo = []
            for k in req:
                if k in self.page_slot:
                    self.lru.move_to_end(k)
                elif k not in self.empty:
                    todo.append(k)
        if not todo:
            return
        # Bricks: from RAM, or built from the store (a level at a time).
        t0 = time.perf_counter()
        bricks: dict[Page, np.ndarray] = {}
        missing: dict[int, list[tuple[int, int, int]]] = {}
        for k in todo:
            if k in self.host.minmax and self._is_empty(k):
                continue  # known empty (built before, its brick not kept): _place marks it, nothing to build
            b = self.host.get(k)
            if b is not None:
                bricks[k] = b
                self.stats.from_host += 1
            else:
                missing.setdefault(k[0], []).append(k[1:])
        for lv, ps in missing.items():
            src = self.sources[lv]
            if src is None:
                raise ValueError(f"no source for level {lv}")
            mm: dict = {}
            # Pages all the fill value (or wholly outside the cylinder) come back without a brick: only their least
            # and greatest value, which marks them empty (_is_empty) under any threshold.
            got = src.build(ps, mm, skip_fill=True)
            for p, m in mm.items():
                key = (lv, *p)
                b = got.get(p)
                self.host.put(key, b, m, keep=False)
                if b is not None:
                    if not self._is_empty(key):
                        self.host.put(key, b)
                    bricks[key] = b
                self.stats.built += 1
        self.stats.build_seconds += time.perf_counter() - t0
        # Empty pages: marked, not uploaded.
        with self._cond:
            while self._frozen and not self._closed:
                self._cond.wait(1.0)
            if self._closed:
                return
            self._uploading = True
        try:
            self._place(todo, bricks, set(req))
        finally:
            with self._cond:
                self._uploading = False
                self._cond.notify_all()

    def _place(self, todo: list[Page], bricks: dict[Page, np.ndarray], protect: set[Page]) -> None:
        """Empty pages marked; the rest given slots and uploaded, a batch at a time (the lock held a batch at a
        time, so state() and request() wait at most a batch)."""
        with self._lock:
            full = []
            for k in todo:
                if self._is_empty(k):
                    self.empty.add(k)
                    self.tables.set(k, EMPTY)
                    self.stats.empty += 1
                else:
                    full.append(k)
        t1 = time.perf_counter()
        placed = 0
        for b0 in range(0, len(full), self.batch):
            with self._lock:
                part = full[b0:b0 + self.batch]
                slots = []
                for _ in part:
                    if not self.free:
                        victim = next((v for v in self.lru if v not in protect and v not in self._kept), None)
                        if victim is None:
                            break
                        self._evict(victim)
                    slots.append(self.free.pop())
                part = part[:len(slots)]
                if part:
                    self._upload(part, slots, bricks, (b0 // self.batch) % 2)
                    placed += len(part)
            if len(part) < min(self.batch, len(full) - b0):
                break  # the pool is full of this request's pages
        with self._lock:
            self.stats.overflow += len(full) - placed
            self.tables.flush(self.stream)
            self.version += 1
        self.stats.upload_seconds += time.perf_counter() - t1

    def _upload(self, part: list[Page], slots: list[int], bricks: dict[Page, np.ndarray], which: int) -> None:
        cp = _cupy()
        n = len(part)
        ev = self._events[which]
        if ev is not None:
            ev.synchronize()  # the last copy out of this staging buffer is done
        buf = self._staging[which]
        for i, k in enumerate(part):
            buf[i] = bricks[k]
        with self.stream:
            dev = cp.empty((n, BRICK, BRICK, BRICK), cp.uint16)
            cp.cuda.runtime.memcpyAsync(dev.data.ptr, buf.ctypes.data, n * BRICK ** 3 * 2, cp.cuda.runtime.memcpyHostToDevice, self.stream.ptr)
            sl = cp.asarray(np.asarray(slots, np.int32))
            # Old entries first (done in _evict), then the bricks, then the new entries.
            self.tables.flush(self.stream)
            self.atlas.put(dev, sl, n, self.stream)
            self._events[which] = self.stream.record()
        self._keys[np.asarray(slots, np.int64)] = np.asarray(part, np.int32)
        for k, s in zip(part, slots):
            self.slot_page[s] = k
            self.page_slot[k] = s
            self.lru[k] = None
            self.tables.set(k, s)
        self.stats.uploaded += n
