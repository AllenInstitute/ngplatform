"""The render service's package: OME-Zarr levels (made ones included), presets, the CUDA path tracer, the HTTP service.

Tests that render need CuPy and a CUDA GPU, and are skipped without them.
"""

from __future__ import annotations

import json
import math
import threading
import time
import urllib.request
import zlib
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

zarr = pytest.importorskip("zarr")

from ngplatform_render import kernels, movie, presets, volumes  # noqa: E402
from ngplatform_render.camera import bounds, framing_radius, orbit  # noqa: E402


def _gpu() -> bool:
    try:
        import cupy

        return cupy.cuda.runtime.getDeviceCount() > 0
    except Exception:  # noqa: BLE001
        return False


needs_gpu = pytest.mark.skipif(not _gpu(), reason="needs CuPy and a CUDA GPU")


def write_store(path: Path, data: np.ndarray, voxel_um: float = 500.0, levels: int = 1, version: str = "0.5", labels: bool = False) -> str:
    """An OME-Zarr (zarr v3) of `data` (z, y, x) with `levels` levels made by 2x means (or striding for labels)."""
    g = zarr.open_group(str(path), mode="w", zarr_format=3)
    datasets = []
    a = data
    for i in range(levels):
        g.create_array(str(i), data=a, chunks=tuple(min(32, s) for s in a.shape))
        s = voxel_um * 2**i
        datasets.append({"path": str(i), "coordinateTransformations": [{"type": "scale", "scale": [s, s, s]}, {"type": "translation", "translation": [(2**i - 1) * voxel_um / 2] * 3}]})
        a = a[::2, ::2, ::2] if labels else np.rint(volumes._reduce2(a, False)).astype(a.dtype)
    ms = {"axes": [{"name": n, "type": "space", "unit": "micrometer"} for n in "zyx"], "datasets": datasets, "name": path.name}
    g.attrs["ome"] = {"version": version, "multiscales": [ms], **({"image-label": {}} if labels else {})}
    return str(path)


def ball(n: int = 48, r: float = 0.35) -> np.ndarray:
    z, y, x = np.mgrid[:n, :n, :n] / (n - 1) - 0.5
    d = np.sqrt(x * x + y * y + z * z)
    return np.where(d < r, 180 + 40 * (d < r * 0.5), 5).astype(np.uint8)


def test_levels_and_affine(tmp_path):
    url = write_store(tmp_path / "a.ome.zarr", ball(), levels=3)
    ms = volumes.open_multiscale(url)
    assert [lv.path for lv in ms.levels] == ["0", "1", "2"]
    assert ms.levels[0].voxel_mm == pytest.approx((0.5, 0.5, 0.5))
    L = volumes.load(url, budget=48**3)
    assert L.level == "0" and L.data.shape == (48, 48, 48) and not L.made
    # Voxel (x, y, z) = (1, 2, 3) is at physical mm (0.5, 1.0, 1.5).
    assert L.affine @ [1, 2, 3, 1] == pytest.approx([0.5, 1.0, 1.5, 1])


def test_made_levels_from_one_level(tmp_path, monkeypatch):
    monkeypatch.setenv("NGP_RENDER_CACHE", str(tmp_path / "cache"))
    data = ball(64)
    url = write_store(tmp_path / "one.ome.zarr", data, levels=1)
    L = volumes.load(url, budget=20_000)  # 64^3 > budget: made 4x (16^3 = 4096)
    assert L.made and not L.from_cache and L.level == "0/4x" and L.data.shape == (16, 16, 16)
    want = data.reshape(16, 4, 16, 4, 16, 4).astype(np.float64).mean(axis=(1, 3, 5))
    assert np.abs(L.data.astype(np.float64) - np.rint(want)).max() <= 1
    # A coarse voxel's centre is the mean of the fine ones it covers.
    assert L.affine @ [0, 0, 0, 1] == pytest.approx([0.75, 0.75, 0.75, 1])
    again = volumes.load(url, budget=20_000)
    assert again.from_cache and np.array_equal(again.data, L.data)


def test_made_level_matches_a_stored_one(tmp_path, monkeypatch):
    monkeypatch.setenv("NGP_RENDER_CACHE", str(tmp_path / "cache"))
    url = write_store(tmp_path / "b.ome.zarr", ball(64), levels=2)
    made = volumes.load(url, make_from="0", factor=2)
    stored = volumes.load(url, level="1")
    assert np.array_equal(made.data, stored.data)
    assert np.allclose(made.affine, stored.affine)


def test_label_majority():
    a = np.zeros((2, 2, 2), np.uint16)
    a[0, 0, 0] = 7
    a[1, 1, 1] = 7
    a[0, 1, 0] = 7
    assert volumes._reduce2(a, True)[0, 0, 0] == 0
    a[1, 0, 0] = 7
    a[0, 0, 1] = 7
    assert volumes._reduce2(a, True)[0, 0, 0] == 7


def test_presets_and_transfer_table():
    ps = presets.builtin()
    assert "HiP-CT brain" in ps and "Regions (labels)" in ps
    vol = volumes.Loaded(np.zeros((1, 1, 1), np.uint8), np.eye(4), 0.0, 255.0, {0.0: 10.0, 50.0: 100.0, 99.9: 200.0}, "0", (1, 1, 1), (1, 1, 1))
    p = presets.Preset.from_dict({"name": "t", "domain": "percentile", "stops": [{"value": 0, "color": [0, 0, 0], "opacity": 0}, {"value": 99.9, "color": [1, 1, 1], "opacity": 1}]})
    tab = presets.transfer_table(p, vol).reshape(-1, 4)
    # Opacity 0 below the background (10/255), 1 at 200/255.
    t = np.linspace(0, 1, len(tab))
    assert tab[t < 10 / 255, 3].max() == 0
    assert tab[t > 200 / 255, 3].min() == pytest.approx(1)
    with pytest.raises(ValueError):
        presets.Preset.from_dict({"name": "x", "domain": "hounsfield"})


def test_keyframes_interpolate_orbit():
    c = orbit((0, 0, 0), 100, 0, 0)
    d = orbit((0, 0, 0), 100, 90, 0)

    def view(cam):
        vp = cam.view_projection(400, 300)
        return {"inv_view_projection": np.linalg.inv(vp).T.ravel().tolist(), "width": 400, "height": 300, "overrides": {"exposure": 1.0}, "orbit_center": [0, 0, 0]}

    frames = movie.frames_for([{"time": 0, "view": view(c)}, {"time": 1, "view": {**view(d), "overrides": {"exposure": 2.0}}}], fps=4)
    assert len(frames) == 5
    eyes = [movie.camera_from_inverse(f["inv_view_projection"])[0].eye for f in frames]
    # The eye stays on the orbit (distance 100) and moves from azimuth 0 to 90.
    assert [np.linalg.norm(e) for e in eyes] == pytest.approx([100] * 5, rel=1e-3)
    assert eyes[0] == pytest.approx(c.eye, abs=1e-2) and eyes[-1] == pytest.approx(d.eye, abs=1e-2)
    assert frames[2]["overrides"]["exposure"] == pytest.approx(1.5)


