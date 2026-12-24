"""Writes data/reader_vectors.json: small images in every format the app reads, each with a table of points (a level's
voxel, where its centre lies in mm, its value) or the words its refusal must hold, and the table of unit names.  The
page's readers (plugins/volume-view/tests/readers_agree.test.ts) and the runner's (test_readers_agree.py) are checked
against the same file, and the page's test checks the file itself against Neuroglancer.

The positions are worked out here from what each format says, not by any of those readers:

* N5: voxel i spans [i, i + 1) of its level's voxels from the image's outer corner, its centre at (i + 0.5) voxels.
* Precomputed: the same, after the scale's voxel offset.
* OME-Zarr: a level's transforms give the centre of voxel i, as written.

    python make_reader_vectors.py
"""

from __future__ import annotations

import base64
import gzip
import json
import zlib
from pathlib import Path

import numpy as np

OUT = Path(__file__).with_name("data") / "reader_vectors.json"

#: Millimetres in each unit of length: OME-NGFF's names (metres with an SI prefix, and the others it lists), the SI
#: symbols N5 uses, and a few other spellings met in files.  (µ is written as two characters: the micro sign and mu.)
PREFIXES = {
    "yotta": ("Y", 24), "zetta": ("Z", 21), "exa": ("E", 18), "peta": ("P", 15), "tera": ("T", 12), "giga": ("G", 9),
    "mega": ("M", 6), "kilo": ("k", 3), "hecto": ("h", 2), "deca": ("da", 1), "": ("", 0), "deci": ("d", -1),
    "centi": ("c", -2), "milli": ("m", -3), "micro": ("\u00b5", -6), "nano": ("n", -9), "pico": ("p", -12),
    "femto": ("f", -15), "atto": ("a", -18), "zepto": ("z", -21), "yocto": ("y", -24),
}
UNITS = {name: float(f"1e{e + 3}") for long, (short, e) in PREFIXES.items() for name in (f"{long}meter", f"{short}m")}
UNITS |= {"um": 1e-3, "\u03bcm": 1e-3, "micron": 1e-3, "microns": 1e-3, "angstrom": 1e-7, "\u00c5": 1e-7, "\u212b": 1e-7, "inch": 25.4, "foot": 304.8,
          "yard": 914.4, "mile": 1609344.0, "parsec": 3.085677581491367e19}


def voxels(level: int, size: tuple[int, int, int]) -> np.ndarray:
    """A level's values, indexed [x, y, z]: every voxel's its own, and the level's."""
    x, y, z = np.meshgrid(*(np.arange(n) for n in size), indexing="ij")
    return (1 + x + 10 * y + 100 * z + 1000 * level).astype(np.uint16)


def points(path: str, a: np.ndarray, centre) -> list[dict]:
    """The first, last and one other voxel of a level, `centre(x, y, z)` giving a voxel's place in mm."""
    last = tuple(n - 1 for n in a.shape)
    return [{"level": path, "voxel": list(v), "mm": [float(c) for c in centre(*v)], "value": int(a[v])} for v in ((0, 0, 0), (1, last[1], 0), last)]


def js(o) -> bytes:
    return json.dumps(o).encode()


# -------------------------------------------------------------------- N5

SIZES = [(6, 4, 2), (3, 2, 1)]


