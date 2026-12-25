"""An image's description compared with its files, before anything reads it: the page's src/sdk/examine.ts, for the
render computer, with the same rules and the same words (data_problems.json).

What it says of its axes, number type, compression, file names and voxel sizes is checked against the arrays and a few
of their files.  Where the files show plainly what is right, the readers here are given a corrected description (the
files are never changed); where two readings are possible, it is read as described, and the other is offered; what
cannot be read stops, with the reason.  One damaged file never changes how the rest is read: a correction needs every
file looked at to show the same.

tests/data/bad_data.json.gz holds images for both to be tried on, bad_data_expected.json what each is to be told of.
"""

from __future__ import annotations

import copy
import itertools
import json
import math
import re
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from typing import Any, Callable
from urllib.parse import unquote

import numpy as np

from .data_problems import BadData, Problem
from .units import UNIT_MM

#: Reads a file of the store, whole or its first bytes: they and its whole size; None when it is not there.
Files = Callable[[str, "int | None"], "tuple[bytes, int] | None"]

WIDTH = {"bool": 1, "uint8": 1, "int8": 1, "uint16": 2, "int16": 2, "float16": 2, "uint32": 4, "int32": 4, "float32": 4,
         "uint64": 8, "int64": 8, "float64": 8}
V2_TYPES = {"b1": "bool", "u1": "uint8", "i1": "int8", "u2": "uint16", "i2": "int16", "f2": "float16", "u4": "uint32",
            "i4": "int32", "f4": "float32", "u8": "uint64", "i8": "int64", "f8": "float64"}
V2_CODES = {t: c for c, t in V2_TYPES.items()}
#: Number types the page's views do not draw (they are read here), and one that holds the same values there.
NOT_DRAWN = {"float64": "float32", "int64": "int32", "float16": "float32", "bool": "uint8"}

#: Compressions looked into here: the page's, and those only numcodecs unpacks.
UNPACKED = ("none", "gzip", "zlib", "zstd", "blosc")
ALSO = ("lz4", "bz2", "lzma")
WHOLE_BYTES = 8 << 20
LOOKS = 4

_OME_LENGTHS = [n for n in UNIT_MM if n.endswith("meter") or n in ("angstrom", "foot", "inch", "mile", "parsec", "yard")]
_LONG = {"width": "x", "height": "y", "depth": "z", "channel": "c", "channels": "c", "time": "t"}


@dataclass
class Examined:
    kind: str
    problems: list[Problem] = field(default_factory=list)
    #: The descriptions the readers are given in place of the store's, by path; None for one they are not to see.
    files: dict[str, Any] = field(default_factory=dict)
    #: The image's own description, corrected; None when it cannot be read.
    group: Any = None
    #: Its files, to be checked: (path, how many of a level) -> what is wrong.
    pieces: Callable[[int], list[tuple[str, Callable[[bytes], "Problem | None"]]]] | None = None
    #: What is wrong with one chunk's file: (the level's path, the chunk's place, in the order the readers here have it).
    look: "Callable[[str, tuple[int, ...]], Problem | None] | None" = None

    #: (the level's path, the chunk's place) -> its file, and what is wrong with it.
    checks: Any = None
    #: When (time.monotonic).
    at: float = field(default_factory=time.monotonic)

    def stopped(self) -> Problem | None:
        return next((p for p in self.problems if p.level == "stopped"), None)


# ------------------------------------------------------------ choices, as the page has them in an address

def split_choices(url: str) -> tuple[str, dict[str, Any]]:
    """An address without what follows its `#as=`, and the choices written there (src/sdk/choices.ts): axes, type,
    bytes, asDescribed."""
    plain, mark, rest = url.partition("#as=")
    if not mark:
        return url, {}
    text, hash_, after = rest.partition("#")
    try:
        got = json.loads(unquote(text))
    except ValueError:
        got = {}
    return plain + hash_ + after, got if isinstance(got, dict) else {}


# ------------------------------------------------------------ bytes

def is_web_page(b: bytes) -> bool:
    text = b[:256].decode("utf-8", "replace").lstrip("\ufeff").lstrip().lower()
    return re.match(r"<(!doctype|html|head|body|\?xml|error)", text) is not None


def packing_of(b: bytes, size: int) -> str | None:
    """A file's compression from its first bytes and its size; None when they are no compression's."""
    for magic, name in ((b"\x1f\x8b\x08", "gzip"), (b"\x28\xb5\x2f\xfd", "zstd"), (b"\xff\xd8\xff", "jpeg"), (b"\x89PNG", "png"), (b"\xfd7zXZ", "lzma")):
        if b.startswith(magic):
            return name
    if b.startswith(b"BZh") and b[3:4] >= b"1" and b[3:4] <= b"9":
        return "bz2"
    if len(b) >= 16 and 1 <= b[0] <= 5 and int.from_bytes(b[12:16], "little") == size:
        return "blosc"
    if len(b) >= 2 and b[0] == 0x78 and int.from_bytes(b[:2], "big") % 31 == 0:
        return "zlib"
    return None


def unpack(b: bytes, packing: str) -> bytes:
    import numcodecs

    if packing == "none":
        return b
    if packing == "blosc" and (len(b) < 16 or int.from_bytes(b[12:16], "little") != len(b)):
        raise ValueError("the file's length is not the one its header gives")
    codec = {"gzip": numcodecs.GZip, "zlib": numcodecs.Zlib, "zstd": numcodecs.Zstd, "blosc": numcodecs.Blosc,
             "lz4": numcodecs.LZ4, "bz2": numcodecs.BZ2, "lzma": numcodecs.LZMA}[packing]()
    return bytes(codec.decode(b))


def _crc32c(b: bytes) -> int | None:
    from .streaming.reader import _crc32c as sum_of

    return sum_of(b)


def lenient_json(b: bytes) -> Any:
    """JSON as programs write it: with a byte-order mark before it, or NaN and Infinity in it (read as None)."""
    return json.loads(b.decode("utf-8-sig"), parse_constant=lambda _: None)


# ------------------------------------------------------------ descriptions of arrays

@dataclass
class Facts:
    """An array's description, whichever version of Zarr it is in."""
    path: str
    meta: dict
    v2: bool
    shape: list[int]
    chunk: list[int]
    type: str
    big: bool
    packings: list[str]
    sharded: bool
    order: list[int]  # the chunk's dimensions as its bytes run, the last fastest
    prefix: str
    separator: str
    filters: list[str]
    half: bool  # it does not say how numbers become bytes

    @property
    def width(self) -> int:
        return WIDTH.get(self.type, 0)

    @property
    def file(self) -> str:
        return ("" if self.path in ("", ".") else f"{self.path}/") + (".zarray" if self.v2 else "zarr.json")


def _plain(name: Any) -> str:
    return re.sub(r"^(numcodecs\.|https://codec\.zarrs\.dev/\w+/)", "", str(name or ""))


def _ints(v: Any) -> list[int] | None:
    return list(v) if isinstance(v, (list, tuple)) and all(isinstance(n, int) and not isinstance(n, bool) and n >= 0 for n in v) else None


def _codecs(meta: dict) -> list[dict]:
    return [{"name": c} if isinstance(c, str) else c for c in meta.get("codecs") or []]