@needs_gpu
def test_render_ball(tmp_path):
    from ngplatform_render import renderer

    data = ball(48)
    L = volumes.Loaded(data, np.diag([0.5, 0.5, 0.5, 1.0]), 0.0, 255.0, volumes.tissue_percentiles(data, 0, 255), "0", (0.5,) * 3, data.shape)
    R = renderer.Renderer(0)
    R.set_volume(renderer.Volume(L.data, L.affine, L.lo, L.hi, L.percentiles))
    lo, hi = bounds(L.affine, data.shape)
    cam = orbit((lo + hi) / 2, framing_radius(lo, hi, 30), 30, 20)
    st = renderer.RenderState(np.linalg.inv(cam.view_projection(96, 72)), 96, 72, presets.builtin()["HiP-CT brain"])
    R.set_view(st)
    R.step(32)
    img = R.image()
    d = R.depth()
    assert img.shape == (72, 96, 4)
    covered = img[..., 3] > 128
    # The ball fills the middle of the view and nothing at the corners; it is lit (not black) where it is.
    assert covered[36, 48] and not covered[0, 0]
    assert img[covered, :3].mean() > 60
    assert (d[..., 0] < 1)[36, 48] and d[0, 0, 0] == 1
    # A cut through the middle that keeps x < centre leaves only part of the ball.
    centre = (lo + hi) / 2
    st2 = renderer.RenderState(st.inv_view_projection, 96, 72, st.preset, clips=[(-1.0, 0.0, 0.0, float(centre[0]))])
    R.set_view(st2)
    R.step(8)
    assert 0 < (R.image()[..., 3] > 128).sum() < covered.sum()
    # A clip box of the volume's lower half in x (voxel coordinates) leaves part of it too.
    st3 = renderer.RenderState(st.inv_view_projection, 96, 72, st.preset, crop=((-0.5, -0.5, -0.5), (23.5, 47.5, 47.5)))
    R.set_view(st3)
    R.step(8)
    assert 0 < (R.image()[..., 3] > 128).sum() < covered.sum()


@needs_gpu
def test_service_session(tmp_path, monkeypatch):
    from ngplatform_render import server

    monkeypatch.setenv("NGP_RENDER_CACHE", str(tmp_path / "cache"))
    url = write_store(tmp_path / "s.ome.zarr", ball(48), levels=2)
    srv = server.RenderServer(0, "tok", [tmp_path], 0, tmp_path / "renders")
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_port}"

    def call(method, path, body=None, raw=False, token="tok"):
        r = urllib.request.Request(base + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                   headers={"X-NGP-Service-Token": token, "Content-Type": "application/json"})
        with urllib.request.urlopen(r, timeout=60) as f:
            data = f.read()
            return (f.status, f.headers, data) if raw else json.loads(data or b"null")

    with pytest.raises(urllib.error.HTTPError):
        call("GET", "/info", token="wrong")
    s = call("POST", "/sessions", {"volume": {"url": url}})
    for _ in range(200):
        info = call("GET", f"/sessions/{s['id']}")
        if info["status"] != "loading":
            break
        time.sleep(0.05)
    assert info["status"] == "ready", info
    A = np.asarray(info["volume"]["affine"]).reshape(4, 4).T
    lo, hi = bounds(A, info["volume"]["shape"])
    cam = orbit((lo + hi) / 2, framing_radius(lo, hi, 30), 0, 0)
    call("PUT", f"/sessions/{s['id']}/view", {"inv_view_projection": np.linalg.inv(cam.view_projection(64, 48)).T.ravel().tolist(), "width": 64, "height": 48, "max_samples": 8})
    st, h, data = call("GET", f"/sessions/{s['id']}/frame?after=0&timeout=20", raw=True)
    assert st == 200 and h["Content-Type"] == "image/webp" and int(h["X-Samples"]) >= 1
    st, h, dz = call("GET", f"/sessions/{s['id']}/depth", raw=True)
    depth = np.frombuffer(zlib.decompress(dz), np.float16).reshape(int(h["X-Height"]), int(h["X-Width"]))
    assert depth.shape == (48, 64) and depth.min() < 1
    with pytest.raises(urllib.error.HTTPError):
        call("POST", f"/sessions/{s['id']}/movies", {"keyframes": [{"time": 0, "view": {}}], "output": "/etc"})
    # Frames as a JPEG and its alpha plane, for a view that asks; while moving (half size), fast tracking.
    from PIL import Image
    import io as _io

    v = call("PUT", f"/sessions/{s['id']}/view", {"inv_view_projection": np.linalg.inv(cam.view_projection(64, 48)).T.ravel().tolist(), "width": 64, "height": 48,
                                                "scale": 0.5, "max_samples": 4, "frame_format": "jpeg"})["version"]
    after = 0
    for _ in range(50):
        st, h, data = call("GET", f"/sessions/{s['id']}/frame?after={after}&timeout=20", raw=True)
        after = int(h["X-Frame"])
        if int(h["X-Version"]) == v:
            break
    off = int(h["X-Alpha-Offset"])
    assert h["Content-Type"] == "image/jpeg" and Image.open(_io.BytesIO(data[:off])).size == (32, 24)
    alpha = np.frombuffer(zlib.decompress(data[off:]), np.uint8).reshape(24, 32)
    assert alpha[12, 16] > 128 and alpha[0, 0] == 0
    # A page that lacks this view's points gets them in the same answer: every second pixel's distance,
    # as float16 over a scale; one that has them does not.
    st, h, data = call("GET", f"/sessions/{s['id']}/frame?after=0&timeout=20&have=-1", raw=True)
    doff = int(h["X-Distance-Offset"])
    w, hh, scale = int(h["X-Distance-Width"]), int(h["X-Distance-Height"]), float(h["X-Distance-Scale"])
    dist = np.frombuffer(zlib.decompress(data[doff:]), np.float16).astype(np.float32).reshape(hh, w)
    assert (w, hh) == (16, 12) and dist[6, 8] > 0 and dist[0, 0] < 0
    near = framing_radius(lo, hi, 30) - 0.35 * 48 * 0.5  # the camera to the ball's surface (mm), roughly
    assert abs(dist[6, 8] * scale - near) < 0.25 * near, (dist[6, 8] * scale, near)
    st, h, data = call("GET", f"/sessions/{s['id']}/frame?after=0&timeout=20&have={h['X-Version']}", raw=True)
    assert "X-Distance-Offset" not in h
    # The camera stops (the same camera, full size): no noisy first frames; the first one published has
    # the samples a still view is held for.
    v = call("PUT", f"/sessions/{s['id']}/view", {"inv_view_projection": np.linalg.inv(cam.view_projection(64, 48)).T.ravel().tolist(), "width": 64, "height": 48,
                                                "max_samples": 64, "frame_format": "jpeg"})["version"]
    for _ in range(50):
        st, h, data = call("GET", f"/sessions/{s['id']}/frame?after={after}&timeout=20", raw=True)
        after = int(h["X-Frame"])
        if int(h["X-Version"]) == v:
            break
    assert int(h["X-Samples"]) >= server.HOLD_STILL[0], h["X-Samples"]
    srv.shutdown()