def n5(top: dict, voxel_mm, axes="xyz", compression=None, factors=((1, 1, 1), (2, 2, 2)), extra=1, first_n5=False) -> dict:
    """An N5 pyramid: `axes` in the store's order (its first varies fastest), any other than x, y and z `extra` long;
    `voxel_mm` and `factors` by x, y, z."""
    compression = compression or {"type": "raw"}
    order = ["xyz".find(n) for n in axes]
    stored = lambda values, other=1: [other if d < 0 else values[d] for d in order]  # noqa: E731
    files = {"attributes.json": js({**top, "downsamplingFactors": [stored(f) for f in factors]})}
    table = []
    for k, f in enumerate(factors):
        size = tuple(-(-n // m) for n, m in zip(SIZES[0], f))
        a = voxels(k, size)
        table += points(f"s{k}", a, lambda *v, f=f: [(i + 0.5) * m * s for i, m, s in zip(v, f, voxel_mm)])
        # Indexed as the store lists its axes; a further axis repeats the image, 5000 more a step.
        kept = [d for d in order if d >= 0]
        b = np.transpose(a, kept)
        for at, d in enumerate(order):
            if d < 0:
                b = np.stack([b + 5000 * c for c in range(extra)], axis=at)
        block = stored((4, 3, 2))
        files[f"s{k}/attributes.json"] = js({"dimensions": list(b.shape), "blockSize": block, "dataType": "uint16",
                                             **({"compressionType": compression["type"]} if first_n5 else {"compression": compression})})
        for index in np.ndindex(*(-(-n // c) for n, c in zip(b.shape, block))):
            part = b[tuple(slice(i * c, (i + 1) * c) for i, c in zip(index, block))]
            head = (0).to_bytes(2, "big") + part.ndim.to_bytes(2, "big") + b"".join(int(n).to_bytes(4, "big") for n in part.shape)
            files[f"s{k}/" + "/".join(map(str, index))] = head + packed(part.T.astype(">u2").tobytes(), compression)
    return {"files": files, "points": table}


def packed(raw: bytes, compression: dict) -> bytes:
    kind = compression["type"]
    if kind == "gzip":
        return zlib.compress(raw) if compression.get("useZlib") else gzip.compress(raw, mtime=0)
    if kind in ("blosc", "zstd"):
        import numcodecs

        return bytes((numcodecs.Blosc(cname="zstd", clevel=3, shuffle=1) if kind == "blosc" else numcodecs.Zstd(3)).encode(raw))
    return raw


# -------------------------------------------------------------- OME-Zarr


def ome(version: str, axes, multiscale: dict, transforms, centre) -> dict:
    """An OME-Zarr image, its arrays' axes `axes` (each but x, y and z of length 1): `transforms(k, path)` gives a
    level's own transforms, `centre(k)` a function of a voxel (x, y, z) giving its place in mm."""
    v2 = version == "0.4"
    files, table, datasets = {}, [], []
    for k, size in enumerate(SIZES):
        a = voxels(k, size)
        table += points(str(k), a, centre(k))
        datasets.append({"path": str(k), "coordinateTransformations": transforms(k, str(k))})
        b = np.transpose(a, ["xyz".index(n) for n in axes if n in "xyz"])
        b = b.reshape([1 if n not in "xyz" else size["xyz".index(n)] for n in axes])
        raw = b.astype("<u2").tobytes()
        if v2:
            files[f"{k}/.zarray"] = js({"zarr_format": 2, "shape": b.shape, "chunks": b.shape, "dtype": "<u2", "compressor": None, "fill_value": 0,
                                        "order": "C", "filters": None})
            files[f"{k}/" + ".".join("0" * b.ndim)] = raw
        else:
            files[f"{k}/zarr.json"] = js({"zarr_format": 3, "node_type": "array", "shape": b.shape, "data_type": "uint16",
                                          "chunk_grid": {"name": "regular", "configuration": {"chunk_shape": b.shape}},
                                          "chunk_key_encoding": {"name": "default", "configuration": {"separator": "/"}}, "fill_value": 0,
                                          "codecs": [{"name": "bytes", "configuration": {"endian": "little"}}], "attributes": {}})
            files[f"{k}/c/" + "/".join("0" * b.ndim)] = raw
    ms = {"name": "image", **multiscale, "datasets": datasets}
    if v2:
        files |= {".zgroup": js({"zarr_format": 2}), ".zattrs": js({"multiscales": [{"version": "0.4", **ms}]})}
    else:
        files["zarr.json"] = js({"zarr_format": 3, "node_type": "group", "attributes": {"ome": {"version": version, "multiscales": [ms]}}})
    return {"files": files, "points": table}


#: A voxel's size and the first voxel's centre at the finest level, by x, y, z, in each image's own unit.
VOXEL, FIRST = (1.0, 2.0, 4.0), (10.0, 20.0, 40.0)


def in_unit(k: int, v) -> list[float]:
    """Where a level's voxel (x, y, z) lies in the image's own unit: a coarse voxel's centre is the mean of the fine
    ones' it holds, which the levels' translations say."""
    f = 2**k
    return [i * s * f + t + (f - 1) / 2 * s for i, s, t in zip(v, VOXEL, FIRST)]


def scale_translation(axes: str):
    """A level's scale, then its translation, listed in the axes' order."""

    def transforms(k: int, _path: str) -> list[dict]:
        f, first = 2**k, in_unit(k, (0, 0, 0))
        by = lambda values, other: [values["xyz".index(n)] if n in "xyz" else other for n in axes]  # noqa: E731
        return [{"type": "scale", "scale": by([s * f for s in VOXEL], 1.0)}, {"type": "translation", "translation": by(first, 0.0)}]

    return transforms


def simple(version: str, unit: str | None, mm: float, axes: str = "zyx") -> dict:
    kind = {"t": "time", "c": "channel"}
    listed = [{"name": n, "type": kind.get(n, "space"), **({"unit": unit} if unit and n in "xyz" else {})} for n in axes]
    return ome(version, axes, {"axes": listed}, scale_translation(axes), lambda k: lambda *v: [p * mm for p in in_unit(k, v)])


def system(name: str, axes: str, unit: str) -> dict:
    return {"name": name, "axes": [{"name": n, "type": "space", "unit": unit} for n in axes]}


def with_systems(systems: list[dict], between: list[dict], centre, output) -> dict:
    """An OME-Zarr 0.6 image whose levels map into the system "array" (z, y, x), named as `output` writes it."""
    own = scale_translation("zyx")
    transforms = lambda k, path: [{"type": "sequence", "input": output(path, True), "output": output("array", False), "transformations": own(k, path)}]  # noqa: E731
    return ome("0.6", "zyx", {"coordinateSystems": systems, **({"coordinateTransformations": between} if between else {})}, transforms,
               lambda k: lambda *v: centre(*in_unit(k, v)))


def as_object(name: str, path: bool) -> dict:
    return {"path": name} if path else {"name": name}


def as_text(name: str, _path: bool) -> str:
    return name


# ----------------------------------------------------------- precomputed


def precomputed() -> dict:
    files, table, scales = {}, [], []
    for k, size in enumerate(SIZES):
        a, f = voxels(k, size), 2**k
        res, off = [1000 * f, 2000 * f, 4000 * f], [10 // f, 20 // f, 30 // f]
        table += points(f"s{k}", a, lambda *v, res=res, off=off: [(o + i + 0.5) * r * 1e-6 for i, o, r in zip(v, off, res)])
        scales.append({"key": f"s{k}", "size": size, "resolution": res, "voxel_offset": off, "chunk_sizes": [size], "encoding": "raw"})
        files[f"s{k}/" + "_".join(f"{o}-{o + n}" for o, n in zip(off, size))] = a.T.astype("<u2").tobytes()
    files["info"] = js({"@type": "neuroglancer_multiscale_volume", "type": "image", "data_type": "uint16", "num_channels": 1, "scales": scales})
    return {"files": files, "points": table}


# ----------------------------------------------------------------- cases


def refused(case: dict, words: str) -> dict:
    return {"files": case["files"], "refused": words}


def cases() -> dict[str, dict]:
    um = {"resolution": [1, 2, 4], "units": ["um"] * 3}
    fine = (1e-3, 2e-3, 4e-3)
    one = ((1, 1, 1),)
    # Turned a quarter about z and placed by an affine, from the array's micrometres to a world in millimetres.
    world_affine = {"type": "affine", "affine": [[0, -1e-3, 0, 5], [0, 0, 1e-3, -3], [1e-3, 0, 0, 7]], "input": "array", "output": "world"}
    affine_centre = lambda x, y, z: [-y * 1e-3 + 5, x * 1e-3 - 3, z * 1e-3 + 7]  # noqa: E731
    array_um, world_mm = system("array", "zyx", "micrometer"), system("world", "xyz", "millimeter")
    return {
        "n5": {"scheme": "n5", **n5(um, fine, compression={"type": "gzip", "level": 5})},
        "n5-axes-zyx": {"scheme": "n5", **n5({"axes": ["z", "y", "x"], "resolution": [4, 2, 1], "units": ["um"] * 3}, fine, "zyx", factors=((1, 1, 1), (2, 2, 1)))},
        "n5-one-channel": {"scheme": "n5", **n5({"axes": list("xyzc"), "resolution": [1, 2, 4, 1], "units": ["um"] * 3 + [""]}, fine, "xyzc", {"type": "blosc"})},
        "n5-channel-first": {"scheme": "n5", **n5({"axes": list("cxyz"), "resolution": [1, 1, 2, 4], "units": [""] + ["um"] * 3}, fine, "cxyz")},
        "n5-two-channels": {"scheme": "n5", **refused(n5({"axes": list("xyzc"), "resolution": [1, 2, 4, 1], "units": ["um"] * 3 + [""]}, fine, "xyzc", extra=2), "2 long along c")},
        "n5-zstd": {"scheme": "n5", **n5(um, fine, compression={"type": "zstd"}, factors=one)},
        "n5-zlib": {"scheme": "n5", **n5(um, fine, compression={"type": "gzip", "useZlib": True}, factors=one)},
        "n5-compression-type": {"scheme": "n5", **n5(um, fine, compression={"type": "gzip"}, factors=one, first_n5=True)},
        "n5-pixel-resolution": {"scheme": "n5", **n5({"pixelResolution": {"unit": "nm", "dimensions": [1, 2, 4]}, "resolution": [9, 9, 9]}, (1e-6, 2e-6, 4e-6), factors=one)},
        "n5-megametre": {"scheme": "n5", **n5({"resolution": [1, 2, 4], "units": ["Mm"] * 3}, (1e9, 2e9, 4e9), factors=one)},
        "n5-unknown-unit": {"scheme": "n5", **refused(n5({"resolution": [1, 2, 4], "units": ["furlong"] * 3}, fine, factors=one), "furlong")},
        # What a missing unit should mean is not settled: N5's is read as micrometres (Neuroglancer: nanometres), and said to be assumed.
        "n5-no-unit": {"scheme": "n5", "assumed": "micrometer", **n5({"resolution": [1, 2, 4]}, fine, factors=one)},
        "ome04": {"scheme": "zarr", **simple("0.4", "micrometer", 1e-3)},
        "ome04-tczyx": {"scheme": "zarr", **simple("0.4", "micrometer", 1e-3, "tczyx")},
        "ome05-inch": {"scheme": "zarr", **simple("0.5", "inch", 25.4)},
        "ome05-angstrom": {"scheme": "zarr", **simple("0.5", "angstrom", 1e-7)},
        "ome05-unknown-unit": {"scheme": "zarr", **refused(simple("0.5", "furlong", 1), "furlong")},
        "ome05-no-unit": {"scheme": "zarr", "assumed": "millimeter", **simple("0.5", None, 1)},
        # The levels' own system is listed second: the first (x, y, z in mm) is one no transform leads to.
        "ome06-listed-second": {"scheme": "zarr", **with_systems([world_mm, array_um], [], lambda x, y, z: [x * 1e-3, y * 1e-3, z * 1e-3], as_object)},
        "ome06-affine": {"scheme": "zarr", **with_systems([array_um, world_mm], [world_affine], affine_centre, as_text)},
        "ome06-affine-listed-first": {"scheme": "zarr", **with_systems([world_mm, array_um], [world_affine], affine_centre, as_text)},
        "ome06-rotation": {"scheme": "zarr", **with_systems(
            [array_um, system("turned", "zyx", "micrometer")],
            [{"type": "rotation", "rotation": [[1, 0, 0], [0, 0, 1], [0, -1, 0]], "input": as_object("array", False), "output": as_object("turned", False)}],
            lambda x, y, z: [-y * 1e-3, x * 1e-3, z * 1e-3], as_object)},
        "ome06-map-axis": {"scheme": "zarr", **with_systems(
            [array_um, system("world", "xyz", "micrometer")], [{"type": "mapAxis", "mapAxis": [2, 1, 0], "input": "array", "output": "world"}],
            lambda x, y, z: [x * 1e-3, y * 1e-3, z * 1e-3], as_text)},
        "precomputed": {"scheme": "precomputed", **precomputed()},
    }


def built() -> dict:
    out = {}
    for name, case in cases().items():
        out[name] = {**case, "files": {k: base64.b64encode(v).decode() for k, v in case["files"].items()}}
    return {
        "about": "Small images (files in base64) with where voxels' centres lie (mm) and their values, or the words of the refusal; and millimetres in each unit of length. Written by make_reader_vectors.py; every reader must agree with it.",
        "units": UNITS,
        "cases": out,
    }


def main():
    OUT.write_text(json.dumps(built(), indent=1) + "\n")
    print(f"wrote {OUT} ({OUT.stat().st_size / 1024:.0f} KB, {len(cases())} images)")


if __name__ == "__main__":
    main()
