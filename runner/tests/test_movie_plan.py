"""Movie plans: layers switched on or off between keyframes blended (movie.BLENDS), a plan read and checked, and
rendered on this computer without the service (the render needs CuPy and a CUDA GPU, and is skipped without them)."""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import numpy as np
import pytest

from ngplatform_render import movie, server
from ngplatform_render.camera import bounds, framing_radius, orbit

from test_render import ball, needs_gpu, write_store


def _view(extra: dict | None = None, azimuth: float = 0.0) -> dict:
    cam = orbit((0, 0, 0), 100, azimuth, 0)
    vp = cam.view_projection(64, 48)
    return {"inv_view_projection": np.linalg.inv(vp).T.ravel().tolist(), "width": 64, "height": 48, "orbit_center": [0, 0, 0], **(extra or {})}


def test_blend_weights():
    at = lambda b: [round(movie.blend_weight(u, movie.blend_spec(b)), 3) for u in (0, 0.25, 0.5, 0.75, 1)]  # noqa: E731
    assert at("linear") == [0, 0.25, 0.5, 0.75, 1]
    assert at(None) == at("smooth") == [0, 0.156, 0.5, 0.844, 1]
    assert at("midpoint") == [0, 0, 1, 1, 1]
    # A cut: the earlier keyframe's until the next.
    assert at("cut") == [0, 0, 0, 0, 1]
    # Within part of the way only.
    assert at({"mode": "linear", "start": 0.5}) == [0, 0, 0, 0.5, 1]
    assert at({"mode": "midpoint", "start": 0.5, "end": 1}) == [0, 0, 0, 1, 1]
    for bad in ("fade", 3, {"mode": "linear", "start": 0.6, "end": 0.4}, {"start": "x"}):
        with pytest.raises(ValueError):
            movie.blend_spec(bad)


def test_layers_dissolve_and_keyframes_stay_their_own():
    a = {"labels": {"show": True, "mix": 0.8, "hidden": [3], "keep": [5]}, "objects": {"show": False}}
    b = {"labels": {"show": False}, "objects": {"show": True, "surface": 0.6, "image": True}, "volume": {"show": False}}
    # At the keyframes, each one's own layers, in one picture.
    assert movie.blend_layers(a, b, 0) == ({"volume": None, "labels": a["labels"], "objects": a["objects"]}, None)
    assert movie.blend_layers(a, b, 1) == ({"volume": b["volume"], "labels": b["labels"], "objects": b["objects"]}, None)
    # Between them, one picture with the image and without the objects, one the other way; the tint fades in both.
    first, second = movie.blend_layers(a, b, 0.25)
    assert first["volume"] is None and second["volume"] == {"show": False}
    assert first["objects"] == {"show": False} and second["objects"] == b["objects"]
    assert first["labels"]["mix"] == second["labels"]["mix"] == pytest.approx(0.6)
    assert first["labels"]["hidden"] == [3] and first["labels"]["keep"] == [5] and "hidden" not in second["labels"]
    # What can be in between takes one picture: the tint, the objects' surfaces, colours, the image's opacity.
    first, second = movie.blend_layers({}, {"labels": {"show": True, "mix": 1}}, 0.5)
    assert first["labels"]["mix"] == pytest.approx(0.5) and second is None
    first, second = movie.blend_layers({"objects": {"surface": 0.2}, "volume": {"opacity": 0.5}}, {"objects": {"surface": 0.6}}, 0.5)
    assert first["objects"]["surface"] == pytest.approx(0.4) and first["volume"]["opacity"] == pytest.approx(0.75) and second is None
    c, _ = movie.blend_layers({"labels": {"colors": {"1": [0, 0, 0, 1]}}}, {"labels": {"colors": {"1": [1, 1, 1, 1], "2": [1, 0, 0, 1]}}}, 0.5)
    assert c["labels"]["colors"] == {"1": [0.5, 0.5, 0.5, 1.0], "2": [1, 0, 0, 1]}


