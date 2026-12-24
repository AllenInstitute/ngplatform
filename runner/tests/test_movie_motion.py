"""How a movie moves between its keyframes (motion.py): without stopping, jumping or turning back, in the camera, the
cuts, the crops and the look. ``movie_motion.json`` holds worked cases that the browser's movies are checked against too
(plugins/anatomical-rendering/tests/movie_motion.test.ts); ``python tests/test_movie_motion.py`` writes it again."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from ngplatform_render import motion, movie
from ngplatform_render.camera import Camera, orbit

CASES = Path(__file__).parent / "movie_motion.json"
CENTRE = (75.0, 97.0, 85.0)
#: The specimen: a box 100 across about the centre.
CORNERS = np.array([[x, y, z] for x in (25.0, 125.0) for y in (47.0, 147.0) for z in (35.0, 135.0)])


def view(azimuth: float = 0, elevation: float = 20, distance: float = 300, centre=CENTRE, **extra) -> dict:
    vp = orbit(centre, distance, azimuth, elevation).view_projection(64, 48)
    return {"inv_view_projection": np.linalg.inv(vp).T.ravel().tolist(), "width": 64, "height": 48, "orbit_center": list(centre), **extra}


def keys(*views, every: float = 1.0) -> list[dict]:
    return [{"time": i * every, "view": v} for i, v in enumerate(views)]


def cameras(frames) -> list[Camera]:
    return [movie.camera_from_inverse(f["inv_view_projection"], f["orbit_center"])[0] for f in frames]


def steps(values) -> np.ndarray:
    v = np.asarray(values, np.float64)
    return np.linalg.norm(np.diff(v.reshape(len(v), -1), axis=0), axis=1)


def smooth(values, most: float = 0.35) -> bool:
    """No jump and no stutter: each step differs from the last by at most `most` of the largest."""
    s = steps(values)
    return bool(np.abs(np.diff(s)).max() <= most * s.max())


def test_the_camera_does_not_stop_at_a_keyframe():
    for easing in ("smooth", "linear"):
        eyes = [c.eye for c in cameras(movie.frames_for(keys(view(0), view(45), view(90)), 20, easing))]
        s = steps(eyes)
        # A steady turn through three keyframes: fastest, or as fast as anywhere, at the middle one.
        assert s[19] > 0.98 * s.max() and s[20] > 0.98 * s.max()
        assert smooth(eyes, 0.12)
    # "linear" is one steady turn; "smooth" starts and ends at rest.
    assert np.ptp(steps([c.eye for c in cameras(movie.frames_for(keys(view(0), view(45), view(90)), 20, "linear"))])) < 1e-6
    assert s.min() > 0 and steps([c.eye for c in cameras(movie.frames_for(keys(view(0), view(45), view(90)), 20))])[0] < 0.1 * s.max()


def test_every_keyframe_is_met_at_its_time():
    vs = [view(0, 20, 300), view(70, -10, 120, (80, 90, 90)), view(200, 40, 40, (60, 100, 70)), view(150, 5, 500)]
    times = [0, 1, 1.5, 4]
    frames = movie.frames_for([{"time": t, "view": v} for t, v in zip(times, vs)], 10)
    for t, v in zip(times, vs):
        assert np.allclose(frames[round(t * 10)]["inv_view_projection"], v["inv_view_projection"], rtol=1e-6, atol=1e-6)
    assert smooth([c.back if hasattr(c, "back") else c.eye - c.target for c in cameras(frames)], 0.5)


def test_a_turn_about_an_axis_stays_about_it():
    # Half a turn, at a height: round the specimen, not over it, at one distance and level throughout.
    for angles in ((0, 180), (0, 180, 360), (0, 120, 240, 360)):
        cams = cameras(movie.frames_for(keys(*(view(a) for a in angles)), 12))
        eyes = np.array([c.eye for c in cams]) - CENTRE
        assert np.allclose(eyes[:, 2], eyes[0, 2], atol=1e-6) and np.allclose(np.linalg.norm(eyes, axis=1), 300, atol=1e-6)
        around = np.unwrap(np.arctan2(eyes[:, 1], eyes[:, 0]))
        # On and on the same way, all the way.
        assert abs(around[-1] - around[0]) == pytest.approx(np.radians(angles[-1]), abs=1e-6)
        assert (np.diff(around) > 0).all() or (np.diff(around) < 0).all()


def test_a_zoom_flies_to_its_end():
    # From the whole specimen to a point 40 to its side, a hundred times nearer: that point comes to the middle of the
    # picture and stays in it (in half-heights of the picture from the middle).
    end = np.array([115.0, 97.0, 85.0])
    cams = cameras(movie.frames_for(keys(view(0, 0, 300), view(0, 0, 3, tuple(end))), 25))
    off = [np.linalg.norm(end - c.target) / (np.linalg.norm(c.eye - c.target) * np.tan(np.radians(c.fovy) / 2)) for c in cams]
    assert max(off) < 1.05 * off[0] and off[-1] < 1e-6
    d = np.log([np.linalg.norm(c.eye - c.target) for c in cams])
    # (A start from rest over 25 frames changes by up to 0.16 of the top speed a frame.)
    assert (np.diff(d) < 0).all() and smooth(d, 0.17)


def test_a_cut_drifts_through_without_a_stutter():
    at = lambda x: [[1.0, 0, 0, -x]]  # noqa: E731
    frames = movie.frames_for(keys(view(0, clips=at(40)), view(30, clips=at(60)), view(60, clips=at(110))), 20, corners=CORNERS)
    x = [-f["clips"][0][3] for f in frames]
    assert x[0] == pytest.approx(40) and x[20] == pytest.approx(60) and x[-1] == pytest.approx(110)
    assert (np.diff(x) > 0).all() and smooth(x, 0.15) and np.diff(x)[19] > 0.5 * 20 / 20


def test_a_cut_that_comes_or_goes_drifts_in_from_outside():
    frames = movie.frames_for(keys(view(0), view(30, clips=[[1.0, 0, 0, -75.0]]), view(60)), 20, corners=CORNERS)
    x = [-f["clips"][0][3] if f["clips"] else None for f in frames]
    assert x[0] is None and x[-1] is None and x[20] == pytest.approx(75)
    inside = [v for v in x if v is not None]
    # In from the specimen's side at 25, to 75, and out again; never a jump.
    assert inside[0] < 27 and inside[-1] < 27 and max(np.abs(np.diff(inside))) < 6 and len(inside) >= 36


def test_cuts_are_followed_by_name_and_by_direction():
    x, y, z = [1.0, 0, 0, -75.0], [0, 1.0, 0, -97.0], [0, 0, -1.0, 85.0]
    # The first cut switched off: the second does not take its place.
    for ids in ((None, None), (["x", "y"], ["y"])):
        a, b = view(0, clips=[x, y]), view(30, clips=[y])
        for v, i in ((a, ids[0]), (b, ids[1])):
            if i:
                v["clip_ids"] = i
        frames = movie.frames_for(keys(a, b), 10, corners=CORNERS)
        for f in frames:
            assert [c for c in f["clips"] if abs(c[1]) > 0.5] == [pytest.approx(y)]
        assert len(frames[5]["clips"]) == 2 and len(frames[-1]["clips"]) == 1 and "clip_ids" not in frames[0]
    # One turned right over is one that leaves and one that comes, never a cut edge-on in between.
    frames = movie.frames_for(keys(view(0, clips=[z], clip_ids=["z"]), view(0, clips=[[0, 0, 1.0, -85.0]], clip_ids=["z"])), 10, corners=CORNERS)
    assert all(abs(abs(c[2]) - 1) < 1e-9 for f in frames for c in f["clips"]) and len(frames[5]["clips"]) == 2


def test_a_cut_turns_about_the_specimen():
    s = np.sqrt(0.5)
    frames = movie.frames_for(keys(view(0, clips=[[1, 0, 0, -75.0]]), view(0, clips=[[s, s, 0, -s * (75 + 97)]])), 10, corners=CORNERS)
    for f in frames:
        n = np.array(f["clips"][0])
        assert np.linalg.norm(n[:3]) == pytest.approx(1) and n[:3] @ CENTRE + n[3] == pytest.approx(0, abs=1e-6)


def same_box(a: dict, b: dict) -> bool:
    return a["keep"] == b["keep"] and np.allclose([a["lo"], a["hi"]], [b["lo"], b["hi"]])


def test_crops_open_and_close():
    keep = {"lo": [0.2, 0.2, 0.2], "hi": [0.8, 0.8, 0.8], "keep": True}
    # One box that keeps, absent at first: from the whole volume in to it.
    frames = movie.frames_for(keys(view(0, boxes=[]), view(0, boxes=[keep])), 10)
    assert frames[0]["boxes"] == [] and len(frames[-1]["boxes"]) == 1 and same_box(frames[-1]["boxes"][0], keep)
    lo = [f["boxes"][0]["lo"][0] for f in frames[1:]]
    assert (np.diff(lo) > 0).all() and lo[0] < 0.02
    # Another beside it opens from nothing: the whole volume would undo the first.
    frames = movie.frames_for(keys(view(0, boxes=[keep]), view(0, boxes=[keep, {**keep, "lo": [0, 0, 0]}])), 10)
    assert same_box(frames[1]["boxes"][0], keep) and np.ptp(frames[1]["boxes"][1]["hi"]) < 0.1 and max(frames[1]["boxes"][1]["hi"]) < 0.1
    # A corner cut away opens from that corner.
    corner = {"lo": [0.5, 0.5, 0.5], "hi": [1, 1, 1], "keep": False}
    frames = movie.frames_for(keys(view(0, boxes=[]), view(0, boxes=[corner])), 10)
    assert frames[0]["boxes"] == [] and frames[1]["boxes"][0]["hi"] == [1, 1, 1] and min(frames[1]["boxes"][0]["lo"]) > 0.95


def test_numbers_of_the_look_do_not_stop_or_jump():
    v = lambda d, **k: view(0, overrides={"exposure": 1.0, **({"density": d} if d else {})}, **k)  # noqa: E731
    frames = movie.frames_for(keys(v(10.0), v(20.0), v(30.0)), 10)
    d = [f["overrides"]["density"] for f in frames]
    assert (np.diff(d) > 0).all() and d[10] == pytest.approx(20) and np.diff(d)[9] > 1.0
    # Set in one keyframe only: from the preset's own.
    own = movie.builtin()["HiP-CT brain"].density
    frames = movie.frames_for(keys(v(None), v(3 * own)), 10)
    assert frames[0]["overrides"]["density"] == pytest.approx(own) and frames[5]["overrides"]["density"] == pytest.approx(2 * own)
    # The light map turns the short way.
    e = lambda r: view(0, environment={"map": "studio", "rotation": r})  # noqa: E731
    r = [f["environment"]["rotation"] for f in movie.frames_for(keys(e(350.0), e(10.0)), 10)]
    assert r[5] == pytest.approx(360) and r[-1] % 360 == pytest.approx(10)
    # Another preset: each picture has its own whole look, dissolved.
    frames = movie.frames_for(keys(view(0, preset="HiP-CT brain", overrides={"density": 10.0}), view(0, preset="MR T1", overrides={"density": 50.0})), 10, blend="linear")
    assert frames[5]["preset"] == "HiP-CT brain" and frames[5]["overrides"]["density"] == 10
    assert frames[5]["dissolve"]["weight"] == 0.5 and frames[5]["dissolve"]["view"]["overrides"]["density"] == 50


def test_two_keyframes_at_one_time_are_a_jump():
    kf = [{"time": t, "view": view(a, clips=[[1.0, 0, 0, -x]])} for t, a, x in ((0, 0, 60), (1, 10, 60), (1, 120, 90), (2, 130, 90))]
    frames = movie.frames_for(kf, 10, corners=CORNERS)
    az = [np.degrees(np.arctan2(*(c.eye - CENTRE)[:2][::-1])) for c in cameras(frames)]
    assert az[10] - az[9] > 100 and abs(az[9] - az[0]) < 10 and abs(az[20] - az[11]) < 10
    assert [-f["clips"][0][3] for f in frames] == [pytest.approx(60)] * 10 + [pytest.approx(90)] * 11


def _cases() -> list[dict]:
    """Keyframes, and every frame of them, for the browser's movies to be checked against."""
    s = float(np.sqrt(0.5))
    box = {"lo": [0.2, 0.0, 0.1], "hi": [0.8, 1.0, 0.6], "keep": True}
    out = []
    for name, easing, kf in (
        ("a tour", "smooth", [{"time": t, "view": v} for t, v in ((0, view(0)), (1, view(70, -10, 120, (80, 90, 90))), (1.6, view(200, 40, 4, (60, 100, 70))), (3, view(20, 5, 500)))]),
        ("all the way round", "smooth", keys(view(0), view(180), view(360))),
        ("steady", "linear", keys(view(0), view(30, 30), view(90, 60))),
        ("cuts", "smooth", keys(view(0, clips=[[1, 0, 0, -60.0]], clip_ids=["x"]), view(30, clips=[[0, 1, 0, -90.0], [s, s, 0, -s * 172]], clip_ids=["y", "x"]), view(60))),
        ("crops", "smooth", keys(view(0, boxes=[]), view(0, boxes=[box]), view(0, boxes=[box, {"lo": [0.5, 0.5, 0.5], "hi": [1, 1, 1], "keep": False}]))),
    ):
        frames = movie.frames_for(kf, 5, easing, 1.5, corners=CORNERS)
        out.append({"name": name, "easing": easing, "fps": 5, "aspect": 1.5, "corners": CORNERS.tolist(), "keyframes": kf,
                    "frames": [{k: f[k] for k in ("inv_view_projection", "clips", "boxes") if k in f} for f in frames]})
    return out


def test_the_cases_the_browser_is_checked_against_are_these():
    kept = json.loads(CASES.read_text())
    for a, b in zip(kept, _cases(), strict=True):
        assert a["name"] == b["name"] and len(a["frames"]) == len(b["frames"])
        for f, g in zip(a["frames"], b["frames"]):
            assert np.allclose(f["inv_view_projection"], g["inv_view_projection"], rtol=1e-6, atol=1e-6)
            for k in ("clips", "boxes"):
                flat = lambda v: [x for c in v.get(k, []) for x in (c if k == "clips" else [*c["lo"], *c["hi"], float(c["keep"])])]  # noqa: E731,B023
                assert np.allclose(flat(f), flat(g), atol=1e-6)


if __name__ == "__main__":
    CASES.write_text(json.dumps(_cases()) + "\n")
