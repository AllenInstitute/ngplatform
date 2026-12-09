"""The denoiser (denoise.py: OIDN with the path tracer's albedo and normal guides) on a scene of its own: a ball
with a texture of stripes and spots in a clear border. Errors are measured against a render of many samples.
Stills and movie frames are not filtered unless asked (denoise_strength), and the live view's filtering fades out by
renderer.DENOISE_UNTIL samples: a denoiser takes away some of a scan's own grain and fine structure with the noise."""

from __future__ import annotations

import numpy as np
import pytest

import helpers  # noqa: F401 - puts the runner on the path

cp = pytest.importorskip("cupy")

from ngplatform_render import denoise, presets, renderer, volumes  # noqa: E402
from ngplatform_render.camera import bounds, framing_radius, orbit  # noqa: E402


@pytest.fixture(scope="module")
def gpu():
    try:
        cp.cuda.runtime.getDeviceCount()
    except Exception:  # noqa: BLE001
        pytest.skip("no GPU")
    yield
    cp.get_default_memory_pool().free_all_blocks()


def scene(n: int = 64) -> np.ndarray:
    z, y, x = np.mgrid[:n, :n, :n] / (n - 1) - 0.5
    d = np.sqrt(x * x + y * y + z * z)
    rng = np.random.default_rng(3)
    v = 150 + 60 * ((np.floor(x * 24) % 2) == 0) + rng.normal(0, 8, d.shape)
    v = np.where(rng.random(d.shape) < 0.002, 250, v)  # bright spots a voxel wide
    return np.clip(np.where(d < 0.38, v, 4), 0, 255).astype(np.uint8)


def render(spp: int, dn: bool, frame: int = 0, background=(0.0, 0.0, 0.0, 1.0), W: int = 128, H: int = 96, strength=1.0):
    """strength: a still's smoothing (no fading first samples); None: the live view's default."""
    data = scene()
    A = np.diag([0.5, 0.5, 0.5, 1.0])
    R = renderer.Renderer(0)
    try:
        R.set_volume(renderer.Volume(data, A, 0.0, 255.0, volumes.tissue_percentiles(data, 0, 255)))
        lo, hi = bounds(A, data.shape)
        cam = orbit((lo + hi) / 2, framing_radius(lo, hi, 30), 30, 20)
        st = renderer.RenderState(np.linalg.inv(cam.view_projection(W, H)), W, H, presets.builtin()["HiP-CT brain"],
                                  background=background, denoise=dn, prefilter=True,
                                  **({} if strength is None else {"denoise_strength": strength, "fade_first": False}))
        R._frame = frame
        R.set_view(st)
        R.step(spp)
        img = R.image().astype(np.float64)
        return img, R.denoised, R._aux.get() / spp
    finally:
        R.close()


def rmse(a, b):
    return float(np.sqrt(((a[..., :3] - b[..., :3]) ** 2).mean()))


@pytest.mark.skipif(not denoise.available(), reason="needs pyoidn")
def test_denoised_samples_are_nearer_a_clean_image(gpu):
    """Denoised, 16 samples are much nearer a render of 1,024 than 16 plain samples are, and about as near as 64 plain
    (this scene's stripes and one-voxel spots are finer than the pixels, the hardest case for a denoiser; on the HiP-CT
    heart, 16 denoised were nearer than 64 plain: docs/plugins/anatomical-rendering.md)."""
    ref, _, _ = render(1024, False, frame=500000, strength=0.0)
    plain64, used, _ = render(64, False, strength=0.0)
    assert not used
    plain16, _, _ = render(16, False, strength=0.0)
    dn16, used, _ = render(16, True)
    assert used
    e64, p16, e16 = rmse(plain64, ref), rmse(plain16, ref), rmse(dn16, ref)
    print("rmse: 64 plain", round(e64, 2), "16 plain", round(p16, 2), "16 denoised", round(e16, 2))
    assert e16 < 0.6 * p16 and e16 < 1.15 * e64


@pytest.mark.skipif(not denoise.available(), reason="needs pyoidn")
def test_the_guides_and_the_alpha(gpu):
    """The guides: an albedo where the ball is and none beside it, a normal on its surface; with a clear background
    the alpha is denoised too, and keeps the ball's outline (covered where the plain render covers)."""
    plain, _, none = render(64, False, background=(0.0, 0.0, 0.0, 0.0), strength=0.0)
    assert not none.any()  # not denoised: the guides are not summed
    dn, used, aux = render(64, True, background=(0.0, 0.0, 0.0, 0.0))
    assert used
    a, clear = plain[..., 3] > 128, plain[..., 3] == 0
    assert aux[a, 0:3].sum(-1).mean() > 0.3 and aux[clear, 0:3].sum(-1).max() == 0
    assert np.linalg.norm(aux[a, 4:7], axis=-1).mean() > 0.2
    agree = ((dn[..., 3] > 128) == a).mean()
    assert agree > 0.99, agree
    assert dn[..., 3].min() >= 0 and dn[..., 3].max() <= 255


def test_unless_asked_the_image_is_the_plain_mean_once_past_the_first_samples(gpu):
    """The live view's default (denoise_strength None): filtered for its first samples only; from DENOISE_UNTIL on the
    image is the plain mean. Strength 0 (stills' and movies' default) is the plain mean at any count."""
    plain, used, _ = render(renderer.DENOISE_UNTIL, False, strength=0.0)
    live, used_live, _ = render(renderer.DENOISE_UNTIL, True, strength=None)
    zero, used_zero, _ = render(4, True, strength=0.0)
    plain4, _, _ = render(4, False, strength=0.0)
    assert not used_live and not used_zero
    assert np.array_equal(live, plain) and np.array_equal(zero, plain4)
    early, used_early, _ = render(2, True, strength=None)
    plain2, _, _ = render(2, False, strength=0.0)
    assert not np.array_equal(early, plain2)  # filtered while it has few samples


def test_a_smoothing_mixes_that_much_of_the_denoised_image_at_any_count(gpu):
    """denoise_strength 0.5: halfway between the plain mean and the fully denoised image before the tone curve, so
    between the two after it (to 8-bit rounding) and nearer each than the other is, past the first samples too."""
    plain, _, _ = render(32, False, strength=0.0)
    full, _, _ = render(32, True, strength=1.0)
    half, used, _ = render(32, True, strength=0.5)
    assert used
    assert np.all(half >= np.minimum(plain, full) - 1) and np.all(half <= np.maximum(plain, full) + 1)
    assert rmse(half, plain) < rmse(full, plain) and rmse(half, full) < rmse(full, plain)
    live_half = render(32, True, strength=None)[0]
    assert np.array_equal(live_half, plain)  # the live view's default: none past its first samples