def test_frames_blend_layers_by_the_movie_or_the_keyframe():
    on = _view({"labels": {"show": True, "mix": 1.0}, "boxes": [{"lo": [0, 0, 0], "hi": [1, 1, 1], "keep": True}]})
    off = _view({"labels": {"show": False}, "boxes": [{"lo": [0.5, 0, 0], "hi": [1, 1, 1], "keep": True}]}, 90)
    kf = [{"time": 0, "view": on}, {"time": 1, "view": off}]
    frames = movie.frames_for(kf, 4, blend="linear")
    assert [f["labels"].get("mix") if f["labels"]["show"] else None for f in frames] == [1.0, 0.75, 0.5, 0.25, None]
    # Crop boxes move between keyframes too (the first crops nothing).
    assert frames[0]["boxes"] == [] and frames[2]["boxes"][0]["lo"] == [0.25, 0, 0]
    # The keyframe's own blend wins over the movie's.
    cut = movie.frames_for([{**kf[0], "blend": "cut"}, kf[1]], 4, blend="linear")
    assert [f["labels"]["show"] for f in cut] == [True, True, True, True, False]
    assert all(f["labels"].get("mix") == 1.0 for f in cut[:4])


def test_a_layer_switched_off_is_dissolved():
    kf = [{"time": 0, "view": _view()}, {"time": 1, "view": _view({"volume": {"show": False}}, 40)}]
    frames = movie.frames_for(kf, 4, blend="linear")
    assert [f.get("dissolve", {}).get("weight") for f in frames] == [None, 0.25, 0.5, 0.75, None]
    for f in frames[1:4]:
        # Two pictures from one camera: with the image, and without.
        assert "volume" not in f and f["dissolve"]["view"]["volume"] == {"show": False}
        assert f["dissolve"]["view"]["inv_view_projection"] == f["inv_view_projection"]
    assert frames[4]["volume"] == {"show": False}
    # Switched halfway, or at the next keyframe: one picture a frame.
    for how in ("midpoint", "cut"):
        assert not any("dissolve" in f for f in movie.frames_for(kf, 4, blend=how))


def test_plans_are_checked(tmp_path):
    plan = {"format": movie.PLAN_FORMAT, "version": 1, "scene": {"volume": {"url": "https://example.org/a.ome.zarr"}},
            "movie": {"fps": 4, "width": 64, "height": 48, "blend": "midpoint", "name": "turn"},
            "keyframes": [{"time": 0, "view": _view({"labels": {"show": True, "hidden": [2]}})},
                          {"time": 2, "view": _view({"labels": {"show": True}, "objects": {"show": False}}), "blend": "linear"},
                          {"time": 3, "view": _view({"volume": {"show": False}})}]}
    f = tmp_path / "plan.json"
    f.write_text(json.dumps(plan))
    assert movie.read_plan(f)["movie"]["name"] == "turn"
    lines = movie.plan_summary(movie.read_plan(f))
    assert lines[0].startswith("turn: 13 frames (3.2 s at 4 fps), 64 x 48")
    assert lines[2] == "  0 s -> 2 s: objects off; regions 2 shown (midpoint)"
    assert lines[3] == "  2 s -> 3 s: image off; labels off; objects on (linear)"
    assert movie.plan_request(plan)["blend"] == "midpoint" and len(movie.plan_request(plan)["keyframes"]) == 3
    for bad, says in (({**plan, "format": "x"}, "not a movie plan"), ({**plan, "version": 9}, "newer"), ({**plan, "scene": {}}, "no scene"),
                      ({**plan, "keyframes": []}, "no keyframes"), ({**plan, "movie": {"blend": "wipe"}}, "blend")):
        with pytest.raises(ValueError, match=says):
            movie.read_plan(bad)
    # A store on another computer's disk is named as one that cannot be read here.
    local = {**plan, "scene": {"volume": {"url": str(tmp_path / "missing.ome.zarr")}}}
    assert "(!)" in movie.plan_summary(local)[1]
    # The service refuses a blend it does not know, as a movie's request.
    with pytest.raises(server.BadRequest, match="blend"):
        server.movie_plan({"keyframes": [{"time": 0, "view": _view()}, {"time": 1, "view": _view(), "blend": "dissolve"}]}, "/usr/bin/ffmpeg")
    f.write_text("{}")
    assert movie.main(["check", str(f)]) == 1


