"""How a movie moves between its keyframes: one smooth curve for each thing that changes.

A keyframe says where everything is at a time. In between, the camera, the cuts, the crops and every number of the look
follow curves that pass through each keyframe at its time and do not stop there: the speed on the way in is the speed on
the way out. Nothing passes a keyframe's value and comes back, unless the next keyframe asks for it.

* The camera turns about its target by the shortest turn between two keyframes' orientations, so two views turned about
  one axis stay turned about it (half a turn goes round the specimen, not over it). Its distance changes by equal
  factors, and its target moves at a steady speed on screen, so a zoom flies to its end.
* A cut (clip plane) moves along and turns with its normal. One that a keyframe does not have waits just outside the
  specimen, so it drifts in or out through it. Crop boxes open and close alike.
* What cannot be in between (a layer shown or not, another preset or light map) is drawn both ways and dissolved
  (movie.frames_for).

plugins/anatomical-rendering/movie_motion.ts is the same for movies made in the browser; both are checked against
tests/movie_motion.json.
"""

from __future__ import annotations

from typing import Any, Sequence

import numpy as np

#: A cut whose normal turns further than this between two keyframes is two cuts: one leaves, the other comes.
SAME_CUT_DEGREES = 120.0
#: A cut without an id is taken for the last keyframe's whose normal is within this of its own.
LIKE_CUT_DEGREES = 60.0
#: Turns this near half a circle could go either way: they go on as the turn before them went.
HALF_TURN_DEGREES = 1.0


def eased(u: float, k: int, stretches: int) -> float:
    """How far along stretch `k` of so many between keyframes: at rest where the movie starts and ends, and as fast on
    one side of a keyframe as on the other."""
    if stretches == 1:
        return u * u * (3 - 2 * u)
    # The speed where the first and last stretches meet the others, in the stretch's mean speeds: where the two meet each
    # other, the fastest of the movie, so it does not slow in the middle.
    c = 1.5 if stretches == 2 else 1.0
    start = lambda x: x * x * (3 - c + (c - 2) * x)  # noqa: E731
    if k == 0:
        return start(u)
    if k == stretches - 1:
        return 1 - start(1 - u)
    return u


def speed_at(before: np.ndarray, after: np.ndarray, h0: float, h1: float) -> np.ndarray:
    """The speed at a keyframe, from the mean speeds before and after it (over times h0 and h1): between them, never
    against either, and at most three times the slower, so the curve does not pass the keyframe and turn back."""
    n0, n1 = float(np.linalg.norm(before)), float(np.linalg.norm(after))
    if n0 == 0 or n1 == 0:
        return np.zeros_like(before)
    m = (before * h1 + after * h0) / (h0 + h1)
    for way in (before / n0, after / n1):
        m = m - min(0.0, float(m @ way)) * way
    n = float(np.linalg.norm(m))
    most = 3 * min(n0, n1)
    return m * (most / n) if n > most else m


def speeds(times: Sequence[float], slopes: Sequence[np.ndarray | None]) -> list[tuple[np.ndarray, np.ndarray] | None]:
    """For each stretch, the speeds at its start and end, from every stretch's mean speed (None: not joined)."""
    def at(i: int, own: np.ndarray) -> np.ndarray:
        if i <= 0 or i >= len(slopes) or slopes[i - 1] is None or slopes[i] is None:
            return own
        return speed_at(slopes[i - 1], slopes[i], times[i] - times[i - 1], times[i + 1] - times[i])

    return [None if s is None else (at(k, s), at(k + 1, s)) for k, s in enumerate(slopes)]


class Track:
    """Numbers along the keyframes (each on its own; `together`: as one vector). `values` may leave a keyframe out
    (None); `joined` says which stretches are gone along. Elsewhere, and between equal times, the value holds."""

    def __init__(self, times: Sequence[float], values: Sequence[Any], joined: Sequence[bool] | None = None, together: bool = False):
        self.times = [float(t) for t in times]
        self.values = [None if v is None else np.atleast_1d(np.asarray(v, np.float64)) for v in values]
        n = len(self.times)
        self.slopes: list[np.ndarray | None] = []
        for k in range(n - 1):
            a, b, h = self.values[k], self.values[k + 1], self.times[k + 1] - self.times[k]
            ok = a is not None and b is not None and h > 0 and a.shape == b.shape and (joined is None or joined[k])
            self.slopes.append((b - a) / h if ok else None)  # type: ignore[operator]
        if together:
            self.ends = speeds(self.times, self.slopes)
        else:
            size = max((v.size for v in self.values if v is not None), default=0)
            each = [speeds(self.times, [None if s is None else (s[i:i + 1] if i < s.size else None) for s in self.slopes]) for i in range(size)]
            self.ends = [None if s is None else (np.concatenate([each[i][k][0] for i in range(s.size)]), np.concatenate([each[i][k][1] for i in range(s.size)]))  # type: ignore[index]
                         for k, s in enumerate(self.slopes)]

    def at(self, k: int, u: float) -> np.ndarray | None:
        """The value `u` of the way along stretch `k`."""
        s, e = self.slopes[k], self.ends[k]
        if s is None or e is None:
            return self.values[k] if u < 1 else self.values[k + 1]
        h = self.times[k + 1] - self.times[k]
        return self.values[k] + h * (s * u + (e[0] - s) * u * (1 - u) ** 2 - (e[1] - s) * u * u * (1 - u))  # type: ignore[operator]