@needs_gpu
def test_a_session_no_page_watches_stops_rendering(tmp_path, monkeypatch):
    from ngplatform_render import server

    monkeypatch.setenv("NGP_RENDER_CACHE", str(tmp_path / "cache"))
    monkeypatch.setattr(server, "UNWATCHED_SECONDS", 0.3)
    url = write_store(tmp_path / "s.ome.zarr", ball(48), levels=1)
    sess = server.Session("s", {"volume": {"url": url}}, 0)
    for _ in range(200):
        if sess.status != "loading":
            break
        time.sleep(0.05)
    lo, hi = bounds(sess.loaded.affine, sess.loaded.data.shape)
    cam = orbit((lo + hi) / 2, framing_radius(lo, hi, 30), 0, 0)
    sess.set_view({"inv_view_projection": np.linalg.inv(cam.view_projection(64, 48)).T.ravel().tolist(), "width": 64, "height": 48, "max_samples": 10**6})
    time.sleep(1.0)
    a = sess.frame_number
    time.sleep(0.5)
    assert sess.frame_number == a  # no page asked for 0.3 s: it waits
    assert sess.wait_frame(a, 5.0) is not None  # a page asks: it goes on
    sess.close()


@needs_gpu
def test_fast_tracking_is_close_and_passes_stop_for_a_new_view():
    from ngplatform_render import renderer

    data = ball(48)
    R = renderer.Renderer(0)
    R.set_volume(renderer.Volume(data, np.diag([0.5, 0.5, 0.5, 1.0]), 0.0, 255.0, volumes.tissue_percentiles(data, 0, 255)))
    lo, hi = bounds(np.diag([0.5, 0.5, 0.5, 1.0]), data.shape)
    cam = orbit((lo + hi) / 2, framing_radius(lo, hi, 30), 30, 20)
    # A gentle colour ramp (the HiP-CT brain preset's before its contrast was raised): what is measured is the
    # tracking, and a steeper ramp turns the collision's small shift in depth into a larger shift in colour.
    gentle = [{"value": 0, "color": [0.75, 0.70, 0.62], "opacity": 0.0}, {"value": 10, "color": [0.80, 0.74, 0.66], "opacity": 0.0},
              {"value": 30, "color": [0.88, 0.80, 0.70], "opacity": 0.4}, {"value": 70, "color": [0.95, 0.88, 0.78], "opacity": 0.8},
              {"value": 99.9, "color": [1.0, 0.97, 0.92], "opacity": 1.0}]
    p = presets.builtin()["HiP-CT brain"].with_overrides(density=40.0, stops=gentle)
    means = []
    for fast in (0.0, 1.0):
        R.set_view(renderer.RenderState(np.linalg.inv(cam.view_projection(96, 72)), 96, 72, p, fast=fast, denoise=False))
        R.step(64)
        img = R.image()
        means.append(img[img[..., 3] > 128, :3].astype(float).mean())
    # Steps a voxel long, the collision found by bisection: within a few per cent of exact tracking
    # (measured: -0.3% at 20 per mm, -3% at 40, -7% at 80 on this ball of 0.5 mm voxels).
    assert abs(means[1] - means[0]) < 0.05 * means[0], means
    # A pass stops when asked, and does not count as a sample; the next one runs whole.
    R.set_view(renderer.RenderState(np.linalg.inv(cam.view_projection(96, 72)), 96, 72, p))
    assert R.step(1, stop=lambda: True) == 0
    assert R.step(1, stop=lambda: False) == 1
    # Cut short while it runs: the blocks not yet started add nothing (a large frame, cut at once).
    R.set_view(renderer.RenderState(np.linalg.inv(cam.view_projection(1600, 1200)), 1600, 1200, p, denoise=False))
    R.step(1, stop=lambda: True)
    R.synchronize()
    cut = int((R._accum[..., 3] > 0).sum())
    R.step(1)
    R.synchronize()
    assert cut < int((R._accum[..., 3] > 0).sum()), cut


def test_movie_names_stay_in_their_folder():
    from ngplatform_render.server import safe_name

    assert safe_name("/tmp/x") == "tmp_x"
    assert safe_name("../../../.config/x") == "config_x"
    assert safe_name('a"b\r\nc') == "a_b_c"
    assert safe_name("") == "movie"


def test_labels_above_65535_keep_their_identity():
    from ngplatform_render.renderer import label_index

    data = np.array([[[0, 484682470, 65537], [1, 65537, 0]]], np.uint32)
    ids, index = label_index(data)
    assert list(ids) == [0, 1, 65537, 484682470]
    assert index.dtype == np.uint16 and ids[index].tolist() == data.tolist()
    small = np.array([[[0, 3, 7]]], np.uint16)
    ids, index = label_index(small)
    assert len(ids) == 8 and np.array_equal(index, small)


def test_movie_frames_take_the_movie_shape():
    c = orbit((0, 0, 0), 100, 0, 0)

    def view(cam, w, h):
        return {"inv_view_projection": np.linalg.inv(cam.view_projection(w, h)).T.ravel().tolist(), "width": w, "height": h, "orbit_center": [0, 0, 0]}

    # Keyframes from a square panel, a 16:9 movie: the frames' projection is 16:9.
    frames = movie.frames_for([{"time": 0, "view": view(c, 500, 500)}, {"time": 1, "view": view(orbit((0, 0, 0), 100, 30, 0), 500, 500)}], 2, aspect=16 / 9)
    _, aspect, _, _ = movie.camera_from_inverse(frames[1]["inv_view_projection"])
    assert aspect == pytest.approx(16 / 9, rel=1e-3)


def test_orthographic_keyframes_are_refused():
    ortho = np.eye(4)
    ortho[2, 2] = -0.01
    with pytest.raises(ValueError, match="perspective"):
        movie.camera_from_inverse(np.linalg.inv(ortho).T.ravel().tolist())


