"""The path tracer on a CUDA GPU, through CuPy.

A `Renderer` holds one volume (and optionally a label volume) on the GPU
and renders views of it: `set_view` with the camera and the look (a
`RenderState`), then `step()` adds one sample to every pixel and
`image()` is the mean so far, tone-mapped.  Changing anything but the
sample count starts the mean again.
"""

from __future__ import annotations

import ctypes
import threading
import time
import weakref
import math
from dataclasses import dataclass, field
from typing import Any

import numpy as np

from . import denoise as _denoise
from . import kernels
from .presets import TONES, Preset, edge_table, edge_unit, material_table, transfer_table

BRICK = 4  # majorant bricks: 4 voxels a side (8 took about 60% longer a pass, its majorants looser at surfaces)
DENOISE_UNTIL = 12
#: A streamed still whose find ended unsettled is drawn in one pass when the pool has this share of the pages the find
#: asked for free (room for the pages its rare paths still read), else in tiles.
TAIL_ROOM = 0.1
# A streamed still's progress: the share of it (or of a tile of it) given to finding its pages, the rest to its samples.
STILL_FIND_SHARE = 0.2
#: Bricks whose greatest value at the coarse level is within this (of 65,535) of the least the preset shows are looked into
#: for thin structures that level has averaged away (0: none).
SEEK_MARGIN = 2000.0
#: The most rounds a tile's find takes (the whole frame's: still's `rounds`). A tile's rounds rarely settle (each finds
#: a few per cent new pages, read by rare paths deep in the tissue), so a tile took all 24. With 8, the placenta's wide
#: cut (1440 x 1920, 9 tiles) took 114 s, not 244 s, and differed from 24 rounds only in loose debris outside the
#: organ (mean 0.35 of 255 over the tissue; the organ's face unchanged). Env NGP_STREAM_TILE_ROUNDS for trying others.
import os as _os

TILE_ROUNDS = int(_os.environ.get("NGP_STREAM_TILE_ROUNDS", 8))
#: Tiles: before a tile samples, the next tile's first find round, its pages built into RAM while this one samples
#: (PagePool.prefetch). Env NGP_STREAM_PREFETCH=0: not.
PREFETCH_TILES = _os.environ.get("NGP_STREAM_PREFETCH", "1") != "0"


def _cupy():
    import cupy  # imported late: the package also serves its metadata without a GPU

    return cupy


_module = None
_module_lock = threading.Lock()
_streamed_module = None


def _kernels(streamed: bool = False):
    """The kernels; `streamed`: those compiled with streamed volumes (kernels.STREAMED_SOURCE), whose trace and firsthit
    take the pages' arrays too."""
    global _module, _streamed_module
    with _module_lock:
        if streamed:
            if _streamed_module is None:
                # At most 128 registers a thread: uncapped, trace took 255 (and spilled) and ran 1.5-2x slower on the heart.
                _streamed_module = _cupy().RawModule(code=kernels.STREAMED_SOURCE, options=("--use_fast_math", "-std=c++14", "--maxrregcount=128"))
            return _streamed_module
        if _module is None:
            cp = _cupy()
            _module = cp.RawModule(code=kernels.SOURCE, options=("--use_fast_math", "-std=c++14"))
        return _module


@dataclass
class Volume:
    """A volume as the renderer takes it: values 0..1 (uint8 or uint16 scaled), x fastest
    (array axes z, y, x), and the affine from voxel index coordinates (x, y, z; voxel centres
    at integers) to world (display) coordinates."""

    data: np.ndarray  # (nz, ny, nx), uint8 or uint16
    world_from_voxel: np.ndarray  # 4x4
    lo: float = 0.0  # the data value at texture 0 ..
    hi: float = 1.0  # .. and at texture 1
    percentiles: dict[float, float] = field(default_factory=dict)  # data value at each percentile (of non-background)
    window: tuple[float, float] | None = None  # the guessed window (data values), for "window" presets
    quantiles: list[float] | None = None  # the tissue's values at volumes.QUANTILES, for matching histograms
    medium: str = ""  # the specimen lies in a mounting medium, the tissue "above" or "below" it (volumes.medium_side)


@dataclass
class Detail:
    """A region of a finer level than the volume's, held beside it (see detail.py): values as the
    volume's (the same 0..1 scale), and the affine from its voxel index coordinates to world."""

    data: np.ndarray  # (nz, ny, nx), uint8 or uint16
    world_from_voxel: np.ndarray  # 4x4


@dataclass
class Labels:
    data: np.ndarray  # (nz, ny, nx) integer labels
    world_from_voxel: np.ndarray  # 4x4


@dataclass
class Objects:
    """Meshes drawn as surfaces and the image within them (objects.py), in place of the volume: their BVH and
    bricks (physical mm), each object's colour, and how they are drawn."""

    bvh: Any  # geometry.Bvh
    bricks: Any  # objects.ObjectBricks, or None: surfaces alone (a tractogram's tubes, points)
    colours: np.ndarray  # (objects, 3) 0..1
    world_from_physical: np.ndarray  # 4x4
    surface: float = 0.35  # the chance a path meeting a surface is scattered by it
    image: bool = True  # the image within the objects is a medium
    mix: float = 0.0  # how much the object's colour tints the image within it
    hide: np.ndarray | None = None  # (objects,) nonzero: not drawn (surfaces alone: a group not shown, a value outside the window)
    cut: bool = True  # surfaces drawn with the volume (no bricks) cut by the view's cuts as the volume is; False: whole


@dataclass
class Streamed:
    """The image's finer levels as pages on the GPU (streaming.pages.PagePool), beside the coarse level the volume holds
    whole (plans/streamed-volumes.md). Pool level k is the image's level k (finest 0); levels 0 .. coarse - 1 are read
    from pages, each sample at the level its footprint asks for (kernels: STREAM_SAMPLE_SOURCE), and the volume is the
    image's level `coarse`, on the same 0..1 scale (PageSource's transform: volumes.Loaded.scale)."""

    pool: Any  # streaming.pages.PagePool
    world_from_voxel: list  # per pool level (index k < coarse): 4x4 voxel (x, y, z) -> world, or None (no pages)
    coarse: int
    ratio: float = 0.7  # detail.PIXEL_RATIO: a sample reads the finest level whose voxel is at least this of its footprint
    band: float = 2.0  # each camera path takes its threshold from ratio .. band x ratio (the switch spread out; 1: hard)
    spread: float = 0.25  # a shadow ray's or scattered path's footprint grows by this a unit of distance
    bounce: float = 4.0  # a scattered path starts this many times wider (about two levels coarser)
    hold: float = 2.0  # shadow rays and scattered paths read a coarser level only this many of its voxels from their start
    finest: int = 0


@dataclass
class Light:
    direction: tuple[float, float, float] = (0.4, 0.7, 0.6)  # towards the light, in camera space (x right, y up, z back)
    rgb: tuple[float, float, float] = (3.2, 3.0, 2.8)
    camera_space: bool = True


@dataclass
class RenderState:
    """Everything a frame depends on but the volume itself."""

    inv_view_projection: np.ndarray  # 4x4, clip -> world
    width: int
    height: int
    preset: Preset
    light: Light = field(default_factory=Light)
    clips: list[tuple[float, float, float, float]] = field(default_factory=list)  # world planes kept where n.x + d >= 0
    crop: tuple[tuple[float, float, float], tuple[float, float, float]] | None = None  # in voxel coordinates
    # Crops (up to 8): (lo, hi) in voxel coordinates, and True to keep the inside (False cuts it out).
    boxes: list[tuple[tuple[float, float, float], tuple[float, float, float], bool]] = field(default_factory=list)
    label_colors: dict[int, tuple[float, float, float, float]] | None = None  # label -> r, g, b, opacity scale
    keep_labels: set[int] = field(default_factory=set)  # labels left in place by cuts
    label_mix: float = 1.0
    background: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 0.0)
    max_bounces: int = 4
    denoise: bool = True  # filter the image while it has few samples (none from DENOISE_UNTIL samples on)
    # Smoothing: how much of the filtered image is shown at any number of samples (0..1; the larger of this and the
    # first samples' share). 0 by default: a denoiser cannot tell a scan's own grain and fine structure from the path
    # tracer's noise, and takes away some of both. Some images (noisy, with no fine structure to keep) look better.
    denoise_strength: float = 0.0
    # The first samples filtered (`denoise`, fading out by DENOISE_UNTIL): the live view; not stills or movie frames.
    fade_first: bool = True
    # Prefilter the denoiser's guides (sharper with few samples, 3 times the filter's cost).
    prefilter: bool = False
    # Streamed detail: a sample reads the finest level whose voxel is at least this of its footprint (None: the
    # Streamed's, detail.PIXEL_RATIO). 1: no finer than the pixel, about 8 times fewer pages where it reads a level
    # coarser; for previews and long movies.
    detail_ratio: float | None = None
    aperture: float = 0.0
    focus: float = 0.0
    unit_mm: float = 1.0  # how many mm one world (display) unit is
    # A frame while the camera moves: approximate tracking through dense tissue, a voxel at a time
    # (kernels.track); it is not accumulated into a still view's samples.
    fast: float = 0.0  # > 0: the step, in voxels


def _tex_for(cp, data: np.ndarray):
    """A 3-D texture of `data` (uint8 or uint16), read as 0..1 floats with trilinear filtering."""
    from cupy.cuda import texture, runtime

    nz, ny, nx = data.shape
    bits = 8 if data.dtype == np.uint8 else 16
    desc = texture.ChannelFormatDescriptor(bits, 0, 0, 0, runtime.cudaChannelFormatKindUnsigned)
    arr = texture.CUDAarray(desc, nx, ny, nz)
    arr.copy_from(np.ascontiguousarray(data))
    res = texture.ResourceDescriptor(runtime.cudaResourceTypeArray, cuArr=arr)
    tdesc = texture.TextureDescriptor(
        addressModes=(runtime.cudaAddressModeClamp,) * 3,
        filterMode=runtime.cudaFilterModeLinear,
        readMode=runtime.cudaReadModeNormalizedFloat,
        normalizedCoords=0,
    )
    return texture.TextureObject(res, tdesc), arr