def facts_of(path: str, meta: Any, v2: bool) -> Facts | None:
    if not isinstance(meta, dict) or (shape := _ints(meta.get("shape"))) is None:
        return None
    dims = list(range(len(shape)))
    if v2:
        chunk = _ints(meta.get("chunks"))
        if chunk is None or len(chunk) != len(shape):
            return None
        code = meta["dtype"] if isinstance(meta.get("dtype"), str) else json.dumps(meta.get("dtype"))
        comp = meta.get("compressor")
        return Facts(path, meta, True, shape, chunk, V2_TYPES.get(code[1:], code), code[:1] == ">", [_plain(comp.get("id"))] if comp else [], False,
                     dims[::-1] if meta.get("order") == "F" else dims, "", meta.get("dimension_separator") or ".",
                     [_plain((f or {}).get("id")) for f in meta.get("filters") or []], False)
    chunk = _ints(((meta.get("chunk_grid") or {}).get("configuration") or {}).get("chunk_shape"))
    if chunk is None or len(chunk) != len(shape):
        return None
    codecs = _codecs(meta)
    at = next((i for i, c in enumerate(codecs) if c.get("name") in ("bytes", "sharding_indexed")), -1)
    said = meta.get("data_type")
    kind = said if isinstance(said, str) else str((said or {}).get("name") or json.dumps(said))
    key = meta.get("chunk_key_encoding") or {}
    sep = (key.get("configuration") or {}).get("separator") or ("." if key.get("name") == "v2" else "/")
    before = codecs[:max(at, 0)]
    turn = next(((c.get("configuration") or {}).get("order") for c in before if c.get("name") == "transpose"), None)
    return Facts(path, meta, False, shape, chunk, kind, at >= 0 and (codecs[at].get("configuration") or {}).get("endian") == "big",
                 [_plain(c.get("name")) for c in codecs[at + 1:]], at >= 0 and codecs[at]["name"] == "sharding_indexed",
                 [int(i) for i in turn] if isinstance(turn, list) else dims[::-1] if turn == "F" else dims,
                 "" if key.get("name") == "v2" else f"c{sep}", sep, [_plain(c.get("name")) for c in before if c.get("name") != "transpose"], at == -1)


def rewritten(f: Facts, type: str | None = None, big: bool | None = None, packing: str | None = None, prefix: str | None = None,
              separator: str | None = None, names: list[str] | None = None) -> Facts:
    """An array's description with some of what it says replaced."""
    meta = copy.deepcopy(f.meta)
    kind, high = type or f.type, f.big if big is None else big
    if re.search("int|bool", kind) and not (isinstance(meta.get("fill_value"), bool) or re.fullmatch(r"-?\d+", str(meta.get("fill_value")))):
        meta["fill_value"] = 0
    blosc = {"cname": "lz4", "clevel": 5, "blocksize": 0}
    if f.v2:
        if kind in V2_CODES:
            meta["dtype"] = ("|" if WIDTH[kind] == 1 else ">" if high else "<") + V2_CODES[kind]
        if packing is not None:
            meta["compressor"] = None if packing == "none" else {"id": "blosc", **blosc, "shuffle": 1} if packing == "blosc" else {"id": packing, "level": 1}
        if separator is not None:
            meta["dimension_separator"] = separator
    else:
        meta["data_type"] = kind
        codecs = _codecs(meta)
        if not f.sharded:
            at = sum(c.get("name") == "transpose" for c in codecs) if f.half else next(i for i, c in enumerate(codecs) if c.get("name") == "bytes")
            config = {"blosc": {**blosc, "typesize": WIDTH.get(kind, 1), "shuffle": "shuffle"}, "zstd": {"level": 1, "checksum": False}}
            packs = codecs[at if f.half else at + 1:] if packing is None else [] if packing == "none" else [{"name": packing, "configuration": config.get(packing, {"level": 1})}]
            plain = {"name": "bytes"} if WIDTH.get(kind) == 1 else {"name": "bytes", "configuration": {"endian": "big" if high else "little"}}
            meta["codecs"] = [*codecs[:at], plain, *packs]
        if separator is not None or prefix is not None:
            meta["chunk_key_encoding"] = {"name": "v2" if (f.prefix if prefix is None else prefix) == "" else "default", "configuration": {"separator": separator or f.separator}}
        if names is not None:
            meta["dimension_names"] = names
    return facts_of(f.path, meta, f.v2) or f


def _type_of_width(said: str, width: int) -> str:
    if said.startswith("float") and width > 1:
        return f"float{8 * width}"
    return f"{'int' if said.startswith('int') else 'uint'}{8 * width}"


# ------------------------------------------------------------ files of an array

@dataclass
class Seen:
    """A file against its description: good, gone, bad, unread, or other (it may be otherwise than described)."""
    state: str
    raw: bytes | None = None
    packing: str = ""
    width: int = 0
    problem: Problem | None = None


def _count(n: int) -> str:
    return f"{n:,}"


def look_at(b: bytes, size: int, packings: list[str], width: int, elements: int, where: str) -> Seen:
    """One file of an array against its description. `elements`: how many numbers it holds."""
    def bad(code: str, **more: str) -> Seen:
        return Seen("bad", problem=Problem(code, where, **more))

    if size == 0:
        return bad("piece-empty")
    if is_web_page(b):
        return bad("piece-web-page")
    whole, expected = len(b) == size, elements * width

    def width_of(n: int) -> int | None:
        return next((w for w in (1, 2, 4, 8) if w * elements == n), None)

    def wrong_size(n: int) -> Problem:
        return Problem("piece-short" if n < expected else "piece-size", where, _count(expected), _count(n))

    plain = [p for p in packings if p != "crc32c"]
    if packings and packings[-1] == "crc32c":
        if not whole:
            return Seen("good")
        said = _crc32c(b[:-4]) if len(b) >= 4 else -1
        if said is not None and said != int.from_bytes(b[-4:], "little"):
            return Seen("bad", problem=wrong_size(size)) if size < expected + 4 and not plain else bad("piece-checksum")
        return look_at(b[:-4], size - 4, plain, width, elements, where)
    want, found = plain[-1] if plain else "none", packing_of(b, size)

    def opened(packing: str) -> Seen | None:
        if not whole:
            return Seen("good") if packing == want else Seen("other", packing=packing, width=width, problem=Problem("piece-broken", where))
        try:
            raw = unpack(b, packing)
        except Exception:  # noqa: BLE001 - each codec has errors of its own
            return None
        if len(raw) == expected and packing == want:
            return Seen("good", raw)
        w = width if len(raw) == expected else width_of(len(raw))
        return Seen("bad", problem=wrong_size(len(raw))) if w is None else Seen("other", raw, packing, w, wrong_size(len(raw)))

    # (Two compressions, one after the other: only told whether they are what is said.)
    if len(plain) > 1:
        return Seen("good") if found in (None, want) else bad("piece-broken")
    if want == "none":
        # (A packed file may be just as long as its numbers: gzip and zstd tell of themselves for certain.)
        packed = opened(found) if found in ("gzip", "zstd") else None
        if size == expected and (packed is None or packed.state != "other"):
            return Seen("good", b if whole else None)
        if found is not None:
            seen = opened(found) if found in UNPACKED + ALSO else Seen("other", packing=found, width=width, problem=wrong_size(size))
            if seen is not None and seen.state != "bad":
                return seen
    elif found == want or found in UNPACKED or (want in ALSO and found is None):
        got = opened(found or want)
        if got is not None or found is not None:
            return got or bad("piece-broken")
    elif found is not None:
        return Seen("other", packing=found, width=width, problem=Problem("piece-broken", where))
    # A compression no one here knows may keep the length and change the bytes.
    if want not in UNPACKED + ALSO:
        return Seen("good")
    w = width if size == expected else width_of(size)
    if w is not None:
        return Seen("other", b if whole else None, "none", w, wrong_size(size) if want == "none" else Problem("piece-broken", where))
    return Seen("bad", problem=wrong_size(size)) if want == "none" else bad("piece-broken")


def look_at_n5(b: bytes, packings: list[str], width: int, where: str) -> Seen:
    """One N5 block: its own header first, with the size it is."""
    if not b:
        return Seen("bad", problem=Problem("piece-empty", where))
    if is_web_page(b):
        return Seen("bad", problem=Problem("piece-web-page", where))
    rank = int.from_bytes(b[2:4], "big") if len(b) >= 4 else 0
    at = 4 + 4 * rank + (4 if rank and b[:2] == b"\0\1" else 0)
    if not 0 < rank <= 8 or len(b) < at:
        return Seen("bad", problem=Problem("piece-broken", where))
    elements = math.prod(int.from_bytes(b[4 + 4 * d:8 + 4 * d], "big") for d in range(rank))
    return look_at(b[at:], len(b) - at, packings, width, elements, where)