def test_local_stores_only_under_the_roots(tmp_path):
    from ngplatform_render.server import BadRequest, RenderServer

    srv = RenderServer(0, "tok", [tmp_path], 0, tmp_path / "renders")
    try:
        srv.check_source(str(tmp_path / "a.ome.zarr"))
        srv.check_source("gs://bucket/a.ome.zarr")
        srv.check_source("https://host/a.ome.zarr")
        with pytest.raises(BadRequest):
            srv.check_source("/etc/passwd")
        with pytest.raises(BadRequest):
            srv.check_source(str(tmp_path / ".." / "elsewhere.zarr"))
    finally:
        srv.server_close()


def test_rotation_ranges_and_reshaped_stills():
    c = orbit((0, 0, 0), 100, 0, 0)
    v = {"inv_view_projection": np.linalg.inv(c.view_projection(400, 300)).T.ravel().tolist(), "width": 400, "height": 300, "orbit_center": [0, 0, 0]}
    full = movie.rotation_frames(v, "vertical", 360, 90)
    assert len(full) == 4  # 0, 90, 180, 270: the last frame is not the first again
    half = movie.rotation_frames(v, "horizontal", 180, 45)
    assert len(half) == 5
    eyes = [movie.camera_from_inverse(f["inv_view_projection"], [0, 0, 0])[0].eye for f in full]
    assert [np.linalg.norm(e) for e in eyes] == pytest.approx([100] * 4, rel=1e-3)
    assert eyes[2] == pytest.approx(-eyes[0], abs=1e-2)
    wide = movie.reshaped(v["inv_view_projection"], 2.0, [0, 0, 0])
    cam, aspect, _, _ = movie.camera_from_inverse(wide, [0, 0, 0])
    assert aspect == pytest.approx(2.0) and cam.eye == pytest.approx(c.eye, abs=1e-3)


