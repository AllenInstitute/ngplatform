"""Streamed volumes in the path tracer (renderer.set_streamed): against the box of detail it stands in for, with a pool
too small for the view, and majorants that bound the medium wherever a sample reads. A synthetic two-level image is
written with zarr-python (level 0: 64³ at 0.5 mm; level 1: its 2x means, held whole as the coarse level)."""

from __future__ import annotations

import dataclasses
import numpy as np
import pytest

import helpers  # noqa: F401 - puts the runner on the path

zarr = pytest.importorskip("zarr")
cp = pytest.importorskip("cupy")

from ngplatform_render import presets, renderer, volumes  # noqa: E402
from ngplatform_render.camera import orbit  # noqa: E402
from ngplatform_render.streaming import pages, reader  # noqa: E402

N = 64
VOX = 0.5


@pytest.fixture(scope="module")
def gpu():
    try:
        cp.cuda.runtime.getDeviceCount()
    except Exception:  # noqa: BLE001
        pytest.skip("no GPU")
    yield
    cp.get_default_memory_pool().free_all_blocks()


def affine(k: int) -> np.ndarray:
    """Level k's voxel (x, y, z) -> world (mm): voxel i's centre at (i + 0.5) * size, as OME-Zarr pyramids place them."""
    v = VOX * 2 ** k
    A = np.diag([v, v, v, 1.0])
    A[:3, 3] = v / 2
    return A