def key_of(path: str, prefix: str, separator: str, index: list[int]) -> str:
    return ("" if path in ("", ".") else f"{path}/") + prefix + separator.join(str(i) for i in index)


def places(shape: list[int], chunk: list[int], many: int = LOOKS) -> list[list[int]]:
    """Which files of an array to look at: from its middle, its corners, and between; then spread out, the same every time."""
    grid = [max(1, math.ceil(n / max(1, c))) for n, c in zip(shape, chunk)]
    spread = (0.618, 0.414, 0.732, 0.236, 0.646)
    out: list[list[int]] = []
    at = [[g * f for g in grid] for f in (0.5, 0, 0.75, 0.25)] + [[g * ((k * spread[d % 5]) % 1) for d, g in enumerate(grid)] for k in range(1, 4 * many)]
    for p in at:
        index = [min(g - 1, max(0, math.floor(v))) for g, v in zip(grid, p)]
        if len(out) < many and index not in out:
            out.append(index)
    return out


def _look_around(at: list, look: Callable[[Any], Any], good: Callable[[Any], bool]) -> list:
    """One of an array's files, and only if something is wrong with it, more of them."""
    first = look(at[0])
    return [first] if good(first) else [first, *map(look, at[1:])]


def numbers(raw: bytes, kind: str, big: bool) -> np.ndarray:
    return np.frombuffer(raw, np.dtype(kind).newbyteorder(">" if big else "<"))


def _step(values: np.ndarray, d: int) -> float | None:
    """The mean step between neighbours along an axis of a block; None when it is 1 long there."""
    if values.shape[d] < 2:
        return None
    with np.errstate(all="ignore"):
        steps = np.abs(np.diff(values.astype(np.float64), axis=d))
    steps = steps[np.isfinite(steps)]
    return float(steps.mean()) if steps.size else None


def _likely_type(raw: bytes, kind: str, big: bool) -> str | None:
    """Whether what was read as `kind` makes sense only as another type of the same width."""
    if kind not in ("float32", "uint32", "int32"):
        return None
    whole = numbers(raw, "uint32", big)
    with np.errstate(all="ignore"):
        size = np.abs(numbers(raw, "float32", big).astype(np.float64))
    some = whole != 0
    n = int(some.sum())
    if n < 16:
        return None
    if kind == "float32":
        return "uint32" if ((size < 1e-37) & (whole < 1 << 24) & some).sum() > 0.95 * n else None
    return "float32" if ((size > 1e-6) & (size < 1e6) & some).sum() > 0.99 * n else None


def _other_order(raw: bytes, kind: str, big: bool, shape: list[int]) -> bool:
    """Whether the other order of bytes gives a far smoother picture."""
    if kind not in ("uint16", "int16"):
        return False

    def rough(order: bool) -> tuple[float, int] | None:
        v = numbers(raw, kind, order).astype(np.float64)
        step, spread = _step(v.reshape(shape), len(shape) - 1), float(v.std())
        return None if step is None or spread == 0 else (step / spread, len(np.unique(v)))

    said, other = rough(big), rough(not big)
    return said is not None and other is not None and said[1] > 32 and said[0] > 0.5 and said[0] > 5 * other[0]


# ------------------------------------------------------------ axes

def _axis(of: Any) -> dict[str, Any]:
    given = {"name": of} if isinstance(of, str) else dict(of) if isinstance(of, dict) else {}
    written = str(given.get("name") or "")
    lower = written.strip().lower()
    name = _LONG.get(lower) or (lower if re.fullmatch("[xyzct]", lower) else written)
    kind = given.get("type") if isinstance(given.get("type"), str) else "space" if name in ("x", "y", "z") else {"c": "channel", "t": "time"}.get(name)
    out = {**given, "name": name}
    out.pop("type", None)
    if kind is not None:
        out = {k: (kind if k == "type" else v) for k, v in {**given, "name": name, "type": kind}.items()}
    if not (isinstance(given.get("unit"), str) and given["unit"]):
        out.pop("unit", None)
    return out


def _space(a: dict) -> bool:
    return a["name"] in ("x", "y", "z")


def _per_voxel(n: int) -> bool:
    """Numbers a voxel may hold: a direction, a tensor, colours, a spread of directions."""
    return 2 <= n <= 9 or n in (15, 28, 45, 66, 91)


def _quoted(names: Any) -> str:
    return ", ".join(str(n) for n in names)


@dataclass
class Fitted:
    axes: list[dict]
    source: list[int]  # which of the axes named is each dimension's; -1: none
    wrong: bool = False


def _fit_axes(named: list, shapes: list[list[int]], problems: list[Problem], choices: dict) -> Fitted:
    """The axes an image names, fitted to its arrays (their `shapes`, level by level)."""
    shape, rank = shapes[0], len(shapes[0])
    axes = [_axis(a) for a in named]
    written = [str((a if isinstance(a, str) else (a or {}).get("name")) or "") for a in named]
    source = list(range(len(axes)))
    if len(choices.get("axes") or []) == rank:
        chosen = [_axis(a) for a in choices["axes"]]
        source = [next((i for i, b in enumerate(axes) if b["name"] == a["name"]), -1) for a in chosen]
        return Fitted([a if s == -1 else {**axes[s], **a} for a, s in zip(chosen, source)], source)

    def fail() -> Fitted:
        problems.append(Problem("axes-wrong", said=_quoted(written) or "none", found=" × ".join(map(str, shape))))
        return Fitted([axes[d] if d < len(axes) else {"name": f"d{d}"} for d in range(rank)], [d if d < len(axes) else -1 for d in range(rank)], True)

    if not axes:
        if not 2 <= rank <= 5:
            return fail()
        axes = [_axis(n) for n in "tczyx"[5 - rank:]]
        problems.append(Problem("axes-none", found=_quoted(a["name"] for a in axes)))
        return Fitted(axes, [-1] * rank)
    if any(a["name"] != w for a, w in zip(axes, written)):
        problems.append(Problem("axes-names", said=_quoted(written), found=_quoted(a["name"] for a in axes)))
    space = [a["name"] for a in axes if _space(a)]
    if len(set(space)) != len(space):
        return fail()
    if len(axes) > rank:
        # Axes the array does not have: time points and channels an image of one of each was said to have.
        source = [i for i, a in enumerate(axes) if _space(a)]
        if len(source) != rank:
            return fail()
        problems.append(Problem("axes-count", said=str(len(axes)), found=str(rank)))
        axes = [axes[i] for i in source]
    elif len(axes) < rank:
        missing = rank - len(axes)
        steady = [all(s[d] == n for s in shapes) for d, n in enumerate(shape)]
        thin = [d for d, n in enumerate(shape) if n == 1 and steady[d]]
        ends = [d for d in (0, rank - 1) if steady[d] and _per_voxel(shape[d]) and (len(shapes) > 1 or shape[d] <= min(shape))]
        if len(thin) >= missing:
            put = thin[:missing]
        elif missing == 1 and ends:
            put = [ends[-1]]
        else:
            return fail()
        names = [n for n in "ctvw" if all(a["name"] != n for a in axes)]
        added, given = iter(_axis(names[i]) for i in range(len(put))), iter(range(len(axes)))
        problems.append(Problem("axes-count", said=str(len(axes)), found=str(rank)) if len(thin) >= missing else Problem("axes-unnamed", found=str(shape[put[0]])))
        source = [-1 if d in put else next(given) for d in range(rank)]
        axes = [next(added) if s == -1 else axes[s] for s in source]
    if len(space) == 2 and "z" not in space:
        problems.append(Problem("axes-2d", said=_quoted(space)))
    elif len(space) != 3:
        return fail()
    # An axis of one step is no place in space, whatever it is called.
    axes = [{"name": a["name"]} if a.get("type") == "space" and not _space(a) and shape[d] == 1 else a for d, a in enumerate(axes)]
    return Fitted(axes, source)


