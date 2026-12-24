"""Keyframes to the views of a movie's frames.

A keyframe is a view, as the page sends it to a session, with a time in
seconds; its ``orbit_center`` (the viewer's position, which its 3-D view
turns about) is the point the camera moves around.  Between two
keyframes the camera moves along the orbit around its target (the inverse view-projection is taken apart into eye, target,
up and field of view, interpolated, and put together again), clip planes, crop boxes
and numbers of the look (the preset's overrides, light, aperture) change
linearly, and everything else is the earlier keyframe's.

Layers switched on or off between two keyframes (the image, the labels and each of their regions, the objects) and
their settings (the labels' tint, the objects' surfaces and tint) change as the blend says (``BLENDS``): the movie's
``blend``, or the earlier keyframe's own for the way to the next. A layer fades by its opacity: the image's density,
a region's, the objects' surfaces.

A movie plan (``PLAN_FORMAT``) holds a movie's request with the scene a session opens, so another computer can render
it (``python -m ngplatform_render.movie render plan.json --out movie.mp4``)::

    {"format": "ngplatform-movie", "version": 1,
     "scene": {"volume": {...}, "labels": {...}, "objects": {...}},    # as POST /sessions takes it
     "movie": {"fps", "width", "height", "samples", "easing", "blend", "name", "format"},   # as POST .../movies
     "keyframes": [{"time", "view", "blend"?}, ...]}
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

import numpy as np

from .camera import Camera, interpolate_cameras
from .renderer import look_at


def camera_from_inverse(inv_cm: list[float], center=None) -> tuple[Camera, float, float, float]:
    """Eye, target (on the view's axis, level with `center` when given), up and vertical field of view,
    and the aspect and near/far, of a perspective inverse view-projection (column-major)."""
    inv = np.asarray(inv_cm, np.float64).reshape(4, 4).T

    def un(x, y, z):
        p = inv @ np.array([x, y, z, 1.0])
        return p[:3] / p[3]

    e = inv @ np.array([0.0, 0.0, 1.0, 0.0])  # the camera centre: clip (0, 0, *, 0)
    if abs(e[3]) < 1e-12 * max(1.0, float(np.abs(e[:3]).max())):
        raise ValueError("movies need the perspective 3-D view (this keyframe is orthographic)")
    eye = e[:3] / e[3]
    n0, f0 = un(0, 0, -1), un(0, 0, 1)
    fwd = f0 - n0
    fwd /= np.linalg.norm(fwd)
    top, right = un(0, 1, -1), un(1, 0, -1)
    near = float(np.linalg.norm(n0 - eye))
    far = float(np.linalg.norm(f0 - eye))
    up = top - n0
    up -= fwd * (up @ fwd)
    half_h = float(np.linalg.norm(up))
    up /= half_h
    half_w = float(np.linalg.norm(right - n0))
    fovy = float(np.degrees(2 * np.arctan(half_h / near)))
    # The target: the point the view orbits (the viewer's position), when given, else the near/far geometric mean.
    if center is not None:
        c = np.asarray(center, np.float64)
        target = eye + fwd * float(max((c - eye) @ fwd, near))
    else:
        target = eye + fwd * float(np.sqrt(near * far))
    return Camera(eye, target, up, fovy), half_w / half_h, near, far


def reshaped(inv_cm: list[float], aspect: float, center=None) -> list[float]:
    """The same camera (eye, target, up, vertical field of view) at another aspect, column-major."""
    cam, _, near, far = camera_from_inverse(inv_cm, center)
    vp = look_at(cam.eye, cam.target, cam.up, cam.fovy, aspect, near, far)
    return np.linalg.inv(vp).T.ravel().tolist()


def rotation_count(degrees: float, step: float) -> int:
    """How many frames a turn of `degrees` by `step` has (a full circle leaves out its last, the first again)."""
    if step <= 0 or degrees <= 0:
        raise ValueError("step and degrees must be positive")
    return int(np.floor(degrees / step + 1e-9)) + (0 if abs(degrees - 360) < 1e-9 else 1)


def keyframe_count(keyframes: list[dict[str, Any]], fps: int) -> int:
    """How many frames the keyframes make at `fps` (frames_for's count)."""
    times = [float(k.get("time", 0)) for k in keyframes]
    return 1 if len(times) < 2 else max(1, int(round((max(times) - min(times)) * fps)) + 1)


def rotation_frames(view: dict[str, Any], axis: Any, degrees: float, step: float, aspect: float | None = None) -> list[dict[str, Any]]:
    """Views turning about the view's orbit centre, by `step` degrees up to `degrees` (360: a full
    circle, 180: half): about the camera's up axis ("vertical"), its right axis ("horizontal"), or a direction
    in the world ([x, y, z]: a specimen's own axis, whatever the camera's tilt)."""
    n = rotation_count(degrees, step)
    cam, asp, near, far = camera_from_inverse(view["inv_view_projection"], view.get("orbit_center"))
    centre = np.asarray(view.get("orbit_center") or cam.target, np.float64)
    off = cam.eye - centre
    fwd = cam.target - cam.eye
    fwd /= np.linalg.norm(fwd)
    right = np.cross(fwd, cam.up)
    right /= np.linalg.norm(right)
    if isinstance(axis, (list, tuple)) and len(axis) == 3:
        k = np.asarray(axis, np.float64)
        if not np.linalg.norm(k) > 0:
            raise ValueError("rotation.axis: a direction of length above 0")
        k = k / np.linalg.norm(k)
    elif axis in ("vertical", "horizontal"):
        k = cam.up / np.linalg.norm(cam.up) if axis == "vertical" else right
    else:
        raise ValueError('rotation.axis: "vertical", "horizontal" or [x, y, z]')
    out = []
    for i in range(n):
        t = np.radians(i * step)
        # Rodrigues' rotation of the eye's offset and the up vector about k.
        rot = lambda v: v * np.cos(t) + np.cross(k, v) * np.sin(t) + k * (k @ v) * (1 - np.cos(t))  # noqa: E731
        eye, up = centre + rot(off), rot(cam.up)
        vp = look_at(eye, centre, up, cam.fovy, aspect or asp, near, far)
        v = dict(view)
        v["inv_view_projection"] = np.linalg.inv(vp).T.ravel().tolist()
        out.append(v)
    return out


#: How layers switched on or off between keyframes (and their settings) change on the way to the next keyframe:
#: "smooth" fades eased in and out, "linear" fades evenly, "midpoint" switches halfway, "cut" switches at the next
#: keyframe (the earlier keyframe's until then).
BLENDS = ("smooth", "linear", "midpoint", "cut")
DEFAULT_BLEND = "smooth"
#: The objects' surfaces and tint, and the labels' tint, where a view does not say (as the service takes them).
OBJECT_SURFACE, OBJECT_MIX, LABEL_MIX = 0.3, 0.0, 1.0
#: A movie plan's format: a movie's request, with its scene.
PLAN_FORMAT = "ngplatform-movie"
#: In a folder of frames (render --into): what they are of.
FRAMES_FILE = "movie.json"
FRAMES_FORMAT = "ngplatform-movie-frames"
PLAN_VERSION = 1


def blend_spec(b: Any) -> tuple[str, float, float]:
    """A blend as given (none: the default): a name from BLENDS, or {"mode", "start", "end"}, where the change
    happens between start and end, parts (0 to 1) of the way from one keyframe to the next."""
    if b is None:
        return DEFAULT_BLEND, 0.0, 1.0
    if isinstance(b, str):
        mode, start, end = b, 0.0, 1.0
    elif isinstance(b, dict):
        mode = b.get("mode", DEFAULT_BLEND)
        try:
            start, end = float(b.get("start", 0.0)), float(b.get("end", 1.0))
        except (TypeError, ValueError):
            raise ValueError("blend: start and end are numbers from 0 to 1") from None
    else:
        raise ValueError(f"blend: one of {', '.join(BLENDS)}, or {{mode, start, end}}")
    if mode not in BLENDS:
        raise ValueError(f"blend: one of {', '.join(BLENDS)} (not {mode!r})")
    if not 0.0 <= start < end <= 1.0:
        raise ValueError("blend: 0 <= start < end <= 1")
    return str(mode), start, end


def blend_weight(u: float, spec: tuple[str, float, float]) -> float:
    """How far (0: the earlier keyframe's, 1: the next's) the layers have changed `u` of the way between two keyframes."""
    mode, start, end = spec
    if mode == "cut":
        return 1.0 if u >= 1.0 else 0.0
    s = min(1.0, max(0.0, (u - start) / (end - start)))
    if mode == "midpoint":
        return 1.0 if s >= 0.5 else 0.0
    if mode == "linear":
        return s
    return s * s * (3.0 - 2.0 * s)


def _shown(part: Any, missing: bool) -> bool:
    """Whether a view shows a layer: its "show" (default true), or `missing` when the view leaves the layer out (as
    the service reads it: no labels, the objects shown)."""
    return bool(part.get("show", True)) if isinstance(part, dict) else (missing if part is None else False)


def _num(part: Any, key: str, default: float) -> float:
    return float(part.get(key, default)) if isinstance(part, dict) else default


def _colours(a: Any, b: Any, w: float) -> Any:
    """Colours by id (lists of numbers): those both give blended, the others as the one that gives them."""
    if not isinstance(a, dict) or not isinstance(b, dict):
        return a if w < 0.5 else b
    return {k: (_lerp(a[k], b[k], w) if k in a and k in b else (a[k] if k in a else b[k])) for k in {**a, **b}}


def _ends(a: Any, b: Any, w: float) -> Any:
    """A layer as one keyframe gives it: `a` at 0, `b` at 1, else the nearer."""
    return a if w < 0.5 else b


def blend_volume(a: dict[str, Any], b: dict[str, Any], w: float) -> dict[str, Any] | None:
    """The image between two views (shown, at an opacity): None when neither says."""
    va, vb = a.get("volume"), b.get("volume")
    if w <= 0.0 or w >= 1.0 or va is None and vb is None:
        return _ends(va, vb, w)
    op = lambda v: (min(1.0, max(0.0, _num(v, "opacity", 1.0))) if _shown(v, True) else 0.0)  # noqa: E731
    o = op(va) + (op(vb) - op(va)) * w
    return {**((vb if w >= 0.5 else va) or {}), "show": o > 0.0, "opacity": o}


def blend_labels(a: dict[str, Any], b: dict[str, Any], w: float) -> dict[str, Any] | None:
    """The labels between two views: their tint, and each region hidden in either faded (`alphas`)."""
    la, lb = a.get("labels"), b.get("labels")
    on_a, on_b = _shown(la, False), _shown(lb, False)
    if w <= 0.0 or w >= 1.0 or not on_a and not on_b:
        return _ends(la, lb, w)
    # What cannot be blended (the regions left in place by cuts), from the keyframe nearer that shows them.
    base = lb if on_b and (w >= 0.5 or not on_a) else la
    mix = (_num(la, "mix", LABEL_MIX) if on_a else 0.0) * (1 - w) + (_num(lb, "mix", LABEL_MIX) if on_b else 0.0) * w
    hid_a = {int(k) for k in (la.get("hidden") or [])} if on_a else set()
    hid_b = {int(k) for k in (lb.get("hidden") or [])} if on_b else set()
    alphas = {str(k): (0.0 if k in hid_a else 1.0) * (1 - w) + (0.0 if k in hid_b else 1.0) * w for k in sorted(hid_a | hid_b)}
    out = {**base, "show": True, "mix": mix, "hidden": [], "alphas": alphas}
    if on_a and on_b and (la.get("colors") or lb.get("colors")):
        out["colors"] = _colours(la.get("colors"), lb.get("colors"), w)
    return out


def blend_objects(a: dict[str, Any], b: dict[str, Any], w: float) -> dict[str, Any] | None:
    """The objects between two views: their surfaces and tint faded; the image within them drawn as the nearer
    keyframe that shows them says (from halfway to one that does not)."""
    oa, ob = a.get("objects"), b.get("objects")
    on_a, on_b = _shown(oa, True), _shown(ob, True)
    if w <= 0.0 or w >= 1.0 or not on_a and not on_b or oa is None and ob is None:
        return _ends(oa, ob, w)
    base = (ob if on_b and (w >= 0.5 or not on_a) else oa) or {}
    surface = (_num(oa, "surface", OBJECT_SURFACE) if on_a else 0.0) * (1 - w) + (_num(ob, "surface", OBJECT_SURFACE) if on_b else 0.0) * w
    mix = (_num(oa, "mix", OBJECT_MIX) if on_a else 0.0) * (1 - w) + (_num(ob, "mix", OBJECT_MIX) if on_b else 0.0) * w
    image = bool(base.get("image", True)) and ((on_a and on_b) or (w >= 0.5) == on_b)
    out = {**base, "show": True, "surface": surface, "mix": mix, "image": image}
    if on_a and on_b and (oa.get("colors") or ob.get("colors")):
        out["colors"] = _colours(oa.get("colors"), ob.get("colors"), w)
    return out


def blend_layers(a: dict[str, Any], b: dict[str, Any], w: float) -> dict[str, Any]:
    """The layers of a view `w` of the way (as blend_weight gives it) from view `a` to view `b`: each key's value, None
    where the view leaves the layer out (0: `a`'s own, 1: `b`'s)."""
    return {key: f(a, b, w) for key, f in (("volume", blend_volume), ("labels", blend_labels), ("objects", blend_objects))}


def _lerp(a, b, u):
    if isinstance(a, (int, float)) and isinstance(b, (int, float)) and not isinstance(a, bool):
        return a + (b - a) * u
    if isinstance(a, list) and isinstance(b, list) and len(a) == len(b):
        return [_lerp(x, y, u) for x, y in zip(a, b)]
    if isinstance(a, dict) and isinstance(b, dict):
        return {k: (_lerp(a[k], b[k], u) if k in b else a[k]) for k in a}
    return a


def frames_for(keyframes: list[dict[str, Any]], fps: int, easing: str = "smooth", aspect: float | None = None,
               blend: Any = None) -> list[dict[str, Any]]:
    """The view of every frame, at `aspect` (the movie's width / height; the keyframes' own by default);
    `easing` "smooth" slows the camera into and out of each keyframe, "linear" does not; `blend` (blend_spec), how
    layers switched on or off change, unless the earlier keyframe gives its own."""
    kf = sorted(keyframes, key=lambda k: float(k.get("time", 0)))
    if len(kf) == 1:
        return [kf[0]["view"]]
    t0 = float(kf[0].get("time", 0))
    n = keyframe_count(kf, fps)
    cams = [camera_from_inverse(k["view"]["inv_view_projection"], k["view"].get("orbit_center")) for k in kf]
    out = []
    for i in range(n):
        t = t0 + i / fps
        j = max(0, min(len(kf) - 2, int(np.searchsorted([float(k.get("time", 0)) for k in kf], t, side="right")) - 1))
        a, b = kf[j], kf[j + 1]
        ta, tb = float(a.get("time", 0)), float(b.get("time", 0))
        u = 0.0 if tb <= ta else min(1.0, max(0.0, (t - ta) / (tb - ta)))
        (ca, asp, na, fa), (cb, _, nb, fb) = cams[j], cams[j + 1]
        cam = interpolate_cameras(ca, cb, u, ease=easing != "linear")
        near = na + (nb - na) * u
        far = fa + (fb - fa) * u
        vp = look_at(cam.eye, cam.target, cam.up, cam.fovy, aspect or asp, near, far)
        view = dict(a["view"])
        for k in ("overrides", "light", "aperture", "focus", "clips", "boxes", "environment"):
            if k in a["view"] and k in b["view"]:
                view[k] = _lerp(a["view"][k], b["view"][k], u)
        for k, v in blend_layers(a["view"], b["view"], blend_weight(u, blend_spec(a.get("blend", blend)))).items():
            if v is None:
                view.pop(k, None)
            else:
                view[k] = v
        view["inv_view_projection"] = np.linalg.inv(vp).T.ravel().tolist()
        out.append(view)
    return out


# ------------------------------------------------------------------ movie plans

def read_plan(source: str | Path | dict[str, Any]) -> dict[str, Any]:
    """A movie plan (a file's path, or its JSON read), checked: its format and version, a scene with an image (or a
    Zarr Vectors store alone), and keyframes. A ValueError says what is wrong."""
    if isinstance(source, dict):
        plan = source
    else:
        try:
            plan = json.loads(Path(source).read_text())
        except (OSError, json.JSONDecodeError) as e:
            raise ValueError(f"{source}: not read as JSON ({e})") from None
    if not isinstance(plan, dict) or plan.get("format") != PLAN_FORMAT:
        raise ValueError(f"not a movie plan (its format is not {PLAN_FORMAT!r})")
    version = plan.get("version", 1)
    if not isinstance(version, int) or version > PLAN_VERSION:
        raise ValueError(f"a movie plan of version {version}, newer than this render computer reads ({PLAN_VERSION}): update it")
    scene = plan.get("scene")
    if not isinstance(scene, dict) or not (scene.get("volume") or {}).get("url"):
        raise ValueError("the plan has no scene to open (scene.volume.url)")
    keyframes = plan.get("keyframes")
    if not isinstance(keyframes, list) or not keyframes or not all(isinstance(k, dict) and isinstance(k.get("view"), dict) for k in keyframes):
        raise ValueError("the plan has no keyframes (a list of {time, view})")
    if not isinstance(plan.get("movie", {}), dict):
        raise ValueError("the plan's movie: {fps, width, height, samples, easing, blend, name, format}")
    for b in [plan.get("movie", {}).get("blend")] + [k.get("blend") for k in keyframes]:
        blend_spec(b)
    return plan


def plan_request(plan: dict[str, Any]) -> dict[str, Any]:
    """A plan's movie as the service takes it (POST .../movies): its settings and keyframes."""
    return {**(plan.get("movie") or {}), "keyframes": plan["keyframes"]}


def _source_note(url: str) -> str | None:
    """Why a store may not be read on this computer, or None."""
    u = url.strip()
    if u.startswith(("http://", "https://", "gs://", "s3://", "objects:")):
        return None
    p = Path(u.removeprefix("file://")).expanduser()
    return None if p.exists() else f"{u}: not found on this computer (a store on the computer that made the plan must be here too, at the same path)"


def _layers(view: dict[str, Any]) -> dict[str, Any]:
    """What a view shows of each layer, for saying what changes."""
    lab = view.get("labels")
    return {
        "image": _shown(view.get("volume"), True),
        "labels": _shown(lab, False),
        "hidden regions": sorted(int(k) for k in (lab.get("hidden") or [])) if _shown(lab, False) else [],
        "objects": _shown(view.get("objects"), True),
    }


def plan_summary(plan: dict[str, Any]) -> list[str]:
    """What a plan makes, in lines: the movie, the scene's stores, and each step between keyframes (its time, blend
    and what layers it switches)."""
    kf = sorted(plan["keyframes"], key=lambda k: float(k.get("time", 0)))
    m = plan.get("movie") or {}
    fps = int(m.get("fps", 25))
    rot = m.get("rotation")
    frames = rotation_count(float(rot.get("degrees", 360)), float(rot.get("step", 2))) if rot else keyframe_count(kf, fps)
    lines = [f"{m.get('name') or 'movie'}: {frames} frames ({frames / fps:.1f} s at {fps} fps), "
             f"{m.get('width', 1280)} x {m.get('height', 720)}, {m.get('samples', 256)} samples a pixel"]
    scene = plan["scene"]
    for part in ("volume", "labels", "objects"):
        url = (scene.get(part) or {}).get("url")
        if url:
            note = _source_note(str(url))
            lines.append(f"  {part}: {url}" + (f"  (!) {note}" if note else ""))
    default = blend_spec(m.get("blend"))
    for a, b in zip(kf, kf[1:]):
        la, lb = _layers(a["view"]), _layers(b["view"])
        spec = blend_spec(a.get("blend")) if a.get("blend") is not None else default
        changes = []
        for k in ("image", "labels", "objects"):
            if la[k] != lb[k]:
                changes.append(f"{k} {'on' if lb[k] else 'off'}")
        shown, gone = set(la["hidden regions"]) - set(lb["hidden regions"]), set(lb["hidden regions"]) - set(la["hidden regions"])
        if shown:
            changes.append(f"regions {', '.join(map(str, sorted(shown)))} shown")
        if gone:
            changes.append(f"regions {', '.join(map(str, sorted(gone)))} hidden")
        how = spec[0] if spec[1:] == (0.0, 1.0) else f"{spec[0]} from {spec[1]:g} to {spec[2]:g} of the way"
        lines.append(f"  {float(a.get('time', 0)):g} s -> {float(b.get('time', 0)):g} s: {'; '.join(changes) or 'no layer switched'} ({how})")
    return lines


def part_frames(frames: int, part: int, parts: int) -> range:
    """The frames (from 0) of part `part` (from 1) of `parts`: frames in a row, which share the most of what is read."""
    if not 1 <= parts <= frames:
        raise ValueError(f"a movie of {frames} frames is 1 to {frames} parts, not {parts}")
    if not 1 <= part <= parts:
        raise ValueError(f"there is no part {part} of {parts}")
    return range(frames * (part - 1) // parts, frames * part // parts)


def made_of(plan: dict[str, Any], voxels: int | None, streaming: float | None) -> str:
    """A digest of all that decides a movie's pictures. Not its name, nor how much memory its pages may take."""
    movie = {k: v for k, v in (plan.get("movie") or {}).items() if k not in ("name", "format", "crf")}
    what = [plan.get("scene"), plan.get("keyframes"), movie, voxels, streaming is not None]
    return hashlib.sha256(json.dumps(what, sort_keys=True).encode()).hexdigest()


def _frames_made(folder: Path) -> dict[str, Any] | None:
    """What the frames in a folder are of (its FRAMES_FILE), or None."""
    try:
        made = json.loads((folder / FRAMES_FILE).read_text())
    except (OSError, json.JSONDecodeError):
        return None
    return made if isinstance(made, dict) and made.get("format") == FRAMES_FORMAT else None


def frames_folder(folder: Path, made: dict[str, Any]) -> Path:
    """The folder for the frames of the movie `made` describes, made if need be. Several parts may ask at once: the
    first says what the folder is for, and the others find the same there. A ValueError when it is another movie's, or
    holds other files."""
    folder.mkdir(parents=True, exist_ok=True)
    if not (folder / FRAMES_FILE).exists():
        # A frame is written only after FRAMES_FILE: anything here without one is not ours (looked for again, for another
        # part may have written it since).
        if any(not f.name.startswith(".") for f in folder.iterdir()) and not (folder / FRAMES_FILE).exists():
            raise ValueError(f"{folder} holds other files: choose a new folder")
        fd, mine = tempfile.mkstemp(prefix=".movie-", dir=folder)
        with os.fdopen(fd, "w") as f:
            json.dump({**made, "format": FRAMES_FORMAT, "version": 1}, f, indent=1)
        os.chmod(mine, 0o666 & ~_umask())
        try:
            os.link(mine, folder / FRAMES_FILE)  # never over another part's
        except FileExistsError:
            pass
        finally:
            os.unlink(mine)
    there = _frames_made(folder)
    if there is None or there.get("made_of") != made["made_of"]:
        raise ValueError(f"{folder} holds the frames of another movie, or of this one with other settings: choose a new folder")
    return folder


def _umask() -> int:
    now = os.umask(0)
    os.umask(now)
    return now


def _ranges(numbers: list[int]) -> str:
    """1, 2, 3, 7 as "1-3, 7"."""
    out: list[list[int]] = []
    for n in numbers:
        if out and n == out[-1][1] + 1:
            out[-1][1] = n
        else:
            out.append([n, n])
    return ", ".join(str(a) if a == b else f"{a}-{b}" for a, b in out)


def encoding(ffmpeg: str, frames: Path, fps: int, crf: int, out: Path) -> list[str]:
    """The ffmpeg command for an MP4 (H.264, which needs even sides) of numbered frames."""
    return [ffmpeg, "-y", "-loglevel", "error", "-framerate", str(fps), "-i", str(frames / "%05d.png"),
            "-vf", "crop=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", str(crf), str(out)]


def join(folder: Path, out: Path | None = None) -> Path:
    """The MP4 of a folder of frames (`render --into`), once every one is drawn; the frames stay. A RuntimeError says
    which are missing, or why it failed."""
    from PIL import Image

    made = _frames_made(folder)
    if made is None:
        raise RuntimeError(f"{folder} is not a folder of movie frames (it has no {FRAMES_FILE})")
    n, size = int(made["frames"]), (int(made["width"]), int(made["height"]))
    missing = [i + 1 for i in range(n) if not (folder / f"{i:05d}.png").is_file()]
    if missing:
        raise RuntimeError(f"{len(missing)} of {n} frames are not drawn yet: {_ranges(missing)}. Render again into the same folder: only these are drawn")
    for i in range(n):
        try:
            with Image.open(folder / f"{i:05d}.png") as im:
                ok = im.size == size
        except OSError:
            ok = False
        if not ok:
            raise RuntimeError(f"frame {i + 1} is not a whole picture of {size[0]} x {size[1]}: delete {i:05d}.png and render again into the same folder")
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        raise RuntimeError("ffmpeg is not on this computer: join the folder on one that has it")
    out = out or folder.parent / f"{made.get('name') or 'movie'}.mp4"
    out.parent.mkdir(parents=True, exist_ok=True)
    # Under its own name only once it is whole.
    part = out.with_name(f".{out.stem}.{os.getpid()}.mp4")
    try:
        r = subprocess.run(encoding(ffmpeg, folder, int(made["fps"]), int(made["crf"]), part), stdin=subprocess.DEVNULL, capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError(f"ffmpeg ended with {r.returncode}: {r.stderr.strip()[-800:] or 'no message'}")
        part.replace(out)
    finally:
        part.unlink(missing_ok=True)
    return out


def render_plan(plan: dict[str, Any], out: Path, device: int = 0, gpu_budget: str | None = None, voxels: int | None = None,
                say=print, streaming: float | None = None, first_frame: int = 1, part: tuple[int, int] | None = None) -> Path:
    """Renders a movie plan on this computer, as the render service would (its scene opened as a session, then the
    movie as a job), and puts the MP4 (or the folder of PNG frames) at `out`. With `streaming` (GB of GPU memory for
    the pages; 0: a share of what the budget has free), the finer levels are streamed for every frame (the plan's own
    scene.volume.streaming otherwise). From `first_frame` (counted from 1) the frames before it are skipped (PNG
    frames only: to go on with a movie stopped part way, its frames keeping their numbers). With `part` (k of n; (1, 1)
    is all) `out` is a folder that keeps each PNG frame as it is drawn, and only frames not there yet are drawn. A
    RuntimeError says why it failed."""
    from . import server
    from .gpu import Gpu, free_memory, parse_budget

    movie_spec = {k: v for k, v in plan_request(plan).items() if k != "output"}
    if first_frame > 1:
        if (plan.get("movie") or {}).get("format", "mp4") != "png":
            raise RuntimeError("a later first frame needs PNG frames (--format png)")
        movie_spec["first_frame"] = int(first_frame) - 1
    ffmpeg = shutil.which("ffmpeg")
    try:
        spec = server.session_spec(json.loads(json.dumps(plan["scene"])))
        mplan = server.movie_plan(movie_spec, ffmpeg)
    except server.BadRequest as e:
        raise RuntimeError(str(e)) from None
    for store in ("volume", "labels", "objects"):
        url = (spec.get(store) or {}).get("url")
        note = _source_note(str(url)) if url and not server.objects_only(spec) else None
        if note:
            raise RuntimeError(note)
    wanted: set[int] | None = None
    if part is not None:
        try:
            mine = part_frames(mplan["frames"], *part)
            frames_folder(out, {**{k: mplan[k] for k in ("frames", "fps", "width", "height", "crf")}, "name": file_name(plan), "made_of": made_of(plan, voxels, streaming)})
        except ValueError as e:
            raise RuntimeError(str(e)) from None
        wanted = {i for i in mine if not (out / f"{i:05d}.png").is_file()}
        say(f"part {part[0]} of {part[1]}: frames {mine[0] + 1} to {mine[-1] + 1}, {len(mine) - len(wanted)} drawn already")
        if not wanted:
            return out
    if voxels:
        spec["volume"]["budget"] = int(voxels)
    if streaming is not None:
        try:
            spec["volume"]["streaming"] = server.streaming_spec({"gpu_bytes": int(streaming * 2**30)} if streaming > 0 else {})
        except server.BadRequest as e:
            raise RuntimeError(str(e)) from None
        if spec["volume"].get("cylinder"):
            raise RuntimeError("streaming cannot be combined with the plan's jar cut (scene.volume.cylinder)")
    # A movie draws the level read whole: no finer detail is read beside it.
    spec["volume"]["detail_budget"] = 0
    free = free_memory(device)[0]
    gpu = Gpu(device, parse_budget(gpu_budget, free) if gpu_budget or free else None)
    if spec["volume"].get("streaming"):
        # The pages' share of the memory, as the service reckons it: without it they get the least there is, and every
        # frame is drawn in many small tiles.
        server.session_need(spec, gpu)
    session = server.Session("plan", spec, device, gpu)
    job = None
    work = Path(tempfile.mkdtemp(prefix=".movie-", dir=None if part is not None else out.parent))
    try:
        last = ""
        while session.status == "loading":
            msg = f"opening the scene: {session.message} ({session.progress:.0%})"
            if msg != last:
                say(msg)
                last = msg
            time.sleep(0.5)
        if session.status != "ready":
            raise RuntimeError(f"the scene did not open: {session.error or session.message}")
        say(f"scene open: {session.message}")
        job = server.Movie("plan", session, movie_spec, mplan, work, ffmpeg)
        if part is not None:
            job.into, job.wanted = out, wanted
        done = threading.Event()

        told = 0

        def tell_frames() -> None:
            """A line for each frame drawn since: when it was done (GMT), its time and its pages."""
            nonlocal told
            fp = list(job.frame_pages)
            for f in fp[told:]:
                say(f"{time.strftime('%H:%M:%S', time.gmtime())} GMT frame {f['frame'] + 1}: {f['seconds']} s (find "
                    f"{f['find_s']} s, {f.get('rounds')} rounds), pages asked {f['asked'] or 0:,}, loaded {f['loaded']:,}, "
                    f"tiles {f['tiles']}, pixels taken again {f.get('redone_pixels') or 0:,}, misses left {f['misses']}")
            told = len(fp)

        def report() -> None:
            # A line a frame, and the job's other messages but its samples counting up.
            last, within_at = "", time.time()
            while not done.wait(2.0):
                tell_frames()
                # What a frame is doing changes every second or two: said once a minute, so a long movie's log stays short.
                within = "pages" in job.message
                if within and time.time() - within_at < 60:
                    continue
                within_at = time.time() if within else within_at
                if job.message != last and not job.message.endswith(" samples"):
                    say(f"{time.strftime('%H:%M:%S', time.gmtime())} GMT {job.message} ({job.progress:.0%})")
                last = job.message

        teller = threading.Thread(target=report, daemon=True)
        teller.start()
        try:
            job.run()
        finally:
            done.set()
            teller.join(5)
            tell_frames()
        if job.status != "done" or job.file is None:
            raise RuntimeError(job.error or job.status)
        say(job.message)
        if job.frame_pages:
            fp = job.frame_pages
            later = fp[1:] or fp
            say(f"pages: frame 1 loaded {fp[0]['loaded']:,}; later frames loaded {min(f['loaded'] for f in later):,} to "
                f"{max(f['loaded'] for f in later):,} (mean {sum(f['loaded'] for f in later) / len(later):,.0f}); "
                f"{max(f['tiles'] or 1 for f in fp)} tiles at most")
        if part is not None:
            return out
        if out.exists():
            shutil.rmtree(out) if out.is_dir() else out.unlink()
        shutil.move(str(job.file), str(out))
        return out
    except KeyboardInterrupt:
        if job is not None:
            job.cancel()
        raise
    finally:
        session.close()
        shutil.rmtree(work, ignore_errors=True)


def file_name(plan: dict[str, Any]) -> str:
    """The movie's name, as a file's."""
    return "".join(ch if ch.isalnum() or ch in "-_." else "-" for ch in str((plan.get("movie") or {}).get("name") or "movie"))


def _part(text: str) -> tuple[int, int]:
    k, slash, n = text.partition("/")
    if not (slash and k.isdigit() and n.isdigit()):
        raise argparse.ArgumentTypeError(f"a part is K/N, such as 2/8 (not {text!r})")
    return int(k), int(n)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m ngplatform_render.movie",
                                description="Movie plans (Save plan in ngplatform's Movie card): check one, or render it on this computer's GPU.")
    sub = p.add_subparsers(dest="command", required=True)
    c = sub.add_parser("check", help="say what a plan makes, and whether its stores can be read here")
    c.add_argument("plan")
    r = sub.add_parser("render", help="render a plan to an MP4 (or a folder of PNG frames)")
    r.add_argument("plan")
    r.add_argument("--out", help="the MP4 (or, with --format png, the folder) to write (default: the plan's name, here)")
    r.add_argument("--format", choices=("mp4", "png"), help="mp4 (needs ffmpeg) or png frames (default: the plan's, else mp4)")
    r.add_argument("--device", type=int, default=0, help="the CUDA device (after CUDA_VISIBLE_DEVICES)")
    r.add_argument("--gpu-budget", metavar="SIZE", help="the GPU memory it may take: bytes (24G) or a part of what is free (0.8, the default)")
    r.add_argument("--voxels", type=float, help="the voxels of the image to read whole (default: the plan's): more is finer, and needs more GPU memory")
    r.add_argument("--samples", type=int, help="samples a pixel (default: the plan's)")
    r.add_argument("--streaming", type=float, metavar="GB", nargs="?", const=0.0,
                   help="stream the finer levels for every frame, in pages within GB of GPU memory (no value, or 0: a share of what is free)")
    r.add_argument("--from-frame", type=int, default=1, metavar="N",
                   help="start at frame N (from 1; PNG frames only), to go on with a movie stopped part way")
    r.add_argument("--into", metavar="FOLDER",
                   help="keep each PNG frame here as it is drawn, and draw only those not there yet: run it again to go on with a movie "
                        "stopped part way; then `join` makes the MP4")
    r.add_argument("--part", type=_part, metavar="K/N", help="with --into: draw part K of N only, each on a GPU of its own")
    r.add_argument("--detail-ratio", type=float, metavar="R",
                   help="streamed detail: each sample reads the finest level whose voxel is at least R of its footprint "
                        "(default 0.7; 1: no finer than the pixel, fewer pages, a little softer)")
    r.add_argument("--blend", help=f"how layers switched on or off change between keyframes: {', '.join(BLENDS)} (default: the plan's, else {DEFAULT_BLEND})")
    j = sub.add_parser("join", help="make the MP4 of a folder of frames drawn with render --into (needs ffmpeg, no GPU)")
    j.add_argument("folder")
    j.add_argument("--out", help="the MP4 to write (default: the movie's name, beside the folder)")
    args = p.parse_args(argv)
    if args.command == "render":
        if args.part and not args.into:
            p.error("--part needs --into")
        if args.into and (args.out or args.format == "mp4" or args.from_frame != 1):
            p.error("--into keeps PNG frames, and goes on by itself: no --out, --format mp4 or --from-frame beside it")
    try:
        if args.command == "join":
            print(f"written: {join(Path(args.folder).expanduser().resolve(), Path(args.out).expanduser().resolve() if args.out else None)}")
            return 0
        plan = read_plan(args.plan)
        if args.command == "check":
            print("\n".join(plan_summary(plan)))
            return 0
        movie = dict(plan.get("movie") or {})
        if args.format or args.into:
            movie["format"] = args.format or "png"
        if args.samples:
            movie["samples"] = args.samples
        if args.blend:
            blend_spec(args.blend)
            movie["blend"] = args.blend
        plan = {**plan, "movie": movie}
        if args.detail_ratio is not None:
            plan["keyframes"] = [{**k, "view": {**k["view"], "detail_ratio": args.detail_ratio}} for k in plan["keyframes"]]
        fmt = movie.get("format", "mp4")
        name = file_name(plan)
        out = Path(args.into or args.out or (name if fmt == "png" else f"{name}.mp4")).expanduser().resolve()
        out.parent.mkdir(parents=True, exist_ok=True)
        print("\n".join(plan_summary(plan)), flush=True)
        if args.into:
            # A scheduler's stop, as Ctrl+C: what is drawn stays, and the rest is cleared up.
            signal.signal(signal.SIGTERM, _stop)
        made = render_plan(plan, out, args.device, args.gpu_budget, int(args.voxels) if args.voxels else None,
                           say=lambda m: print(m, flush=True), streaming=args.streaming, first_frame=args.from_frame,
                           part=(args.part or (1, 1)) if args.into else None)
        print(f"written: {made}")
        return 0
    except (ValueError, RuntimeError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("stopped" + (": the frames drawn are kept, and the same command goes on from them" if getattr(args, "into", None) else ""), file=sys.stderr)
        return 130


def _stop(*_: Any) -> None:
    raise KeyboardInterrupt


if __name__ == "__main__":
    raise SystemExit(main())