def test_a_check_tells_what_is_wrong_with_the_images(tmp_path, capsys):
    from test_examine import CASES, written

    def check(name: str) -> tuple[int, str]:
        (tmp_path / name).mkdir()
        f = tmp_path / name / "plan.json"
        f.write_text(json.dumps({"format": movie.PLAN_FORMAT, "version": 1, "scene": {"volume": {"url": written(CASES[name], tmp_path / name)}},
                                 "movie": {}, "keyframes": [{"time": 0, "view": _view()}, {"time": 1, "view": _view()}]}))
        return movie.main(["check", str(f)]), capsys.readouterr().out

    code, out = check("good")
    assert code == 0 and "nothing wrong was found" in out
    code, out = check("type said uint8, is uint16")
    assert code == 0 and "The description says the numbers are uint8; the files hold uint16" in out
    code, out = check("description is a web page")
    assert code == 1 and "zarr.json is a web page, not data." in out


def test_session_spec():
    assert server.session_spec({"volume": {"url": "u", "channel": 1}})["volume"]["channel"] == 1
    alone = server.session_spec({"volume": {"url": server.OBJECTS_ONLY}, "objects": {"url": "s", "store": "zarr-vectors"}})
    assert alone["volume"]["url"] == server.OBJECTS_ONLY + "s"
    with pytest.raises(server.BadRequest):
        server.session_spec({"volume": {}})
    refused = []
    server.session_spec({"volume": {"url": "a"}, "labels": {"url": "b"}}, refused.append)
    assert refused == ["a", "b"]


@needs_gpu
def test_a_plan_renders_here_the_image_fading_out(tmp_path, monkeypatch):
    from PIL import Image

    monkeypatch.setenv("NGP_RENDER_CACHE", str(tmp_path / "cache"))
    url = write_store(tmp_path / "s.ome.zarr", ball(48), levels=1)
    # The ball (500 µm voxels) framed from the front, the image fading out from the first keyframe to the second.
    A = np.diag([0.5, 0.5, 0.5, 1.0])
    lo, hi = bounds(A, (48, 48, 48))
    cam = orbit((lo + hi) / 2, framing_radius(lo, hi, 30), 0, 0)
    view = {"inv_view_projection": np.linalg.inv(cam.view_projection(64, 48)).T.ravel().tolist(), "width": 64, "height": 48,
            "orbit_center": ((lo + hi) / 2).tolist()}
    plan = {"format": movie.PLAN_FORMAT, "version": 1, "scene": {"volume": {"url": url}},
            "movie": {"fps": 4, "width": 64, "height": 48, "samples": 64, "format": "png", "blend": "linear", "name": "fade"},
            "keyframes": [{"time": 0, "view": view}, {"time": 1, "view": {**view, "volume": {"show": False}}}]}
    said: list[str] = []
    out = movie.render_plan(movie.read_plan(plan), tmp_path / "frames", say=said.append)
    frames = sorted(Path(out).glob("*.png"))
    assert len(frames) == 5 and any("scene open" in s for s in said)
    cover = [float((np.asarray(Image.open(f))[..., :3].max(axis=2) > 40).mean()) for f in frames]
    # The ball shows at first, and not at all at the end.
    assert cover[0] > 0.03 and cover[-1] == 0.0
    # In between it fades by even steps: its middle loses a quarter of its light over the background's in each frame.
    middle = np.array([np.asarray(Image.open(f))[20:28, 28:36, :3].mean() for f in frames])
    assert np.allclose((middle - middle[-1]) / (middle[0] - middle[-1]), [1, 0.75, 0.5, 0.25, 0], atol=0.06)


def test_a_turn_about_a_world_axis_keeps_the_specimen_upright():
    """rotation.axis [x, y, z]: the eye circles the orbit centre about that world direction (its height along the
    axis and its distance kept), whatever the camera's tilt; "vertical" turns about the tilted camera's up."""
    from ngplatform_render.camera import look_at

    c = np.array([1.0, 2.0, 3.0])
    eye = c + np.array([10.0, 0.0, 4.0])  # looking down at the centre
    vp = look_at(eye, c, np.array([0.0, 0.0, 1.0]), 30.0, 16 / 9, 1.0, 100.0)
    view = {"inv_view_projection": np.linalg.inv(vp).T.ravel().tolist(), "orbit_center": c.tolist()}
    frames = movie.rotation_frames(view, [0, 0, 1], 360, 90)
    assert len(frames) == 4
    eyes = [movie.camera_from_inverse(f["inv_view_projection"], c)[0].eye for f in frames]
    for e in eyes:
        assert abs(e[2] - eye[2]) < 1e-6 and abs(np.linalg.norm(e - c) - np.linalg.norm(eye - c)) < 1e-6
    tilted = [movie.camera_from_inverse(f["inv_view_projection"], c)[0].eye for f in movie.rotation_frames(view, "vertical", 360, 90)]
    assert max(abs(e[2] - eye[2]) for e in tilted) > 1.0
    with pytest.raises(ValueError):
        movie.rotation_frames(view, [0, 0, 0], 360, 90)


