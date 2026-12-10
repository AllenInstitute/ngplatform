"""A precomputed segmentation's multi-resolution meshes (`neuroglancer_multilod_draco`) drawn piece by piece, each piece
at the level the camera needs, as Neuroglancer draws them.

* Pieces: a segment's mesh at a level is cut into pieces, one a node of an octree over the segment (the manifest's
  fragments, meshes.py). A piece at level L > 0 covers its children: the pieces at level L - 1 whose node position,
  halved (rounded down), is its own. A piece with no parent at the next coarser level is a root, as the coarsest
  level's pieces are.
* A level's typical triangle edge: the median edge of its largest piece's triangles (physical mm); a level with no
  piece of any size takes twice the next finer level's.
* The choice for a camera (or several: a movie's frames): from each segment's roots, the piece on screen whose
  typical edge would cover the most pixels where the piece is nearest the camera (its least depth along the view) is
  replaced by its children, then the next, while that edge covers more than `edge_px` pixels and the triangles (as
  estimated from the pieces' bytes) stay within `max_triangles`. A piece off screen (all 8 corners of its box beyond
  one side of the view, or behind the camera) is not replaced. Several cameras: a piece's pixels are the most any
  camera on which it is on screen gives it.
* Pieces are read once and kept (as triangles in physical mm) in a cache the process shares, up to CACHE_BYTES.

Where pieces of two levels meet, their outlines along the shared face of their boxes differ a little (as in
Neuroglancer): a surface there may show a hairline gap.
"""

from __future__ import annotations

import heapq
import threading
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Callable

import numpy as np

from .meshes import Manifest, MeshSource, _draco
from .precomputed import _get
from .volumes import Cancelled

CACHE_BYTES = 4 << 30  # decoded pieces kept (triangles, 36 bytes each)
READERS = 24  # pieces read at once
_CORNERS = np.array([[i, j, k] for i in (0, 1) for j in (0, 1) for k in (0, 1)], np.float64)
_EMPTY = np.zeros((0, 3, 3), np.float32)


class _Cache:
    """Decoded pieces by (mesh directory, segment, level, piece), the least recently used let go past `limit` bytes."""

    def __init__(self, limit: int):
        self.limit = limit
        self.bytes = 0
        self._d: OrderedDict[tuple, np.ndarray] = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key: tuple) -> np.ndarray | None:
        with self._lock:
            v = self._d.get(key)
            if v is not None:
                self._d.move_to_end(key)
            return v

    def put(self, key: tuple, v: np.ndarray) -> None:
        with self._lock:
            if key in self._d:
                return
            self._d[key] = v
            self.bytes += v.nbytes
            while self.bytes > self.limit and len(self._d) > 1:
                _, old = self._d.popitem(last=False)
                self.bytes -= old.nbytes


CACHE = _Cache(CACHE_BYTES)


@dataclass
class Camera:
    """A view as the choice takes it: physical mm -> clip (4x4), and the view's height in pixels."""

    vp: np.ndarray
    height: int

    @property
    def row(self) -> float:
        # Clip y a mm across the view: a pixel at clip depth w is 2 w / (height * row) mm (perspective or orthographic).
        return float(np.linalg.norm(self.vp[1, :3]))


def camera(view: dict[str, Any], world_from_physical: np.ndarray | None = None) -> Camera:
    """The camera of a view as the render computer takes it (inv_view_projection: 16 numbers, column-major, world;
    height: pixels, at full size), physical mm placed in the world by world_from_physical."""
    inv = np.asarray(view["inv_view_projection"], np.float64).reshape(4, 4).T
    vp = np.linalg.inv(inv)
    if world_from_physical is not None:
        vp = vp @ np.asarray(world_from_physical, np.float64)
    return Camera(vp, int(view["height"]))