@dataclass
class OnGpu:
    """A volume's texture and its bricks' bounds on the GPU: uploaded once (`upload`), and shared by every
    renderer of the same image and level (see gpu.Textures), which each keep only their own majorants."""

    tex: Any
    arr: Any
    bmin: Any
    bmax: Any
    grid: tuple[int, int, int]
    nbytes: int


@dataclass
class LabelsOnGpu:
    """A label volume on the GPU (each voxel's index among the distinct labels), shared as OnGpu is."""

    index: Any
    ids: np.ndarray
    nbytes: int


def bricks(shape) -> int:
    """How many majorant bricks a volume of `shape` (z, y, x) has."""
    return math.prod(-(-int(n) // BRICK) for n in shape)


def volume_bytes(shape, itemsize: int) -> int:
    """The GPU memory a volume's upload holds (its texture and its bricks' bounds), and what making the
    bounds takes for a while (a slab at a time)."""
    nz, ny, nx = (int(n) for n in shape)
    slab = (16 * BRICK + 2) * ny * nx * itemsize * 5
    return nz * ny * nx * itemsize + 8 * bricks(shape) + slab


def labels_bytes(shape) -> int:
    """The GPU memory a label volume's upload holds (an index of 2 bytes a voxel)."""
    return 2 * math.prod(int(n) for n in shape)


#: GPU memory a renderer takes for each pixel of its frame: the running mean, the depth, the image, the
#: denoiser's guides (32) and its buffers (denoise.BYTES_PER_PIXEL, and the image it gives, 16).
BYTES_PER_PIXEL = 112 + 32 + _denoise.BYTES_PER_PIXEL + 16
#: A renderer's own memory beyond its frame: its parameters, transfer table, light map and kernels' scratch, and the
#: denoiser's scratch (OIDN's, at most denoise.MAX_MEMORY_MB).
RENDERER_OVERHEAD = (64 << 20) + (_denoise.MAX_MEMORY_MB << 20)


def renderer_bytes(width: int, height: int, shape=None) -> int:
    """The GPU memory one renderer takes of its own (the volume's upload is shared): its frame at
    `width` x `height`, the majorants of a volume of `shape` (z, y, x), and the rest."""
    return int(width) * int(height) * BYTES_PER_PIXEL + RENDERER_OVERHEAD + (4 * bricks(shape) if shape is not None else 0)


def upload(data: np.ndarray, device: int = 0) -> OnGpu:
    """`data` (z, y, x; uint8 or uint16) as a texture on the GPU, with its bricks' bounds."""
    cp = _cupy()
    with cp.cuda.Device(device):
        tex, arr = _tex_for(cp, data)
        bmin, bmax, grid = brick_bounds(cp, data)
        return OnGpu(tex, arr, bmin.ravel(), bmax.ravel(), grid, data.nbytes + 8 * bricks(data.shape))


def upload_labels(data: np.ndarray, device: int = 0) -> LabelsOnGpu:
    """A label volume on the GPU: its distinct labels and each voxel's index among them."""
    cp = _cupy()
    with cp.cuda.Device(device):
        ids, index = label_index(data)
        return LabelsOnGpu(cp.asarray(np.ascontiguousarray(index)), ids, labels_bytes(data.shape))


def brick_bounds(cp, data, brick: int = BRICK, slab_bricks: int = 16):
    """The least and greatest value (0..1) in each brick of `brick` voxels a side and the one voxel
    around it (a trilinear sample in the brick reads no further). `data` is a host (numpy) or GPU
    array; it goes to the GPU a slab of bricks at a time, so the memory this takes beyond the
    volume's texture is a slab's, not the volume's again.

    (Bricks once took their whole neighbours' extremes: one bright voxel of noise in a mounting
    medium then set the majorant of 27 bricks, 12 voxels a side, and a view through the medium
    took tens of times as long.)"""
    from cupyx.scipy import ndimage

    nz, ny, nx = data.shape
    scale = 255.0 if data.dtype == np.uint8 else 65535.0
    gz, gy, gx = (-(-n // brick) for n in (nz, ny, nx))
    mn = cp.empty((gz, gy, gx), cp.float32)
    mx = cp.empty((gz, gy, gx), cp.float32)
    for z0 in range(0, gz, slab_bricks):
        z1 = min(gz, z0 + slab_bricks)
        # The slab's voxels and one more on each side (z), so the filters see across slabs.
        a0, a1 = z0 * brick, min(nz, z1 * brick)
        h0, h1 = max(0, a0 - 1), min(nz, a1 + 1)
        v = cp.asarray(data[h0:h1])
        lo = ndimage.minimum_filter(v, size=3, mode="nearest")[a0 - h0:a0 - h0 + (a1 - a0)]
        hi = ndimage.maximum_filter(v, size=3, mode="nearest")[a0 - h0:a0 - h0 + (a1 - a0)]
        del v
        pad = [(0, (z1 - z0) * brick - (a1 - a0)), (0, gy * brick - ny), (0, gx * brick - nx)]
        if any(p[1] for p in pad):
            lo = cp.pad(lo, pad, mode="edge")
            hi = cp.pad(hi, pad, mode="edge")
        mn[z0:z1] = lo.reshape(z1 - z0, brick, gy, brick, gx, brick).min(axis=(1, 3, 5)).astype(cp.float32)
        mx[z0:z1] = hi.reshape(z1 - z0, brick, gy, brick, gx, brick).max(axis=(1, 3, 5)).astype(cp.float32)
        del lo, hi
    return mn / scale, mx / scale, (gx, gy, gz)


def label_index(data: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """The distinct labels (sorted) and each voxel's index among them, as uint16.  Labels 0..65535
    are their own index; larger ones (Allen CCF's, say) are numbered in order."""
    lo, hi = int(data.min()), int(data.max())
    if lo >= 0 and hi < 65536:
        return np.arange(hi + 1, dtype=np.int64), data.astype(np.uint16, copy=False)
    ids, inverse = np.unique(data, return_inverse=True)
    if len(ids) > 65536:
        raise ValueError(f"{len(ids)} different labels: at most 65536 can be coloured")
    return ids.astype(np.int64), inverse.reshape(data.shape).astype(np.uint16)


def _aces(v: np.ndarray) -> np.ndarray:
    return np.clip((v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14), 0.0, 1.0)


def tone_curve(rgb, tone: str = "aces", srgb: bool = True) -> np.ndarray:
    """What the tonemap kernel does to linear colour (after exposure), in float64: (..., 3) -> display values 0..1
    (sRGB-encoded, or linear when not srgb). "aces": the ACES fit on each channel. "filmic": the same curve on the
    brightest channel and the others scaled with it, moving to the per-channel result as the mapped brightest channel
    goes from 0.8 to 1 (smoothstep)."""
    c = np.maximum(np.asarray(rgb, np.float64), 0.0)
    per = _aces(c)
    if tone == "filmic":
        m = c.max(axis=-1, keepdims=True)
        tm = _aces(m)
        sc = np.divide(tm, m, out=np.zeros_like(m), where=m > 0)
        s = np.clip((tm - 0.8) / 0.2, 0.0, 1.0)
        s = s * s * (3 - 2 * s)
        per = c * sc + (per - c * sc) * s
    elif tone != "aces":
        raise ValueError(f"tone must be one of {', '.join(TONES)}")
    v = np.clip(per, 0.0, 1.0)
    return np.where(v <= 0.0031308, 12.92 * v, 1.055 * np.power(v, 1 / 2.4) - 0.055) if srgb else v


def look_at(eye, target, up, fovy_deg: float, aspect: float, near: float, far: float) -> np.ndarray:
    """View-projection (column-major in the sense of OpenGL: returns the 4x4 as a numpy matrix M with clip = M @ p)."""
    eye, target, up = (np.asarray(a, np.float64) for a in (eye, target, up))
    f = target - eye
    f /= np.linalg.norm(f)
    s = np.cross(f, up)
    s /= np.linalg.norm(s)
    u = np.cross(s, f)
    view = np.eye(4)
    view[0, :3], view[1, :3], view[2, :3] = s, u, -f
    view[:3, 3] = -view[:3, :3] @ eye
    t = 1.0 / np.tan(np.radians(fovy_deg) / 2)
    proj = np.zeros((4, 4))
    proj[0, 0] = t / aspect
    proj[1, 1] = t
    proj[2, 2] = (far + near) / (near - far)
    proj[2, 3] = 2 * far * near / (near - far)
    proj[3, 2] = -1
    return proj @ view


class Renderer:
    def __init__(self, device: int = 0):
        cp = _cupy()
        self.cp = cp
        self.device = cp.cuda.Device(device)
        self.lock = threading.RLock()
        self.volume: Volume | None = None
        self.detail: Detail | None = None
        self._dtex = self._darr = self._dmaj = None
        self.labels: Labels | None = None
        self._tex = None
        self._arr = None
        self._bmin = self._bmax = None
        self._grid = (1, 1, 1)
        self._lab = None
        self._lut = None
        self._lutflags = None
        self._nlut = 0
        self._tf = None
        self._maj = None
        self._accum = None
        self._denoiser = None  # denoise.Denoiser for the frame's size, made when first wanted
        self.denoised = False  # whether the last image() was denoised by it
        self._aux = None  # the denoiser's guides, summed with the samples: (H, W, 8) albedo (+ unused) and normal (+ unused)
        self._params = None
        self._state: RenderState | None = None
        self._world_from_vox_label = None
        self.samples = 0
        self._frame = 0
        self._rect: tuple[int, int, int, int] | None = None  # passes over a tile only (set_rect)
        self._sub = (1, 0, 0)  # passes over every s-th pixel (the find's early rounds): s, ox, oy
        # A pass is cut short by writing its number here: an int in host memory the GPU reads (step with stop).
        # Mapped and portable; with unified addressing (64-bit Linux and Windows) the GPU uses the same address.
        # Freed by close(), or when the renderer goes (the array over it names no owner, so nothing keeps the
        # renderer alive in a cycle).
        self._cut_host = cp.cuda.runtime.hostAlloc(4, 3)  # cudaHostAllocPortable | cudaHostAllocMapped
        self._free_host = weakref.finalize(self, cp.cuda.runtime.freeHost, self._cut_host)
        ctypes.c_int32.from_address(self._cut_host).value = 0
        self._cut = cp.ndarray((1,), cp.int32, cp.cuda.MemoryPointer(cp.cuda.UnownedMemory(self._cut_host, 4, None, device_id=device), 0))
        self.closed = False
        self._pass = 0
        self._tf_key: Any = None
        # What the majorant grids were last made from (the transfer function and density): a new camera alone
        # leaves them as they are.
        self._maj_key: Any = None
        self._dmaj_key: Any = None
        self._label_ids = np.zeros(0, np.int64)
        self._env_tex = None
        self._env_arr = None
        self._env_name: str | None = None
        self.objects: Objects | None = None
        self._obj_gpu: dict[str, Any] | None = None
        self._tf_host: np.ndarray | None = None
        self.streamed: Streamed | None = None
        self._sg: dict[str, Any] = {}  # the streamed volume's arrays on the GPU (set_streamed)
        self._stream_version: Any = None  # the pool's version and majorants' key the page majorants were made for

    # ------------------------------------------------------------ data
    def set_volume(self, volume: Volume, on_gpu: OnGpu | None = None) -> None:
        """The volume to render; uploaded here, or `on_gpu`: its upload, shared with other renderers."""
        cp = self.cp
        with self.lock, self.device:
            g = on_gpu if on_gpu is not None else upload(volume.data, self.device.id)
            self._tex, self._arr = g.tex, g.arr
            self._bmin, self._bmax, self._grid = g.bmin, g.bmax, g.grid
            self._maj = cp.zeros(g.bmin.size, cp.float32)
            self.volume = volume
            self._tf_key = None
            self._maj_key = None
            self.reset()

    def set_detail(self, detail: Detail | None) -> None:
        """Hold a finer level's region (or none); takes effect at the next set_view."""
        cp = self.cp
        with self.lock, self.device:
            self.detail = None
            self._dtex = self._darr = self._dmaj = self._dbmin = self._dbmax = None
            self._dmaj_key = None
            if detail is None:
                return
            tex, arr = _tex_for(cp, detail.data)
            bmin, bmax, grid = brick_bounds(cp, detail.data)
            self._dtex, self._darr = tex, arr
            self._dbmin, self._dbmax, self._dgrid = bmin.ravel(), bmax.ravel(), grid
            self._dmaj = cp.zeros(bmin.size, cp.float32)
            self.detail = detail

    def set_objects(self, objects: Objects | None) -> None:
        """Draw objects (their meshes, and the image within them) in place of the volume, or the volume again
        (None); takes effect at the next set_view.  The bricks are uploaded here."""
        cp = self.cp
        with self.lock, self.device:
            self.objects, self._obj_gpu = None, None
            if objects is None:
                return
            b = objects.bricks
            tex, arr = _tex_for(cp, b.atlas if b is not None else np.zeros((1, 1, 1), np.uint8))
            self._obj_gpu = {
                "tex": tex, "arr": arr, "top": cp.asarray(np.ascontiguousarray(b.top, np.int32) if b is not None else np.full(1, -1, np.int32)),
                "sub": cp.asarray(np.ascontiguousarray(b.sub, np.int32) if b is not None else np.full(1, -1, np.int32)),
                "col": cp.asarray(np.ascontiguousarray(objects.colours, np.float32).ravel() if len(objects.colours) else np.ones(3, np.float32)),
                "hide": cp.asarray(np.ascontiguousarray(objects.hide, np.uint8)) if objects.hide is not None and objects.hide.any() else None,
            }
            self.objects = objects

    def _objects_volume(self) -> Volume:
        """The volume as a preset is placed on it, with the values inside the objects in place of the whole's."""
        v, b = self.volume, self.objects.bricks
        if b is None:
            return v
        to_data = lambda t: v.lo + t * (v.hi - v.lo)  # noqa: E731
        pct = {k: to_data(t) for k, t in b.percentiles.items()} or v.percentiles
        win = (to_data(b.window[0]), to_data(b.window[1])) if b.window else v.window
        return Volume(v.data, v.world_from_voxel, v.lo, v.hi, pct, win, None, "")

    def set_object_look(self, surface: float, image: bool, mix: float, cut: bool = True) -> None:
        """How the objects are drawn (surfaces, the image within them, its tint, whether the cuts cut surfaces drawn
        with the volume); takes effect at the next set_view."""
        if self.objects is not None:
            self.objects.surface, self.objects.image, self.objects.mix = float(surface), bool(image), float(mix)
            self.objects.cut = bool(cut)

    def set_labels(self, labels: Labels | None, on_gpu: LabelsOnGpu | None = None) -> None:
        """The labels to colour by (or none); uploaded here, or `on_gpu`: their upload, shared."""
        with self.lock, self.device:
            if labels is None:
                self.labels, self._lab = None, None
                self._label_ids = np.zeros(0, np.int64)
            else:
                self.labels = labels
                g = on_gpu if on_gpu is not None else upload_labels(labels.data, self.device.id)
                self._label_ids = g.ids
                self._lab = g.index
            self._lut_key = None
            self.reset()

    # ------------------------------------------------------------ view
    def set_fast(self, step: float) -> None:
        """Fast tracking (steps of `step` voxels through dense bricks), or exact tracking (0), for the passes to come."""
        with self.lock, self.device:
            self._params[kernels.OFFSETS["FAST"]] = float(step)

    def reset(self) -> None:
        self.samples = 0
        if self._accum is not None:
            self._accum.fill(0)
            self._aux.fill(0)
        if self._sg.get("miss") is not None:
            self._sg["miss"].fill(0)

    def number_passes_from(self, n: int) -> None:
        """The next pass takes the random numbers of pass `n` (a pass's are its number's)."""
        with self.lock:
            self._frame = int(n)

    def set_view(self, state: RenderState) -> None:
        """A new camera or look: the mean starts again."""
        cp = self.cp
        if self.volume is None:
            raise RuntimeError("no volume")
        with self.lock, self.device:
            W, H = int(state.width), int(state.height)
            if self._accum is None or self._accum.shape[:2] != (H, W):
                self._accum = cp.zeros((H, W, 4), cp.float32)
                self._aux = cp.zeros((H, W, 8), cp.float32)
            self._state = state
            packed = self._pack(state)
            self._params = cp.asarray(packed)
            key = (state.preset.key(), self.volume.lo, self.volume.hi, id(self.objects))
            if self.streamed is not None:
                self._stream_tables(state)
                if self._sg.get("miss") is None or self._sg["miss"].size != W * H:
                    self._sg["miss"] = cp.zeros(W * H, cp.uint8)  # per pixel: its samples missed a page (kernels: smiss)
                if self._sg.get("redo") is None:
                    self._sg["redo"] = cp.zeros(1, cp.int32)  # the pixels a pass does again (still(): P_REDO of them)
            if key != self._tf_key:
                # Colour and opacity, then (after TF_SIZE of them) the surface's specular and roughness, then the edge colours.
                # With objects, the preset is placed on the values inside them (their percentiles and window).
                placed = self._objects_volume() if self.objects is not None else self.volume
                self._tf_host = np.concatenate([transfer_table(state.preset, placed), material_table(state.preset, placed),
                                                edge_table(state.preset, placed)])
                self._tf = cp.asarray(self._tf_host)
                self._tf_key = key
                if self.objects is not None:
                    packed = self._pack(state)
                    self._params = cp.asarray(packed)
            self._update_lut(state)
            self._set_env(state.preset.environment.get("map") or None)
            # The first opaque point of each pixel: the denoiser's guide, and the depth the page draws with.
            self._depth_gpu = cp.zeros((H, W, 2), cp.float32)
            mkey = (self._tf_key, float(packed[kernels.OFFSETS["DENSITY"]]))
            if mkey != self._maj_key:
                n = self._bmin.size
                self._mod().get_function("majorant")((-(-n // 256),), (256,), (self._params, self._tf, self._bmin, self._bmax, self._maj, np.int32(n)))
                self._maj_key = mkey
            if self.streamed is not None:
                self._stream_empty()
                self._stream_refresh(force=True)
            if self.detail is not None and mkey != self._dmaj_key:
                n = self._dbmin.size
                _kernels().get_function("majorant")((-(-n // 256),), (256,), (self._params, self._tf, self._dbmin, self._dbmax, self._dmaj, np.int32(n)))
                self._dmaj_key = mkey
            if self.objects is not None and self.objects.bricks is not None:
                _kernels().get_function("firsthit_obj")((-(-W // 16), -(-H // 8)), (16, 8), self._geo_args() + (self._depth_gpu, np.int32(W), np.int32(H)))
            else:
                self._mod().get_function("firsthit")((-(-W // 16), -(-H // 8)), (16, 8), self._args() + (self._depth_gpu, np.int32(W), np.int32(H)))
                if self.streamed is not None:
                    # firsthit reads pages through streamat with no camera footprint (Foot as STREAM_INIT leaves it), so it
                    # asks for the finest level all along every pixel's ray: pages the view's samples do not read (the
                    # placenta's wide view at half size: 935 k asked by the first find round, 110 k without them; loading
                    # them took 20 s and filled the pool). Its depth needs none of them: not asked for.
                    self._sg["req"].fill(0)
            self.reset()

    def _update_lut(self, state: RenderState) -> None:
        cp = self.cp
        if self.labels is None or state.label_colors is None:
            if self._lut is None:
                self._lut = cp.zeros(4, cp.float32)
                self._lutflags = cp.zeros(1, cp.float32)
            self._nlut = 0
            return
        # One entry per distinct label in the volume (the GPU holds each voxel's index among them).
        ids = self._label_ids
        top = max(len(ids), 1)
        lut = np.zeros((top, 4), np.float32)
        lut[:, 0] = -1.0  # labels not given (0 among them) leave the image's own colour and opacity
        flags = np.zeros(top, np.float32)

        def where(k: int) -> int:
            i = int(np.searchsorted(ids, k))
            return i if i < len(ids) and ids[i] == k else -1

        for k, (r, g, b, a) in state.label_colors.items():
            i = where(int(k))
            if i >= 0:
                lut[i] = (r, g, b, a)
        for k in state.keep_labels:
            i = where(int(k))
            if i >= 0:
                flags[i] = 1.0
        self._lut = cp.asarray(lut.ravel())
        self._lutflags = cp.asarray(flags)
        self._nlut = top

    def _pack(self, s: RenderState) -> np.ndarray:
        vol = self.volume
        assert vol is not None
        O = kernels.OFFSETS
        P = np.zeros(kernels.NPARAMS, np.float32)
        inv = np.asarray(s.inv_view_projection, np.float64).reshape(4, 4)
        vp = np.linalg.inv(inv)
        P[O["INVVP"]:O["INVVP"] + 16] = inv.T.ravel()  # column-major
        P[O["VP"]:O["VP"] + 16] = vp.T.ravel()
        wfv = np.asarray(vol.world_from_voxel, np.float64)
        vfw = np.linalg.inv(wfv)
        P[O["VOX_FROM_WORLD"]:O["VOX_FROM_WORLD"] + 12] = vfw[:3, :4].ravel()
        P[O["WORLD_NORMAL"]:O["WORLD_NORMAL"] + 9] = vfw[:3, :3].T.ravel()
        nz, ny, nx = vol.data.shape
        P[O["DIMS"]:O["DIMS"] + 3] = (nx, ny, nz)
        P[O["BRICK"]] = BRICK
        P[O["MGRID"]:O["MGRID"] + 3] = self._grid
        det = self.detail
        if det is not None:
            dwfv = np.asarray(det.world_from_voxel, np.float64)
            dvfw = np.linalg.inv(dwfv)
            P[O["DETAIL"]] = 1
            P[O["DETAIL_FROM_WORLD"]:O["DETAIL_FROM_WORLD"] + 12] = dvfw[:3, :4].ravel()
            P[O["DETAIL_NORMAL"]:O["DETAIL_NORMAL"] + 9] = dvfw[:3, :3].T.ravel()
            dz, dy, dx = det.data.shape
            P[O["DETAIL_DIMS"]:O["DETAIL_DIMS"] + 3] = (dx, dy, dz)
            P[O["DETAIL_MGRID"]:O["DETAIL_MGRID"] + 3] = self._dgrid
            P[O["DETAIL_GSCALE"]] = abs(np.linalg.det(wfv[:3, :3]) / np.linalg.det(dwfv[:3, :3])) ** (1 / 3)
        if self.streamed is not None:
            self._pack_streamed(P, s, inv)
        pr = s.preset
        # Density is given per mm; the world unit is unit_mm mm.
        P[O["DENSITY"]] = pr.density * s.unit_mm
        P[O["SHADE_MIX"]] = pr.shade_mix
        P[O["GRAD_SCALE"]] = pr.gradient_scale
        P[O["ROUGHNESS"]] = pr.roughness
        P[O["SPECULAR"]] = pr.specular
        P[O["PHASE_G"]] = pr.phase_g
        P[O["ALBEDO"]] = pr.albedo
        P[O["INSET"]] = pr.surface_inset
        # Camera axes in world, for lights given in camera space.
        right, up, back = _camera_axes(inv)
        ld = np.asarray(s.light.direction, np.float64)
        if s.light.camera_space:
            ld = ld[0] * right + ld[1] * up + ld[2] * back
        ld /= np.linalg.norm(ld)
        P[O["LIGHT_DIR"]:O["LIGHT_DIR"] + 3] = ld
        P[O["LIGHT_RGB"]:O["LIGHT_RGB"] + 3] = np.asarray(s.light.rgb) * pr.light_scale
        env = pr.environment
        P[O["ENV_TOP"]:O["ENV_TOP"] + 3] = env["top"]
        P[O["ENV_HORIZON"]:O["ENV_HORIZON"] + 3] = env["horizon"]
        P[O["ENV_BOTTOM"]:O["ENV_BOTTOM"] + 3] = env["bottom"]
        P[O["ENV_UP"]:O["ENV_UP"] + 3] = up
        P[O["ENV_SCALE"]] = env.get("scale", 1.0)
        if env.get("map"):
            # The light map turns with the camera (as the key light does), about its up, by `rotation`.
            P[O["ENVMAP"]] = 1
            P[O["ENV_RIGHT"]:O["ENV_RIGHT"] + 3] = right
            P[O["ENV_BACK"]:O["ENV_BACK"] + 3] = back
            P[O["ENV_ROT"]] = np.radians(float(env.get("rotation", 0.0)))
        P[O["BG"]:O["BG"] + 4] = s.background
        P[O["EXPOSURE"]] = pr.exposure
        P[O["TONE"]] = TONES.index(pr.tone)
        P[O["EDGE_MIX"]] = pr.edge_mix
        P[O["EDGE_SCALE"]] = pr.edge_scale / edge_unit(pr, self._objects_volume() if self.objects is not None else self.volume)
        P[O["MAX_BOUNCES"]] = s.max_bounces
        P[O["FAST"]] = float(s.fast)
        if self._rect is not None:
            P[O["RECT"]:O["RECT"] + 4] = self._rect
        P[O["SUBSAMPLE"]:O["SUBSAMPLE"] + 3] = self._sub
        clips = list(s.clips)[:6]
        P[O["NCLIP"]] = len(clips)
        for i, c in enumerate(clips):
            P[O["CLIPS"] + 4 * i:O["CLIPS"] + 4 * i + 4] = c
        lo, hi = s.crop if s.crop is not None else ((-1e9,) * 3, (1e9,) * 3)
        P[O["CROP_LO"]:O["CROP_LO"] + 3] = lo
        boxes = s.boxes[:8]
        P[O["NBOX"]] = len(boxes)
        for i, (blo, bhi, keep) in enumerate(boxes):
            P[O["BOXES"] + 7 * i:O["BOXES"] + 7 * i + 7] = (*blo, *bhi, 1.0 if keep else -1.0)
        P[O["CROP_HI"]:O["CROP_HI"] + 3] = hi
        if self.labels is not None and s.label_colors is not None:
            P[O["HAS_LABELS"]] = 1
            lfw = np.linalg.inv(np.asarray(self.labels.world_from_voxel, np.float64))
            P[O["LABEL_FROM_WORLD"]:O["LABEL_FROM_WORLD"] + 12] = lfw[:3, :4].ravel()
            lz, ly, lx = self.labels.data.shape
            P[O["LDIMS"]:O["LDIMS"] + 3] = (lx, ly, lz)
            P[O["NLUT"]] = max(len(self._label_ids), 1)
            P[O["LABEL_MIX"]] = s.label_mix
        P[O["STEP"]] = 0.5
        P[O["APERTURE"]] = s.aperture
        P[O["FOCUS"]] = s.focus
        P[O["OPAQUE_LIMIT"]] = 0.5
        if self.objects is not None:
            self._pack_objects(P, s, inv)
        return P

    def _pack_objects(self, P: np.ndarray, s: RenderState, inv: np.ndarray) -> None:
        from . import objects as omod

        O = kernels.OFFSETS
        ob = self.objects
        assert ob is not None
        b = ob.bricks
        wfp = np.asarray(ob.world_from_physical, np.float64)
        pfw = np.linalg.inv(wfp)
        P[O["OBJ"]] = 1
        P[O["OBJ_PHYS_FROM_WORLD"]:O["OBJ_PHYS_FROM_WORLD"] + 12] = pfw[:3, :4].ravel()
        P[O["OBJ_SURF"]] = min(max(ob.surface, 0.0), 1.0)
        # A thousandth of the scene's size, how far past a surface a path goes on (without bricks: their voxel's).
        span = float(np.linalg.norm(np.asarray(ob.bvh.hi) - np.asarray(ob.bvh.lo))) * abs(np.linalg.det(wfp[:3, :3])) ** (1 / 3)
        P[O["OBJ_EPS"]] = 1e-6 * max(span, 1e-12)
        eye = inv @ np.array([0.0, 0.0, -1.0, 1.0])
        eye = (pfw @ np.append(eye[:3] / eye[3], 1.0))[:3]
        if b is None:
            P[O["OBJ_UNCUT"]] = 0.0 if ob.cut else 1.0
            P[O["OBJ_EM"]] = 0.0
            P[O["OBJ_PAGE"]:O["OBJ_PAGE"] + 3] = (1, 1, 1)
            P[O["OBJ_TOPDIMS"]:O["OBJ_TOPDIMS"] + 3] = (1, 1, 1)
            P[O["OBJ_ATLAS"]:O["OBJ_ATLAS"] + 3] = (1, 1, 1)
            P[O["OBJ_EYE_INSIDE"]] = 0.0
            return
        wfv = wfp @ np.asarray(b.phys_from_voxel, np.float64)
        vfw = np.linalg.inv(wfv)
        P[O["OBJ"]] = 1
        P[O["OBJ_PHYS_FROM_WORLD"]:O["OBJ_PHYS_FROM_WORLD"] + 12] = pfw[:3, :4].ravel()
        P[O["OBJ_VOX_FROM_WORLD"]:O["OBJ_VOX_FROM_WORLD"] + 12] = vfw[:3, :4].ravel()
        P[O["OBJ_NORMAL"]:O["OBJ_NORMAL"] + 9] = vfw[:3, :3].T.ravel()
        P[O["OBJ_PAGE"]:O["OBJ_PAGE"] + 3] = b.page
        P[O["OBJ_ORIGIN"]:O["OBJ_ORIGIN"] + 3] = b.origin
        P[O["OBJ_TOPDIMS"]:O["OBJ_TOPDIMS"] + 3] = b.top.shape[::-1]
        P[O["OBJ_ATLAS"]:O["OBJ_ATLAS"] + 3] = b.atlas_grid
        # The majorant: the density times the greatest opacity over the values the bricks hold.
        tf = self._tf_host
        lo, hi = b.value_range
        if tf is not None and hi >= lo:
            a = int(np.floor(lo * (kernels.TF_SIZE - 1))), int(np.ceil(hi * (kernels.TF_SIZE - 1)))
            P[O["OBJ_MAJ"]] = P[O["DENSITY"]] * float(tf[4 * a[0] + 3:4 * a[1] + 4:4].max(initial=0.0))
        P[O["OBJ_SURF"]] = min(max(ob.surface, 0.0), 1.0)
        P[O["OBJ_EM"]] = 1.0 if ob.image else 0.0
        P[O["OBJ_MIX"]] = min(max(ob.mix, 0.0), 1.0)
        vox = abs(np.linalg.det(wfv[:3, :3])) ** (1 / 3)
        P[O["OBJ_EPS"]] = 1e-3 * vox
        # Whether the camera is in an object: the parity of a ray's crossings from it.
        eye = inv @ np.array([0.0, 0.0, -1.0, 1.0])
        eye = (pfw @ np.append(eye[:3] / eye[3], 1.0))[:3]
        P[O["OBJ_EYE_INSIDE"]] = 1.0 if bool(omod.inside_points(ob.bvh, eye[None])[0]) else 0.0

    # ------------------------------------------------------------ passes
    def _args(self):
        cp = self.cp
        lab = self._lab if self._lab is not None else cp.zeros(1, cp.uint16)
        if self._env_tex is None:
            self._set_env(None)
        if self.detail is not None:
            det, dmaj = self._dtex, self._dmaj
        else:
            det, dmaj = self._tex, self._maj  # unused (P_DETAIL is 0), but the kernels take them
        # Surfaces drawn with the volume: objects without an image within them (tubes, spheres, meshes), else none.
        if self.objects is not None and self.objects.bricks is None:
            g, o = self.objects.bvh, self._obj_gpu
            geo = (g.tris, g.kind if g.kind is not None else np.uintp(0), g.tobj, g.nodes, g.kids, np.int32(g.n), o["col"],
                   o["hide"] if o["hide"] is not None else np.uintp(0))
        else:
            z = np.uintp(0)
            geo = (z, z, z, z, z, np.int32(0), z, z)
        out = (self._params, self._tex, self._tf, self._maj, lab, self._lut, self._lutflags, self._env_tex, det, dmaj) + geo
        if self.streamed is not None:
            g, t = self._sg, self.streamed.pool.tables
            out += (self.streamed.pool.atlas.tex, t.top, t.sub, t.top_offset, t.top_dims, g["cmaj"], g["slv"], g["req"], g["boff"], g["smaj"], g["miss"], g["redo"])
        return out

    def _geo_args(self):
        g = self.objects.bvh
        return (self._params, g.tris, g.kind if g.kind is not None else np.uintp(0), g.tobj, g.nodes, g.kids, np.int32(g.n))

    def _obj_args(self):
        g, o = self.objects.bvh, self._obj_gpu
        if self._env_tex is None:
            self._set_env(None)
        return (self._params, self._tf, self._env_tex, g.tris, g.kind if g.kind is not None else np.uintp(0), g.tobj, g.nodes, g.kids, np.int32(g.n), o["tex"], o["top"], o["sub"], o["col"])

    def _set_env(self, name: str | None) -> None:
        """The light map on the GPU (a 2 x 1 black one when there is none, so the kernels always have a texture)."""
        from cupy.cuda import runtime, texture

        from .lightmaps import load

        if name == self._env_name and self._env_tex is not None:
            return
        img = np.minimum(load(name), 64.0) if name else np.zeros((1, 2, 3), np.float32)  # suns clamped: no fireflies
        h, w = img.shape[:2]
        rgba = np.concatenate([img, np.ones((h, w, 1), np.float32)], axis=2).astype(np.float32)
        desc = texture.ChannelFormatDescriptor(32, 32, 32, 32, runtime.cudaChannelFormatKindFloat)
        arr = texture.CUDAarray(desc, w, h)
        arr.copy_from(np.ascontiguousarray(rgba).reshape(h, w * 4))  # CuPy takes the channels flattened along a row
        res = texture.ResourceDescriptor(runtime.cudaResourceTypeArray, cuArr=arr)
        tdesc = texture.TextureDescriptor(
            addressModes=(runtime.cudaAddressModeWrap, runtime.cudaAddressModeClamp),
            filterMode=runtime.cudaFilterModeLinear, readMode=runtime.cudaReadModeElementType, normalizedCoords=1,
        )
        self._env_tex, self._env_arr, self._env_name = texture.TextureObject(res, tdesc), arr, name

    def step(self, n: int = 1, stop=None) -> int:
        """Adds n samples per pixel; returns the samples so far. With `stop` (a function), `stop()` is
        asked while each pass runs: when it is true the pass is cut short and not counted (the view has
        changed; set_view starts again). Each pass is one launch over the whole frame (passes in bands of
        rows left the GPU idle at the end of every band, waiting for its slowest paths)."""
        s = self._state
        if s is None:
            raise RuntimeError("no view")
        cp = self.cp
        with self.lock, self.device:
            W, H = s.width, s.height
            # Objects with an image within them are drawn alone; surfaces alone are drawn with the volume.
            objects = self.objects is not None and self.objects.bricks is not None
            if self.streamed is not None and not objects:
                self._stream_refresh()  # pages arrived or left since the last pass: their majorants
            f = self._mod().get_function("trace_obj" if objects else "trace")
            O = kernels.OFFSETS["FRAME"]
            gw, gh = W, H
            redo = int(self._sg["redo_n"]) if self.streamed is not None and self._sg.get("redo_n") else 0
            if self._rect is not None and not objects:
                gw, gh = self._rect[2] - self._rect[0], self._rect[3] - self._rect[1]
            if self._sub[0] > 1 and not objects:
                gw, gh = -(-(gw - self._sub[1]) // self._sub[0]), -(-(gh - self._sub[2]) // self._sub[0])
            for _ in range(n):
                self._frame += 1
                self._pass += 1
                self._params[O] = float(self._frame % 16777216)
                args = self._obj_args() if objects else self._args()
                grid = (-(-redo // 128), 1) if redo else (-(-gw // 16), -(-gh // 8))  # with P_REDO: over the list of pixels
                f(grid, (16, 8), args + (self._accum, self._guides(), np.int32(W), np.int32(H), self._cut, np.int32(self._pass)))
                if stop is not None:
                    done = cp.cuda.Event(disable_timing=True)
                    done.record()
                    while True:
                        if stop():
                            ctypes.c_int32.from_address(self._cut_host).value = self._pass
                            done.synchronize()
                            return self.samples
                        if done.done:
                            break
                        time.sleep(0.0005)
                self.samples += 1
            return self.samples

    def step_beside(self, n: int, cancelled=None) -> int:
        """`step(n)` for work beside the interactive view (movies, stills, splats): a pass at a time, each
        waited for before the next is queued, so the view's own passes (on the same GPU queue) wait for at
        most one of these, not for all n. With `cancelled` (a function), stops between passes when true."""
        cp = self.cp
        for _ in range(n):
            if cancelled is not None and cancelled():
                break
            self.step(1)
            with self.device:
                done = cp.cuda.Event(disable_timing=True)
                done.record()
            while not done.done:
                time.sleep(0.001)
        return self.samples

    def image(self, premultiplied: bool = True):
        """The mean so far, tone-mapped: (H, W, 4) uint8, premultiplied alpha; or (not premultiplied)
        the colour divided by the alpha, (H, W, 3) uint8, and the alpha, (H, W) uint8 (made on the GPU)."""
        cp = self.cp
        s = self._state
        assert s is not None
        with self.lock, self.device:
            W, H = s.width, s.height
            out = cp.zeros((H, W, 4), cp.uint8)
            src, inv_n = self._accum, np.float32(1.0 / max(self.samples, 1))
            dn = None
            strength = self._denoise_strength()
            if strength > 0 and self.samples > 0:
                dn = self._denoiser = _denoise.get(cp, self.device.id, W, H, self._denoiser)
            self.denoised = dn is not None
            if dn is not None:
                # The filtered image, mixed with the mean by `strength` (the live view's: less as samples come, none
                # from DENOISE_UNTIL on).
                mean = self._accum * inv_n
                filtered = dn(self._accum, self._aux, self.samples, alpha=s.background[3] < 1.0, prefilter=s.prefilter)
                src, inv_n = mean + (filtered - mean) * np.float32(strength), np.float32(1.0)
            elif strength > 0 and self.samples > 0:
                mean = self._accum * inv_n
                a, b = mean, cp.empty_like(mean)
                f = _kernels().get_function("atrous")
                for it, step in enumerate((1, 2, 4)):
                    f((-(-W // 16), -(-H // 8)), (16, 8), (a, b, self._depth_gpu, np.int32(W), np.int32(H), np.int32(step), np.float32(0.3 / 2**it), np.float32(1.0 / max(s.unit_mm, 1e-6))))
                    a, b = b, a
                src, inv_n = mean + (a - mean) * np.float32(strength), np.float32(1.0)
            _kernels().get_function("tonemap")(
                (-(-W // 16), -(-H // 8)), (16, 8),
                (src, inv_n, np.float32(s.preset.exposure), out, np.int32(W), np.int32(H), np.int32(TONES.index(s.preset.tone))),
            )
            if premultiplied:
                return cp.asnumpy(out)
            a = out[..., 3:4].astype(cp.uint16)
            rgb = cp.where(a > 0, cp.minimum((out[..., :3].astype(cp.uint16) * 255 + a // 2) // cp.maximum(a, 1), 255), 0).astype(cp.uint8)
            return cp.asnumpy(rgb), cp.asnumpy(out[..., 3])

    def _denoise_strength(self) -> float:
        """How much of the filtered image the view shows now (0: none)."""
        s = self._state
        if s is None:
            return 0.0
        first = max(0.0, 1.0 - self.samples / DENOISE_UNTIL) if s.denoise and s.fade_first else 0.0
        return max(first, min(max(float(s.denoise_strength), 0.0), 1.0))

    def _guides(self):
        """The guides' buffer for the passes, or a null pointer when the view is not denoised past its first samples
        (a still with no filtering does not sum them)."""
        s = self._state
        if s is None or not _denoise.available() or (s.denoise_strength <= 0 and not (s.denoise and s.fade_first)):
            return np.uintp(0)
        return self._aux

    def depth(self) -> np.ndarray:
        """(H, W, 2) float32: GL depth 0..1 where the view first becomes mostly opaque (1: nothing), and the world distance (-1)."""
        cp = self.cp
        s = self._state
        assert s is not None
        with self.lock, self.device:
            W, H = s.width, s.height
            return cp.asnumpy(self._depth_gpu)

    def synchronize(self) -> None:
        with self.device:
            self.cp.cuda.Stream.null.synchronize()

    def close(self) -> None:
        """Lets go of everything this renderer holds on the GPU and its pinned host memory (an upload shared with
        other renderers stays theirs). Once the work queued is done; the renderer cannot be used after."""
        if self.closed:
            return
        with self.lock, self.device:
            self.cp.cuda.Stream.null.synchronize()
            self.closed = True
            for k in ("_tex", "_arr", "_bmin", "_bmax", "_maj", "_lab", "_lut", "_lutflags", "_tf", "_accum", "_aux", "_params",
                      "_dtex", "_darr", "_dmaj", "_dbmin", "_dbmax", "_env_tex", "_env_arr", "_depth_gpu", "_cut"):
                setattr(self, k, None)
            self.volume = self.detail = self.labels = self.objects = None
            self.streamed, self._sg = None, {}
            self._obj_gpu = None
            self._state = None
            if self._denoiser is not None:
                self._denoiser.close()
                self._denoiser = None
        self._free_host()

    # ------------------------------------------------------------ streamed volumes
    def _mod(self):
        """The kernels this renderer launches: with streamed volumes when it has them."""
        return _kernels(self.streamed is not None)

    def set_streamed(self, streamed: Streamed | None) -> None:
        """Read the finer levels from a page pool (or not: None); takes effect at the next set_view. Holds no box of
        detail while it does (set_detail(None))."""
        cp = self.cp
        with self.lock, self.device:
            self.streamed, self._sg, self._stream_version = None, {}, None
            if streamed is None:
                return
            self.set_detail(None)
            pool = streamed.pool
            dims = [tuple(int(v) for v in pool.sources[k].pages) if k < len(pool.sources) and pool.sources[k] is not None
                    and streamed.world_from_voxel[k] is not None else (0, 0, 0) for k in range(streamed.coarse)]
            counts = [math.prod(d) for d in dims]
            boff = np.concatenate([[0], np.cumsum(counts)[:-1]]).astype(np.int64)
            words = max(1, -(-int(sum(counts)) // 32))
            self._sg = {
                "dims": dims, "boff_host": boff,
                "boff": cp.asarray(boff), "req": cp.zeros(words, cp.uint32),
                "slv": cp.zeros(max(1, streamed.coarse) * 32, cp.float32),
                "cmaj": cp.zeros(pool.atlas.slots * 64, cp.float32),
                "smaj": cp.zeros(max(1, self._bmin.size if self._bmin is not None else 1), cp.float32),
            }
            self.streamed = streamed
            _kernels(True)  # compiled now, not at the first frame

    def _pack_streamed(self, P: np.ndarray, s: RenderState, inv: np.ndarray) -> None:
        from .detail import pixel_angle

        O = kernels.OFFSETS
        st = self.streamed
        P[O["STREAM"]] = 1
        P[O["STREAM_NLEV"]] = st.coarse
        P[O["STREAM_FINEST"]] = st.finest
        P[O["STREAM_RATIO"]] = st.ratio if s.detail_ratio is None else float(s.detail_ratio)
        P[O["STREAM_BAND"]] = max(1.0, float(st.band))
        P[O["STREAM_ANGLE"]] = pixel_angle(inv, int(s.width), int(s.height))
        P[O["STREAM_SPREAD"]] = st.spread
        P[O["STREAM_BOUNCE"]] = st.bounce
        P[O["STREAM_HOLD"]] = max(0.0, float(st.hold))
        # The camera's centre: where clip x, y and w are all 0 (the null vector of those rows of the view-projection).
        vp = np.linalg.inv(inv)
        e = np.linalg.svd(vp[[0, 1, 3], :])[2][-1]
        P[O["STREAM_EYE"]:O["STREAM_EYE"] + 3] = e[:3] / e[3] if abs(e[3]) > 1e-12 else inv[:3, 3]
        P[O["STREAM_ATLAS"]:O["STREAM_ATLAS"] + 3] = st.pool.atlas.grid
        P[O["STREAM_TOP"]] = st.pool.tables.top_side

    def _stream_tables(self, state: RenderState) -> None:
        """Each paged level's affines, voxel size and pages (kernels: SLV floats a level), for the view's world."""
        from .detail import voxel_size

        st = self.streamed
        coarse_vs = voxel_size(self.volume.world_from_voxel)
        slv = np.zeros((max(1, st.coarse), 32), np.float32)
        for k in range(st.coarse):
            wfv = st.world_from_voxel[k] if k < len(st.world_from_voxel) else None
            if wfv is None or self._sg["dims"][k] == (0, 0, 0):
                slv[k, 24] = 1e30  # never asked for: its pages are none
                continue
            wfv = np.asarray(wfv, np.float64)
            slv[k, 0:12] = np.linalg.inv(wfv)[:3, :4].ravel()
            slv[k, 12:24] = wfv[:3, :4].ravel()
            slv[k, 24] = voxel_size(wfv)
            slv[k, 25] = coarse_vs / voxel_size(wfv)
            slv[k, 26:29] = self._sg["dims"][k]
        self._sg["slv"] = self.cp.asarray(slv.ravel())

    def _stream_empty(self) -> None:
        """Pages whose every value lies where the transfer function's opacity is 0 are empty (not uploaded, no medium):
        below the last table entry before the first with opacity (values between two entries take both)."""
        tf = self._tf_host
        if tf is None:
            return
        op = tf[3:4 * kernels.TF_SIZE:4]
        nz = np.flatnonzero(op > 0)
        below = None if len(nz) == 0 or nz[0] == 0 else float(np.floor((nz[0] - 1) / (kernels.TF_SIZE - 1) * 65535.0))
        if len(nz) == 0:
            below = 65536.0
        pool = self.streamed.pool
        if pool.empty_below != below:
            pool.set_empty_below(below)

    def _stream_refresh(self, force: bool = False) -> None:
        """The page cells' majorants (cellmajorant) and the coarse bricks' raised to their pages' (pagebricks), when the
        pool has changed since they were made (or `force`)."""
        cp = self.cp
        pool = self.streamed.pool
        key = (pool.version, self._maj_key)
        if not force and key == self._stream_version:
            return
        pool.stream.synchronize()  # what the pool has uploaded is on the GPU
        g, mod = self._sg, self._mod()
        n = pool.atlas.slots * 64
        mod.get_function("cellmajorant")((-(-n // 256),), (256,), (self._params, self._tf, pool.atlas.cmin, pool.atlas.cmax, g["cmaj"], np.int32(n)))
        if g["smaj"].size != self._maj.size:
            g["smaj"] = cp.zeros(self._maj.size, cp.float32)
        g["smaj"][...] = self._maj
        below = pool.empty_below
        if SEEK_MARGIN > 0 and below is not None:
            # Bricks the coarse level shows as empty, but only just: rays look into them (kernels: seek), for what is too
            # thin for that level.
            g["smaj"][(self._maj <= 0) & (self._bmax * 65535.0 >= below - SEEK_MARGIN)] = 1e-20
        keys = cp.asarray(pool.slot_keys())
        m = pool.atlas.slots
        mod.get_function("pagebricks")((-(-m // 128),), (128,), (self._params, g["slv"], keys, g["cmaj"], g["smaj"], np.int32(m)))
        # A brick rays go into takes the greatest majorant a cell in it may (kernels: seek, at the finest level).
        finest = float(g["slv"].reshape(-1, 32)[:, 24].min())
        g["smaj"][...] = cp.where(g["smaj"] > 0, cp.maximum(g["smaj"], 2.0 / (16.0 * finest)), 0)
        self._stream_version = key

    def take_requests(self) -> np.ndarray:
        """The pages the passes since the last call asked for: (k, 4) int64 (level, px, py, pz); the bits cleared."""
        cp = self.cp
        with self.lock, self.device:
            g = self._sg
            req = g["req"]
            idx = cp.flatnonzero(req)
            words = cp.asnumpy(idx).astype(np.int64)
            vals = cp.asnumpy(req[idx]) if len(words) else np.zeros(0, np.uint32)
            req.fill(0)
        if len(words) == 0:
            return np.zeros((0, 4), np.int64)
        bits = np.unpackbits(vals.astype("<u4").view(np.uint8), bitorder="little").reshape(-1, 32)
        w, b = np.nonzero(bits)
        gidx = words[w] * 32 + b
        boff = g["boff_host"]
        lv = np.searchsorted(boff, gidx, side="right") - 1
        local = gidx - boff[lv]
        dims = np.asarray(g["dims"], np.int64)[lv]
        px = local % dims[:, 0]
        py = (local // dims[:, 0]) % dims[:, 1]
        pz = local // (dims[:, 0] * dims[:, 1])
        return np.stack([lv, px, py, pz], 1)

    def take_missed(self) -> float:
        """The share of the frame's pixels whose samples since the last call wanted a page not on the GPU (they read a
        coarser level there); the marks cleared."""
        cp = self.cp
        with self.lock, self.device:
            miss = self._sg.get("miss")
            if miss is None or miss.size == 0:
                return 0.0
            share = float(cp.count_nonzero(miss & 1)) / miss.size
            miss.fill(0)
        return share

    def set_rect(self, rect: tuple[int, int, int, int] | None) -> None:
        """Passes over a tile only: pixels x0, y0 to x1, y1 (exclusive) of the frame, each with the ray and random
        numbers it has in the whole frame (None: the whole frame). The mean of the other pixels is left as it is."""
        with self.lock, self.device:
            self._rect = None if rect is None else tuple(int(v) for v in rect)
            if self._params is not None:
                O = kernels.OFFSETS["RECT"]
                self._params[O:O + 4] = self.cp.asarray(np.asarray(self._rect or (0, 0, 0, 0), np.float32))

    def _set_sub(self, s: int, ox: int = 0, oy: int = 0) -> None:
        with self.lock, self.device:
            self._sub = (int(s), int(ox), int(oy))
            if self._params is not None:
                O = kernels.OFFSETS["SUBSAMPLE"]
                self._params[O:O + 3] = self.cp.asarray(np.asarray(self._sub, np.float32))

    def stream_find(self, passes: int = 2, rounds: int = 24, settle: float = 0.002, freeze: bool = True,
                    progress=None, stop_on_overflow: bool = False, subsample_from: int = 1_000_000,
                    give_up_over: int | None = None) -> dict[str, Any]:
        """Before a still or a movie frame (plans/streamed-volumes.md, "find, then render"): passes that ask for the pages
        the view (or the tile set_rect gives) reads, the pool loading them, until a round asks for few pages not asked
        for before (`settle` of those asked for so far); then, with `freeze`, the pool frozen so the samples that follow
        see one set of pages (the caller unfreezes it). The pages asked for are kept from eviction while it runs, so
        `missing` (pages asked for, not empty, not on the GPU at the end) says whether the view fits the pool; with
        `stop_on_overflow` it stops at the first round that does not fit. Views of `subsample_from` pixels or more take
        their first rounds over a quarter of the pixels each. The mean starts again after. With `give_up_over`, a round
        that asks for more new pages than that ends the find before they are loaded (`gave_up`: the view cannot fit; a
        still draws it in tiles, each tile's pages loaded then, most while the tile before samples). Returns what it did."""
        st = self.streamed
        if st is None:
            raise RuntimeError("no streamed volume")
        pool = st.pool
        t0 = time.time()
        asked: set[tuple[int, int, int, int]] = set()
        pool.unfreeze()
        over0 = pool.stats.overflow
        out: dict[str, Any] = {"rounds": 0, "settled": False}
        tp = {"passes": 0.0, "loading": 0.0}
        # Large views: the early rounds' passes cover every other pixel along x and y (a quarter of them, a different
        # quarter each round; the pixels keep their own footprints), as neighbouring pixels read nearly the same
        # pages; once those settle, rounds over every pixel.
        s0 = self._state
        area = 0 if s0 is None else ((self._rect[2] - self._rect[0]) * (self._rect[3] - self._rect[1]) if self._rect else s0.width * s0.height)
        stride = 2 if area >= subsample_from else 1
        out["subsampled_rounds"] = 0
        try:
            for r in range(rounds):
                t1 = time.time()
                if stride > 1:
                    self._set_sub(stride, r % stride, (r // stride) % stride)
                    out["subsampled_rounds"] += 1
                else:
                    self._set_sub(1)
                self.reset()
                self.step(passes)
                keys = self.take_requests()
                tp["passes"] += time.time() - t1
                new = [k for k in map(tuple, keys.tolist()) if k not in asked]
                asked.update(new)
                out["rounds"] = r + 1
                if progress:
                    progress(r, len(new), len(asked))
                if give_up_over is not None and len(new) > give_up_over:
                    out["gave_up"] = True
                    break
                if new:
                    t1 = time.time()
                    pool.keep(asked)
                    pool.request(new)
                    pool.wait()
                    tp["loading"] += time.time() - t1
                if stop_on_overflow and pool.stats.overflow > over0:
                    break
                if len(new) <= settle * max(1, len(asked)):
                    if stride > 1:
                        stride = 1  # settled over the quarters: on over every pixel
                        continue
                    out["settled"] = True
                    break
        finally:
            pool.keep(None)
            self._set_sub(1)
        self._found = asked
        if freeze:
            pool.freeze()
        with self.lock, self.device:
            self._stream_refresh(force=True)
            self._sg["req"].fill(0)
            self.reset()
        info = pool.info()
        stt = pool.state(np.array(list(asked), np.int64)) if asked else np.zeros(0, np.int64)  # -1: not loaded (streaming.pages.NOT_LOADED)
        out.update({"asked": len(asked), "missing": int((stt == -1).sum()), "held": int((stt >= 0).sum()), "resident": info["resident"],
                    "empty_pages": info["empty_pages"], "overflow": info["overflow"] - over0,
                    "passes_s": round(tp["passes"], 2), "loading_s": round(tp["loading"], 2), "seconds": round(time.time() - t0, 2)})
        return out

    def still(self, n: int, frame: int | None = None, cancelled=None, progress=None, max_tiles: int = 256,
              rounds: int = 24, tile_rounds: int | None = None) -> dict[str, Any]:
        """A still of n samples a pixel. Streamed: its pages found first (stream_find), the pool frozen while the samples
        are taken; a view that needs more pages than the pool holds is drawn in tiles (rectangles of the frame), each
        found, frozen and sampled in turn (a tile that still does not fit is split in four), into the one image.
        Every pixel takes the same random numbers however the frame is split (passes numbered from `frame`).
        `rounds`: the most rounds the whole frame's find takes (a movie's later frames take few: the pool holds most of
        what they read, and the pixels whose samples miss a page are taken again once it is there). `tile_rounds`: the
        most a tile's find takes (TILE_ROUNDS).
        Returns {"tiles", "find": the finds' sums, "misses", and with tiles "tile_misses": [(rect, misses)]}; the pool
        is left unfrozen. When it is cancelled (or fails) part way, what it has is kept as the image (image()): the
        finished tiles, the tile being sampled scaled to n samples, the tiles not reached empty (or, in one pass, the
        samples taken), and `partial` says what that is ({"tiles", "tiles_done", "samples"}: the samples of the
        unfinished part); None when there is nothing to keep."""
        s = self._state
        if s is None:
            raise RuntimeError("no view")
        f0 = self._frame if frame is None else int(frame)
        say = progress or (lambda msg: None)
        self.redone_pixels = 0
        self.still_done = 0.0  # how much of the still is made (0..1), as `progress` is told of each step
        self.partial: dict[str, int] | None = None

        def share(find: float = 1.0, samples: float = 0.0) -> None:
            """How far the tile in hand is (its find, then its samples), as a share of the whole still."""
            of = max(1, part["tiles"])
            tile = STILL_FIND_SHARE * min(1.0, find) + (1.0 - STILL_FIND_SHARE) * min(1.0, samples)
            self.still_done = max(self.still_done, min(1.0, (part["done"] + tile) / of))

        # What the samples so far are, for a still stopped part way: the finished tiles' sums ("result"), the tile
        # being sampled ("rect"), the tiles done and in all.
        part: dict[str, Any] = {"result": None, "rect": None, "done": 0, "tiles": 1, "started": False}

        def keep_part() -> None:
            k = int(self.samples)
            with self.lock, self.device:
                if part.get("redo") is not None:
                    # Stopped while pixels were being done again: they keep the samples they had (complete, with a
                    # coarser level where pages were missing).
                    mask, acc, aux = part.pop("redo")
                    self._accum[mask], self._aux[mask] = acc, aux
                    k = self.samples = n
                if part["result"] is None:  # one pass over the frame: its samples so far are the image
                    if part["started"] and k > 0:
                        self.partial = {"tiles": 1, "tiles_done": 0, "samples": k}
                    return
                result = part["result"]
                if part["rect"] is not None and k > 0:
                    x0, y0, x1, y1 = part["rect"]
                    result[y0:y1, x0:x1] = self._accum[y0:y1, x0:x1] * np.float32(n / k)
                    part["aux"][y0:y1, x0:x1] = self._aux[y0:y1, x0:x1] * np.float32(n / k)
                if part["done"] == 0 and (part["rect"] is None or k == 0):
                    return
                self._accum[...] = result
                self._aux[...] = part["aux"]
                self.samples = n
                self.partial = {"tiles": part["tiles"], "tiles_done": part["done"], "samples": k if part["rect"] is not None else 0}

        def passes(label: str) -> int:
            self._frame = f0
            self.reset()
            part["started"] = True
            for i in range(0, n, 8):
                if cancelled is not None and cancelled():
                    raise RuntimeError("cancelled")
                self.step_beside(min(8, n - i))
                share(samples=min(n, i + 8) / n)
                say(f"{label}{min(n, i + 8)} of {n} samples")
            return self.misses()

        def redo(label: str) -> int:
            """The pixels whose samples missed pages (kernels: smiss) sampled again, from the start (the same random
            numbers: as the whole frame taken again would give them), the others left as they are."""
            cp = self.cp
            with self.lock, self.device:
                miss = self._sg["miss"]
                again = (miss & 1) != 0
                idx = cp.flatnonzero(again).astype(cp.int32)
                miss.fill(0)
                mask = again.reshape(s.height, s.width)
                part["redo"] = (mask, self._accum[mask].copy(), self._aux[mask].copy())
                self._accum[mask] = 0
                self._aux[mask] = 0
                pixels = int(idx.size)
                self._sg["redo"], self._sg["redo_n"] = (idx if pixels else cp.zeros(1, cp.int32)), pixels
                self._params[kernels.OFFSETS["REDO"]] = float(pixels)
            if pixels == 0:
                part.pop("redo", None)
                return self.misses()
            self.redone_pixels += pixels
            try:
                self._frame = f0
                self.samples = 0
                for i in range(0, n, 8):
                    if cancelled is not None and cancelled():
                        raise RuntimeError("cancelled")
                    self.step_beside(min(8, n - i))
                    say(f"{label}{min(n, i + 8)} of {n} samples ({pixels:,} pixels)")
            finally:
                with self.lock, self.device:
                    self._params[kernels.OFFSETS["REDO"]] = 0.0
                    self._sg["redo_n"] = 0
            part.pop("redo", None)
            return self.misses()

        def sample(rect, asked: int = 0, label: str = "", room: int | None = None) -> int:
            """The samples; when they read a few pages the find did not (paths it did not take: rare bounces), those
            pages loaded and the pixels whose samples missed them taken again (up to 3 times: the paths that then read
            the new pages go on differently and may read others)."""
            m = passes(label)
            for _ in range(3):
                # Taken again when the pages missed are few: of the pages asked for, or of the pool's free slots (the
                # pixels taken again cost in proportion to their number, not the frame's).
                if self.streamed is None or not 0 < m <= max(64, 0.02 * asked, (self._pool_room() if room is None else room) // 2):
                    break
                keys = self.take_requests()
                pool = self.streamed.pool
                self._found = getattr(self, "_found", set()) | set(map(tuple, keys.tolist()))
                pool.unfreeze()
                pool.keep(self._found)  # the tile's own pages stay
                pool.request(keys)
                pool.wait()
                pool.keep(None)
                pool.freeze()
                with self.lock, self.device:
                    self._stream_refresh(force=True)
                    self._sg["req"].fill(0)
                m = redo(label + "again where samples missed pages: ")
            return m

        if self.streamed is None:
            try:
                sample(None)
            except Exception:
                keep_part()
                raise
            return {"tiles": 1, "misses": 0, "redone_pixels": 0}
        W, H = s.width, s.height
        pool = self.streamed.pool
        total: dict[str, Any] = {"rounds": 0, "asked": 0, "missing": 0, "overflow": 0, "passes_s": 0.0, "loading_s": 0.0, "seconds": 0.0,
                                 "ahead": 0, "ahead_s": 0.0}

        def find_passes(rect) -> int:
            # A tile's rounds take as many samples as the whole frame's (2 a pixel), up to 16 passes: a small tile's
            # 2 passes see too few paths to find the pages its samples will read.
            area = W * H if rect is None else (rect[2] - rect[0]) * (rect[3] - rect[1])
            return int(min(16, max(2, round(2 * W * H / max(1, area)))))

        def find(rect, label):
            self.set_rect(rect)
            whole = rect is None
            passes = find_passes(rect)
            def told(r, new, asked):
                if cancelled is not None and cancelled():  # a cancel is honoured between the find's rounds too
                    raise RuntimeError("cancelled")
                share(find=(r + 1) / max(1, rounds if whole else (TILE_ROUNDS if tile_rounds is None else int(tile_rounds))))
                say(f"{label}finding pages: round {r + 1}, {asked:,} asked ({new:,} new)")

            # The whole frame: given up on (not loaded) once a round asks for more new pages than the pool holds; it
            # cannot fit, and loading them would only build every page of the frame while the GPU waits (the tiles then
            # find them again, most built ahead while the tile before samples: ahead()).
            fd = self.stream_find(passes=passes, stop_on_overflow=True, progress=told,
                                  rounds=rounds if whole else (TILE_ROUNDS if tile_rounds is None else int(tile_rounds)),
                                  give_up_over=pool.atlas.slots if whole and PREFETCH_TILES else None)
            for k in total:
                total[k] += fd.get(k, 0)
            return fd

        def ahead(rect, nxt) -> None:
            """The next tile's first find round (as stream_find takes it), now, the pool frozen with this tile's pages:
            the pages it asks for built into RAM (pool.prefetch) while this tile samples, so the next find takes them
            from there instead of reading the store while the GPU waits."""
            t1 = time.time()
            self.set_rect(nxt)
            area = (nxt[2] - nxt[0]) * (nxt[3] - nxt[1])
            try:
                self._set_sub(2 if area >= 1_000_000 else 1)  # stream_find's first round over large views: a quarter
                self.reset()
                self.step(find_passes(nxt))
                keys = self.take_requests()
            finally:
                self._set_sub(1)
                self.set_rect(rect)
            pool.prefetch(keys)
            total["ahead"] += len(keys)
            total["ahead_s"] += time.time() - t1

        try:
            fd = find(None, "")
            # A view fits when its pages are on the GPU and either the find settled (a round asked for few new pages)
            # or the pool has room for the pages its rare paths still ask for: a find that ran out of rounds still
            # finding new pages, with the pool (nearly) full, is treated as not fitting: tiles. (Room: free slots of at
            # least TAIL_ROOM of the pages it asked for, the share the rare paths' pages came to on the heart's close
            # cut, 67 k of 679 k. In a movie a frame asks only for pages not on the GPU yet, a few thousand, so a find
            # may end unsettled while the pool is far from full: that frame is drawn in one pass.)
            def fits(fd, room=None):
                if fd["missing"] or fd["overflow"]:
                    return False
                return fd.get("settled", True) or (self._pool_room() if room is None else room) >= TAIL_ROOM * fd["asked"]

            def tile_room(fd) -> int:
                # A tile's room: the slots not holding its own pages. The earlier tiles' pages fill the pool but may be
                # let go (they are not kept); counted as taken (free slots only), every tile after the pool first
                # filled looked as if it did not fit, and was split again and again (a wide view: 12 tiles became 102).
                return pool.atlas.slots - fd["held"]

            if fits(fd):
                misses = sample(None, fd["asked"])
                return {"tiles": 1, "find": {**total, "resident": pool.info()["resident"]}, "misses": misses, "redone_pixels": self.redone_pixels}
            # Tiles: about as many as the pages wanted need pools, then split again where one does not fit.
            pool.unfreeze()
            if fd.get("gave_up"):
                need = max(1, fd["asked"]) * 1.25  # one round's pages, none loaded: as a find that ran on would count
            else:
                need = max(1, fd["asked"]) * max(1.0, fd["asked"] / max(1, fd["asked"] - fd["missing"])) * (1.0 if fd["settled"] else 1.25)
            k = max(2, math.ceil(math.sqrt(need / (0.7 * pool.atlas.slots))))
            nx = max(1, round(k * math.sqrt(W / H))) if W >= H else k
            ny = max(1, math.ceil(k * k / nx))
            xs = np.linspace(0, W, nx + 1).round().astype(int)
            ys = np.linspace(0, H, ny + 1).round().astype(int)
            todo = [(xs[i], ys[j], xs[i + 1], ys[j + 1]) for j in range(ny) for i in range(nx)]
            result = self.cp.zeros_like(self._accum)
            part["result"], part["aux"] = result, self.cp.zeros_like(self._aux)
            done, misses, per = 0, 0, []
            while todo:
                x0, y0, x1, y1 = todo.pop(0)
                fd = find((x0, y0, x1, y1), f"tile {done + 1} of {done + len(todo) + 1}: ")
                if not fits(fd, tile_room(fd)) and x1 - x0 >= 32 and y1 - y0 >= 32 and done + len(todo) + 4 <= max_tiles:
                    pool.unfreeze()
                    xm, ym = (x0 + x1) // 2, (y0 + y1) // 2
                    todo[:0] = [(x0, y0, xm, ym), (xm, y0, x1, ym), (x0, ym, xm, y1), (xm, ym, x1, y1)]
                    continue
                if todo and PREFETCH_TILES:
                    ahead((x0, y0, x1, y1), todo[0])
                part.update(rect=(x0, y0, x1, y1), tiles=done + len(todo) + 1)
                m = sample((x0, y0, x1, y1), fd["asked"], f"tile {done + 1} of {done + len(todo) + 1}: ", tile_room(fd))
                misses += m
                per.append(((int(x0), int(y0), int(x1), int(y1)), m))
                result[y0:y1, x0:x1] = self._accum[y0:y1, x0:x1]
                part["aux"][y0:y1, x0:x1] = self._aux[y0:y1, x0:x1]
                pool.unfreeze()
                done += 1
                part.update(rect=None, done=done)
            with self.lock, self.device:
                self._accum[...] = result
                self._aux[...] = part["aux"]
                self.samples = n
            return {"tiles": done, "find": {**total, "resident": pool.info()["resident"]}, "misses": misses, "tile_misses": per,
                    "redone_pixels": self.redone_pixels}
        except Exception:
            keep_part()
            raise
        finally:
            self.set_rect(None)
            pool.unfreeze()

    def _pool_room(self) -> int:
        """Free slots in the page pool."""
        info = self.streamed.pool.info()
        return int(info["slots"] - info["resident"])

    def misses(self) -> int:
        """Pages the passes since the last take_requests (or stream_find) wanted that were not on the GPU (they read a
        coarser level)."""
        cp = self.cp
        with self.lock, self.device:
            popc = cp.ElementwiseKernel("uint32 x", "uint64 y", "y = __popc(x)", "ngp_popc")
            return int(popc(self._sg["req"]).sum())

    def check_majorants(self, points: np.ndarray, levels: np.ndarray) -> np.ndarray:
        """For tests: at world points (n, 3), each read at a level (n,), the extinction, the majorant tracking takes for it
        and its coarse brick's: (n, 3)."""
        cp = self.cp
        with self.lock, self.device:
            n = len(points)
            out = cp.zeros(3 * n, cp.float32)
            self._mod().get_function("streamcheck")((-(-n // 128),), (128,), self._args() + (
                cp.asarray(np.ascontiguousarray(points, np.float32)), cp.asarray(np.ascontiguousarray(levels, np.int32)), np.int32(n), out))
            return cp.asnumpy(out).reshape(n, 3)


def pool_bytes(slots: int, page_dims: list[tuple[int, int, int]]) -> int:
    """The GPU memory a page pool takes (shared by every renderer drawing from it): the atlas and its cells' bounds,
    and the page tables (top tables, and sub-tables for some thousands of top cells, which grow when more are used)."""
    from .streaming.pages import Atlas, TOP

    top = sum(math.prod(-(-int(v) // TOP) for v in d) for d in page_dims) * 4
    return Atlas.bytes_for(slots) + top + 4096 * TOP ** 3 * 4


def streamed_renderer_bytes(slots: int, page_dims: list[tuple[int, int, int]], coarse_shape) -> int:
    """The GPU memory one renderer drawing from a pool takes of its own: its cells' majorants and a key a slot, the
    request bits (one a page of every level) and the coarse bricks' raised majorants."""
    pages = sum(math.prod(int(v) for v in d) for d in page_dims)
    return slots * (64 * 4 + 16) + pages // 8 + 4 * bricks(coarse_shape)


def streamed_bytes(slots: int, page_dims: list[tuple[int, int, int]], coarse_shape) -> int:
    """A pool and one renderer drawing from it (pool_bytes + streamed_renderer_bytes)."""
    return pool_bytes(slots, page_dims) + streamed_renderer_bytes(slots, page_dims, coarse_shape)


def slots_for(gpu_bytes: int, page_dims: list[tuple[int, int, int]]) -> int:
    """The most pages a pool within `gpu_bytes` (pool_bytes) holds."""
    from .streaming.pages import Atlas

    lo, hi = 1, max(1, int(gpu_bytes) // (Atlas.bytes_for(1) // 2))
    while lo < hi:  # pool_bytes grows with slots (the atlas in whole rows of bricks): the largest that fits
        mid = (lo + hi + 1) // 2
        if pool_bytes(mid, page_dims) <= gpu_bytes:
            lo = mid
        else:
            hi = mid - 1
    return lo


def _camera_axes(inv: np.ndarray):
    """Right, up and back unit vectors of the camera an inverse view-projection describes (world)."""

    def unproject(x, y, z):
        p = inv @ np.array([x, y, z, 1.0])
        return p[:3] / p[3]

    c0, c1 = unproject(0, 0, -1), unproject(0, 0, 1)
    fwd = c1 - c0
    fwd /= np.linalg.norm(fwd)
    r = unproject(1, 0, -1) - c0
    r -= fwd * (r @ fwd)
    r /= np.linalg.norm(r)
    u = np.cross(r, fwd)
    return r, u, -fwd