def test_light_maps(tmp_path):
    from ngplatform_render import lightmaps

    assert {"studio", "photo-studio", "sky"} <= set(lightmaps.names())
    m = lightmaps.load("sky")
    assert m.shape == (128, 256, 3) and np.isfinite(m).all() and m.max() > 1
    # A flat (not run-length encoded) RGBE file: 1.0 is mantissa 128 at exponent 129.
    hdr = tmp_path / "t.hdr"
    hdr.write_bytes(b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 2\n" + bytes([128, 64, 0, 129, 128, 128, 128, 130]))
    assert lightmaps.read_rgbe(hdr).tolist() == [[[1.0, 0.5, 0.0], [2.0, 2.0, 2.0]]]


def test_tissue_box():
    q = np.zeros((40, 40, 40), np.uint8)
    q[8:20, 4:36, 12:16] = 200  # z, y, x
    lo, hi = volumes.tissue_box(q, np.diag([0.5, 0.5, 0.5, 1.0]), 10.0, 0.0, 255.0)
    # Sampled every 4th voxel, so the box is within 4 voxels (2 mm) of the tissue.
    assert lo == pytest.approx([6.0, 2.0, 4.0], abs=2.0) and hi == pytest.approx([8.0, 18.0, 10.0], abs=2.0)
    assert volumes.tissue_box(np.zeros((8, 8, 8), np.uint8), np.eye(4), 10.0, 0.0, 255.0) is None


def _specimen(tissue: float, medium: float, dtype=np.uint16, calcium: float | None = None, seed: int = 0) -> np.ndarray:
    """A HiP-CT-like scan: a round jar (outside it 0) of medium, a ball of tissue, maybe a fleck of calcium."""
    rng = np.random.default_rng(seed)
    n = 64
    z, y, x = np.mgrid[:n, :n, :n].astype(np.float32)
    r_axis = np.hypot(y - (n - 1) / 2, x - (n - 1) / 2) / (n / 2)
    a = np.where(r_axis < 0.97, medium, 0.0) + rng.normal(0, abs(tissue - medium) * 0.04, (n, n, n)) * (r_axis < 0.97)
    ball = np.hypot(np.hypot(z - 32, y - 32), x - 30) < 18
    a[ball] = tissue + rng.normal(0, abs(tissue - medium) * 0.1, ball.sum())
    if calcium is not None:
        a[30:34, 30:34, 28:32] = calcium
    top = np.iinfo(dtype).max
    return np.clip(a, 0, top).astype(dtype)


@pytest.mark.parametrize("tissue,medium,calcium", [(30000, 20000, 65000), (8000, 20000, None), (180, 90, 255)])
def test_window_guess_puts_the_tissue_in_the_middle(tissue, medium, calcium):
    dtype = np.uint8 if tissue < 256 else np.uint16
    q = _specimen(tissue, medium, dtype, calcium)
    top = float(np.iinfo(dtype).max)
    lo, hi = volumes.guess_window(q, 0.0, top)
    # The medium is outside the window, and the tissue near its middle, whatever the calcium.
    assert not (lo <= medium <= hi)
    assert (lo + hi) / 2 == pytest.approx(tissue, rel=0.05)


def test_narrow_uint16_scans_are_spread_so_the_transfer_table_resolves_their_window():
    # LADAF-2021-17's brain: medium and tissue a few tens of values apart about 14 000, the jar padded with 0.
    raw = _specimen(14410, 14380)
    q, lo, hi = volumes.spread_uint16(raw)
    k = round(65535 / (hi - lo))
    assert k == volumes.SPREAD_MAX and q.dtype == np.uint16
    # Every value of the scan exact (the padding the lowest), and a finer level's values onto the same scale.
    assert np.array_equal(q[raw > 0].astype(np.int64), (raw[raw > 0].astype(np.int64) - int(lo)) * k)
    assert q[raw == 0].max() == 0 and q.max() < 65535
    assert np.array_equal(volumes.onto_scale(raw, lo, hi, np.uint16), q)
    assert volumes.onto_scale(np.array([0, 65535], np.uint16), lo, hi, np.uint16).tolist() == [0, 65535]
    # The window (data units) spans many entries of the table, not part of one.
    w0, w1 = volumes.guess_window(q, lo, hi)
    assert w0 > 14380 and w1 - w0 < 200
    assert (w1 - w0) / (hi - lo) * kernels.TF_SIZE > 8
    # A scan over much of the range, and the given array itself only when asked.
    wide = np.array([[[0, 1000, 60000]]], np.uint16)
    assert volumes.spread_uint16(wide)[1:] == (0.0, 65535.0)
    copy = raw.copy()
    volumes.spread_uint16(copy)
    assert np.array_equal(copy, raw)
    volumes.spread_uint16(copy, inplace=True)
    assert np.array_equal(copy, q)


def test_window_presets_take_the_window():
    vol = volumes.Loaded(np.zeros((1, 1, 1), np.uint16), np.eye(4), 0.0, 1000.0, {}, "0", (1, 1, 1), (1, 1, 1), window=(100.0, 300.0))
    p = presets.Preset.from_dict({"name": "w", "domain": "window", "stops": [{"value": 0, "color": [0, 0, 0], "opacity": 0}, {"value": 1, "color": [1, 1, 1], "opacity": 1}]})
    tab = presets.transfer_table(p, vol).reshape(-1, 4)
    t = np.linspace(0, 1, len(tab))
    assert tab[t < 0.1, 3].max() == 0 and tab[t > 0.3, 3].min() == pytest.approx(1)
    # The page's window wins over the guess.
    tab = presets.transfer_table(p.with_overrides(window=[500, 900]), vol).reshape(-1, 4)
    assert tab[t < 0.5, 3].max() == 0 and tab[t > 0.9, 3].min() == pytest.approx(1)
    with pytest.raises(ValueError):
        p.with_overrides(window=[5, 5])
    # The photographed organ presets; the cinematic ones are chosen for the look (no reference), tested in test_cinematic.
    organs = [q for q in presets.builtin().values() if q.modality == "HiP-CT" and q.organ and not q.name.startswith("Cinematic:")]
    assert len(organs) >= 10 and all(q.domain == "window" and q.reference for q in organs)


def test_two_classes_are_matched_each_to_its_own():
    """Grey and white matter: each class's percentiles to its own on another scan, the step between them at each
    scan's split. The vector is shared with the browser's test (presets.test.ts), which must give the same values."""
    v = json.loads((Path(__file__).parent / "class_matching.json").read_text())
    pct = {float(k): x for k, x in v["pct"].items()}
    vol = SimpleNamespace(lo=v["range"][0], hi=v["range"][1], percentiles=pct, window=tuple(v["window"]), quantiles=v["quantiles"])
    w = v["window_preset"]
    assert presets.class_splits(w["histogram"]) == [v["design_split"]] and presets.class_splits(v["quantiles"]) == [v["scan_split"]]

    def resolved(domain, stops, classes=2, **kw):
        p = presets.Preset.from_dict({"name": "t", "domain": domain, "classes": classes, "stops": [{"value": x, "color": [1, 1, 1], "opacity": 1} for x in stops], **kw})
        return [s.value for s in presets.resolved(p, vol).stops]

    assert resolved("window", w["stops"], histogram=w["histogram"]) == pytest.approx(w["expected"], abs=1e-9)
    pp, p3 = v["percentile_preset"], v["three_classes"]
    assert resolved("percentile", pp["stops"], split=pp["split"]) == pytest.approx(pp["expected"], abs=1e-9)
    # Three classes (CSF, grey and white matter): two splits each way.
    ks = sorted(pct)
    assert presets.class_splits(np.interp(np.arange(1, 100), ks, [pct[k] for k in ks]), 3) == p3["scan_splits"]
    assert resolved("percentile", p3["stops"], classes=3, split=p3["split"]) == pytest.approx(p3["expected"], abs=1e-9)
    # The design scan's split lands on this scan's: matched whole, it would land where this scan's p62 is.
    ranks = np.arange(1, 100)
    at_split = float(np.interp(v["design_split"], ranks, w["histogram"]))
    assert resolved("window", [at_split], histogram=w["histogram"])[0] == pytest.approx(np.interp(v["scan_split"], ranks, v["quantiles"]))
    with pytest.raises(ValueError):
        presets.Preset.from_dict({"name": "x", "classes": 4})
    with pytest.raises(ValueError):
        presets.Preset.from_dict({"name": "x", "classes": 3, "split": [60, 20]})
    # A specimen in a mounting medium: the tissue's percentiles alone (its quantiles), a three-class preset's
    # lowest two classes as one, clear outside the tissue.
    m = v["medium"]
    mvol = SimpleNamespace(**vars(vol), medium=m["medium"])
    for classes, split, case in ((3, m["three_classes"]["split"], m["three_classes"]), (1, None, m["one_class"])):
        p = presets.Preset.from_dict({"name": "t", "domain": "percentile", "classes": classes, "stops": m["stops"], **({"split": split} if split else {})})
        got = presets.resolved(p, mvol).stops
        assert len(got) == len(case["expected"])
        for s, e in zip(got, case["expected"]):
            assert s.value == pytest.approx(e["value"], abs=1e-9) and s.opacity == pytest.approx(e["opacity"], abs=1e-9)
            assert list(s.color) == pytest.approx(e["color"], abs=1e-9)


def _medium_phantom(kind: str) -> np.ndarray:
    """A 40^3 scan (8-bit, z y x) of a ball of tissue (about 150): in a jar of medium (about 60, 0 outside the
    jar); in 0 (masked); or in air (an MR head's: 0 to 9, noise as wide as its value). The browser's test
    (presets.test.ts) makes the same."""
    n = 40
    z, y, x = np.mgrid[:n, :n, :n]
    r = np.hypot(x - n / 2, y - n / 2) / (n / 2)
    ball = np.hypot(r * (n / 2), z - n / 2) < 12
    tissue = 140 + (x * 7 + y * 3 + z * 5) % 21
    around = {"jar": np.where(r < 0.95, 58 + (x + 2 * y + 3 * z) % 5, 0), "masked": np.zeros_like(x), "air": (x * 3 + y * 5 + z * 7) % 10}[kind]
    return np.where(ball, tissue, around).astype(np.uint8)


def test_a_mounting_medium_is_told_from_a_background():
    """volumes.medium_side: the medium fills the scan's sides and lies well above its 0; a masked scan's sides are
    0, an MR head's are air at 0. On real scans (8-bit copies, runner/tests/data): LADAF-2021-64's brain in its
    jar, and none for MNI ICBM152 T1, S-21-46 masked and BigBrain (its background 0), whose percentile presets
    are placed as before."""
    import gzip

    for kind, side in (("jar", "above"), ("masked", ""), ("air", "")):
        q = _medium_phantom(kind)
        assert volumes.medium_side(q, 0.0, 255.0, volumes.guess_window(q, 0.0, 255.0)) == side, kind
    data = Path(__file__).parent / "data"
    index = json.loads((data / "medium_scans.json").read_text())["scans"]
    brain = [p for p in presets.builtin().values() if p.domain == "percentile" and p.modality != "labels"]
    for name, info in index.items():
        nx, ny, nz = info["size"]
        q = np.frombuffer(gzip.decompress((data / f"{name}.u8.gz").read_bytes()), np.uint8).reshape(nz, ny, nx)
        w = volumes.guess_window(q, 0.0, 255.0)
        side = volumes.medium_side(q, 0.0, 255.0, w)
        assert side == info["medium"] == ("above" if name == "ladaf_brain" else ""), name
        qs = volumes.tissue_quantiles(q, 0.0, 255.0, w) if w else None
        vol = SimpleNamespace(lo=0.0, hi=255.0, percentiles=volumes.tissue_percentiles(q, 0.0, 255.0), window=w, quantiles=qs, medium=side)
        for p in brain:
            placed = [s.value for s in presets.resolved(p, vol).stops]
            if side:
                # The jar: nothing past 2.5 windows from the medium, and the tissue only above it.
                assert min(placed) >= w[0] - 1e-9 and max(placed) <= w[0] + 2.5 * (w[1] - w[0]) + 1e-9
            else:
                # No medium: as the percentiles of everything above the background place them (as before).
                assert placed == [s.value for s in presets.resolved(p, SimpleNamespace(**{**vars(vol), "medium": ""})).stops]


def _lightness(rgb) -> float:
    lin = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in rgb]
    y = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
    return 116 * y ** (1 / 3) - 16 if y > 0.008856 else 903.3 * y