def _where_components_are(fitted: Fitted, shapes: list[list[int]], f: Facts, raw: bytes | None, problems: list[Problem]) -> Fitted:
    """Whether the numbers held in each voxel are along the axis said to hold them, or along the array's first or
    last: from the levels, whose number along that axis stays the same, or from one file, whose values jump along it
    and change little along the others."""
    axes, shape = fitted.axes, shapes[0]
    rank = len(axes)
    extra = [d for d, a in enumerate(axes) if not _space(a) and shape[d] > 1]
    if len(extra) != 1 or rank < 4:
        return fitted
    d = extra[0]
    ends = [e for e in (0, rank - 1) if e != d and _space(axes[e]) and _per_voxel(shape[e]) and shape[e] <= shape[d]]
    if not ends:
        return fitted

    def move(e: int) -> Fitted:
        order = [k for k in range(rank) if k != d]
        order.insert(e, d)
        return Fitted([axes[k] for k in order], [fitted.source[k] for k in order])

    def place(k: int) -> str:
        return "first" if k == 0 else "last" if k == rank - 1 else "in between"

    def steady(k: int) -> bool:
        return all(s[k] == shape[k] for s in shapes)

    if any(s != shape for s in shapes):
        only = [e for e in ends if steady(e)]
        if steady(d) or len(only) != 1:
            return fitted
        problems.append(Problem("axes-moved", said=place(d), found=place(only[0])))
        return move(only[0])
    e = ends[-1]
    # Without a sign in the files, what the description says stands, unless its own number makes no sense.
    plausible = axes[d].get("type") == "time" or axes[d]["name"] == "t" or _per_voxel(shape[d])
    doubt = Problem("axes-moved-doubt", said=place(d), found=place(e), offer={"axes": [a["name"] for a in move(e).axes]})
    said = other = None
    if raw is not None and len(raw) == math.prod(f.chunk) * f.width:
        values = numbers(raw, f.type, f.big).reshape([f.chunk[k] for k in f.order])
        said, other = _step(values, f.order.index(d)), _step(values, f.order.index(e))
    if said is None or other is None or said == other == 0:
        if not plausible:
            problems.append(doubt)
        return fitted
    if said >= (1 if plausible else 2) * other:
        return fitted
    if other >= 3 * said:
        problems.append(Problem("axes-moved", said=place(d), found=place(e)))
        return move(e)
    problems.append(doubt)
    return fitted


# ------------------------------------------------------------ places and sizes

KNOWN_TRANSFORMS = {"scale", "translation", "identity", "affine", "rotation", "mapAxis", "sequence"}