def _folder(tmp_path, n=6, **changed):
    """A folder of frames as `render --into` leaves it, all drawn."""
    from PIL import Image

    made = {"frames": n, "fps": 4, "width": 64, "height": 48, "crf": 18, "name": "turn", "made_of": "abc", **changed}
    into = movie.frames_folder(tmp_path / "turn", made)
    for i in range(n):
        Image.fromarray(np.full((48, 64, 3), 40 * i, np.uint8)).save(into / f"{i:05d}.png")
    return into


def test_parts_cover_every_frame_once():
    for frames, parts in ((10, 3), (7, 7), (1000, 16), (5, 1)):
        each = [list(movie.part_frames(frames, k, parts)) for k in range(1, parts + 1)]
        assert sum(each, []) == list(range(frames))
        assert max(map(len, each)) - min(map(len, each)) <= 1
    for k, parts in ((0, 3), (4, 3), (1, 0), (1, 11)):
        with pytest.raises(ValueError):
            movie.part_frames(10, k, parts)


def test_a_folder_holds_the_frames_of_one_movie(tmp_path):
    into = _folder(tmp_path)
    # Asked for again by another part, or to go on: the same folder, its frames kept.
    made = json.loads((into / movie.FRAMES_FILE).read_text())
    assert movie.frames_folder(into, {k: v for k, v in made.items() if k not in ("format", "version")}) == into
    assert len(list(into.glob("*.png"))) == 6
    with pytest.raises(ValueError, match="another movie"):
        movie.frames_folder(into, {**made, "made_of": "other"})
    # A folder of something else is not written into.
    (tmp_path / "photos").mkdir()
    (tmp_path / "photos" / "00001.png").write_text("mine")
    with pytest.raises(ValueError, match="other files"):
        movie.frames_folder(tmp_path / "photos", made)
    assert (tmp_path / "photos" / "00001.png").read_text() == "mine"


def test_what_a_movie_is_made_of():
    plan = {"scene": {"volume": {"url": "a"}}, "movie": {"fps": 4, "name": "x", "format": "mp4"}, "keyframes": [{"time": 0, "view": {}}]}
    same = {**plan, "movie": {"fps": 4, "name": "y", "format": "png"}}
    assert movie.made_of(plan, None, 0.0) == movie.made_of(same, None, 20.0)  # its name, and the pages' memory, change no pixel
    for other in ({**plan, "scene": {"volume": {"url": "b"}}}, {**plan, "movie": {"fps": 4, "samples": 8}}, {**plan, "keyframes": [{"time": 1, "view": {}}]}):
        assert movie.made_of(other, None, 0.0) != movie.made_of(plan, None, 0.0)
    assert movie.made_of(plan, None, None) != movie.made_of(plan, None, 0.0)
    assert movie.made_of(plan, 1000, 0.0) != movie.made_of(plan, None, 0.0)


def test_joining_says_what_is_missing(tmp_path, capsys):
    into = _folder(tmp_path)
    for i in (1, 2, 5):
        (into / f"{i:05d}.png").unlink()
    assert movie.main(["join", str(into)]) == 1
    assert "3 of 6 frames are not drawn yet: 2-3, 6" in capsys.readouterr().err
    assert not list(tmp_path.glob("*.mp4"))
    assert movie.main(["join", str(tmp_path)]) == 1  # not a folder of frames


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
def test_joining(tmp_path):
    from PIL import Image

    into = _folder(tmp_path)
    assert movie.main(["join", str(into), "--out", str(tmp_path / "turn.mp4")]) == 0
    assert (tmp_path / "turn.mp4").stat().st_size > 500 and len(list(into.glob("*.png"))) == 6
    # A frame of another size, as a copy cut short would be.
    Image.fromarray(np.zeros((10, 10, 3), np.uint8)).save(into / "00003.png")
    assert movie.main(["join", str(into), "--out", str(tmp_path / "b.mp4")]) == 1