# ------------------------------------------------------------------ turning
# Quaternions as [x, y, z, w]; a turn as its axis times its angle.


def _mul(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    v = a[3] * b[:3] + b[3] * a[:3] + np.cross(a[:3], b[:3])
    return np.array([*v, a[3] * b[3] - a[:3] @ b[:3]])


def _exp(v: np.ndarray) -> np.ndarray:
    angle = float(np.linalg.norm(v))
    k = 0.5 if angle < 1e-9 else np.sin(angle / 2) / angle
    return np.array([*(v * k), np.cos(angle / 2)])


def _log(q: np.ndarray) -> np.ndarray:
    """The turn of a quaternion, by at most half a circle."""
    if q[3] < 0:
        q = -q
    s = float(np.linalg.norm(q[:3]))
    return q[:3] * (2.0 if s < 1e-12 else 2 * np.arctan2(s, q[3]) / s)


def quaternion(right: np.ndarray, up: np.ndarray, back: np.ndarray) -> np.ndarray:
    m = np.column_stack([right, up, back])
    # The largest of the four parts first, so nothing is divided by a small number.
    four = np.array([1 + m[0, 0] - m[1, 1] - m[2, 2], 1 - m[0, 0] + m[1, 1] - m[2, 2], 1 - m[0, 0] - m[1, 1] + m[2, 2], 1 + np.trace(m)])
    i = int(np.argmax(four))
    if i == 3:
        q = np.array([m[2, 1] - m[1, 2], m[0, 2] - m[2, 0], m[1, 0] - m[0, 1], four[3]])
    else:
        j, k = (i + 1) % 3, (i + 2) % 3
        q = np.zeros(4)
        q[i], q[j], q[k], q[3] = four[i], m[j, i] + m[i, j], m[k, i] + m[i, k], m[k, j] - m[j, k]
    return q / np.linalg.norm(q)


def axes(q: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Right, up and back of an orientation."""
    x, y, z, w = q / np.linalg.norm(q)
    return (np.array([1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w)]),
            np.array([2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)]),
            np.array([2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)]))


class Turning:
    """An orientation along the keyframes."""

    def __init__(self, times: Sequence[float], quaternions: Sequence[np.ndarray]):
        self.times, self.q = [float(t) for t in times], list(quaternions)
        turns = [_log(_mul(np.array([*-a[:3], a[3]]), b)) for a, b in zip(self.q, self.q[1:])]
        half = [np.pi - float(np.linalg.norm(v)) < np.radians(HALF_TURN_DEGREES) for v in turns]
        for k, v in enumerate(turns):
            if not half[k]:
                continue
            # Half a circle: on the way of the turn before (or the first after that has one), else to the camera's left.
            others = [turns[i] for i in (*range(k - 1, -1, -1), *range(k + 1, len(turns))) if (i < k or not half[i]) and np.linalg.norm(turns[i]) > 1e-6]
            way = float(v @ others[0]) if others and abs(float(v @ others[0])) > 1e-9 else float(v[1] if abs(v[1]) > 1e-6 else v[0] + v[2])
            if way < 0:
                turns[k] = v * (1 - 2 * np.pi / float(np.linalg.norm(v)))
        self.turns = turns
        slopes = [v / (b - a) if b > a else None for v, a, b in zip(turns, self.times, self.times[1:])]
        self.ends = speeds(self.times, slopes)

    def at(self, k: int, u: float) -> np.ndarray:
        if self.ends[k] is None:
            return self.q[k] if u < 1 else self.q[k + 1]
        h = self.times[k + 1] - self.times[k]
        a, b = self.ends[k][0] * h / 3, self.ends[k][1] * h / 3  # type: ignore[index]
        mid = _log(_mul(_mul(_exp(-a), _exp(self.turns[k])), _exp(-b)))
        v = 1 - u
        return _mul(_mul(_mul(self.q[k], _exp(a * (1 - v ** 3))), _exp(mid * (u * u * (3 - 2 * u)))), _exp(b * u ** 3))


class Flight:
    """The point looked at, along the keyframes, with the camera's distance from it: a steady speed on screen, whatever
    the zoom does (the point moves less, in the world, the nearer the camera is)."""

    def __init__(self, times: Sequence[float], targets: Sequence[np.ndarray], distances: Sequence[float]):
        self.times, self.targets, self.d = [float(t) for t in times], [np.asarray(t, np.float64) for t in targets], [float(d) for d in distances]
        self.log = Track(times, [np.log(d) for d in self.d])
        slopes: list[np.ndarray | None] = []
        for k in range(len(self.d) - 1):
            h, r = self.times[k + 1] - self.times[k], np.log(self.d[k + 1] / self.d[k])
            slopes.append((self.targets[k + 1] - self.targets[k]) / (h * self.d[k]) * (r / np.expm1(r) if abs(r) > 1e-9 else 1.0) if h > 0 else None)
        self.slopes, self.ends = slopes, speeds(self.times, slopes)

    def at(self, k: int, u: float) -> tuple[np.ndarray, float]:
        """The target and the distance."""
        d = float(np.exp(self.log.at(k, u)[0]))  # type: ignore[index]
        s, e = self.slopes[k], self.ends[k]
        if s is None or e is None:
            return (self.targets[k] if u < 1 else self.targets[k + 1]), d
        r, h = np.log(self.d[k + 1] / self.d[k]), self.times[k + 1] - self.times[k]
        way = np.expm1(u * r) / np.expm1(r) if abs(r) > 1e-9 else u
        near = self.d[k] * np.exp(u * r)
        off = h * near * ((e[0] - s) * u * (1 - u) ** 2 - (e[1] - s) * u * u * (1 - u))
        return self.targets[k] + (self.targets[k + 1] - self.targets[k]) * way + off, d


# ------------------------------------------------------------------ cuts and crops


def followed(ids: Sequence[Sequence[Any] | None], items: Sequence[Sequence[Any]], alike) -> list[list[Any]]:
    """What is the same thing in each keyframe: for each thing, its value at every keyframe (None where it is not).
    Told by its id where the keyframes give one, else by `alike(last, now)`: how unlike two are (None: not the same)."""
    out: list[list[Any]] = []
    names: list[Any] = []
    for i, now in enumerate(items):
        own = ids[i]
        own = list(own) if own is not None and len(own) == len(now) else [None] * len(now)
        last = lambda t: next((x for x in reversed(out[t][:i]) if x is not None), None)  # noqa: E731,B023
        taken: set[int] = set()
        left: list[int] = []
        for j, name in enumerate(own):
            t = next((t for t in range(len(out)) if name is not None and names[t] == name and t not in taken and alike(last(t), now[j], True) is not None), None)
            if t is None:
                left.append(j)
            else:
                taken.add(t)
                out[t].append(now[j])
        pairs = sorted((c, abs(t - j), t, j) for j in left for t in range(len(out))
                       if t not in taken and (own[j] is None or names[t] is None) and (c := alike(last(t), now[j], False)) is not None)
        for _, _, t, j in pairs:
            if t not in taken and j in left:
                taken.add(t)
                left.remove(j)
                out[t].append(now[j])
        for j in left:
            out.append([None] * i + [now[j]])
            names.append(own[j])
            taken.add(len(out) - 1)
        for t in range(len(out)):
            if t not in taken:
                out[t].append(None)
    return out


class Cuts:
    """Clip planes ([n, d], keeping n·x + d >= 0) along the keyframes; `corners`: the specimen's (8, 3)."""

    def __init__(self, times: Sequence[float], clips: Sequence[Sequence[Sequence[float]]], ids: Sequence[Sequence[Any] | None], corners: np.ndarray):
        self.corners = np.asarray(corners, np.float64)
        self.centre = self.corners.mean(axis=0)
        self.margin = 1e-3 * float(np.linalg.norm(self.corners.max(axis=0) - self.corners.min(axis=0)))

        def plane(c: Sequence[float]) -> np.ndarray:
            c = np.asarray(c, np.float64)
            c = c / np.linalg.norm(c[:3])
            return np.array([*c[:3], c[3] + c[:3] @ self.centre])  # how far the centre is within what is kept

        def alike(a: np.ndarray, b: np.ndarray, named: bool) -> float | None:
            degrees = float(np.degrees(np.arccos(np.clip(a[:3] @ b[:3], -1, 1))))
            return round(degrees, 3) if degrees < (SAME_CUT_DEGREES if named else LIKE_CUT_DEGREES) else None

        self.tracks = []
        for cut in followed(ids, [[plane(c) for c in cs if np.linalg.norm(c[:3]) > 0] for cs in clips], alike):
            there = [i for i, c in enumerate(cut) if c is not None]
            for i, c in enumerate(cut):
                if c is None:
                    # Waiting outside the specimen, turned as where it is next to be seen or was last.
                    n = cut[min(there, key=lambda j: (abs(j - i), j))][:3]
                    cut[i] = np.array([*n, self.clear(n) + self.margin])
            self.tracks.append((Track(times, [c[:3] for c in cut], together=True), Track(times, [c[3] for c in cut])))

    def clear(self, n: np.ndarray) -> float:
        """How far out a cut with this normal is when it cuts nothing."""
        return float(np.max(-(self.corners - self.centre) @ n))

    def at(self, k: int, u: float) -> list[list[float]]:
        out = []
        for normal, depth in self.tracks:
            n = normal.at(k, u)
            n = n / np.linalg.norm(n)  # type: ignore[operator]
            e = float(depth.at(k, u)[0])  # type: ignore[index]
            if e < self.clear(n):
                out.append([*(float(x) for x in n), e - float(n @ self.centre)])
        return out


class Crops:
    """Crop boxes ({"lo", "hi": fractions of the volume; "keep"}) along the keyframes. The renderer keeps what is in any
    box that keeps."""

    def __init__(self, times: Sequence[float], boxes: Sequence[Sequence[dict[str, Any]]]):
        ids = [[b.get("id") for b in bs] for bs in boxes]
        alike = lambda a, b, _named: 0.0 if bool(a.get("keep", True)) == bool(b.get("keep", True)) else None  # noqa: E731
        keeps = [any(b.get("keep", True) for b in bs) for bs in boxes]
        self.tracks = []
        for box in followed(ids, boxes, alike):
            there = [i for i, b in enumerate(box) if b is not None]
            keep = bool(box[there[0]].get("keep", True))
            values = []
            for i, b in enumerate(box):
                at = box[min(there, key=lambda j: (abs(j - i), j))] if b is None else b
                lo, hi = np.asarray(at["lo"], np.float64), np.asarray(at["hi"], np.float64)
                if b is None and keep and not keeps[i]:
                    lo, hi = np.zeros(3), np.ones(3)  # nothing is cropped there: the whole volume
                elif b is None:
                    lo, hi = closed(lo, hi)
                values.append(np.concatenate([lo, hi]))
            self.tracks.append((keep, Track(times, values)))

    def at(self, k: int, u: float) -> list[dict[str, Any]]:
        out = []
        whole = False
        for keep, track in self.tracks:
            v = track.at(k, u)
            lo, hi = v[:3], v[3:]  # type: ignore[index]
            if keep and (lo <= 1e-9).all() and (hi >= 1 - 1e-9).all():
                whole = True
            if keep or (hi - lo > 1e-9).all():
                out.append({"lo": lo.tolist(), "hi": hi.tolist(), "keep": keep})
        return [b for b in out if not b["keep"]] if whole else out


def closed(lo: np.ndarray, hi: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """A box shut: on to the sides of the volume it reaches, else on to its middle."""
    lo, hi = lo.copy(), hi.copy()
    across = [a for a in range(3) if lo[a] <= 0 and hi[a] >= 1]
    for a in range(3):
        if a in across and (len(across) < 3 or a > 0):
            continue
        lo[a] = hi[a] = 1.0 if hi[a] >= 1 else 0.0 if lo[a] <= 0 else (lo[a] + hi[a]) / 2
    return lo, hi


def corners_of(affine: np.ndarray, shape_zyx: Sequence[int]) -> np.ndarray:
    """The volume's corners in the world (8, 3)."""
    nz, ny, nx = shape_zyx
    c = np.array([[x, y, z, 1.0] for x in (-0.5, nx - 0.5) for y in (-0.5, ny - 0.5) for z in (-0.5, nz - 0.5)])
    return (np.asarray(affine, np.float64) @ c.T).T[:, :3]