def _number(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _good_size(v: Any) -> bool:
    return _number(v) and v > 0


def _known_mm(unit: str) -> float | None:
    name = unit if unit in UNIT_MM else unit.lower()
    return None if name not in UNIT_MM or (name != unit and len(name) <= 3) else UNIT_MM[name]


def _ome_unit(unit: str) -> str | None:
    """The name OME-Zarr has for a unit written otherwise ("um"); None for one that is none."""
    if unit.lower() in _OME_LENGTHS:
        return unit.lower()
    mm = _known_mm(unit)
    return None if mm is None else next((n for n in _OME_LENGTHS if UNIT_MM[n] == mm), None)


def _shown(v: Any) -> str:
    return "not a number" if v is None else f"{v:g}" if isinstance(v, float) else str(v)


def _fit_transforms(datasets: list[dict], fitted: Fitted, named: int, shapes: list[list[int]], problems: list[Problem]) -> list[list[dict]]:
    """The levels' sizes and places by the arrays' dimensions, with what they say wrongly put right."""
    axes, source = fitted.axes, fitted.source
    lists = [d.get("coordinateTransformations") if isinstance(d.get("coordinateTransformations"), list) else [] for d in datasets]
    kind = lambda t: t.get("type") if isinstance(t, dict) else None  # noqa: E731
    unread = next((t for t in itertools.chain(*lists) if kind(t) not in KNOWN_TRANSFORMS), None)
    if unread is not None:
        problems.append(Problem("transform-unread", said=str(kind(unread) or "unnamed")))
    short: list[Problem] = []

    def by_dimension(given: Any, none: float) -> list:
        given = given if isinstance(given, list) else []
        if len(given) == len(source) != named:
            return list(given)
        full = given
        if len(given) != named:
            short.append(Problem("scale-short", said=str(len(given)), found=str(named)))
            full = [*[none] * max(0, named - len(given)), *given][-named:]
        return [none if s == -1 else full[s] for s in source]

    read = [[{**t, "scale": by_dimension(t.get("scale"), 1)} if kind(t) == "scale" else
             {**t, "translation": [v if _number(v) else 0 for v in by_dimension(t.get("translation"), 0)]} if kind(t) == "translation" else t
             for t in one if kind(t) in KNOWN_TRANSFORMS] for one in lists]
    problems += short[:1]
    scales = [[t["scale"] for t in one if kind(t) == "scale"] for one in read]
    # The rest are checked only where each level has at most one size, as nearly all have.
    if any(len(s) > 1 for s in scales) or any(kind(t) in ("affine", "rotation", "mapAxis", "sequence") for t in itertools.chain(*read)) or len(axes) != len(shapes[0]):
        moved = source != list(range(len(source))) or len(source) != named
        return [[t for t in one if kind(t) in ("scale", "translation", "identity")] for one in read] if moved else read
    sizes = [s[0] if s else None for s in scales]  # (the lists in `read` themselves)
    space = [d for d, a in enumerate(axes) if _space(a)]
    mirrored = [d for d in space if any(s is not None and _number(s[d]) and s[d] < 0 for s in sizes)]
    if mirrored:
        problems.append(Problem("scale-negative", said=_quoted(axes[d]["name"] for d in mirrored)))
        for s in sizes:
            for d in mirrored:
                if s is not None and _number(s[d]):
                    s[d] = abs(s[d])

    def ratio(a: int, b: int, d: int) -> float:
        exact = shapes[a][d] / shapes[b][d]
        near = abs(exact - round(exact)) < 0.35 / max(1, shapes[b][d] / 8) or shapes[b][d] < 16
        return max(1, math.floor(exact + 0.5)) if near else exact

    lost = False
    for d in range(len(axes)):
        wrong = [k for k, s in enumerate(sizes) if s is not None and not _good_size(s[d])]
        good = next((k for k, s in enumerate(sizes) if s is not None and _good_size(s[d])), None)
        for k in wrong:
            said = _shown(sizes[k][d])
            if good is not None:
                finer = shapes[k][d] >= shapes[good][d]
                sizes[k][d] = sizes[good][d] / ratio(k, good, d) if finer else sizes[good][d] * ratio(good, k, d)
                problems.append(Problem("scale-other", str(datasets[k]["path"]), said))
            else:
                sizes[k][d] = 1 if k == 0 or d not in space else ratio(0, k, d)
                if d in space and not lost:
                    problems.append(Problem("scale-bad", said=said))
                    lost = True
    if lost:
        # One step is then no known length along any axis.
        for d in space:
            axes[d].pop("unit", None)
        for k, s in enumerate(sizes):
            if s is not None and k > 0:
                for d in space:
                    s[d] = sizes[0][d] * ratio(0, k, d)
    finest = max(range(len(shapes)), key=lambda k: math.prod(shapes[k]))
    same = len(sizes) > 1 and all(s is not None and all(s[d] == sizes[0][d] for d in space) for s in sizes)
    if same and any(shapes[finest][d] / s[d] > 1.5 for s in shapes for d in space):
        problems.append(Problem("scales-same"))
        for k, s in enumerate(sizes):
            if k != finest:
                for d in space:
                    s[d] = s[d] * ratio(finest, k, d)
    mm = [(sizes[finest][d] if sizes[finest] is not None else 1) * (_known_mm(axes[d].get("unit") or "") or 1) for d in space]
    if mm and max(mm) / min(mm) >= 1000:
        problems.append(Problem("scale-far", found=_count(round(max(mm) / min(mm)))))
    return read


# ------------------------------------------------------------ one image

class _Stop(Exception):
    def __init__(self, problem: Problem | None):
        self.problem = problem


def examine(files: Files, kind: str, choices: dict[str, Any] | None = None) -> Examined:
    """A store examined ("zarr", "n5" or "precomputed"). Never raises for what is wrong with the data."""
    out = Examined(kind)

    def described(path: str) -> tuple[Any, Problem | None]:
        got = files(path, None)
        if got is None:
            return None, None
        if is_web_page(got[0]):
            return None, Problem("web-page", path)
        try:
            return lenient_json(got[0]), None
        except ValueError:
            return None, Problem("description-broken", path)

    try:
        {"zarr": _zarr, "n5": _n5, "precomputed": _precomputed}[kind](files, described, out, choices or {})
        if out.checks is not None:
            def look(path: str, index: tuple[int, ...]) -> Problem | None:
                where, check = out.checks(path, index)
                got = files(where, None)
                return None if got is None else check(got[0])

            out.look = look
    except _Stop as stop:
        if stop.problem is not None:
            out.problems.append(stop.problem)
        out.group = None
    return out


def _attributes(v: Any) -> dict:
    return (v or {}).get("attributes") or {}


def _zarr(files: Files, described: Callable, out: Examined, choices: dict) -> None:
    (v3, bad3), (v2, bad2), (v2a, bad2a) = (described(n) for n in ("zarr.json", ".zattrs", ".zarray"))
    two = v3 is None and bad3 is None
    if two and v2 is None and v2a is None:
        raise _Stop(bad2 or bad2a or Problem("description-missing", "zarr.json"))
    if bad3 is not None:
        if v2 is None:
            raise _Stop(bad3)
        two = True
        out.files["zarr.json"] = None
    elif v3 is not None and (v2 is not None or v2a is not None):
        out.problems.append(Problem("two-descriptions"))
        out.files.update({".zattrs": None, ".zarray": None, ".zgroup": None})
    top = (v2 or {}) if two else v3
    holder = top if two else _attributes(top)
    ome = holder.get("ome") or holder
    listed = ome.get("multiscales")
    multiscale = listed[0] if isinstance(listed, list) and listed else None

    def facts(path: str) -> tuple[Facts | None, Problem | None]:
        at = "" if path in ("", ".") else f"{path}/"
        (a3, p3), (a2, p2) = described(f"{at}zarr.json"), described(f"{at}.zarray")
        if a3 is not None and a2 is not None:
            out.files.update({f"{at}.zarray": None, f"{at}.zattrs": None})
        meta = a3 if (a3 or {}).get("node_type") == "array" else a2
        if meta is None:
            return None, p3 or p2
        f = facts_of(path, meta, meta is a2)
        return (f, None) if f is not None else (None, Problem("description-broken", f"{at}{'.zarray' if meta is a2 else 'zarr.json'}"))

    alone = None
    if multiscale is None:
        # An array by itself: at this address, or the first level of an image that lost its description.
        own = "." if (v2a is not None if two else top.get("node_type") == "array") else "0" if facts("0")[0] is not None else None
        if own is None:
            raise _Stop(Problem("no-image"))
        alone, datasets, named = own, [{"path": own}], []
    else:
        datasets = [d for d in multiscale.get("datasets") or [] if isinstance(d, dict) and isinstance(d.get("path"), str)]
        if not datasets:
            raise _Stop(Problem("no-levels"))
        systems = [s for s in multiscale.get("coordinateSystems") or [] if isinstance(s, dict)]
        output = ((datasets[0].get("coordinateTransformations") or [{}])[0] or {}).get("output")
        output = output.get("name") if isinstance(output, dict) else output
        inner = next((s for s in systems if s.get("name") == output), systems[0] if systems else {})
        named = inner.get("axes") or (multiscale["axes"] if isinstance(multiscale.get("axes"), list) else [])
    read = [facts(d["path"]) for d in datasets]
    there = [k for k, (f, _) in enumerate(read) if f is not None]
    if not there:
        raise _Stop(next((p for _, p in read if p is not None), None) or Problem("levels-gone", _quoted(d["path"] for d in datasets)))
    out.problems += [p or Problem("level-missing", datasets[k]["path"]) for k, (f, p) in enumerate(read) if f is None]
    dropped = len(there) < len(datasets)
    datasets, arrays = [datasets[k] for k in there], [read[k][0] for k in there]
    was = list(arrays)
    if choices.get("asDescribed"):
        out.group = top
        _check(out, arrays)
        _tell_converted(arrays[0].type, out.problems, _is_labels(top))
        return
    arrays, looked, raw = _check_files(files, arrays, out.problems, choices)
    f = arrays[looked]

    # ---- axes
    if alone is not None and not arrays[0].v2 and isinstance(names := arrays[0].meta.get("dimension_names"), list) and names and all(isinstance(n, str) for n in names):
        named = names
    shapes = [a.shape for a in arrays]
    if any(len(s) != len(shapes[0]) for s in shapes):
        raise _Stop(Problem("axes-wrong", said=_quoted(_axis(a)["name"] for a in named), found="; ".join(" × ".join(map(str, s)) for s in shapes)))
    before = len(out.problems)
    fitted = _fit_axes(named, shapes, out.problems, choices)
    if alone is not None and not named and not fitted.wrong:
        out.problems[before:] = [Problem("array-alone", found=_quoted(a["name"] for a in fitted.axes))]
    if not fitted.wrong and "axes" not in choices:
        fitted = _where_components_are(fitted, shapes, f, raw, out.problems)
    axes_changed = len(out.problems) > before or fitted.source != list(range(len(named))) or fitted.axes != named

    # ---- units and sizes
    systems = [s for s in (multiscale or {}).get("coordinateSystems") or [] if isinstance(s, dict) and isinstance(s.get("axes"), list)]
    every = [a for a in fitted.axes if _space(a) and "unit" in a]
    strange = [a["unit"] for a in [*every, *(x for s in systems for x in map(_axis, s["axes"]) if _space(x) and "unit" in x)] if _ome_unit(a["unit"]) is None]
    units_before = json.dumps(fitted.axes)
    for a in every:
        a["unit"] = _ome_unit(a["unit"])
    if strange:
        out.problems.append(Problem("unit-unknown", said='", "'.join(dict.fromkeys(strange))))
        for a in every:
            a.pop("unit")
    sizes_before = len(out.problems)
    transforms = _fit_transforms(copy.deepcopy(datasets), fitted, len(named) or len(fitted.axes), shapes, out.problems)
    sizes_changed = any(p.code != "scale-far" for p in out.problems[sizes_before:]) or json.dumps(fitted.axes) != units_before
    _tell_converted(arrays[0].type, out.problems, _is_labels(top))

    # ---- what the readers are given
    for a, old in zip(arrays, was):
        names, said = [x["name"] for x in fitted.axes], a.meta.get("dimension_names")
        if not a.v2 and (alone == "." or (isinstance(said, list) and any(n is not None for n in said) and axes_changed)) and said != names:
            a = rewritten(a, names=names)
        if a is not old:
            out.files[a.file] = a.meta
    _check(out, arrays)
    old_version = re.fullmatch(r"0\.[1-3]", str((multiscale or {}).get("version") or ome.get("version") or "")) is not None
    if not (dropped or axes_changed or strange or sizes_changed or alone is not None or old_version):
        out.group = top
        return
    group = copy.deepcopy(top)
    if systems:
        # OME-Zarr 0.6: its axes and transforms are by name, and only the axes are put right, each system's by itself.
        at = group if two else group["attributes"]
        m = (at.get("ome") or at)["multiscales"][0]
        m["datasets"] = [d for d in m["datasets"] if any(d.get("path") == k["path"] for k in datasets)]
        no_units = bool(strange) or any(p.code == "scale-bad" for p in out.problems)
        for s in m["coordinateSystems"]:
            s["axes"] = [_axis(a) for a in s.get("axes") or []]
            for a in s["axes"]:
                if _space(a) and "unit" in a:
                    unit = None if no_units else _ome_unit(a["unit"])
                    a.pop("unit") if unit is None else a.update(unit=unit)
    else:
        image = {**(multiscale or {}), **({"version": "0.4"} if two else {}), "name": (multiscale or {}).get("name") or "", "axes": fitted.axes,
                 "datasets": [{"path": d["path"], "coordinateTransformations": t or [{"type": "scale", "scale": [1] * len(fitted.axes)}]} for d, t in zip(datasets, transforms)]}
        shared = image.get("coordinateTransformations")
        if isinstance(shared, list) and (axes_changed or any(t.get("type") not in KNOWN_TRANSFORMS or not all(map(_good_size, t.get("scale") or [])) for t in shared)):
            del image["coordinateTransformations"]
        if two:
            group = {**({} if alone == "." else top), "multiscales": [image]}
        else:
            attributes = {} if alone == "." else {k: v for k, v in _attributes(top).items() if not (ome is holder and k == "multiscales")}
            version = "0.5" if old_version else ome.get("version") or "0.5"
            group = {"zarr_format": 3, "node_type": "group", "attributes": {**attributes, "ome": {**({} if ome is holder else ome), "version": version, "multiscales": [image]}}}
    out.group = group
    if alone != ".":
        out.files[".zattrs" if two else "zarr.json"] = group
        if two:
            out.files.setdefault(".zgroup", {"zarr_format": 2})


def _check(out: Examined, arrays: list[Facts]) -> None:
    """How each file of the arrays is checked."""
    by_path = {f.path: f for f in arrays}

    def checks(path: str, index: Any) -> tuple[str, Callable[[bytes], Problem | None]]:
        f = by_path[path]
        key = key_of(f.path, f.prefix, f.separator, list(index))
        return key, lambda b: _bad(look_shard(b, key) if f.sharded or f.filters else look_at(b, len(b), f.packings, f.width, math.prod(f.chunk), key))

    out.checks = checks
    out.pieces = lambda many: [checks(f.path, index) for f in arrays for index in places(f.shape, f.chunk, many)]


def _bad(seen: Seen) -> Problem | None:
    return seen.problem if seen.state in ("bad", "other") else None


def look_shard(b: bytes, where: str) -> Seen:
    """A file of many chunks (or packed in ways not looked into): whether it is one at all."""
    code = "piece-empty" if not b else "piece-web-page" if is_web_page(b) else None
    return Seen("good") if code is None else Seen("bad", problem=Problem(code, where))


def _check_files(files: Files, arrays: list[Facts], problems: list[Problem], choices: dict) -> tuple[list[Facts], int, bytes | None]:
    """The arrays' files against their descriptions: names, compression and number type."""
    looked = min(range(len(arrays)), key=lambda k: math.prod(arrays[k].shape))

    def everywhere(**change: Any) -> Facts:
        arrays[:] = [rewritten(a, **change) for a in arrays]
        return arrays[looked]

    arrays = list(arrays)
    f = arrays[looked]
    if choices.get("type") or choices.get("bytes"):
        f = everywhere(type=choices.get("type"), big=None if choices.get("bytes") is None else choices["bytes"] == "big")
    if f.width == 0:
        raise _Stop(Problem("type-unread", said=f.type))
    if f.filters:
        # (Filters numcodecs knows are read here, by zarr; what the bytes hold is not looked into.)
        import numcodecs

        unknown = [n for n in f.filters if n not in numcodecs.registry.codec_registry and n not in getattr(numcodecs.registry, "entries", {})]
        if unknown:
            raise _Stop(Problem("packing-unread", said=f"the filter {_quoted(unknown)}"))
        return arrays, looked, None
    if f.half:
        problems.append(Problem("packing-half"))
        f = everywhere()
    elements = math.prod(f.chunk)
    head = 64 if f.sharded or elements * f.width > WHOLE_BYTES else None
    at = places(f.shape, f.chunk)

    def get(key: str) -> Any:
        try:
            return files(key, head)
        except Exception:  # noqa: BLE001 - not read is not wrong: told of where it is read
            return "unread"

    def look(index: list[int]) -> Seen:
        key = key_of(f.path, f.prefix, f.separator, index)
        got = get(key)
        if got == "unread":
            return Seen("unread")
        if got is None:
            return Seen("gone")
        if f.sharded:
            return look_shard(got[0] if got[1] else b"", key)
        return look_at(got[0], got[1], f.packings, f.width, elements, key)

    def good(s: Seen) -> bool:
        return s.state in ("good", "unread")

    seen = _look_around(at, look, good)
    if all(s.state == "gone" for s in seen):
        # Under another name?
        names = [n for n in (("c/", "/"), ("c.", "."), ("", "."), ("", "/")) if n != (f.prefix, f.separator)]
        found = next((n for index in at[:2] for n in names if get(key_of(f.path, *n, index)) not in (None, "unread")), None)
        if found is not None:
            zero = [0] * len(f.shape)
            problems.append(Problem("names-other", said=key_of("", f.prefix, f.separator, zero), found=key_of("", *found, zero)))
            f = everywhere(prefix=found[0], separator=found[1])
            seen = _look_around(at, look, good)
        if all(s.state == "gone" for s in seen):
            problems.append(Problem("files-none", found=str(len(at))))
    present = [s for s in seen if s.state not in ("gone", "unread")]
    if not present:
        return arrays, looked, None
    first = present[0]
    raw = first.raw
    if first.state == "other" and all(s.state == "other" and (s.packing, s.width) == (first.packing, first.width) for s in present):
        said = f.packings[-1] if f.packings else "none"
        if first.packing != said:
            if first.packing not in UNPACKED + ALSO:
                raise _Stop(Problem("packing-unread", said=first.packing))
            problems.append(Problem("packing-wrong", said=_packed(said), found=_packed(first.packing)))
            f = everywhere(packing=first.packing)
        if first.width != f.width:
            kind = _type_of_width(f.type, first.width)
            kind = (_likely_type(raw, kind, f.big) if raw is not None else None) or kind
            problems.append(Problem("type-wrong", said=f.type, found=kind))
            f = everywhere(type=kind)
    elif first.state != "good":
        # Files that differ from one another: these are damaged, the description is not.
        raw = None
        bad = [s.problem for s in present if s.state != "good"]
        problems.append(replace(bad[0], more=len(bad) - 1))
    pack = f.packings[-1] if f.packings else "none"
    if pack not in (*UNPACKED, *ALSO, "crc32c"):
        raise _Stop(Problem("packing-unread", said=pack))
    if raw is not None and len(raw) == elements * f.width:
        if not choices.get("type") and (likely := _likely_type(raw, f.type, f.big)) is not None:
            problems.append(Problem("type-doubt", said=f.type, found=likely, offer={"type": f.type}))
            f = everywhere(type=likely)
        if not choices.get("bytes") and _other_order(raw, f.type, f.big, [f.chunk[d] for d in f.order]):
            problems.append(Problem("byte-order", offer={"bytes": "little" if f.big else "big"}))
        if f.type.startswith("float") and np.isnan(numbers(raw, f.type, f.big)).all():
            others = [s.raw for s in map(look, at[1:]) if s.state == "good" and s.raw is not None]
            if all(np.isnan(numbers(b, f.type, f.big)).all() for b in others):
                problems.append(Problem("values-nan"))
    return arrays, looked, raw


def _packed(p: str) -> str:
    return "not compressed" if p == "none" else f"compressed with {p}"


# ------------------------------------------------------------ N5 and precomputed

def _right_sizes(sizes: Any, names: list[str], problems: list[Problem]) -> list | None:
    """Voxel sizes with those no voxel has replaced by the others' mean; None when all are good."""
    if not isinstance(sizes, list) or all(map(_good_size, sizes)):
        return None
    good = [v for v in sizes if _good_size(v)]
    mean = sum(good) / len(good) if good else 1
    bad = [d for d, v in enumerate(sizes) if not _good_size(v)]
    problems.append(Problem("scale-axis", _quoted(names[d] if d < len(names) else d for d in bad), _shown(sizes[bad[0]])))
    return [v if _good_size(v) else -v if _number(v) and v < 0 else mean for v in sizes]


def _n5(files: Files, described: Callable, out: Examined, choices: dict) -> None:
    top, bad = described("attributes.json")
    if top is None:
        raise _Stop(bad or Problem("description-missing", "attributes.json"))
    out.group = top
    if "dimensions" in top:
        return
    levels: list[tuple[str, dict]] = []
    for k in range(min(len(top.get("scales") or top.get("downsamplingFactors") or [0]), 32)):
        meta, bad = described(f"s{k}/attributes.json")
        if (meta or {}).get("dimensions") is not None:
            levels.append((f"s{k}", meta))
        else:
            out.problems.append(bad or Problem("level-missing", f"s{k}"))
    if not levels:
        first = next((p for p in out.problems if p.code != "level-missing"), None) or Problem("levels-gone", "s0")
        out.problems = []
        raise _Stop(first)
    if choices.get("asDescribed"):
        _tell_converted(str(levels[0][1].get("dataType")).lower(), out.problems)
        return
    group = copy.deepcopy(top)
    pixel = group.get("pixelResolution") if isinstance(group.get("pixelResolution"), dict) else {}
    names = [str(a) for a in top.get("axes") or list("xyztc")[:len(levels[0][1]["dimensions"])]]
    strange = [u for u in dict.fromkeys([*(top.get("units") or []), pixel.get("unit")]) if isinstance(u, str) and u and _known_mm(u) is None]
    if strange:
        out.problems.append(Problem("unit-unknown", said='", "'.join(strange)))
        group.pop("units", None)
        pixel.pop("unit", None)
    holder, key = (pixel, "dimensions") if pixel.get("dimensions") is not None else (group, "resolution")
    right = _right_sizes(holder.get(key), names, out.problems)
    if right is not None:
        holder[key] = right
    if strange or right is not None:
        out.group = out.files["attributes.json"] = group
    path, meta = levels[-1]
    kind = choices.get("type") or str(meta.get("dataType"))
    compression = meta.get("compression") or {"type": meta.get("compressionType") or "raw"}
    said = str(compression.get("type"))
    said = {"raw": "none", "bzip2": "bz2", "xz": "lzma"}.get(said, "zlib" if said == "gzip" and compression.get("useZlib") else said)
    packing = said
    if kind not in WIDTH:
        raise _Stop(Problem("type-unread", said=kind))

    def look(index: list[int]) -> Seen:
        where = f"{path}/{'/'.join(map(str, index))}"
        try:
            got = files(where, None)
        except Exception:  # noqa: BLE001
            got = None
        return Seen("gone") if got is None else look_at_n5(got[0], [] if said == "none" else [said], WIDTH[kind], where)

    looks = _look_around(places(meta["dimensions"], meta["blockSize"]), look, lambda s: s.state == "good")
    present = [s for s in looks if s.state != "gone"]
    if not present:
        out.problems.append(Problem("files-none", found=str(len(looks))))
    give = bool(choices.get("type"))
    first = present[0] if present else Seen("gone")
    if first.state == "other" and all(s.state == "other" and (s.packing, s.width) == (first.packing, first.width) for s in present):
        give = True
        if first.packing != said:
            if first.packing not in UNPACKED + ALSO:
                raise _Stop(Problem("packing-unread", said=first.packing))
            out.problems.append(Problem("packing-wrong", said=_packed(said), found=_packed(first.packing)))
            packing = first.packing
        if first.width != WIDTH[kind]:
            found = _type_of_width(kind, first.width)
            out.problems.append(Problem("type-wrong", said=kind, found=found))
            kind = found
    else:
        if said not in UNPACKED + ALSO:
            raise _Stop(Problem("packing-unread", said=said))
        wrong = [s.problem for s in present if s.state != "good"]
        if wrong:
            out.problems.append(replace(wrong[0], more=len(wrong) - 1))
    if give:
        kinds = {"none": {"type": "raw"}, "zlib": {"type": "gzip", "useZlib": True}, "bz2": {"type": "bzip2"}, "lzma": {"type": "xz"}}
        for p, m in levels:
            rest = {k: v for k, v in m.items() if k != "compressionType"}
            out.files[f"{p}/attributes.json"] = {**rest, "dataType": kind, "compression": compression if packing == said else kinds.get(packing, {"type": packing})}
    packs, width = [] if packing == "none" else [packing], WIDTH[kind]

    def checks(path: str, index: Any) -> tuple[str, Callable[[bytes], Problem | None]]:
        # (Readers here have N5's axes turned round.)
        where = f"{path}/{'/'.join(map(str, reversed(list(index))))}"
        return where, lambda b: _bad(look_at_n5(b, packs, width, where))

    out.checks = checks
    out.pieces = lambda many: [checks(p, i[::-1]) for p, m in levels for i in places(m["dimensions"], m["blockSize"], many)]
    _tell_converted(kind, out.problems)


def _is_labels(group: Any) -> bool:
    """Whether an image's own metadata says it is a label image."""
    own = group.get("attributes", group) if isinstance(group, dict) else {}
    ome = own.get("ome") if isinstance(own, dict) else None
    return any(isinstance(d, dict) and d.get("image-label") is not None for d in (ome, own))


def _tell_converted(kind: str, problems: list[Problem], labels: bool = False) -> None:
    """Says so when the page's views convert numbers of this type (src/sdk/drawn.ts). Labels keep all their digits."""
    if kind in NOT_DRAWN:
        problems.append(Problem("type-converted", said=kind, found="uint64" if labels and kind == "int64" else NOT_DRAWN[kind]))


def _precomputed(files: Files, described: Callable, out: Examined, choices: dict) -> None:
    info, bad = described("info")
    if info is None:
        raise _Stop(bad or Problem("description-missing", "info"))
    out.group = info
    scales = info.get("scales")
    # (Meshes, skeletons and annotations have an info file of their own kind.)
    if not isinstance(scales, list):
        return
    if not scales:
        raise _Stop(Problem("no-levels"))
    if choices.get("asDescribed"):
        return
    value = copy.deepcopy(info)
    changed = False
    before = len(out.problems)
    for s in value["scales"]:
        right = _right_sizes(s.get("resolution"), list("xyz"), out.problems)
        if right is not None:
            s["resolution"], changed = right, True
    del out.problems[before + 1:]
    kind, channels, s = str(value.get("data_type")).lower(), int(value.get("num_channels") or 1), value["scales"][-1]
    if kind not in WIDTH:
        raise _Stop(Problem("type-unread", said=kind))
    if kind in NOT_DRAWN:
        out.problems.append(Problem("type-not-drawn", said=kind, found=NOT_DRAWN[kind]))
    encoding = s.get("encoding")
    if not s.get("sharding") and encoding in ("raw", "jpeg", "png"):
        def where_of(scale: dict, index: list[int]) -> tuple[str, int]:
            chunk, offset = scale["chunk_sizes"][0], scale.get("voxel_offset") or [0, 0, 0]
            lo = [i * c for i, c in zip(index, chunk)]
            hi = [min(a + c, n) for a, c, n in zip(lo, chunk, scale["size"])]
            return f"{scale['key']}/{'_'.join(f'{a + o}-{b + o}' for a, b, o in zip(lo, hi, offset))}", math.prod(b - a for a, b in zip(lo, hi))

        def look(index: list[int]) -> tuple[str, bytes, int] | None:
            where, elements = where_of(s, index)
            try:
                got = files(where, None)
            except Exception:  # noqa: BLE001
                got = None
            return None if got is None else (where, got[0][:0] if got[1] == 0 else _unzipped(got[0]), elements)

        def raw_as(b: bytes, elements: int) -> tuple[str, int] | None:
            """What a raw file's size says it holds: numbers of one width, some for each voxel."""
            if packing_of(b, len(b)) is not None:
                return None
            each = len(b) / elements
            if each == WIDTH[kind] * channels:
                return kind, channels
            if channels > 1 and each == WIDTH[kind]:
                return kind, 1
            return (_type_of_width(kind, int(each / channels)), channels) if each / channels in (1, 2, 4, 8) else None

        def good(got: tuple[str, bytes, int] | None) -> bool:
            return got is not None and (raw_as(got[1], got[2]) == (kind, channels) if encoding == "raw" else packing_of(got[1], len(got[1])) == encoding)

        looks = _look_around(places(s["size"], s["chunk_sizes"][0]), look, good)
        present = [g for g in looks if g is not None]
        if not present:
            out.problems.append(Problem("files-none", found=str(len(looks))))
        elif not good(present[0]):
            magic, raw = packing_of(present[0][1], len(present[0][1])), raw_as(present[0][1], present[0][2])
            if magic in ("jpeg", "png") and all(packing_of(b, len(b)) == magic for _, b, _ in present):
                out.problems.append(Problem("packing-wrong", said=_packed("none" if encoding == "raw" else encoding), found=_packed(magic)))
                for scale in value["scales"]:
                    scale["encoding"] = magic
                changed = True
            elif raw is not None and all(raw_as(b, n) == raw for _, b, n in present):
                if encoding != "raw":
                    out.problems.append(Problem("packing-wrong", said=_packed(encoding), found=_packed("none")))
                if raw[0] != kind:
                    out.problems.append(Problem("type-wrong", said=kind, found=raw[0]))
                if raw[1] != channels:
                    out.problems.append(Problem("numbers-count", said=str(channels), found=str(raw[1])))
                value.update(data_type=raw[0], num_channels=raw[1])
                for scale in value["scales"]:
                    scale["encoding"] = "raw"
                changed = True
            else:
                wrong = [_wrong_chunk(b, n * WIDTH[kind] * channels, encoding, w) for w, b, n in present if not good((w, b, n))]
                out.problems.append(replace(wrong[0], more=len(wrong) - 1))
        now, width = value["scales"][-1]["encoding"], WIDTH[value["data_type"].lower()] * value.get("num_channels", 1)
        by_key = {scale["key"]: scale for scale in value["scales"]}

        def checks(path: str, index: Any) -> tuple[str, Callable[[bytes], Problem | None]]:
            # (Readers here have z first.)
            where, n = where_of(by_key[path], list(index)[::-1])
            return where, lambda b: _wrong_chunk(_unzipped(b), n * width, now, where)

        out.checks = checks
        out.pieces = lambda many: [checks(k, i[::-1]) for k, scale in by_key.items() for i in places(scale["size"], scale["chunk_sizes"][0], many)]
    if value["scales"][-1].get("encoding") not in ("raw", "jpeg", "compressed_segmentation", "png", "compresso", "jxl"):
        raise _Stop(Problem("packing-unread", said=str(value["scales"][-1].get("encoding"))))
    if changed:
        out.group = out.files["info"] = value


def _unzipped(b: bytes) -> bytes:
    """A precomputed chunk as a browser gets it: one kept with gzip, which a server unpacks for it."""
    if b[:3] != b"\x1f\x8b\x08":
        return b
    try:
        return unpack(b, "gzip")
    except Exception:  # noqa: BLE001
        return b


def _wrong_chunk(b: bytes, expected: int, encoding: str, where: str) -> Problem | None:
    if not b:
        return Problem("piece-empty", where)
    if is_web_page(b):
        return Problem("piece-web-page", where)
    if encoding != "raw":
        return None if packing_of(b, len(b)) == encoding else Problem("piece-broken", where)
    return None if len(b) == expected else Problem("piece-short" if len(b) < expected else "piece-size", where, _count(expected), _count(len(b)))


# ------------------------------------------------------------ checking more of an image's files

@dataclass
class Survey:
    looked: int = 0
    gone: int = 0
    unread: int = 0
    damaged: list[Problem] = field(default_factory=list)

    def __str__(self) -> str:
        n = len(self.damaged)
        said = ["none is damaged" if n == 0 else f"{_count(n)} {'is' if n == 1 else 'are'} damaged"]
        if self.gone:
            said.append(f"{_count(self.gone)} {'is' if self.gone == 1 else 'are'} not there, which these formats allow for empty parts")
        if self.unread:
            said.append(f"{_count(self.unread)} could not be read")
        return f"Of the {_count(self.looked)} file{'' if self.looked == 1 else 's'} looked at, {'; '.join(said)}."


def survey(files: Files, seen: Examined, many: int = 60, workers: int = 16) -> Survey:
    """Checks some of an image's files, `many` a level at most."""
    out = Survey()

    def one(piece: tuple[str, Callable[[bytes], Problem | None]]) -> Any:
        try:
            got = files(piece[0], None)
        except Exception:  # noqa: BLE001
            return "unread"
        return "gone" if got is None else piece[1](got[0])

    with ThreadPoolExecutor(workers) as ex:
        for found in ex.map(one, seen.pieces(many) if seen.pieces is not None else []):
            out.looked += 1
            if found == "unread":
                out.unread += 1
            elif found == "gone":
                out.gone += 1
            elif found is not None:
                out.damaged.append(found)
    return out


__all__ = ["BadData", "Examined", "Problem", "Survey", "examine", "split_choices", "survey"]


# ------------------------------------------------------------ from the command line


def report(url: str, many: int = 0) -> tuple[str, bool]:
    """What is wrong with an image, in words, and whether it can be read; `many`: up to so many files of each level are
    read and checked too."""
    from . import volumes

    seen = volumes.examined(url, opening=True)
    lines = [f"Image: {volumes.http_url(url)}"]
    readable = seen.stopped() is None
    if readable:
        try:
            ms = volumes.open_multiscale(url)
            first = ms.levels[0]
            lines += [f"Axes, as stored: {', '.join(f'{a} {n:,}' for a, n in zip(ms.axes, first.shape))}", f"Numbers: {first.dtype}", f"Levels: {len(ms.levels)}"]
        except ValueError as e:
            # (What it can be read as is not what is drawn here: two dimensions, say.)
            readable = False
            lines += [f"The render computer cannot draw it: {e}"]
    lines += [""] + ([f"- {p} [{p.code}]" for p in seen.problems] or ["Nothing wrong was found in its description."])
    damaged = False
    if many > 0 and seen.pieces is not None and seen.stopped() is None:
        found = survey(volumes.store_files(split_choices(url)[0]), seen, many)
        damaged = bool(found.damaged)
        lines += ["", str(found), *(f"- {p} [{p.code}]" for p in found.damaged)]
    return "\n".join(lines), readable and not damaged


def main(argv: list[str] | None = None) -> int:
    import argparse

    p = argparse.ArgumentParser(prog="python -m ngplatform_render.examine", description="Looks an image over: what is wrong with its description and its files, and how it is read. Changes nothing.")
    p.add_argument("image", help="its address (http, gs or s3; n5:// or precomputed:// before it for those) or folder")
    p.add_argument("--files", type=int, default=60, metavar="N", help="read and check up to N files of each level (default 60; 0: the description only)")
    args = p.parse_args(argv)
    text, sound = report(args.image, args.files)
    print(text)
    return 0 if sound else 1


if __name__ == "__main__":
    raise SystemExit(main())