def test_general_presets_suit_any_scan():
    ps = presets.builtin()
    general = [q for q in ps.values() if q.name.startswith("General: ")]
    assert {"General: greyscale", "General: greyscale, inverted"} <= {q.name for q in general} and len(general) >= 5
    # Through the window guessed from the scan: no reference histogram to match.
    assert all(q.domain == "window" and q.histogram is None for q in general)
    # Greyscale: black to white as the values rise; inverted, white to black.
    grey = [_lightness(s.color) for s in ps["General: greyscale"].stops if s.opacity > 0]
    inverted = [_lightness(s.color) for s in ps["General: greyscale, inverted"].stops if s.opacity > 0]
    assert grey[-1] - grey[0] > 60 and all(b >= a - 1e-6 for a, b in zip(grey, grey[1:]))
    assert inverted[0] - inverted[-1] > 60


def _lightness_spread(p, lo, hi):
    """The preset's stops' values and lightness between lo and hi (its tissue's core), in order of value."""
    core = sorted((s for s in p.stops if lo <= s.value <= hi), key=lambda s: s.value)
    return [s.value for s in core], [_lightness(s.color) for s in core]


def test_presets_spread_lightness_over_the_tissue():
    """The brain and HiP-CT organ presets' lightness follows the tissue's own spread (equalised): over the tissue's
    core (its 1st to 99th percentile on the scan each preset was made on) it rises with density, smoothly (no steps:
    at most 4 L* over any hundredth of the core's values, or between stops closer than that) and widely (40 L* or
    more). Shaded inside a cut as the calibration's uniform slab is (little surface
    shading from the data's gradient), so a cut keeps the map's contrast; an inset, where there is one, takes the
    colour beneath only in a surface's partial volume (kernels: the collision under 0.3 of the opacity beneath)."""
    ps = presets.builtin()
    # Not the cinematic presets: half of each tissue's lightness is its own, so it may step down between tissues
    # (test_cinematic checks it rises within each).
    names = ["HiP-CT brain", "MR T1 brain", "Histology (BigBrain)"] + [n for n, q in ps.items() if q.organ and q.histogram and not n.startswith("Cinematic:")]
    assert len(names) >= 16
    for name in names:
        p = ps[name]
        lo, hi = (p.histogram[0], p.histogram[-1]) if p.histogram else (1.0, 99.0)
        v, L = _lightness_spread(p, lo, hi)
        assert all(b >= a - 0.5 for a, b in zip(L, L[1:])), name
        assert max((L[i + 1] - L[i]) / max((v[i + 1] - v[i]) / (hi - lo) * 100, 1.0) for i in range(len(L) - 1)) < 4, name
        assert L[-1] - L[0] > 40, name
        assert p.shade_mix <= 0.3 and p.gradient_scale <= 5, name


def test_hide_the_jar():
    q = _specimen(30000, 20000)
    volumes.hide_outside_cylinder(q, 0.9)
    assert q[:, 0, 0].max() == 0 and q[:, 32, 2].max() == 0  # a corner, and the jar's side
    assert q[32, 32, 30] > 25000  # the tissue stays
    # The same cylinder given by its centre and radii (fractions of the extent) clears the same voxels.
    a, b = _specimen(30000, 20000), _specimen(30000, 20000)
    volumes.hide_outside_cylinder(a, 0.9)
    volumes.hide_outside_cylinder(b, (0.5, 0.5, 0.45, 0.45))
    assert np.array_equal(a, b)
    # Off the middle (a volume cropped from its scan): the side away from the centre is cleared, the side by it kept.
    c = _specimen(30000, 20000)
    volumes.hide_outside_cylinder(c, (0.25, 0.5, 0.3, 0.3))
    assert c[32, 32, 60].max() == 0 and c[32, 32, 16] > 0
    # A region of a level is cleared as the same part of the whole level.
    d = _specimen(30000, 20000)
    part = d[:, :, 32:].copy()
    volumes.hide_outside_cylinder(d, (0.25, 0.5, 0.3, 0.3))
    volumes.hide_outside_cylinder(part, (0.25, 0.5, 0.3, 0.3), (32, 0, 0), d.shape[::-1])
    assert np.array_equal(part, d[:, :, 32:])


def test_the_jar_cylinder_as_asked_for():
    from ngplatform_render import server

    assert server.cylinder_of(0.95) == 0.95 and server.cylinder_of(None) is None
    assert server.cylinder_of({"centre": [0.4, 0.6], "radius": [0.3, 0.35]}) == (0.4, 0.6, 0.3, 0.35)
    assert server.cylinder_of({"radius": 0.45}) == (0.5, 0.5, 0.45, 0.45)
    assert server.cylinder_of([0.4, 0.6, 0.3, 0.35]) == (0.4, 0.6, 0.3, 0.35)  # as kept, saved as JSON and read back
    spec = server.session_spec({"volume": {"url": "/x", "cylinder": {"centre": [0.4, 0.6], "radius": 0.3}}})
    assert spec["volume"]["cylinder"] == (0.4, 0.6, 0.3, 0.3)
    hash(server.spec_key(spec["volume"]))  # volumes asked for alike are shared by this key
    for bad in (0, 3, True, "0.9", {"centre": [0.5, 0.5]}, {"radius": 0}, {"radius": [0.3]}, {"centre": [5, 0], "radius": 0.3}):
        with pytest.raises(server.BadRequest, match="cylinder"):
            server.cylinder_of(bad)


