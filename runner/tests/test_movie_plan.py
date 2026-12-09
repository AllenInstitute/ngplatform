"""Movie plans: layers switched on or off between keyframes blended (movie.BLENDS), a plan read and checked, and
rendered on this computer without the service (the render needs CuPy and a CUDA GPU, and is skipped without them)."""

from __future__ import annotations

import json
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


def test_layers_fade_and_keyframes_stay_their_own():
    a = {"labels": {"show": True, "mix": 0.8, "hidden": [3], "keep": [5]}, "objects": {"show": False}}
    b = {"labels": {"show": False}, "objects": {"show": True, "surface": 0.6, "image": True}, "volume": {"show": False}}
    # At the keyframes, each one's own layers.
    assert movie.blend_layers(a, b, 0) == {"volume": None, "labels": a["labels"], "objects": a["objects"]}
    assert movie.blend_layers(a, b, 1) == {"volume": b["volume"], "labels": b["labels"], "objects": b["objects"]}
    mid = movie.blend_layers(a, b, 0.25)
    # The image fades out, the labels' tint and hidden region 3 fade back, the objects' surfaces fade in.
    assert mid["volume"] == {"show": True, "opacity": 0.75}
    assert mid["labels"]["mix"] == pytest.approx(0.6) and mid["labels"]["alphas"] == {"3": 0.25} and mid["labels"]["hidden"] == []
    assert mid["labels"]["keep"] == [5]
    assert mid["objects"]["surface"] == pytest.approx(0.15) and mid["objects"]["show"]
    # The image within the objects: drawn from halfway to the keyframe that draws it.
    assert not mid["objects"]["image"] and movie.blend_layers(a, b, 0.5)["objects"]["image"]
    # A view without labels has none (as the service reads it); one without objects shows them.
    assert movie.blend_layers({}, {"labels": {"show": True, "mix": 1}}, 0.5)["labels"]["mix"] == pytest.approx(0.5)
    assert movie.blend_layers({}, {"objects": {"show": False}}, 0.5)["objects"]["surface"] == pytest.approx(0.15)
    # Colours both keyframes give are blended.
    c = movie.blend_layers({"labels": {"colors": {"1": [0, 0, 0, 1]}}}, {"labels": {"colors": {"1": [1, 1, 1, 1], "2": [1, 0, 0, 1]}}}, 0.5)["labels"]["colors"]
    assert c == {"1": [0.5, 0.5, 0.5, 1.0], "2": [1, 0, 0, 1]}


def test_frames_blend_layers_by_the_movie_or_the_keyframe():
    on = _view({"labels": {"show": True, "mix": 1.0}, "boxes": [{"lo": [0, 0, 0], "hi": [1, 1, 1], "keep": True}]})
    off = _view({"labels": {"show": False}, "boxes": [{"lo": [0.5, 0, 0], "hi": [1, 1, 1], "keep": True}]}, 90)
    kf = [{"time": 0, "view": on}, {"time": 1, "view": off}]
    frames = movie.frames_for(kf, 4, blend="linear")
    assert [f["labels"].get("mix") if f["labels"]["show"] else None for f in frames] == [1.0, 0.75, 0.5, 0.25, None]
    # Crop boxes move between keyframes too.
    assert frames[2]["boxes"][0]["lo"] == [0.25, 0, 0]
    # The keyframe's own blend wins over the movie's.
    cut = movie.frames_for([{**kf[0], "blend": "cut"}, kf[1]], 4, blend="linear")
    assert [f["labels"]["show"] for f in cut] == [True, True, True, True, False]
    assert all(f["labels"].get("mix") == 1.0 for f in cut[:4])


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
    assert movie.main(["check", str(f)]) == 0
    f.write_text("{}")
    assert movie.main(["check", str(f)]) == 1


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
            "movie": {"fps": 4, "width": 64, "height": 48, "samples": 4, "format": "png", "blend": "linear", "name": "fade"},
            "keyframes": [{"time": 0, "view": view}, {"time": 1, "view": {**view, "volume": {"show": False}}}]}
    said: list[str] = []
    out = movie.render_plan(movie.read_plan(plan), tmp_path / "frames", say=said.append)
    frames = sorted(Path(out).glob("*.png"))
    assert len(frames) == 5 and any("scene open" in s for s in said)
    cover = [float((np.asarray(Image.open(f))[..., :3].max(axis=2) > 40).mean()) for f in frames]
    # The ball shows at first, less as it fades, and not at all at the end.
    assert cover[0] > 0.03 and cover[-1] == 0.0
    assert all(x >= y - 1e-3 for x, y in zip(cover, cover[1:]))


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