@pytest.fixture(scope="module")
def image(tmp_path_factory):
    """Level 0 (x, y, z): a ball with texture finer than level 1 (thin sheets 2 voxels apart, and noise) in an empty
    border; level 1 its 2x means. Both written to a sharded store; returns (store path, level 0, level 1) x, y, z arrays."""
    from zarr.codecs import BloscCodec

    rng = np.random.default_rng(5)
    x, y, z = np.meshgrid(*(np.arange(N, dtype=np.float32),) * 3, indexing="ij")
    r = np.sqrt((x - 31.5) ** 2 + (y - 31.5) ** 2 + (z - 31.5) ** 2)
    v = np.where(r < 22, 30000 + 9000 * ((x.astype(int) // 2) % 2) + rng.normal(0, 1500, r.shape), 0)
    l0 = np.clip(v, 0, 65535).astype(np.uint16)
    l1 = l0.reshape(N // 2, 2, N // 2, 2, N // 2, 2).astype(np.float64).mean(axis=(1, 3, 5))
    l1 = np.rint(l1).astype(np.uint16)
    root = tmp_path_factory.mktemp("streamed")
    st = zarr.storage.LocalStore(str(root))
    for name, a in (("0", l0), ("1", l1)):
        arr = zarr.create_array(store=st, name=name, shape=a.shape, chunks=(32, 32, 32), shards=(64, 64, 64), dtype="uint16", fill_value=0,
                                dimension_names=("x", "y", "z"), compressors=BloscCodec(cname="zstd", clevel=3, shuffle="shuffle"))
        arr[...] = a
    return root, l0, l1


def volume_of(l1: np.ndarray) -> renderer.Volume:
    zyx = np.ascontiguousarray(l1.transpose(2, 1, 0))
    return renderer.Volume(zyx, affine(1), 0.0, 65535.0, volumes.tissue_percentiles(zyx, 0.0, 65535.0))


def state(seed_frames: int = 0, W: int = 96, H: int = 72) -> renderer.RenderState:
    cam = orbit(np.array([16.0, 16.0, 16.0]), 46.0, 30, 20)
    pr = presets.builtin()["HiP-CT brain"].with_overrides(density=8.0)
    return renderer.RenderState(np.linalg.inv(cam.view_projection(W, H)), W, H, pr, denoise=False)


def pool_of(root, slots: int) -> pages.PagePool:
    return pages.PagePool([pages.PageSource(reader.ChunkReader(str(root), "0", workers=4))], slots=slots, batch=64)


ALL = [(0, *p) for p in np.ndindex(N // 16, N // 16, N // 16)]


def render_box(l0, l1, spp: int, frame: int = 0) -> np.ndarray:
    """Today's render: the coarse level whole and the whole of level 0 as the box of detail."""
    R = renderer.Renderer(0)
    try:
        R.set_volume(volume_of(l1))
        R.set_detail(renderer.Detail(np.ascontiguousarray(l0.transpose(2, 1, 0)), affine(0)))
        R._frame = frame
        R.set_view(state())
        R.step(spp)
        return R.image().astype(np.float64)
    finally:
        R.close()


def render_streamed(root, l1, slots: int, spp: int, ratio: float = 0.0, frame: int = 0, load_all: bool = False):
    pool = pool_of(root, slots)
    if load_all:
        pool.request(ALL)
        assert pool.wait(60)
    R = renderer.Renderer(0)
    try:
        R.set_volume(volume_of(l1))
        R._frame = frame
        R.set_streamed(renderer.Streamed(pool, [affine(0)], coarse=1, ratio=ratio))
        R.set_view(state())
        found = R.stream_find(passes=2)
        R.step(spp)
        img = R.image().astype(np.float64)
        return img, found, R.misses(), pool.info()
    finally:
        R.close()
        pool.close()


def mad(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Mean absolute difference per channel (r, g, b, alpha; 0..255)."""
    return np.abs(a - b).reshape(-1, 4).mean(0)


def test_streamed_matches_the_box_of_detail(image, gpu):
    """Every page of level 0 on the GPU and chosen everywhere (ratio 0): the image is today's with level 0 as the box
    of detail, to sampling noise. Noise is measured between two box renders with different seeds; the streamed render
    takes a third seed, so the differences compared are both between independent renders."""
    root, l0, l1 = image
    spp = 384
    ref = render_box(l0, l1, spp)
    ref2 = render_box(l0, l1, spp, frame=100000)
    img, found, missed, info = render_streamed(root, l1, slots=128, spp=spp, frame=200000, load_all=True)
    noise = mad(ref, ref2)
    diff = mad(img, ref)
    assert info["overflow"] == 0 and missed == 0 and found["resident"] > 0
    assert (ref[..., 3] > 128).sum() > 500  # the ball fills much of the view
    assert np.all(diff <= 1.25 * noise + 0.3), (diff, noise)
    # The coarse level alone is further from the box than the noise is (the test can tell the levels apart).
    R = renderer.Renderer(0)
    try:
        R.set_volume(volume_of(l1))
        R.set_view(state())
        R.step(spp)
        coarse = R.image().astype(np.float64)
    finally:
        R.close()
    assert mad(coarse, ref)[:3].mean() > 2 * noise[:3].mean() + 0.3, (mad(coarse, ref), noise)


def test_a_pool_too_small_draws_from_coarser_levels(image, gpu):
    root, l0, l1 = image
    img, found, missed, info = render_streamed(root, l1, slots=8, spp=32)
    assert info["overflow"] > 0 and info["resident"] == 8
    assert missed > 0  # pages wanted and read from the coarse level instead
    ref = render_box(l0, l1, 32)
    covered, ref_covered = (img[..., 3] > 128).sum(), (ref[..., 3] > 128).sum()
    assert abs(covered - ref_covered) < 0.05 * ref_covered
    assert abs(img[..., :3].mean() - ref[..., :3].mean()) < 0.15 * ref[..., :3].mean()


@pytest.mark.parametrize("slots", [128, 8])
def test_majorants_bound_the_medium(image, gpu, slots):
    root, _, l1 = image
    pool = pool_of(root, slots)
    R = renderer.Renderer(0)
    try:
        R.set_volume(volume_of(l1))
        R.set_streamed(renderer.Streamed(pool, [affine(0)], coarse=1, ratio=0.0))
        if slots >= len(ALL):
            pool.request(ALL)
            assert pool.wait(60)
        R.set_view(state())
        R.stream_find(passes=2)
        rng = np.random.default_rng(1)
        pts = rng.uniform(0.0, N * VOX, (200000, 3))
        lev = rng.integers(0, 2, len(pts))  # level 0 (a page, or what it falls back to) or the coarse level
        out = R.check_majorants(pts, lev)
        sigma, m, brick = out[:, 0], out[:, 1], out[:, 2]
        assert (sigma > 0).mean() > 0.1  # the ball is 17 % of the box
        assert np.all(sigma <= m * (1 + 1e-4) + 1e-6), (sigma[sigma > m].max(), m[sigma > m].min())
        assert np.all(m <= brick * (1 + 1e-6) + 1e-6)
        # With room for them all, every page that is not empty is on the GPU, so level 0's cells were checked.
        st = pool.state(ALL)
        assert (st >= 0).sum() == (min(slots, (st != pages.EMPTY).sum()))
    finally:
        R.close()
        pool.close()


# ------------------------------------------------------------------ the level switch
FLOOR = (64, 512, 32)  # x, y, z at level 0 (0.1 mm): a long floor seen at a grazing angle


@pytest.fixture(scope="module")
def floor(tmp_path_factory):
    """Three levels of a slab 8 voxels deep (z < 0.8 mm) whose top is striped along x (2 voxels at 60,000, 2 at 12,000),
    each level the 2x means of the one before: a consistent pyramid, so levels differ only in how much of the stripes
    they keep (level 2: none)."""
    from zarr.codecs import BloscCodec

    root = tmp_path_factory.mktemp("floor")
    st = zarr.storage.LocalStore(str(root))
    a = np.zeros(FLOOR, np.uint16)
    a[:, :, :8] = 12000
    a[0::4, :, :8] = 60000
    a[1::4, :, :8] = 60000
    levels = []
    for k in range(3):
        if k:
            p = levels[-1]
            a = np.rint(p.reshape(p.shape[0] // 2, 2, p.shape[1] // 2, 2, p.shape[2] // 2, 2).astype(np.float64).mean(axis=(1, 3, 5))).astype(np.uint16)
        levels.append(a)
        arr = zarr.create_array(store=st, name=str(k), shape=a.shape, chunks=(32, 32, 32), shards=(64, 64, 64), dtype="uint16", fill_value=0,
                                dimension_names=("x", "y", "z"), compressors=BloscCodec(cname="zstd", clevel=3, shuffle="shuffle"))
        arr[...] = a
    return root, levels


def floor_affine(k: int) -> np.ndarray:
    v = 0.1 * 2 ** k
    A = np.diag([v, v, v, 1.0])
    A[:3, 3] = v / 2
    return A


def floor_profile(root, levels, band: float, spp: int = 256) -> np.ndarray:
    """Mean colour of each pair of image rows across the floor's middle (far rows first): the distance to the floor
    grows up the image, so the level switches cross it as rows."""
    from ngplatform_render.camera import Camera

    W, H = 48, 160
    cam = Camera(np.array([3.2, -6.0, 5.0]), np.array([3.2, 30.0, 0.8]), np.array([0, 0, 1.0]), 30.0)
    st = renderer.RenderState(np.linalg.inv(cam.view_projection(W, H)), W, H, presets.builtin()["General: greyscale"].with_overrides(density=200.0),
                              denoise=False)
    zyx = np.ascontiguousarray(levels[2].transpose(2, 1, 0))
    vol = renderer.Volume(zyx, floor_affine(2), 0.0, 65535.0, volumes.tissue_percentiles(zyx, 0.0, 65535.0), window=(0.0, 65535.0))
    pool = pages.PagePool([pages.PageSource(reader.ChunkReader(str(root), str(k), workers=4)) for k in range(2)], slots=512, batch=64)
    R = renderer.Renderer(0)
    try:
        R.set_volume(vol)
        # ratio 1.4: both switches (level 0 to 1, 1 to 2) fall within the view's distances.
        R.set_streamed(renderer.Streamed(pool, [floor_affine(0), floor_affine(1)], coarse=2, ratio=1.4, band=band))
        R.set_view(st)
        R.stream_find(passes=4)
        R.step(spp)
        img = R.image().astype(np.float64)
    finally:
        R.close()
        pool.close()
    covered = img[..., 3] > 200
    rows = np.flatnonzero(covered.sum(1) >= W // 2)
    mid = img[rows[0]:rows[-1] + 1, W // 2 - 4:W // 2 + 4, :3].mean((1, 2))
    return mid[: len(mid) // 2 * 2].reshape(-1, 2).mean(1)


def test_the_level_switch_is_spread_over_a_band(floor, gpu):
    """With a hard switch (band 1) the floor's brightness steps where a level gives way to the next; with each camera
    path drawing its threshold from 1.4 to 2.8 voxels a footprint (band 2), the change is spread over the distances
    between: no step much above the row-to-row change elsewhere."""
    root, levels = floor
    hard = floor_profile(root, levels, 1.0)
    soft = floor_profile(root, levels, 2.0)
    dh, ds = np.abs(np.diff(hard)), np.abs(np.diff(soft))
    print("hard", hard.round(0), "\nband", soft.round(0))
    assert dh.max() > 3 * np.median(dh) + 4, dh  # the hard switch shows
    assert ds.max() < 0.5 * dh.max(), (ds.max(), dh.max())



def test_an_image_not_shown_asks_for_no_pages(image, gpu):
    """A movie that has faded its image out (density 0) goes on with its objects alone: no ray looks for pages. The bricks
    the coarse level shows as only just empty were looked into all the same, a million pages a frame."""
    root, _, l1 = image
    pool = pool_of(root, 64)
    R = renderer.Renderer(0)
    try:
        R.set_volume(volume_of(l1))
        R.set_streamed(renderer.Streamed(pool, [affine(0)], coarse=1, ratio=0.0))
        st = state()
        for density, some in ((8.0, True), (0.0, False), (8.0, True)):
            R.set_view(dataclasses.replace(st, preset=st.preset.with_overrides(density=density)))
            R.reset()
            R.step(2)
            assert (len(R.take_requests()) > 0) == some, density
    finally:
        R.close()
        pool.close()


# ------------------------------------------------------------------ shadow rays and bounces near surfaces
BALL = 128


@pytest.fixture(scope="module")
def ball(tmp_path_factory):
    """Three levels of a smooth ball (radius 50 voxels at level 0, a 2-voxel edge, a slow ramp along x), each level the
    2x means of the one before; levels 0 and 1 paged, level 2 the coarse level."""
    from zarr.codecs import BloscCodec

    root = tmp_path_factory.mktemp("ball")
    st = zarr.storage.LocalStore(str(root))
    x, y, z = np.meshgrid(*(np.arange(BALL, dtype=np.float32),) * 3, indexing="ij")
    r = np.sqrt((x - 63.5) ** 2 + (y - 63.5) ** 2 + (z - 63.5) ** 2)
    levels = [np.clip((36000 + 120 * x) * 0.5 * (1 - np.tanh((r - 50) / 2.0)), 0, 65535).astype(np.uint16)]
    for _ in (1, 2):
        p = levels[-1]
        n = p.shape[0] // 2
        levels.append(np.rint(p.reshape(n, 2, n, 2, n, 2).astype(np.float64).mean(axis=(1, 3, 5))).astype(np.uint16))
    for k, a in enumerate(levels):
        arr = zarr.create_array(store=st, name=str(k), shape=a.shape, chunks=(32, 32, 32), shards=a.shape if a.shape[0] < 128 else (128,) * 3,
                                dtype="uint16", fill_value=0, dimension_names=("x", "y", "z"),
                                compressors=BloscCodec(cname="zstd", clevel=3, shuffle="shuffle"))
        arr[...] = a
    return root, levels


def ball_render(root, levels, frame: int, streamed: dict | None = None, box: int = 1) -> np.ndarray:
    """'Cinematic: heart' (a surface preset, gradient shading, shadows and bounces) on the ball at 256 x 192, 128 spp:
    level 1 as the box of detail, or (streamed) level 1's pages all on the GPU, the pool frozen, and level 1 asked for
    on the ball's surface (ratio 4 at this size; band 1, so no camera path reads the coarse level there)."""
    W, H = 256, 192
    cam = orbit(np.array([32.0, 32.0, 32.0]), 80.0, 30, 20)
    st = renderer.RenderState(np.linalg.inv(cam.view_projection(W, H)), W, H, presets.builtin()["Cinematic: heart"], denoise=False,
                              background=(0, 0, 0, 1))
    zyx = np.ascontiguousarray(levels[2].transpose(2, 1, 0))
    vol = renderer.Volume(zyx, affine(2), 0.0, 65535.0, volumes.tissue_percentiles(zyx, 0.0, 65535.0), window=(5000.0, 50000.0))
    R = renderer.Renderer(0)
    pool = None
    try:
        R.set_volume(vol)
        R._frame = frame
        if streamed is None:
            R.set_detail(renderer.Detail(np.ascontiguousarray(levels[box].transpose(2, 1, 0)), affine(box)))
        else:
            pool = pages.PagePool([pages.PageSource(reader.ChunkReader(str(root), str(k), workers=4)) for k in (0, 1)], slots=128, batch=64)
            pool.request([(1, *p) for p in np.ndindex(4, 4, 4)])
            assert pool.wait(60)
            pool.freeze()
            R.set_streamed(renderer.Streamed(pool, [affine(0), affine(1)], coarse=2, **{"ratio": 4.0, "band": 1.0, **streamed}))
        R.set_view(st)
        R.step(128)
        if pool is not None:
            assert R.misses() < 0.01 * W * H  # level 1 asked for nearly everywhere (a few level-0 pages nearest the eye: level 1 read)
        return R.image().astype(np.float64)
    finally:
        R.close()
        if pool is not None:
            pool.unfreeze()
            pool.close()


def test_shadow_rays_and_bounces_keep_the_collision_level_near_surfaces(ball, gpu):
    """Camera paths read level 1 on the ball's surface; their shadow rays and scattered paths widen and would read the
    coarse level (4 x the voxel) at once. That level's version of the surface lies a little in front of or behind
    level 1's, by an amount that repeats with its voxels, so paths that switched at once shadowed themselves in
    stripes (the regular grid seen over the heart's surface). They now read the collision's level until they are
    STREAM_HOLD (2) voxels of the coarser level from their start: the image is level 1's box of detail to noise.
    Without the hold (hold 0) the stripes are back, far above the noise."""
    root, levels = ball
    ref, ref2 = ball_render(root, levels, 0), ball_render(root, levels, 100000)
    noise = mad(ref, ref2)
    img = ball_render(root, levels, 200000, {})
    bad = ball_render(root, levels, 300000, {"hold": 0.0})
    assert (ref[..., 3] > 128).sum() > 3000  # the ball fills much of the view
    assert np.all(mad(img, ref)[:3] <= 1.25 * noise[:3] + 0.5), (mad(img, ref), noise)
    assert mad(bad, ref)[:3].mean() > 4 * noise[:3].mean() + 2, (mad(bad, ref), noise)


def test_a_surface_has_the_same_colour_at_every_level(ball, gpu):
    """The surface colour is read P_INSET voxels of the coarse level beneath the surface, whichever level the sample
    reads: level 0 and level 1 as the box of detail, and the streamed levels with the band (paths reading either),
    give the ball the same mean colour. With the inset in the read level's own voxels, level 1 read twice as deep
    as level 0 and came out whiter (mean absolute difference 38 in green against noise of 3)."""
    root, levels = ball
    l0, l1 = ball_render(root, levels, 0, box=0), ball_render(root, levels, 100000, box=1)
    mixed = ball_render(root, levels, 200000, {"ratio": 3.0, "band": 2.0})
    cov = (l0[..., 3] > 200) & (l1[..., 3] > 200) & (mixed[..., 3] > 200)
    m0, m1, mm = (im[cov][:, :3].mean(0) for im in (l0, l1, mixed))
    print("mean colour: level 0", m0.round(1), "level 1", m1.round(1), "streamed", mm.round(1))
    assert np.all(np.abs(m1 - m0) < 0.015 * m0), (m0, m1)
    assert np.all(np.abs(mm - m0) < 0.03 * m0), (m0, mm)  # shadows and bounces read coarser levels past their hold


# ------------------------------------------------------------------ tiles past the pool
def tiled_still(root, l1, slots: int, n: int = 32):
    pool = pool_of(root, slots)
    R = renderer.Renderer(0)
    try:
        R.set_volume(volume_of(l1))
        R.set_streamed(renderer.Streamed(pool, [affine(0)], coarse=1, ratio=0.0))
        R.set_view(state())
        out = R.still(n, frame=1000)
        return R._accum.get(), out
    finally:
        R.close()
        pool.close()


def test_a_view_past_the_pool_is_drawn_in_tiles_that_match_one_pass(image, gpu):
    """The ball needs about 50 pages of level 0. With 128 slots the still is one pass; with 32 it is drawn in tiles,
    each found, frozen and sampled in turn, and every pixel of a tile whose samples missed no page is what the single
    pass gave, to the shadows' estimates (the same random numbers whatever tile it is in). (In this cloud a tile's scattered paths reach most of
    the ball, so a tile may still miss a page or two that did not fit with its own.)"""
    root, _, l1 = image
    one, o1 = tiled_still(root, l1, 128)
    tiled, ot = tiled_still(root, l1, 32)
    print(o1, ot)
    assert o1["tiles"] == 1 and o1["misses"] == 0
    assert ot["tiles"] > 1
    clean = [r for r, m in ot["tile_misses"] if m == 0]
    assert len(clean) >= ot["tiles"] / 2, ot["tile_misses"]
    for x0, y0, x1, y1 in clean:
        a, b = one[y0:y1, x0:x1], tiled[y0:y1, x0:x1]
        same = np.all(a == b, axis=-1).mean()
        print("tile", (x0, y0), "pixels identical", round(same, 4), "largest difference", np.abs(a - b).max())
        # Identical but where a shadow ray crossed a page that was on the GPU in one render and not the other: ratio
        # tracking then uses that page's cell majorant or a coarser one, the same transmittance in expectation but a
        # slightly different estimate (sums of 32 samples, 0..32 a channel). Mostly by under 0.05; where the estimate
        # fell below ratio tracking's roulette threshold (0.05: kept doubled or ended, at random) it can differ by up to
        # one sample's light: a rare pixel (the whole frame given up on at its first round, 4 tiles instead of 9, one
        # pixel of 1,728 in its first tile by 0.18).
        d = np.abs(a - b).max(axis=-1)
        assert same > 0.9 and (d < 0.05).mean() > 0.995 and d.max() < 0.5, (same, (d >= 0.05).sum(), d.max())


def test_a_still_stopped_in_its_second_tile_keeps_its_first_tile_and_the_samples_it_has(image, gpu):
    """Cancelled 8 samples into its second tile, a tiled still keeps the image it has: the first tile as the whole
    still draws it, the second from its 8 samples (scaled to the still's count), the tiles not reached empty; and
    `partial` says so."""
    root, _, l1 = image
    whole, ot = tiled_still(root, l1, 32)
    assert ot["tiles"] > 2
    pool = pool_of(root, 32)
    R = renderer.Renderer(0)
    seen = {"second": False}

    def said(msg):
        if msg.startswith("tile 2 of") and msg.endswith(" samples"):
            seen["second"] = True

    try:
        R.set_volume(volume_of(l1))
        R.set_streamed(renderer.Streamed(pool, [affine(0)], coarse=1, ratio=0.0))
        R.set_view(state())
        with pytest.raises(RuntimeError, match="cancelled"):
            R.still(32, frame=1000, cancelled=lambda: seen["second"], progress=said)
        assert R.partial == {"tiles": ot["tiles"], "tiles_done": 1, "samples": 8}, R.partial
        part = R._accum.get()
    finally:
        R.close()
        pool.close()
    (x0, y0, x1, y1), m = ot["tile_misses"][0]
    assert np.abs(part[y0:y1, x0:x1] - whole[y0:y1, x0:x1]).max() < 0.05
    (a0, b0, a1, b1), _ = ot["tile_misses"][1]
    assert part[b0:b1, a0:a1].sum() > 0
    rest = np.ones(part.shape[:2], bool)
    rest[y0:y1, x0:x1] = rest[b0:b1, a0:a1] = False
    assert not part[rest].any()


def _unsettled(R):
    """R's whole-frame finds made to report that they ended their rounds still finding pages."""
    find = R.stream_find

    def unsettled(**kw):
        out = find(**kw)
        if R._rect is None:
            out["settled"] = False
        return out

    R.stream_find = unsettled


def test_a_find_that_runs_out_of_rounds_with_the_pool_full_draws_the_view_in_tiles(image, gpu):
    """A whole-frame find that ends its rounds still asking for new pages (the rare paths' pages) while the pool has
    no room for them is treated as not fitting, and the still is drawn in tiles, though every page it asked for is on
    the GPU. Here the find is made to report that it did not settle and the pool that it has no free slot."""
    root, _, l1 = image
    pool = pool_of(root, 128)
    R = renderer.Renderer(0)
    try:
        R.set_volume(volume_of(l1))
        R.set_streamed(renderer.Streamed(pool, [affine(0)], coarse=1, ratio=0.0))
        R.set_view(state())
        _unsettled(R)
        R._pool_room = lambda: 0
        out = R.still(8, frame=1000)
        assert out["tiles"] > 1 and out["find"]["missing"] == 0, out
    finally:
        R.close()
        pool.close()


def test_frames_in_a_row_whose_pages_fit_are_drawn_in_one_pass_though_their_finds_do_not_settle(image, gpu):
    """A movie's frames, one after another on a pool that keeps its pages: a frame asks only for the pages not on the
    GPU yet (few, so its find may use all its rounds still finding some), and while the pool has room for them every
    frame is drawn in one pass, whatever earlier frames left in the pool."""
    root, _, l1 = image
    pool = pool_of(root, 80)  # the ball takes about 50 pages
    R = renderer.Renderer(0)
    try:
        R.set_volume(volume_of(l1))
        R.set_streamed(renderer.Streamed(pool, [affine(0)], coarse=1, ratio=0.0))
        _unsettled(R)
        tiles = []
        for az in range(30, 90, 6):
            cam = orbit(np.array([16.0, 16.0, 16.0]), 46.0, az, 20)
            st = state()
            R.set_view(renderer.RenderState(np.linalg.inv(cam.view_projection(st.width, st.height)), st.width, st.height, st.preset, denoise=False))
            tiles.append(R.still(4, frame=1000)["tiles"])
            assert not pool.info()["frozen"] and not pool._kept  # each frame lets go of its pages' hold
        assert tiles == [1] * len(tiles), tiles
    finally:
        R.close()
        pool.close()


def test_the_finds_early_rounds_over_a_quarter_of_the_pixels_find_the_same_pages(image, gpu):
    """Large views find their pages first over every other pixel along x and y (a different quarter each round, each
    pixel with its own footprint), then over every pixel: the same pages as rounds over every pixel throughout."""
    root, _, l1 = image
    found = {}
    for name, sub in (("every pixel", 10**9), ("quarters first", 1)):
        pool = pool_of(root, 128)
        R = renderer.Renderer(0)
        try:
            R.set_volume(volume_of(l1))
            R.set_streamed(renderer.Streamed(pool, [affine(0)], coarse=1, ratio=0.0))
            R.set_view(state())
            out = R.stream_find(subsample_from=sub)
            keys = [(0, *p) for p in np.ndindex(4, 4, 4)]
            found[name] = (out, {k for k, e in zip(keys, pool.state(keys)) if e >= 0})
        finally:
            R.close()
            pool.close()
    (a, pa), (b, pb) = found["every pixel"], found["quarters first"]
    print(a, b)
    assert a["subsampled_rounds"] == 0 and b["subsampled_rounds"] >= 1
    assert pa == pb and b["missing"] == 0


def test_pixels_whose_samples_missed_pages_are_done_again_and_no_others(image, gpu):
    """A still whose find stops after one round of one pass (pages its samples then read are not on the GPU: they read
    the coarse level there) has only the pixels whose samples missed a page taken again, once the pages are there:
    every other pixel keeps the samples it had, and the pixels taken again are what a still with a complete find gives
    (to the shadows' estimates, as in the tiles' test: the same random numbers, majorants from other pages)."""
    root, _, l1 = image
    whole, ow = tiled_still(root, l1, 128)
    assert ow["misses"] == 0
    pool = pool_of(root, 128)
    R = renderer.Renderer(0)
    seen = {}
    try:
        R.set_volume(volume_of(l1))
        R.set_streamed(renderer.Streamed(pool, [affine(0)], coarse=1, ratio=0.0))
        R.set_view(state())
        find, take = R.stream_find, R.take_requests
        R.stream_find = lambda **kw: find(**{**kw, "rounds": 1, "passes": 1})

        def taken():  # the still's samples and which pixels missed pages, before any are taken again (the find's own call first)
            seen["calls"] = seen.get("calls", 0) + 1
            if seen["calls"] == 2:
                seen["before"], seen["missed"] = R._accum.get(), (R._sg["miss"].get() & 1).reshape(R._accum.shape[:2]).astype(bool)
            return take()

        R.take_requests = taken
        out = R.still(32, frame=1000)
        after = R._accum.get()
    finally:
        R.close()
        pool.close()
    missed = seen["missed"]
    print(out, missed.sum(), missed.size)
    assert 0 < out["redone_pixels"] == missed.sum() < 0.5 * missed.size
    assert np.array_equal(after[~missed], seen["before"][~missed])
    assert not np.array_equal(after[missed], seen["before"][missed])
    same = np.all(after[missed] == whole[missed], axis=-1).mean()
    print("taken again: identical to the complete still", round(same, 4), "largest difference", np.abs(after[missed] - whole[missed]).max())
    assert same > 0.9 and np.abs(after[missed] - whole[missed]).max() < 0.05


def test_a_thread_the_coarse_level_averages_away_is_drawn(gpu, tmp_path, monkeypatch):
    """A thread one voxel thick, in fluid the preset hides, beside a ball: at the coarse level it is just under what the
    preset shows, so its bricks look empty there. It is drawn as with level 0 whole, whether or not the pool holds the
    ball too; without looking into such bricks (SEEK_MARGIN) it is not."""
    from zarr.codecs import BloscCodec

    x, y, z = np.meshgrid(*(np.arange(N),) * 3, indexing="ij")
    l0 = np.full((N, N, N), 25500, np.uint16)
    l0[(x - 14) ** 2 + (y - 32) ** 2 + (z - 32) ** 2 < 100] = 40000
    l0[50, 32, 6:58] = 27800
    l1 = np.rint(l0.reshape(N // 2, 2, N // 2, 2, N // 2, 2).astype(np.float64).mean(axis=(1, 3, 5))).astype(np.uint16)
    st = zarr.storage.LocalStore(str(tmp_path))
    arr = zarr.create_array(store=st, name="0", shape=l0.shape, chunks=(32, 32, 32), shards=(64, 64, 64), dtype="uint16", fill_value=0,
                            dimension_names=("x", "y", "z"), compressors=BloscCodec(cname="zstd", clevel=3, shuffle="shuffle"))
    arr[...] = l0
    grey = (0.8, 0.8, 0.8)
    shown = presets.Preset("thread", domain="data", density=40.0, stops=[presets.Stop(65535.0 * v, grey, o) for v, o in ((0.0, 0.0), (0.4, 0.0), (0.41, 1.0), (1.0, 1.0))])
    # From the side: the ball on the left, the thread on the right.
    cam = orbit(np.array([16.0, 16.0, 16.0]), 46.0, 0, 0, front=(0, 1, 0))
    view = renderer.RenderState(np.linalg.inv(cam.view_projection(96, 72)), 96, 72, shown, denoise=False)
    assert l1[25, 16, 10] < 0.4 * 65535 < l0[50, 32, 20]

    def drawn(slots: int | None) -> np.ndarray:
        """How much of each pixel is covered; `slots`: the pool's, None for level 0 whole."""
        R, pool = renderer.Renderer(0), None if slots is None else pool_of(tmp_path, slots)
        try:
            R.set_volume(volume_of(l1))
            if pool is None:
                R.set_detail(renderer.Detail(np.ascontiguousarray(l0.transpose(2, 1, 0)), affine(0)))
            else:
                R.set_streamed(renderer.Streamed(pool, [affine(0)], coarse=1, ratio=0.0))
            R.set_view(view)
            R.step(64) if pool is None else R.still(64)
            return R.image()[..., 3].astype(np.float64)
        finally:
            R.close()
            if pool is not None:
                pool.close()

    whole = drawn(None)
    columns = whole.sum(0) > 0
    gap = np.flatnonzero(columns)[np.argmax(np.diff(np.flatnonzero(columns)))]  # the ball ends; the thread is past it
    part = np.s_[:, gap + 1:] if whole[:, :gap + 1].sum() > whole[:, gap + 1:].sum() else np.s_[:, :gap + 1]
    thread = whole[part].sum()
    assert thread > 1000
    for slots in (128, 12):
        assert drawn(slots)[part].sum() == pytest.approx(thread, rel=0.1)
    monkeypatch.setattr(renderer, "SEEK_MARGIN", 0.0)
    assert drawn(128)[part].sum() < 0.1 * thread