def test_detail_plan_picks_the_level_the_view_needs():
    from ngplatform_render import detail

    # Levels of a 64 mm cube: 0.25, 0.5 mm (finer than the coarse 1 mm one), finest first.
    def level(vox):
        A = np.diag([vox, vox, vox, 1.0])
        A[:3, 3] = vox / 2
        return (int(64 / vox),) * 3, A

    levels = [level(0.25), level(0.5)]
    centre = np.array([32.0, 32.0, 32.0])

    def view(radius, W=200, H=150):
        cam = orbit(centre, radius, 30, 20)
        inv = np.linalg.inv(cam.view_projection(W, H))
        ys, xs = np.mgrid[:H, :W]
        o, d = detail.pixel_rays(inv, W, H, xs.ravel().astype(float), ys.ravel().astype(float))
        # The view meets a ball of radius 20 mm about the centre.
        oc = o - centre
        b = (oc * d).sum(1)
        disc = b * b - ((oc * oc).sum(1) - 400)
        t = -b - np.sqrt(np.maximum(disc, 0))
        dist = np.where(disc > 0, t, -1.0).reshape(H, W)
        return inv, W, H, dist

    # The whole ball in view: a pixel is wider than the coarse voxel, so no finer detail.
    assert detail.plan(*view(400.0), levels, 1.0, 1e9) is None
    # Close: the finest level, around where the view meets the ball, within the level.
    inv, W, H, dist = view(30.0)
    i, lo, hi, nlo, nhi = detail.plan(inv, W, H, dist, levels, 1.0, 1e9)
    assert i == 0 and all(0 <= a < b <= 256 for a, b in zip(lo, hi)) and detail.contains((lo, hi), (nlo, nhi))
    assert math.prod(np.subtract(hi, lo).tolist()) < 256**3
    # A small budget: the coarser of the finer levels.
    i2, lo2, hi2, _, _ = detail.plan(inv, W, H, dist, levels, 1.0, math.prod(np.subtract(hi, lo).tolist()) // 4)
    assert i2 == 1
    # Nothing in view: nothing to read.
    assert detail.plan(inv, W, H, np.full_like(dist, -1.0), levels, 1.0, 1e9) is None


@needs_gpu
def test_brick_bounds_reach_one_voxel_past_a_brick():
    from ngplatform_render import renderer
    import cupy as cp

    data = np.zeros((16, 16, 16), np.uint16)
    data[6, 6, 6] = 65535  # inside brick (1, 1, 1), two voxels from brick 2
    _, mx, _ = renderer.brick_bounds(cp, data, brick=4)
    mx = cp.asnumpy(mx)
    assert mx[1, 1, 1] == 1.0 and (mx > 0).sum() == 1
    data[6, 6, 6] = 0
    data[7, 7, 7] = 65535  # on brick 2's border along each axis: bricks 1 and 2 (8 of them), no others
    _, mx, _ = renderer.brick_bounds(cp, data, brick=4)
    mx = cp.asnumpy(mx)
    assert (mx > 0).sum() == 8 and mx[1:3, 1:3, 1:3].min() == 1.0
    # Across the slabs the bounds are made in.
    data[7, 7, 7] = 0
    data[4, 9, 9] = 30000
    mn, mx, _ = renderer.brick_bounds(cp, data, brick=2, slab_bricks=2)
    mx = cp.asnumpy(mx)
    assert mx[1, 4, 4] > 0 and mx[2, 4, 4] > 0 and mx[3, 4, 4] == 0


def test_detail_loader_hands_over_a_coarser_region_first(tmp_path):
    from ngplatform_render import detail

    data = (np.arange(32 * 32 * 32) % 251).astype(np.uint8).reshape(32, 32, 32)
    url = write_store(tmp_path / "r.ome.zarr", data, levels=2)
    ms = volumes.open_multiscale(url)
    got: list[tuple[int, tuple]] = []
    done = threading.Event()

    def ready(req, a):
        got.append((req["level"], a.shape))
        if req["level"] == 0:
            done.set()

    ld = detail.DetailLoader(url, ms, ready, lambda a: a)
    ld.request([{"level": 1, "lo": (0, 0, 0), "hi": (8, 8, 8)}, {"level": 0, "lo": (0, 0, 0), "hi": (16, 16, 16)}])
    assert done.wait(20)
    assert got == [(1, (8, 8, 8)), (0, (16, 16, 16))]
    ld.close()


def test_detail_regions_read_through_the_chunk_cache(tmp_path):
    from ngplatform_render import detail

    data = (np.arange(40 * 50 * 60) % 251).astype(np.uint8).reshape(40, 50, 60)
    url = write_store(tmp_path / "r.ome.zarr", data, levels=1)
    ms = volumes.open_multiscale(url)
    cache = detail.ChunkCache(max_bytes=1 << 30)
    lo, hi = (5, 7, 3), (45, 33, 38)  # x, y, z
    a = detail.read_region(url, ms, ms.levels[0], lo, hi, cache=cache)
    assert np.array_equal(a, data[3:38, 7:33, 5:45])
    held = cache.bytes
    b = detail.read_region(url, ms, ms.levels[0], lo, hi, cache=cache)
    assert np.array_equal(a, b) and cache.bytes == held  # every chunk from the cache
    assert detail.read_region(url, ms, ms.levels[0], lo, hi, cache=cache, cancelled=lambda: True) is None


@needs_gpu
def test_a_session_reads_finer_detail_where_the_view_is_close(tmp_path, monkeypatch):
    from ngplatform_render import server

    monkeypatch.setenv("NGP_RENDER_CACHE", str(tmp_path / "cache"))
    url = write_store(tmp_path / "s.ome.zarr", ball(128), voxel_um=250.0, levels=3)
    srv = server.RenderServer(0, "tok", [tmp_path], 0, tmp_path / "renders")
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_port}"

    def call(method, path, body=None, raw=False):
        r = urllib.request.Request(base + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                   headers={"X-NGP-Service-Token": "tok", "Content-Type": "application/json"})
        with urllib.request.urlopen(r, timeout=60) as f:
            data = f.read()
            return (f.status, f.headers, data) if raw else json.loads(data or b"null")

    # The whole volume at the coarsest level (32^3); detail from the 128^3 and 64^3 ones.
    s = call("POST", "/sessions", {"volume": {"url": url, "budget": 40000, "detail_budget": 4e6}})
    for _ in range(200):
        info = call("GET", f"/sessions/{s['id']}")
        if info["status"] != "loading":
            break
        time.sleep(0.05)
    assert info["status"] == "ready" and info["volume"]["shape"] == [32, 32, 32] and info["detail"]["levels"] == ["0", "1"], info
    A = np.asarray(info["volume"]["affine"]).reshape(4, 4).T
    lo, hi = bounds(A, info["volume"]["shape"])
    cam = orbit((lo + hi) / 2, 9.0, 0, 0)  # close to the ball's surface (radius 11 mm)
    call("PUT", f"/sessions/{s['id']}/view", {"inv_view_projection": np.linalg.inv(cam.view_projection(120, 90)).T.ravel().tolist(),
                                            "width": 120, "height": 90, "max_samples": 16})
    after, det = 0, ""
    for _ in range(100):
        st, h, _ = call("GET", f"/sessions/{s['id']}/frame?after={after}&timeout=5", raw=True)
        if st == 200:
            after = int(h["X-Frame"])
            det = h.get("X-Detail", "")
            if det.startswith("level 0"):
                break
    held = call("GET", f"/sessions/{s['id']}")["detail"]["held"]
    assert det.startswith("level 0") and held["path"] == "0" and held["voxels"] < 128**3, (det, held)
    srv.shutdown()


