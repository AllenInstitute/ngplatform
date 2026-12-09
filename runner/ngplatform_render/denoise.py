"""The image denoiser: Intel Open Image Denoise (OIDN, the `pyoidn` package) on the renderer's GPU.

It filters the mean of the samples so far, guided by two more images the path tracer sums with its samples
(kernels ADD_AUX): the colour where each pixel's ray first scatters (albedo) and the surface's normal there (zero
in the medium, shorter where the collision is less of a surface). With them it keeps edges and texture the
colour alone would not tell from noise, at any number of samples: an image of 16 samples a pixel denoised reads as
one of many more (tests/test_denoise.py measures by how much on a scene of its own).

Without `pyoidn` (or a CUDA device it can use), `get(device)` is None and the renderer keeps its own filter (the
a-trous filter, only below renderer.DENOISE_UNTIL samples).

The guides can be prefiltered (each denoised on its own first, as OIDN advises for noisy guides): sharper where
there are few samples, at three times the cost. Stills and movie frames prefilter; the interactive view does not.
"""

from __future__ import annotations

import threading
from typing import Any

#: The most GPU memory (MB) OIDN may use for its own scratch: larger frames are filtered in tiles (by OIDN).
MAX_MEMORY_MB = 768
#: GPU memory a denoiser takes per pixel of its frame: colour, alpha, the two guides and the output (float3 each),
#: and the prefiltered guides.
BYTES_PER_PIXEL = 8 * 12

_lock = threading.Lock()
_devices: dict[int, Any] = {}
_failed: set[int] = set()


def available() -> bool:
    try:
        import pyoidn  # noqa: F401
    except Exception:
        return False
    return True


def _device(device_id: int):
    """One OIDN device per CUDA device, on its default stream (the one cupy queues the renderer's kernels on), so
    the filter runs after the passes and before the tone map without waiting on the host."""
    import pyoidn
    from pyoidn.capi import oidn_Capi, oidn_ffi

    ids = oidn_ffi.new("int[]", [int(device_id)])
    streams = oidn_ffi.new("cudaStream_t[]", [oidn_ffi.cast("cudaStream_t", 0)])
    d = pyoidn.Device.__new__(pyoidn.Device)
    d._device = oidn_Capi.oidnNewCUDADevice(ids, streams, 1)
    d.commit()
    err = d.get_error()
    if err:
        raise RuntimeError(f"OIDN: {err}")
    return d


class Denoiser:
    """The filters for one frame size on one GPU, and their buffers (cupy arrays OIDN reads and writes in place)."""

    def __init__(self, cp, device_id: int, width: int, height: int):
        import pyoidn

        self.cp, self.W, self.H = cp, int(width), int(height)
        with _lock:
            if device_id not in _devices:
                _devices[device_id] = _device(device_id)
            self.dev = _devices[device_id]
        H, W = self.H, self.W
        f3 = lambda: cp.zeros((H, W, 3), cp.float32)  # noqa: E731
        self.color, self.alpha, self.albedo, self.normal = f3(), f3(), f3(), f3()
        self.out, self.out_alpha, self.albedo_f, self.normal_f = f3(), f3(), f3(), f3()
        self._bufs: list[Any] = []

        def buf(a):
            b = pyoidn.Buffer.shared(self.dev, a.data.ptr, a.nbytes)
            self._bufs.append(b)
            return b

        F3 = pyoidn.OIDN_FORMAT_FLOAT3

        def make(color, out, hdr: bool, albedo=None, normal=None, clean: bool = False):
            f = pyoidn.Filter(self.dev, "RT")
            f.set_image("color", buf(color), F3, W, H)
            if albedo is not None:
                f.set_image("albedo", buf(albedo), F3, W, H)
            if normal is not None:
                f.set_image("normal", buf(normal), F3, W, H)
            f.set_image("output", buf(out), F3, W, H)
            f.set_bool("hdr", hdr)
            f.set_bool("cleanAux", clean)
            f.set_quality(pyoidn.OIDN_QUALITY_HIGH)
            f.set_int("maxMemoryMB", MAX_MEMORY_MB)
            f.commit()
            return f

        # The guides as they are (noisy), and prefiltered: the albedo alone, the normal with the albedo (OIDN's way).
        self.rgb = make(self.color, self.out, True, self.albedo, self.normal)
        self.a = make(self.alpha, self.out_alpha, False, self.albedo, self.normal)
        self.pre_albedo = make(self.albedo, self.albedo_f, False)
        self.pre_normal = make(self.normal, self.normal_f, False)
        self.rgb_clean = make(self.color, self.out, True, self.albedo_f, self.normal_f, clean=True)
        self.a_clean = make(self.alpha, self.out_alpha, False, self.albedo_f, self.normal_f, clean=True)
        err = self.dev.get_error()
        if err:
            raise RuntimeError(f"OIDN: {err}")

    def __call__(self, accum, aux, n: int, alpha: bool, prefilter: bool):
        """The mean of `n` samples summed in `accum` (H, W, 4: colour premultiplied, alpha), denoised: (H, W, 4)
        float32. `aux` (H, W, 8): the guides' sums. With `alpha` (a background not opaque) the alpha is denoised
        too (else it is the mean, which an opaque background makes 1 everywhere)."""
        cp = self.cp
        inv = 1.0 / max(int(n), 1)
        self.color[...] = accum[..., :3] * inv
        self.albedo[...] = cp.clip(aux[..., 0:3] * inv, 0.0, 1.0)
        self.normal[...] = cp.clip(aux[..., 4:7] * inv, -1.0, 1.0)
        if prefilter:
            self.pre_albedo.execute()
            self.pre_normal.execute()
            rgb, a = self.rgb_clean, self.a_clean
        else:
            rgb, a = self.rgb, self.a
        rgb.execute()
        out = cp.empty((self.H, self.W, 4), cp.float32)
        out[..., :3] = self.out
        if alpha:
            self.alpha[...] = (accum[..., 3] * inv)[..., None]
            a.execute()
            out[..., 3] = cp.clip(self.out_alpha[..., 0], 0.0, 1.0)
        else:
            out[..., 3] = accum[..., 3] * inv
        err = self.dev.get_error()
        if err:
            raise RuntimeError(f"OIDN: {err}")
        return out

    def close(self) -> None:
        for f in (self.rgb, self.a, self.pre_albedo, self.pre_normal, self.rgb_clean, self.a_clean):
            f.release()
        for b in self._bufs:
            b.release()
        self._bufs = []


def get(cp, device_id: int, width: int, height: int, current: Denoiser | None) -> Denoiser | None:
    """A denoiser for frames of `width` x `height` on `device_id` (`current` when it is one), or None when OIDN cannot
    run there (not installed, no CUDA device for it: once failed, not tried again on that device)."""
    if current is not None and (current.W, current.H) == (int(width), int(height)):
        return current
    if current is not None:
        current.close()
    if device_id in _failed or not available():
        return None
    try:
        return Denoiser(cp, device_id, width, height)
    except Exception:
        _failed.add(device_id)
        return None