class Pieces:
    """One segment's pieces: per level, each piece's box (physical mm, lo and hi), where its bytes are, its children."""

    def __init__(self, src: MeshSource, sid: int, m: Manifest, file: str, start: int):
        self.src, self.sid, self.m, self.file = src, sid, m, file
        T = src.transform
        self.levels = len(m.lods)
        self.pos = [p.astype(np.int64) for p, _ in m.lods]
        self.sizes = [s.astype(np.int64) for _, s in m.lods]
        self.offsets, self.lo, self.hi = [], [], []
        at = start
        for L in range(self.levels):
            s = self.sizes[L]
            self.offsets.append(at + np.concatenate([[0], np.cumsum(s)[:-1]]).astype(np.int64) if len(s) else np.zeros(0, np.int64))
            at += int(s.sum())
            step = m.chunk_shape * 2 ** L
            c = m.grid_origin + (self.pos[L][:, None, :] + _CORNERS[None]) * step  # (n, 8, 3) stored units
            c = (c @ T[:3, :3].T + T[:3, 3]) * 1e-6
            self.lo.append(c.min(1) if len(c) else np.zeros((0, 3)))
            self.hi.append(c.max(1) if len(c) else np.zeros((0, 3)))
        # Children (level L's piece i: its pieces at L - 1), and roots.
        self.children: list[list[np.ndarray]] = [[] for _ in range(self.levels)]
        self.roots: list[tuple[int, int]] = [(self.levels - 1, i) for i in range(len(self.pos[-1]))]
        for L in range(1, self.levels):
            where = {tuple(p): i for i, p in enumerate(self.pos[L].tolist())}
            kids: list[list[int]] = [[] for _ in range(len(self.pos[L]))]
            for j, q in enumerate((self.pos[L - 1] // 2).tolist()):
                i = where.get(tuple(q))
                if i is None:
                    self.roots.append((L - 1, j))
                else:
                    kids[i].append(j)
            self.children[L] = [np.asarray(k, np.int64) for k in kids]
        self.edge = np.zeros(self.levels)  # a level's typical triangle edge, mm
        self.per_byte = np.ones(self.levels)  # triangles a byte of the level's pieces

    def triangles(self, L: int, i: int) -> np.ndarray:
        """A piece's triangles (k, 3, 3) float32, physical mm; read once."""
        key = (self.src.dir, self.sid, L, i)
        got = CACHE.get(key)
        if got is not None:
            return got
        size = int(self.sizes[L][i])
        out = _EMPTY
        if size > 0:
            raw = None
            for attempt in range(3):
                try:
                    raw = _get(self.file, int(self.offsets[L][i]), int(self.offsets[L][i]) + size)
                    break
                except OSError:
                    if attempt == 2:
                        raise
            if raw is not None:
                q, f = _draco(raw)
                m = self.m
                v = m.grid_origin + m.vertex_offsets[L] + m.chunk_shape * 2 ** L * (self.pos[L][i] + q / (2 ** self.src.bits - 1))
                v = (v @ self.src.transform[:3, :3].T + self.src.transform[:3, 3]) * 1e-6
                out = np.ascontiguousarray(v[f], np.float32) if len(f) else _EMPTY
        CACHE.put(key, out)
        return out

    def measure(self) -> None:
        """Each level's typical edge and triangles a byte, from its largest piece."""
        for L in range(self.levels):
            s = self.sizes[L]
            if len(s) == 0 or s.max() == 0:
                continue
            i = int(np.argmax(s))
            t = self.triangles(L, i)
            if len(t):
                self.edge[L] = float(np.median(np.linalg.norm(t[:, 1] - t[:, 0], axis=1)))
                self.per_byte[L] = len(t) / float(s[i])
        for L in range(1, self.levels):
            if self.edge[L] <= 0:
                self.edge[L] = 2 * self.edge[L - 1]
        for L in range(self.levels - 2, -1, -1):
            if self.edge[L] <= 0:
                self.edge[L] = self.edge[L + 1] / 2

    def pixels(self, cams: list[Camera]) -> list[np.ndarray]:
        """Per level, each piece's typical edge in pixels where it is nearest the camera: the most over the cameras
        that have it on screen, 0 where none does."""
        out = []
        for L in range(self.levels):
            lo, hi = self.lo[L], self.hi[L]
            best = np.zeros(len(lo))
            if len(lo) == 0:
                out.append(best)
                continue
            corners = lo[:, None, :] + _CORNERS[None] * (hi - lo)[:, None, :]  # (n, 8, 3)
            if cams:
                vps = np.stack([c.vp for c in cams])  # (m, 4, 4)
                clip = np.einsum("nkj,mij->mnki", corners, vps[:, :, :3]) + vps[:, None, None, :, 3]  # (m, n, 8, 4)
                x, y, w = clip[..., 0], clip[..., 1], clip[..., 3]
                off = (w <= 0).all(2) | (x > w).all(2) | (x < -w).all(2) | (y > w).all(2) | (y < -w).all(2)  # (m, n)
                near = np.maximum(w.min(2), 1e-12)
                scale = np.array([c.height * c.row / 2 for c in cams])[:, None]
                px = np.where(off, 0.0, self.edge[L] * scale / near)
                best = px.max(0)
            out.append(best)
        return out


@dataclass
class Choice:
    """The pieces drawn: (segment index, level, piece) each, and the triangles they are reckoned to hold."""

    pieces: tuple[tuple[int, int, int], ...]
    estimate: int
    levels: int
    stopped_by_budget: int = 0  # pieces left coarser than asked, for the budget
    triangles: int | None = None  # as read
    seconds: float | None = None
    by_level: dict[str, int] = field(default_factory=dict)

    def __post_init__(self):
        n = np.bincount(np.asarray([L for _, L, _ in self.pieces], np.int64), minlength=self.levels) if self.pieces else np.zeros(self.levels, int)
        self.by_level = {str(L): int(n[L]) for L in range(self.levels)}

    @property
    def key(self) -> tuple:
        return self.pieces

    def meta(self) -> dict[str, Any]:
        return {"pieces": self.by_level, "triangles": self.triangles if self.triangles is not None else self.estimate,
                **({"coarser_for_budget": self.stopped_by_budget} if self.stopped_by_budget else {})}


class MeshLevels:
    """Segments' multi-resolution meshes, read piece by piece at the levels cameras need (the module's docstring)."""

    def __init__(self, src: MeshSource, ids: list[int], edge_px: float = 3.0, max_triangles: int = 24_000_000,
                 progress: Callable[[float, str], None] | None = None, cancelled: Callable[[], bool] = lambda: False):
        if src.kind != "neuroglancer_multilod_draco":
            raise ValueError("pieces by level need multi-resolution (neuroglancer_multilod_draco) meshes")
        self.src, self.edge_px, self.max_triangles = src, float(edge_px), int(max_triangles)
        say = progress or (lambda f, m: None)
        say(0.0, f"reading the mesh manifests of {len(ids)} segments")

        def one(sid: int):
            if cancelled():
                raise Cancelled("closed while loading")
            got = src.manifest(int(sid))
            if got is None or not got[0].lods:
                return None
            p = Pieces(src, int(sid), *got)
            p.measure()
            return p

        with ThreadPoolExecutor(max_workers=16) as ex:
            got = list(ex.map(one, ids))
        self.segs = [p for p in got if p is not None]
        self.ids = [p.sid for p in self.segs]
        if not self.segs:
            raise ValueError("none of the chosen segments has a mesh")
        self.levels = max(p.levels for p in self.segs)

    def bounds(self) -> tuple[np.ndarray, np.ndarray]:
        """The box (physical mm) of every piece at every level."""
        lo = np.min([p.lo[L].min(0) for p in self.segs for L in range(p.levels) if len(p.lo[L])], 0)
        hi = np.max([p.hi[L].max(0) for p in self.segs for L in range(p.levels) if len(p.hi[L])], 0)
        return lo, hi

    def _estimate(self, p: Pieces, L: int, i: int) -> int:
        return int(p.sizes[L][i] * p.per_byte[L])

    def coarsest(self) -> Choice:
        pieces = tuple(sorted((k, L, i) for k, p in enumerate(self.segs) for L, i in p.roots))
        return Choice(pieces, sum(self._estimate(self.segs[k], L, i) for k, L, i in pieces), self.levels)

    def choose(self, cams: list[Camera]) -> Choice:
        """The pieces these cameras need (the module's docstring), within max_triangles."""
        groups = [cams[i:i + 32] for i in range(0, len(cams), 32)] or [[]]
        px: list[list[np.ndarray]] = []
        for k, p in enumerate(self.segs):
            best = [np.zeros(len(p.lo[L])) for L in range(p.levels)]
            for g in groups:
                for L, a in enumerate(p.pixels(g)):
                    np.maximum(best[L], a, out=best[L])
            px.append(best)
        chosen: dict[tuple[int, int, int], int] = {}
        heap: list[tuple[float, int, int, int]] = []
        total = 0

        def add(k: int, L: int, i: int) -> None:
            nonlocal total
            e = self._estimate(self.segs[k], L, i)
            chosen[(k, L, i)] = e
            total += e
            if L > 0 and px[k][L][i] > self.edge_px and len(self.segs[k].children[L][i]):
                heapq.heappush(heap, (-float(px[k][L][i]), k, L, i))

        for k, p in enumerate(self.segs):
            for L, i in p.roots:
                add(k, L, i)
        skipped = 0
        while heap:
            _, k, L, i = heapq.heappop(heap)
            kids = self.segs[k].children[L][i]
            more = sum(self._estimate(self.segs[k], L - 1, int(j)) for j in kids) - chosen[(k, L, i)]
            if total + more > self.max_triangles:
                skipped += 1
                continue
            total -= chosen.pop((k, L, i))
            for j in kids:
                add(k, L - 1, int(j))
        return Choice(tuple(sorted(chosen)), int(total), self.levels, skipped)

    def load(self, choice: Choice, progress: Callable[[float, str], None] | None = None,
             cancelled: Callable[[], bool] = lambda: False) -> tuple[np.ndarray, np.ndarray]:
        """The chosen pieces' triangles (n, 3, 3) float32, physical mm, and each one's segment index (n,) int32; the
        pieces not read before read now (choice.triangles and .seconds set)."""
        import time

        t0 = time.time()
        say = progress or (lambda f, m: None)
        todo = [(k, L, i) for k, L, i in choice.pieces if CACHE.get((self.src.dir, self.segs[k].sid, L, i)) is None]
        done = [0]
        lock = threading.Lock()

        def read(item):
            if cancelled():
                raise Cancelled("a newer view asked for other pieces")
            k, L, i = item
            self.segs[k].triangles(L, i)
            with lock:
                done[0] += 1
                if done[0] % 16 == 0 or done[0] == len(todo):
                    say(done[0] / max(len(todo), 1), f"reading mesh pieces: {done[0]} of {len(todo)}")

        if todo:
            with ThreadPoolExecutor(max_workers=READERS) as ex:
                list(ex.map(read, todo))
        parts, objs = [], []
        for k, L, i in choice.pieces:
            t = self.segs[k].triangles(L, i)
            if len(t):
                parts.append(t)
                objs.append(np.full(len(t), k, np.int32))
        tris = np.concatenate(parts) if parts else _EMPTY
        obj = np.concatenate(objs) if objs else np.zeros(0, np.int32)
        choice.triangles = int(len(tris))
        choice.seconds = round(time.time() - t0, 2)
        return tris, obj
