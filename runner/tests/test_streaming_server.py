"""Streamed detail through the render service (volume.streaming): a still and a live view of a session whose finer
levels are paged agree with a session of the same store without them, the pool is shared by the sessions of one
image and counted once against the GPU budget, and all of it is given back. A synthetic OME-Zarr (zarr v3, sharded)
of three levels; the coarse one (level 2) is held whole, levels 0 and 1 are paged."""

from __future__ import annotations

import time
from pathlib import Path

import numpy as np
import pytest

import helpers  # noqa: F401 - puts the runner's packages on the path
from ngplatform_render import server
from test_render_limits import serve, wait_for

zarr = pytest.importorskip("zarr")


def _gpu() -> bool:
    try:
        import cupy

        return cupy.cuda.runtime.getDeviceCount() > 0
    except Exception:  # noqa: BLE001
        return False


needs_gpu = pytest.mark.skipif(not _gpu(), reason="needs CuPy and a CUDA GPU")
N = 96
VOX_UM = 500.0
GPU_BYTES = 96 << 20


def write_sharded(path: Path) -> str:
    """An OME-Zarr (z, y, x) of two balls with soft edges (so every level shows the same shapes), 3 levels by 2x means,
    chunks of 32 in shards of 64."""
    from zarr.codecs import BloscCodec

    z, y, x = (np.mgrid[:N, :N, :N].astype(np.float32) + 0.5) / N - 0.5
    r1 = np.sqrt(x * x + y * y + z * z)
    r2 = np.sqrt((x - 0.25) ** 2 + (y + 0.2) ** 2 + (z - 0.2) ** 2)
    v = 40000 * np.clip((0.3 - r1) * N / 4 + 0.5, 0, 1) + 25000 * np.clip((0.12 - r2) * N / 4 + 0.5, 0, 1)
    a = np.clip(v + 500, 0, 65535).astype(np.uint16)
    g = zarr.open_group(str(path), mode="w", zarr_format=3)
    datasets = []
    for i in range(3):
        g.create_array(str(i), data=a, chunks=(32, 32, 32), shards=tuple(min(64, -(-s // 32) * 32) for s in a.shape),
                       dimension_names=("z", "y", "x"), compressors=BloscCodec(cname="zstd", clevel=3, shuffle="shuffle"))
        s = VOX_UM * 2**i
        datasets.append({"path": str(i), "coordinateTransformations": [{"type": "scale", "scale": [s] * 3},
                                                                        {"type": "translation", "translation": [(2**i - 1) * VOX_UM / 2] * 3}]})
        a = np.rint(a.reshape(a.shape[0] // 2, 2, a.shape[1] // 2, 2, a.shape[2] // 2, 2).astype(np.float64).mean(axis=(1, 3, 5))).astype(np.uint16)
    g.attrs["ome"] = {"version": "0.5", "multiscales": [{"axes": [{"name": n, "type": "space", "unit": "micrometer"} for n in "zyx"],
                                                         "datasets": datasets, "name": path.name}]}
    return str(path)


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("NGP_RENDER_CACHE", str(tmp_path / "cache"))
    monkeypatch.setenv("NGP_STREAM_DISK_CACHE", str(tmp_path / "chunks"))
    monkeypatch.setattr(server, "_stream_disk", None)
    return write_sharded(tmp_path / "balls.ome.zarr")


def _open(call, url, **extra):
    st, s = call("POST", "/sessions", {"volume": {"url": url, "level": "2", **extra}})
    assert st == 200, s
    assert wait_for(lambda: call("GET", f"/sessions/{s['id']}")[1]["status"] != "loading", 60)
    info = call("GET", f"/sessions/{s['id']}")[1]
    assert info["status"] == "ready", info
    return info


def _view(w=128, h=96):
    """A view close enough that level 0's voxels (0.5 mm) are wider than 0.7 of a pixel's footprint where the balls are."""
    from ngplatform_render.camera import orbit

    c = np.array([N * VOX_UM / 2000] * 3)
    cam = orbit(c, 60.0, 30, 20)
    return {"inv_view_projection": np.linalg.inv(cam.view_projection(w, h)).T.ravel().tolist(), "width": w, "height": h,
            "orbit_center": c.tolist(), "preset": "HiP-CT brain", "background": [0, 0, 0, 1]}


def _still(srv, call, sid, view, samples):
    st, j = call("POST", f"/sessions/{sid}/stills", {"view": view, "width": view["width"], "height": view["height"], "samples": samples})
    assert st == 200, j
    assert wait_for(lambda: call("GET", f"/stills/{j['id']}")[1]["status"] in server.FINISHED, 120)
    info = call("GET", f"/stills/{j['id']}")[1]
    assert info["status"] == "done", info
    from PIL import Image

    return np.asarray(Image.open(srv.stills[j["id"]].file).convert("RGBA")).astype(np.float64), info


def _hold_box(call, sid, view):
    """The session's live view set to `view` and watched until the box of detail it plans is read and held."""
    assert call("PUT", f"/sessions/{sid}/view", {**view, "max_samples": 4})[0] == 200

    def held():
        call("GET", f"/sessions/{sid}/frame?after=0&timeout=1")
        d = call("GET", f"/sessions/{sid}")[1]["detail"]
        return d["held"] is not None and (d["reading"] or {}).get("state") in ("ready", "none", None)
    assert wait_for(held, 60)
    return call("GET", f"/sessions/{sid}")[1]["detail"]["held"]


def _mad(a, b):
    return np.abs(a - b).reshape(-1, 4).mean(0)


@needs_gpu
def test_a_streamed_still_and_live_view_match_one_without_pages(tmp_path, store, monkeypatch):
    # Shadow rays and scattered paths stay at the level their path started at (spread 0, bounce 1), as the box of
    # detail reads level 0 for all of them: here the coarse level is 24 voxels across, and widening footprints (the
    # default) would read it for most shadows. What is checked is the service's part: pages found, placed and scaled.
    made = server.Session.streamed_for

    def same_level(self, wfp=None):
        st = made(self, wfp)
        st.spread, st.bounce = 0.0, 1.0
        return st
    monkeypatch.setattr(server.Session, "streamed_for", same_level)
    srv, call = serve(tmp_path)
    try:
        box = _open(call, store, detail_budget=4e6)
        streamed = _open(call, store, streaming={"gpu_bytes": GPU_BYTES, "host_bytes": 64 << 20})
        assert streamed["detail"]["streaming"]["levels"] == 2 and not box["detail"]["streaming"]
        view = _view()
        held = _hold_box(call, box["id"], view)
        assert held["path"] == "0", held  # the reference: level 0 whole as the box of detail
        ref, _ = _still(srv, call, box["id"], view, 256)
        img, info = _still(srv, call, streamed["id"], view, 256)
        pages = info["pages"]
        assert pages["resident"] > 0 and pages["overflow"] == 0 and pages["rounds"] >= 2, pages
        assert pages["misses"] <= 0.05 * pages["asked"], pages  # rare paths the find passes did not take
        assert not call("GET", f"/sessions/{streamed['id']}")[1]["detail"]["streaming"]["frozen"]  # let go when the still was done
        assert (ref[..., 3] > 128).mean() > 0.1
        print("still: streamed against the box", _mad(img, ref))
        assert np.all(_mad(img, ref) < 6.0), (_mad(img, ref), pages)
        # The coarse level alone is much further from the box (the comparison tells the levels apart).
        coarse, _ = _still(srv, call, _open(call, store, detail_budget=0)["id"], view, 256)
        assert _mad(coarse, ref)[:3].mean() > 3 * _mad(img, ref)[:3].mean(), (_mad(coarse, ref), _mad(img, ref))
        # The live view asks for its pages itself (no find), and comes to the same image.
        sid = streamed["id"]
        assert call("PUT", f"/sessions/{sid}/view", {**view, "max_samples": 128})[0] == 200
        s = srv.sessions[sid]

        def settled():
            call("GET", f"/sessions/{sid}/frame?after=0&timeout=1")  # watched: the session renders
            return s.renderer is not None and s.renderer.samples >= 128
        assert wait_for(settled, 120)
        live = s.renderer.image().astype(np.float64)
        si = call("GET", f"/sessions/{sid}")[1]["detail"]
        assert si["streaming"]["resident"] > 0 and "streamed:" in si["text"]
        print("live view (128 samples) against the box still", _mad(live, ref))
        assert np.all(_mad(live, ref) < 8.0), _mad(live, ref)
    finally:
        srv.shutdown()
        srv.server_close()


@needs_gpu
def test_a_cancelled_still_keeps_what_it_has_as_a_partial_png(tmp_path, store):
    """A still cancelled while it samples is saved as it is (stills_partial.png: its samples so far), its status
    `cancelled` with `partial` saying what the image holds, and the PNG is served."""
    srv, call = serve(tmp_path)
    try:
        a = _open(call, store, streaming={"gpu_bytes": GPU_BYTES, "host_bytes": 64 << 20})
        view = _view(512, 384)
        n = server.MAX_SAMPLES
        st, j = call("POST", f"/sessions/{a['id']}/stills", {"view": view, "width": 512, "height": 384, "samples": n, "name": "slow"})
        assert st == 200, j
        assert wait_for(lambda: f" of {n} samples" in (call("GET", f"/stills/{j['id']}")[1]["message"] or ""), 120)
        time.sleep(0.2)
        call("DELETE", f"/stills/{j['id']}")
        assert wait_for(lambda: call("GET", f"/stills/{j['id']}")[1]["status"] in server.FINISHED, 60)
        info = call("GET", f"/stills/{j['id']}")[1]
        assert info["status"] == "cancelled" and info["partial"]["tiles"] == 1 and 0 < info["partial"]["samples"] < n, info
        assert info["file"].endswith("slow_partial.png")
        assert call("GET", f"/stills/{j['id']}/file")[0] == 200
        from PIL import Image

        img = np.asarray(Image.open(info["file"]).convert("RGB")).astype(np.float64)
        assert img.shape == (384, 512, 3) and img.max() > 50  # the balls, drawn
        assert call("DELETE", f"/sessions/{a['id']}")[0] == 200
    finally:
        srv.shutdown()
        srv.server_close()


@needs_gpu
def test_the_pool_is_shared_counted_once_and_given_back(tmp_path, store):
    from ngplatform_render import renderer as rmod

    srv, call = serve(tmp_path)
    try:
        spec = {"streaming": {"gpu_bytes": GPU_BYTES, "host_bytes": 64 << 20}}
        a = _open(call, store, **spec)
        used_one = srv.gpu_share.budget.used
        b = _open(call, store, **spec)
        sa, sb = srv.sessions[a["id"]], srv.sessions[b["id"]]
        assert sa.pool_share is sb.pool_share and sa.pool_share.upload is sb.pool_share.upload
        pages = [u for u in srv.gpu_share.textures.info() if u["kind"] == "pages"]
        assert len(pages) == 1 and pages[0]["users"] == 2 and pages[0]["mb"] == GPU_BYTES >> 20
        pool = sa.pool_share.upload
        assert rmod.pool_bytes(pool.atlas.slots, sa.stream_dims) <= GPU_BYTES
        # The second session adds its own reservation only (its frame, and its renderer's part of streaming), not the pool.
        own = rmod.streamed_renderer_bytes(pool.atlas.slots, sa.stream_dims, sa.loaded.data.shape)
        added = srv.gpu_share.budget.used - used_one
        assert sa.need["stream"] == own and sb.need["stream"] == own and sb.need.get("pages", 0) == 0
        assert added == sb.reservation.bytes and sb.reservation.bytes < GPU_BYTES + sb.need["frame"], (added, sb.need)
        # A still counts its renderer's part while it runs.
        st, j = call("POST", f"/sessions/{a['id']}/stills", {"view": _view(64, 48), "width": 64, "height": 48, "samples": 16})
        assert st == 200
        assert srv.stills[j["id"]].gpu_need >= own
        assert wait_for(lambda: call("GET", f"/stills/{j['id']}")[1]["status"] in server.FINISHED, 120)
        assert call("GET", f"/stills/{j['id']}")[1]["status"] == "done"
        assert call("DELETE", f"/sessions/{a['id']}")[0] == 200
        assert pool._thread.is_alive()  # b still draws on it
        assert call("DELETE", f"/sessions/{b['id']}")[0] == 200
        assert wait_for(lambda: srv.gpu_share.textures.info() == [] and srv.gpu_share.budget.used == 0, 10), srv.gpu_share.info()
        assert wait_for(lambda: not pool._thread.is_alive(), 5)  # the last user let go: the pool closed
    finally:
        srv.shutdown()
        srv.server_close()


class _Pool:
    """A pool whose pages come as told: `version` moves when some have."""

    def __init__(self):
        self.version = 1
        self.overflow = 0
        self.queued = 0
        self.asked = 0

    def info(self):
        return {"overflow": self.overflow, "queued": self.queued}

    def request(self, keys):
        self.asked += 1


class _Drawn:
    """A renderer whose passes lack pages in `share` of the pixels, and ask for `keys` pages."""

    def __init__(self, share=0.0, keys=5):
        self.streamed = type("Streamed", (), {"pool": _Pool()})()
        self.share, self.keys = share, keys

    def take_requests(self):
        return np.zeros((self.keys, 4), np.int64)

    def take_missed(self):
        return self.share


def _live():
    s = server.Session.__new__(server.Session)
    s._stream_seen, s._stream_full, s._stream_drawn, s._stream_lacked, s._stream_again = None, False, 0, 0.0, server.STREAM_AGAIN
    return s


def test_a_live_view_goes_on_while_only_rare_pages_come():
    s, R = _live(), _Drawn(share=1.0)
    assert not s._stream_pass(R, 1)  # nothing has come yet: the coarse picture goes on
    R.streamed.pool.version += 1
    assert s._stream_pass(R, 1)  # the first pages: every pixel lacked them
    R.share = 0.0005  # a close view's rare paths: pages come after every pass, for few pixels
    for _ in range(300):
        R.streamed.pool.version += 1
        assert not s._stream_pass(R, 1)
    R.share = 1.0
    R.streamed.pool.version += 1
    assert not s._stream_pass(R, 2) and s._stream_drawn == 1  # a new view counts afresh
    R.streamed.pool.version += 1
    assert s._stream_pass(R, 2)


def test_a_live_view_that_always_lacks_pages_comes_to_rest():
    s, R = _live(), _Drawn(share=1.0)
    again = 0
    for _ in range(500):
        R.streamed.pool.version += 1
        again += s._stream_pass(R, 1)
    assert 1 < again < 20, again


def test_pages_waiting_their_turn_are_not_asked_for_again():
    s, R = _live(), _Drawn(share=1.0)
    s._stream_pass(R, 1)
    R.streamed.pool.queued = 5
    for _ in range(10):
        s._stream_pass(R, 1)
    assert R.streamed.pool.asked == 1
    s._stream_pass(R, 2)  # the camera moved: what the new view needs joins the queue at once
    assert R.streamed.pool.asked == 2


def test_a_view_at_rest_waits_for_a_running_job():
    s = _live()
    s.gpu, s.max_samples = type("G", (), {"jobs": 0})(), 512
    assert s._samples_now() == 512
    s.gpu.jobs = 1
    assert s._samples_now() == server.BESIDE_JOB
    s.gpu = None
    assert s._samples_now() == 512


def test_streaming_is_asked_for_plainly():
    spec = server.session_spec({"volume": {"url": "/x", "streaming": True}})
    assert spec["volume"]["streaming"] == {"gpu_bytes": None, "host_bytes": server.STREAM_HOST_BYTES, "finest_level": 0}
    assert server.session_spec({"volume": {"url": "/x"}})["volume"]["streaming"] is None
    for bad in ({"gpu_bytes": 1}, {"finest_level": -1}, "yes"):
        with pytest.raises(server.BadRequest):
            server.session_spec({"volume": {"url": "/x", "streaming": bad}})
    # The jar left out of the pages too (streaming.pages.PageSource's cylinder).
    both = server.session_spec({"volume": {"url": "/x", "streaming": True, "cylinder": 0.9}})["volume"]
    assert both["cylinder"] == 0.9 and both["streaming"]["finest_level"] == 0
    # The budget counts the pool unless one asked for alike is there; no box of detail beside it.
    from ngplatform_render.gpu import Gpu

    need = server.session_need(server.session_spec({"volume": {"url": "/x", "streaming": {"gpu_bytes": 1 << 30}}}), Gpu(0, total=1 << 40))
    assert need["pages"] == 1 << 30 and need["detail"] == 0
    # Not given: a share of the budget free beside the session's other needs, kept in the spec for the pool made.
    g = Gpu(0, total=20 << 30)
    held = g.budget.reserve(4 << 30, "another session")
    spec = server.session_spec({"volume": {"url": "/x", "streaming": True}})
    need = server.session_need(spec, g)
    others = sum(v for k, v in need.items() if k != "pages")
    assert need["pages"] == spec["volume"]["streaming"]["pool_bytes"] == int(server.STREAM_GPU_SHARE * ((16 << 30) - others))
    held.release()
    tiny = server.session_spec({"volume": {"url": "/x", "streaming": {"gpu_bytes": "auto"}}})
    assert server.session_need(tiny, Gpu(0, total=1 << 30))["pages"] == server.STREAM_GPU_MIN


@needs_gpu
def test_a_movie_streams_each_frame_and_keeps_the_pool_between_frames(tmp_path, store):
    """`movie render plan.json --streaming` (movie.render_plan): every frame finds its pages, freezes the pool,
    renders and unfreezes it; the pool is kept between frames, so frames after the first load few new pages as the
    camera turns a little each frame."""
    import re

    from ngplatform_render import movie
    from ngplatform_render.camera import orbit

    c = np.array([N * VOX_UM / 2000] * 3)
    views = []
    for az in (30, 40):
        cam = orbit(c, 60.0, az, 20)
        views.append({"inv_view_projection": np.linalg.inv(cam.view_projection(64, 48)).T.ravel().tolist(), "width": 64, "height": 48,
                      "orbit_center": c.tolist(), "preset": "HiP-CT brain"})
    plan = {"format": movie.PLAN_FORMAT, "version": 1, "scene": {"volume": {"url": store, "level": "2"}},
            "movie": {"fps": 4, "width": 64, "height": 48, "samples": 8, "format": "png", "name": "turn"},
            "keyframes": [{"time": 0, "view": views[0]}, {"time": 1, "view": views[1]}]}
    said: list[str] = []
    out = movie.render_plan(movie.read_plan(plan), tmp_path / "frames", say=said.append, streaming=0.1)
    assert len(sorted(Path(out).glob("*.png"))) == 5
    line = next(s for s in said if s.startswith("pages:"))
    first, lo, hi, mean = (float(v.replace(",", "")) for v in re.findall(r"loaded ([\d,]+)(?:; later frames loaded ([\d,]+) to ([\d,]+) \(mean ([\d,]+)\))?", line)[0])
    assert first > 0 and mean < 0.5 * first, line