@needs_gpu
def test_a_movie_in_parts_is_the_movie(tmp_path, monkeypatch):
    from PIL import Image

    monkeypatch.setenv("NGP_RENDER_CACHE", str(tmp_path / "cache"))
    url = write_store(tmp_path / "s.ome.zarr", ball(48), levels=1)
    A = np.diag([0.5, 0.5, 0.5, 1.0])
    lo, hi = bounds(A, (48, 48, 48))
    cam = orbit((lo + hi) / 2, framing_radius(lo, hi, 30), 0, 0)
    view = {"inv_view_projection": np.linalg.inv(cam.view_projection(64, 48)).T.ravel().tolist(), "width": 64, "height": 48,
            "orbit_center": ((lo + hi) / 2).tolist()}
    plan = {"format": movie.PLAN_FORMAT, "version": 1, "scene": {"volume": {"url": url}},
            "movie": {"fps": 4, "width": 64, "height": 48, "samples": 4, "format": "png", "blend": "linear", "name": "fade"},
            "keyframes": [{"time": 0, "view": view}, {"time": 1, "view": {**view, "volume": {"opacity": 0.4}}}]}
    f = tmp_path / "plan.json"
    f.write_text(json.dumps(plan))
    whole, into = tmp_path / "whole", tmp_path / "parts"
    assert movie.main(["render", str(f), "--out", str(whole), "--format", "png"]) == 0
    assert movie.main(["render", str(f), "--into", str(into), "--part", "2/2"]) == 0
    assert sorted(p.name for p in into.glob("*.png")) == ["00002.png", "00003.png", "00004.png"]
    assert movie.main(["render", str(f), "--into", str(into), "--part", "1/2"]) == 0
    read = lambda d: [np.asarray(Image.open(p)) for p in sorted(d.glob("*.png"))]  # noqa: E731
    assert len(read(into)) == 5 and all(np.array_equal(a, b) for a, b in zip(read(whole), read(into)))
    # Again: only the frame that is not there is drawn.
    kept = {p.name: p.stat().st_mtime_ns for p in into.glob("*.png") if p.name != "00001.png"}
    (into / "00001.png").unlink()
    assert movie.main(["render", str(f), "--into", str(into)]) == 0
    assert {p.name: p.stat().st_mtime_ns for p in into.glob("*.png") if p.name != "00001.png"} == kept
    assert len(read(into)) == 5
    # A part keeps its frames when the plan asks for an MP4 too, which would take their place.
    mp4 = json.loads(json.dumps({**plan, "movie": {**plan["movie"], "format": "mp4"}}))
    kept_too = movie.render_plan(mp4, tmp_path / "mp4", say=lambda *_: None, part=(2, 2))
    assert sorted(p.name for p in kept_too.glob("*.png")) == ["00002.png", "00003.png", "00004.png"]


@needs_gpu
def test_the_pages_take_their_share_of_the_memory(tmp_path, monkeypatch):
    """Neither --streaming with no size nor a plan's own streaming leaves the pages with the least there is."""
    url = write_store(tmp_path / "s.ome.zarr", ball(48), levels=1)
    given = {"format": movie.PLAN_FORMAT, "version": 1, "scene": {"volume": {"url": url, "streaming": {}}}, "movie": {"format": "png", "width": 64, "height": 48},
             "keyframes": [{"time": 0, "view": _view()}]}
    asked = []

    def session(sid, spec, *_):
        asked.append(spec["volume"]["streaming"])
        raise RuntimeError("far enough")

    monkeypatch.setattr(server, "Session", session)
    for streaming in (None, 0.0, 1.0):
        with pytest.raises(RuntimeError, match="far enough"):
            movie.render_plan(movie.read_plan(given), tmp_path / "f", say=lambda m: None, streaming=streaming)
    assert asked[0]["pool_bytes"] > 4 * server.STREAM_GPU_MIN and asked[1]["pool_bytes"] > 4 * server.STREAM_GPU_MIN
    assert asked[2]["gpu_bytes"] == 1 << 30