def _write_n5(path: Path, data: np.ndarray, levels: int = 2, block: int = 16, res_um: float = 500.0):
    """A small N5 multiscale (s0, s1, ...: blosc, big-endian, blocks x, y, z) of `data` (z, y, x)."""
    from numcodecs import Blosc

    codec = Blosc(cname="zstd", clevel=3, shuffle=1)
    path.mkdir()
    (path / "attributes.json").write_text(json.dumps({"axes": ["x", "y", "z"], "resolution": [res_um] * 3, "units": ["um"] * 3,
                                                      "downsamplingFactors": [[2**k] * 3 for k in range(levels)], "multiScale": True}))
    a = data
    for k in range(levels):
        d = path / f"s{k}"
        d.mkdir()
        nz, ny, nx = a.shape
        (d / "attributes.json").write_text(json.dumps({"dimensions": [nx, ny, nz], "blockSize": [block] * 3, "dataType": "uint16",
                                                       "compression": {"type": "blosc", "cname": "zstd", "clevel": 3, "shuffle": 1}}))
        for bz in range(-(-nz // block)):
            for by in range(-(-ny // block)):
                for bx in range(-(-nx // block)):
                    b = a[bz * block:(bz + 1) * block, by * block:(by + 1) * block, bx * block:(bx + 1) * block]
                    head = (0).to_bytes(2, "big") + (3).to_bytes(2, "big") + b"".join(int(x).to_bytes(4, "big") for x in b.shape[::-1])
                    (d / str(bx) / str(by)).mkdir(parents=True, exist_ok=True)
                    (d / str(bx) / str(by) / str(bz)).write_bytes(head + codec.encode(np.ascontiguousarray(b.astype(">u2"))))
        a = a[::2, ::2, ::2]
    return f"n5://{path}"


def test_n5_multiscales_are_read(tmp_path):
    from ngplatform_render import detail

    data = (np.arange(40 * 36 * 50) % 4000).astype(np.uint16).reshape(40, 36, 50)
    url = _write_n5(tmp_path / "x.n5", data)
    ms = volumes.open_multiscale(url)
    assert [lv.path for lv in ms.levels] == ["s0", "s1"] and ms.levels[0].shape == (40, 36, 50)
    assert ms.levels[1].voxel_mm == pytest.approx((1.0, 1.0, 1.0))
    L = volumes.load(url, level="s0")
    assert np.array_equal(L.lo + L.data * ((L.hi - L.lo) / 65535), data)  # in data units: narrow uint16 values are spread
    a = detail.read_region(url, ms, ms.levels[0], (3, 5, 7), (45, 30, 33), cache=detail.ChunkCache(1 << 28))
    assert np.array_equal(a, data[7:33, 5:30, 3:45])


def test_window_presets_follow_each_scans_histogram():
    # One specimen scanned twice: the second's values bent (not just scaled), as two HiP-CT scans' can be.
    base = _specimen(30000, 20000, seed=1)
    bent = base.astype(np.float64)
    tissue = bent > 22000
    bent[tissue] = 22000 + 9000 * ((bent[tissue] - 22000) / 9000) ** 1.8
    bent = bent.astype(np.uint16)
    vols = []
    for q in (base, bent):
        w = volumes.guess_window(q, 0.0, 65535.0)
        vols.append(volumes.Loaded(q, np.eye(4), 0.0, 65535.0, {}, "0", (1, 1, 1), q.shape, window=w, quantiles=volumes.tissue_quantiles(q, 0.0, 65535.0, w)))
    w0 = vols[0].window
    ref = [(x - w0[0]) / (w0[1] - w0[0]) for x in vols[0].quantiles]
    band = {"name": "b", "domain": "window", "histogram": ref,
            "stops": [{"value": 0.0, "color": [1, 1, 1], "opacity": 0.0}, {"value": 0.45, "color": [1, 1, 1], "opacity": 1.0}]}
    matched, window_only = presets.Preset.from_dict(band), presets.Preset.from_dict(dict(band, histogram=None))

    def share(p, v):
        cut = v.lo + presets._to_texture(0.45, p, v) * (v.hi - v.lo)
        t = v.data[(v.data >= v.quantiles[0]) & (v.data <= v.quantiles[-1])]
        return float((t <= cut).mean())

    # Matched, the same share of each scan's tissue falls below the stop; by the window alone, not.
    assert share(matched, vols[1]) == pytest.approx(share(matched, vols[0]), abs=0.03)
    assert abs(share(window_only, vols[1]) - share(window_only, vols[0])) > 0.05


@needs_gpu
def test_crops_keep_their_inside_or_cut_it_out():
    from ngplatform_render import renderer

    data = ball(48)
    A = np.diag([0.5, 0.5, 0.5, 1.0])
    R = renderer.Renderer(0)
    R.set_volume(renderer.Volume(data, A, 0.0, 255.0, volumes.tissue_percentiles(data, 0, 255)))
    lo, hi = bounds(A, data.shape)
    cam = orbit((lo + hi) / 2, framing_radius(lo, hi, 30), 30, 20)

    def covered(boxes):
        R.set_view(renderer.RenderState(np.linalg.inv(cam.view_projection(96, 72)), 96, 72, presets.builtin()["HiP-CT brain"], boxes=boxes))
        R.step(8)
        return int((R.image()[..., 3] > 128).sum())

    full = covered([])
    left = covered([((-0.5, -0.5, -0.5), (23.5, 47.5, 47.5), True)])
    ends = covered([((-0.5, -0.5, -0.5), (15.5, 47.5, 47.5), True), ((31.5, -0.5, -0.5), (47.5, 47.5, 47.5), True)])
    gone = covered([((-0.5, -0.5, -0.5), (47.5, 47.5, 47.5), False)])
    assert 0 < left < full and 0 < ends < full and gone == 0
