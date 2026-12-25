"""Writes data/bad_data.json.gz: small stores, each with one thing wrong or unusual about it, as files met in practice have
(axes in another order or not named, components first or last, a number type or compression other than the one written
down, files cut short or replaced by a web page, levels missing, transforms that cannot be).  The page's readers and the
runner's are run over the same stores.

Each case says what is wrong (`about`) and what the image really holds (`truth`: some voxels, x, y, z, with the value or
the components there), so that a reader that shows something else is caught.  A case with no truth cannot be read by
anyone.

    python make_bad_data.py
"""

from __future__ import annotations

import base64
import gzip
import json
import struct
from pathlib import Path

import numpy as np

OUT = Path(__file__).with_name("data") / "bad_data.json.gz"

#: The image's size by z, y, x: no two alike, so that swapped axes show.
SIZE = (6, 8, 10)
CHUNK = {"z": 3, "y": 4, "x": 5}
#: Voxels (x, y, z) whose values are checked.
POINTS = [(0, 0, 0), (1, 2, 3), (9, 0, 5), (4, 7, 2), (9, 7, 5)]


def js(o) -> bytes:
    return json.dumps(o).encode()


def image(size=SIZE) -> np.ndarray:
    """Values by z, y, x: every voxel's its own, none 0."""
    z, y, x = np.meshgrid(*(np.arange(n) for n in size), indexing="ij")
    return (1 + x + 10 * y + 100 * z).astype(np.uint16)


def vectors() -> np.ndarray:
    """A direction in every voxel, by component (x, y, z), z, y, x: a bundle that bends, of length 1."""
    z, y, x = np.meshgrid(*(np.arange(n) for n in SIZE), indexing="ij")
    angle = 0.1 * x + 0.05 * z
    v = np.stack([np.cos(angle), np.sin(angle), 0.2 + 0.05 * y])
    return (v / np.linalg.norm(v, axis=0)).astype(np.float32)


def tensors() -> np.ndarray:
    """A diffusion tensor along each of those directions: xx, xy, xz, yy, yz, zz."""
    v = vectors()
    return np.stack([1.4 * v[i] * v[j] + (0.3 if i == j else 0) for i in range(3) for j in range(i, 3)]).astype(np.float32)


def truth_of(a: np.ndarray, components: bool = False) -> list[dict]:
    """What the image holds at POINTS: `a` by (component,) z, y, x."""
    return [{"voxel": list(p), "value": [round(float(c), 5) for c in a[(slice(None), *p[::-1])]] if components else a[p[::-1]].item()} for p in POINTS]


# ------------------------------------------------------------------ writing

V3_NAMES = {"u1": "uint8", "u2": "uint16", "u4": "uint32", "u8": "uint64", "i1": "int8", "i2": "int16", "i4": "int32", "i8": "int64",
            "f2": "float16", "f4": "float32", "f8": "float64", "b1": "bool", "c8": "complex64"}


def crc32c(data: bytes) -> bytes:
    import google_crc32c

    return struct.pack("<I", google_crc32c.value(data))


def packed(raw: bytes, codec: str | None) -> bytes:
    import numcodecs

    if codec is None:
        return raw
    if codec == "gzip":
        return gzip.compress(raw, mtime=0)
    if codec == "zstd":
        return bytes(numcodecs.Zstd(3).encode(raw))
    if codec == "crc32c":
        return raw + crc32c(raw)
    if codec == "blosc":
        return bytes(numcodecs.Blosc(cname="lz4", clevel=3, shuffle=1).encode(raw))
    raise ValueError(codec)


CODEC = {"gzip": {"name": "gzip", "configuration": {"level": 5}}, "zstd": {"name": "zstd", "configuration": {"level": 3, "checksum": False}}, "crc32c": {"name": "crc32c"},
         "blosc": {"name": "blosc", "configuration": {"cname": "lz4", "clevel": 3, "shuffle": "shuffle", "typesize": 2, "blocksize": 0}}}


def v3_array(a: np.ndarray, chunk, *, codec=None, said_codecs=None, said_type=None, endian="little", separator="/", said_separator=None, fill=0, said_shape=None,
             bytes_of=None) -> dict[str, bytes]:
    """An array in Zarr v3 files.  `said_…` is what its zarr.json says where that is not what the files hold."""
    kind = a.dtype.str[1:]
    big = endian == "big"
    codecs = said_codecs if said_codecs is not None else [
        {"name": "bytes", "configuration": {"endian": endian}} if a.dtype.itemsize > 1 else {"name": "bytes"}, *([CODEC[codec]] if codec else [])]
    files = {"zarr.json": js({"zarr_format": 3, "node_type": "array", "shape": said_shape or a.shape, "data_type": said_type or V3_NAMES[kind],
                              "chunk_grid": {"name": "regular", "configuration": {"chunk_shape": chunk}},
                              "chunk_key_encoding": {"name": "default", "configuration": {"separator": said_separator or separator}}, "fill_value": fill, "codecs": codecs, "attributes": {}})}
    for index in np.ndindex(*(-(-n // c) for n, c in zip(a.shape, chunk))):
        part = a[tuple(slice(i * c, (i + 1) * c) for i, c in zip(index, chunk))]
        whole = np.zeros(chunk, a.dtype)
        whole[tuple(slice(0, n) for n in part.shape)] = part
        raw = whole.astype(whole.dtype.newbyteorder(">" if big else "<")).tobytes()
        files["c" + separator + separator.join(map(str, index))] = packed(raw, codec) if bytes_of is None else bytes_of(raw)
    return files


def sharded(a: np.ndarray, chunk) -> dict[str, bytes]:
    """An array in Zarr v3 with all its chunks in one file, their places at its end."""
    little = {"name": "bytes", "configuration": {"endian": "little"}}
    shard = [-(-n // c) * c for n, c in zip(a.shape, chunk)]
    pieces = v3_array(a, chunk)
    meta = json.loads(pieces.pop("zarr.json"))
    meta["chunk_grid"]["configuration"]["chunk_shape"] = shard
    meta["codecs"] = [{"name": "sharding_indexed", "configuration": {"chunk_shape": chunk, "codecs": [little], "index_codecs": [little, CODEC["crc32c"]], "index_location": "end"}}]
    body, index = b"", b""
    for piece in pieces.values():
        index += struct.pack("<QQ", len(body), len(piece))
        body += piece
    return {"zarr.json": js(meta), "c/" + "/".join("0" * len(chunk)): body + index + crc32c(index)}


def v2_array(a: np.ndarray, chunk, *, order="C", said_type=None, compressor=None, filters=None, fill=0) -> dict[str, bytes]:
    files = {".zarray": js({"zarr_format": 2, "shape": a.shape, "chunks": chunk, "dtype": said_type or a.dtype.newbyteorder("<").str, "compressor": compressor, "fill_value": fill,
                            "order": order, "filters": filters})}
    for index in np.ndindex(*(-(-n // c) for n, c in zip(a.shape, chunk))):
        part = a[tuple(slice(i * c, (i + 1) * c) for i, c in zip(index, chunk))]
        whole = np.zeros(chunk, a.dtype)
        whole[tuple(slice(0, n) for n in part.shape)] = part
        files[".".join(map(str, index))] = whole.tobytes(order=order)
    return files


AXES = {"x": {"name": "x", "type": "space", "unit": "millimeter"}, "y": {"name": "y", "type": "space", "unit": "millimeter"}, "z": {"name": "z", "type": "space", "unit": "millimeter"},
        "c": {"name": "c", "type": "channel"}, "t": {"name": "t", "type": "time", "unit": "second"}}


def ome(arrays: list[dict[str, bytes]], said_axes, *, scales=None, version="0.5", axes_json=None, extra=None, datasets=None) -> dict[str, bytes]:
    """An OME-Zarr image of these arrays, one a level, whose metadata names the axes `said_axes`."""
    n = len(said_axes)
    scales = scales or [[2.0**k if a in "xyz" else 1.0 for a in said_axes] for k in range(len(arrays))]
    listed = datasets if datasets is not None else [{"path": str(k), "coordinateTransformations": [{"type": "scale", "scale": s}]} for k, s in enumerate(scales)]
    axes = axes_json if axes_json is not None else [AXES.get(a, {"name": a}) for a in said_axes]
    multiscale = {"name": "image", **({"axes": axes} if axes else {}), "datasets": listed, **(extra or {})}
    assert n or axes_json == []
    if version == "0.5":
        files = {"zarr.json": js({"zarr_format": 3, "node_type": "group", "attributes": {"ome": {"version": "0.5", "multiscales": [multiscale]}}})}
    else:
        files = {".zgroup": js({"zarr_format": 2}), ".zattrs": js({"multiscales": [{"version": version, **multiscale}]})}
    for k, array in enumerate(arrays):
        files |= {f"{k}/{key}": data for key, data in array.items()}
    return files


def order(a: np.ndarray, have: str, want: str) -> np.ndarray:
    """`a`, its axes `have`, with its axes in the order `want` (an axis it has not is 1 long)."""
    a = np.transpose(a, [have.index(c) for c in want if c in have])
    return a.reshape([1 if c not in have else a.shape[[w for w in want if w in have].index(c)] for c in want])


def chunks_for(axes: str, shape, **own) -> list[int]:
    return [min(n, own.get(a, CHUNK.get(a, n))) for a, n in zip(axes, shape)]


CASES: dict[str, dict] = {}


def case(name: str, about: str, files: dict[str, bytes], truth: list[dict] | None, kind="image", scheme="zarr") -> None:
    assert name not in CASES
    CASES[name] = {"kind": kind, "about": about, "scheme": scheme, "files": {k: base64.b64encode(v).decode() for k, v in files.items()}, "truth": truth}


def images() -> None:
    a = image()
    half = image((3, 4, 5))
    ok = truth_of(a)
    chunk = chunks_for("zyx", a.shape)

    def one(name, about, truth=ok, said="zyx", a=a, chunk=chunk, ome_args=None, **args):
        case(name, about, ome([v3_array(a, chunk, **args)], said, **(ome_args or {})), truth)

    one("good", "Nothing is wrong: what every reader must read")

    # ---- axes
    for stored, name in (("xyz", "x first"), ("yxz", "y first")):
        b = order(a, "zyx", stored)
        case(f"axes {stored}", f"The axes are stored {name}, and the metadata says so", ome([v3_array(b, chunks_for(stored, b.shape))], stored), ok)
    b = order(a, "zyx", "xyz")
    case("axes said zyx, stored xyz", "The metadata names the axes z, y, x; the array is stored x, y, z", ome([v3_array(b, chunks_for("xyz", b.shape))], "zyx"), None)
    one("axes capital", "The axes are named X, Y, Z", ome_args={"axes_json": [{"name": n.upper(), "type": "space", "unit": "millimeter"} for n in "zyx"]})
    one("axes long names", "The axes are named depth, height and width", ome_args={"axes_json": [{"name": n, "type": "space", "unit": "millimeter"} for n in ("depth", "height", "width")]})
    one("axes as strings", "The axes are plain strings, as OME-Zarr 0.3 wrote them", ome_args={"axes_json": ["z", "y", "x"]})
    one("axes twice x", "Two axes are named x", ome_args={"axes_json": [AXES["x"], AXES["y"], AXES["x"]]}, truth=None)
    one("axes missing", "The metadata names no axes", ome_args={"axes_json": []})
    five = a.reshape(1, 1, *a.shape)
    case("axes missing 5-D", "No axes named, five of them: t, c, z, y, x, which OME-Zarr 0.1 and 0.2 fixed", ome([v2_array(five, [1, 1, *chunk])], "tczyx", version="0.2", axes_json=[], datasets=[{"path": "0"}]), ok)
    case("axes one too few, 1 long", "The array has an axis more than the metadata names, 1 long", ome([v3_array(a[None], [1, *chunk])], "zyx"), ok)
    case("axes one too many", "The metadata names five axes; the array has three", ome([v3_array(a, chunk)], "tczyx"), ok)
    rgb = np.stack([a, a + 1000, a + 2000])
    case("channels first", "Three channels, first", ome([v3_array(rgb, [1, *chunk])], "czyx"), ok)
    b = order(rgb, "czyx", "zyxc")
    case("channels last", "Three channels, last", ome([v3_array(b, [*chunk, 3])], "zyxc"), ok)
    case("channels last, unnamed", "Three channels last, which the metadata does not name", ome([v3_array(b, [*chunk, 3])], "zyx"), ok)
    case("channels said first, stored last", "The metadata puts the channels first; they are stored last", ome([v3_array(b, [*chunk, 3])], "czyx"), ok)
    case("time series", "Four time points", ome([v3_array(np.stack([a, a + 1000, a + 2000, a + 3000]), [1, *chunk])], "tzyx"), ok)
    case("2-D", "One slice: y and x alone", ome([v3_array(a[0], chunk[1:])], "yx"), None)

    # ---- number types
    for kind, name in (("u1", "uint8"), ("i2", "int16"), ("u4", "uint32"), ("i4", "int32"), ("f4", "float32"), ("f8", "float64"), ("u8", "uint64"), ("i8", "int64"), ("f2", "float16")):
        b = (a % 251 if kind == "u1" else a).astype(kind)
        one(f"type {name}", f"The voxels are {name}", truth_of(b), a=b)
    one("type bool", "The voxels are true or false", truth_of((a % 2).astype(np.uint8)), a=(a % 2).astype(bool), fill=False)
    # (What the page's views convert as they are read.)
    f8, i8 = a.astype("f8"), a.astype("i8")
    one("type float64, big-endian zstd", "The voxels are float64, high byte first, compressed", truth_of(f8 + 0.5), a=f8 + 0.5, endian="big", codec="zstd", fill="NaN")
    far = f8.copy()
    far[0, 1, 1], far[1, 1, 1], far[2, 1, 1] = 1e300, -1e300, np.nan
    one("type float64, too large", "Some voxels are beyond what float32 holds", truth_of(far), a=far)
    one("type int64, negative", "The voxels are int64, most of them below 0", truth_of(i8 - 400), a=i8 - 400)
    far = i8.copy()
    far[0, 1, 1], far[1, 1, 1] = 2**40, -(2**40)
    one("type int64, too large", "Some voxels are beyond what int32 holds", truth_of(far), a=far)
    ids = i8 + 2**40
    labels = ome([v3_array(ids, chunk)], "zyx")
    top = json.loads(labels["zarr.json"])
    top["attributes"]["ome"]["image-label"] = {"version": "0.5"}
    case("type int64, labels", "A label image in int64, its labels beyond what int32 holds", labels | {"zarr.json": js(top)}, truth_of(ids))
    case("type float64, one file", "The voxels are float64, all chunks in one file (a shard)", ome([sharded(f8, chunk)], "zyx"), truth_of(f8))
    for kind, name in (("<f8", "float64"), (">i8", "int64, high byte first"), ("<f2", "float16"), ("|b1", "bool")):
        b = (a % 2 if kind == "|b1" else a).astype(kind)
        case(f"v2 type {name}", f"Zarr v2, the voxels {name}", ome([v2_array(b, chunk, said_type=kind, fill=False if kind == "|b1" else 0, order="F" if kind == "<f8" else "C")], "zyx", version="0.4"),
             truth_of(b.astype("u1") if kind == "|b1" else b))
    one("type complex64", "The voxels are complex numbers", None, a=a.astype("c8"), fill=[0, 0])
    one("type big-endian", "The bytes are stored high byte first, and the metadata says so", endian="big")
    one("type unknown", "The number type is one no reader knows", None, said_type="posit16")
    one("type said uint8, is uint16", "The metadata says uint8; the chunks hold uint16, twice the bytes", said_type="uint8")
    one("type said uint32, is uint16", "The metadata says uint32; the chunks hold uint16, half the bytes", said_type="uint32")
    one("type said float32, is uint32", "The metadata says float32; the chunks hold uint32, the same number of bytes", a=a.astype("u4"), said_type="float32")
    nan = a.astype("f4").copy()
    nan[0, 1, 1], nan[1, 1, 1], nan[2, 1, 1] = np.nan, np.inf, -np.inf
    one("values NaN and infinite", "Some voxels are NaN or infinite", truth_of(nan), a=nan)
    one("values all NaN", "Every voxel is NaN", None, a=np.full_like(nan, np.nan))
    one("values all the same", "Every voxel has the same value", truth_of(np.full_like(a, 7)), a=np.full_like(a, 7))

    # ---- compression
    for codec in ("gzip", "zstd", "blosc", "crc32c"):
        one(f"packed {codec}", f"The chunks are compressed with {codec}, and the metadata says so", codec=codec)
    little = {"name": "bytes", "configuration": {"endian": "little"}}
    one("packed gzip, said raw", "The chunks are gzip; the metadata says they are not compressed", codec="gzip", said_codecs=[little])
    one("packed zstd, said raw", "The chunks are zstd; the metadata says they are not compressed", codec="zstd", said_codecs=[little])
    one("packed zstd, said gzip", "The chunks are zstd; the metadata says gzip", codec="zstd", said_codecs=[little, CODEC["gzip"]])
    one("raw, said gzip", "The chunks are not compressed; the metadata says gzip", said_codecs=[little, CODEC["gzip"]])
    one("raw, said zstd", "The chunks are not compressed; the metadata says zstd", said_codecs=[little, CODEC["zstd"]])
    one("raw, said blosc", "The chunks are not compressed; the metadata says blosc", said_codecs=[little, CODEC["blosc"]])
    one("packing unknown", "The compression is one no reader knows", None, said_codecs=[little, {"name": "lz77-ultra", "configuration": {}}])
    one("packing with no bytes codec", "The metadata lists zstd alone, without how numbers become bytes", codec="zstd", said_codecs=[CODEC["zstd"]])

    # ---- files
    def broken(name, about, change, codec="zstd", truth=None):
        files = ome([v3_array(a, chunk, codec=codec)], "zyx")
        change(files)
        case(name, about, files, truth)

    page = b"<!DOCTYPE html><html><body><h1>Sign in</h1></body></html>"
    first, second = "0/c/0/0/0", "0/c/0/0/1"
    broken("file cut short", "A chunk's file ends halfway", lambda f: f.update({first: f[first][: len(f[first]) // 2]}))
    broken("file cut short, raw", "An uncompressed chunk's file ends halfway", lambda f: f.update({first: f[first][: len(f[first]) // 2]}), codec=None)
    broken("file empty", "A chunk's file has no bytes in it", lambda f: f.update({first: b""}))
    broken("file with wrong bytes", "Bytes in the middle of a chunk's file are not what was written", lambda f: f.update({first: f[first][:12] + bytes(b ^ 255 for b in f[first][12:24]) + f[first][24:]}))
    broken("file fails its checksum", "A chunk does not match the checksum stored with it", lambda f: f.update({first: bytes([f[first][0] ^ 1]) + f[first][1:]}), codec="crc32c")
    broken("file is a web page", "The server answers a chunk with a sign-in page", lambda f: f.update({first: page}))
    broken("file missing", "One chunk is not there: it is empty, by the rules of Zarr", lambda f: f.pop(second), truth=[p for p in ok if not 5 <= p["voxel"][0] or p["voxel"][1] >= 4 or p["voxel"][2] >= 3])
    broken("every file missing", "No chunk is there at all", lambda f: [f.pop(k) for k in list(f) if k.startswith("0/c/")])
    one("files under other names", "The chunks are named 0.0.0; the metadata says 0/0/0", separator=".", said_separator="/")
    broken("description is a web page", "The server answers the image's description with a sign-in page", lambda f: f.update({"zarr.json": page}))
    broken("description cut short", "The image's description ends halfway", lambda f: f.update({"zarr.json": f["zarr.json"][: len(f["zarr.json"]) // 2]}))
    broken("array description missing", "The level the image names is not there", lambda f: f.pop("0/zarr.json"))
    broken("no image described", "The group says nothing of an image", lambda f: f.update({"zarr.json": js({"zarr_format": 3, "node_type": "group", "attributes": {}})}), truth=ok)
    case("array alone", "One array, with no image described round it", v3_array(a, chunk), ok)

    # ---- transforms and levels
    def placed(name, about, transforms, truth=ok):
        case(name, about, ome([v3_array(a, chunk)], "zyx", datasets=[{"path": "0", **({} if transforms is None else {"coordinateTransformations": transforms})}]), truth)

    placed("no transform", "The level has no scale", None)
    placed("scale 0", "A voxel is 0 long along z", [{"type": "scale", "scale": [0, 1, 1]}])
    placed("scale negative", "The scale along x is negative: the image is mirrored", [{"type": "scale", "scale": [1, 1, -1]}])
    placed("scale NaN", "The scale is not a number", [{"type": "scale", "scale": [1, None, 1]}])
    placed("scale too short", "The scale has two numbers for three axes", [{"type": "scale", "scale": [1, 1]}])
    placed("scale far apart", "Voxels a million times longer along z than along x", [{"type": "scale", "scale": [1e6, 1, 1]}])
    placed("transform unknown", "The transform is one no reader knows", [{"type": "displacement", "path": "warp"}])
    one("unit unknown", "The unit is one nobody knows", ome_args={"axes_json": [{**AXES[n], "unit": "furlongish"} for n in "zyx"]})
    two = [v3_array(half, chunks_for("zyx", half.shape)), v3_array(a, chunk)]
    case("levels coarse first", "The levels are listed coarsest first", ome(two, "zyx", scales=[[2.0] * 3, [1.0] * 3]), ok)
    case("levels all scale 1", "Both levels say their voxels are the same size", ome([v3_array(a, chunk), two[0]], "zyx", scales=[[1.0] * 3, [1.0] * 3]), ok)
    files = ome([v3_array(a, chunk), two[0]], "zyx")
    case("level missing", "The metadata names a second level that is not there", {k: v for k, v in files.items() if not k.startswith("1/")}, ok)
    case("no levels", "The metadata lists no levels", ome([v3_array(a, chunk)], "zyx", datasets=[]), None)

    # ---- Zarr v2
    case("v2 columns first", "Zarr v2, chunks in Fortran order", ome([v2_array(a, chunk, order="F")], "zyx", version="0.4"), ok)
    case("v2 filter unknown", "Zarr v2 with a filter no reader knows", ome([v2_array(a, chunk, filters=[{"id": "wavelet9"}])], "zyx", version="0.4"), None)
    case("v2 fill null", "Zarr v2 with no fill value", ome([v2_array(a, chunk, fill=None)], "zyx", version="0.4"), ok)
    case("v2 objects", "Zarr v2 of Python objects", ome([v2_array(a, chunk, said_type="|O")], "zyx", version="0.4"), None)


def orientations() -> None:
    v, d = vectors(), tensors()
    ok, okd = truth_of(v, True), truth_of(d, True)

    def field(name, about, a, stored, said=None, truth=ok, axes_json=None, **args):
        b = order(a, "czyx", stored)
        case(name, about, ome([v3_array(b, chunks_for(stored, b.shape), **args)], said or stored, axes_json=axes_json), truth, "orientations")

    field("vectors first", "Directions, their three numbers first", v, "czyx")
    field("vectors last", "Directions, their three numbers last", v, "zyxc")
    field("vectors in the middle", "Directions, their three numbers between z and y", v, "zcyx")
    field("vectors last, said first", "The metadata puts the three numbers first; they are stored last", v, "zyxc", "czyx")
    field("vectors first, said last", "The metadata puts the three numbers last; they are stored first", v, "czyx", "zyxc")
    field("vectors last, unnamed", "The three numbers are last; the metadata names z, y and x alone", v, "zyxc", "zyx")
    field("vectors first, unnamed", "The three numbers are first; the metadata names z, y and x alone", v, "czyx", "zyx")
    field("vectors along t", "The three numbers are along an axis named t", v, "tzyx".replace("t", "c"), axes_json=[AXES["t"], AXES["z"], AXES["y"], AXES["x"]])
    field("vectors along another name", "The three numbers are along an axis named v, with no type", v, "czyx", axes_json=[{"name": "v"}, AXES["z"], AXES["y"], AXES["x"]])
    field("vectors xyz, component last", "NIfTI's order: x, y, z, then the three numbers", v, "xyzc")
    field("vectors big-endian", "Directions stored high byte first", v, "czyx", endian="big")
    eight = np.round((v + 1) * 127.5).astype(np.uint8)
    field("vectors as uint8", "Directions packed in bytes, 0 to 255 for -1 to 1", eight, "czyx", truth=ok)
    field("vectors as int16", "Directions packed in int16, -32767 to 32767", np.round(v * 32767).astype(np.int16), "czyx", truth=ok)
    field("vectors not of length 1", "Directions scaled by their strength", v * 40, "czyx", truth=truth_of(v * 40, True))
    holes = v.copy()
    holes[:, :2] = np.nan
    holes[:, 2] = 0
    field("vectors with holes", "Directions with NaN and zeros where there is no tissue", holes, "czyx", truth=[p for p in ok if p["voxel"][2] > 2])
    field("vectors all zero", "Every direction is 0, 0, 0", v * 0, "czyx", truth=None)
    field("two numbers", "Two numbers a voxel: angles, or directions in a plane", v[:2], "czyx", truth=None)
    field("one number", "One number a voxel, along an axis of components", v[:1], "czyx", truth=None)
    field("tensors first", "Tensors, their six numbers first", d, "czyx", truth=okd)
    field("tensors last", "Tensors, their six numbers last", d, "zyxc", truth=okd)
    field("tensors last, said first", "The metadata puts the six numbers first; they are stored last", d, "zyxc", "czyx", truth=okd)
    nine = np.stack([d[[0, 1, 2, 1, 3, 4, 2, 4, 5][k]] for k in range(9)])
    field("tensors of nine", "Whole 3 by 3 tensors: nine numbers", nine, "czyx", truth=truth_of(nine, True))
    field("seven numbers", "Seven numbers a voxel: no kind of direction", np.concatenate([d, d[:1]]), "czyx", truth=None)
    # x is three voxels long, as the components are: which axis is which cannot be told from the sizes.
    small = v[:, :, :, :3]
    case("vectors, x also 3 long", "The metadata says components last; x is 3 long too", ome([v3_array(order(small, "czyx", "zyxc"), [3, 4, 3, 3])], "zyxc"),
         [p for p in ok if p["voxel"][0] < 3], "orientations")


def nifti(a: np.ndarray, *, code: int, bits: int, dim=None, pixdim=(1, 1, 1, 1), sform=((1, 0, 0, 0), (0, 1, 0, 0), (0, 0, 1, 0)), sform_code=1, qform_code=0, slope=1.0, inter=0.0, magic=b"n+1\0",
          size_of=348, big=False, offset=352.0, units=2) -> bytes:
    """A NIfTI-1 file of `a`, by x, y, z(, t, v)."""
    e = ">" if big else "<"
    h = bytearray(352)
    dim = dim or [a.ndim, *a.shape, *[1] * (7 - a.ndim)]
    struct.pack_into(e + "i", h, 0, size_of)
    struct.pack_into(e + "8h", h, 40, *dim)
    struct.pack_into(e + "hh", h, 70, code, bits)
    struct.pack_into(e + "8f", h, 76, pixdim[0], *pixdim[1:], 1, 1, 1, 1)
    struct.pack_into(e + "fff", h, 108, offset, slope, inter)
    h[123] = units
    struct.pack_into(e + "hh", h, 252, qform_code, sform_code)
    for k, row in enumerate(sform):
        struct.pack_into(e + "4f", h, 280 + 16 * k, *row)
    h[344:348] = magic
    return bytes(h) + a.astype(a.dtype.newbyteorder(e)).tobytes(order="F")


def niftis() -> None:
    a = image()
    x = order(a, "zyx", "xyz")
    ok = truth_of(a)

    def file(name, about, data, truth=ok, ext="nii"):
        case(f"nifti {name}", about, {f"image.{ext}": data}, truth, "file", "file")

    file("good", "Nothing is wrong", nifti(x, code=512, bits=16))
    file("big-endian", "Every number stored high byte first", nifti(x, code=512, bits=16, big=True))
    file("no orientation", "Neither the qform nor the sform is set", nifti(x, code=512, bits=16, sform_code=0))
    file("sform flat", "The sform puts every voxel in one plane", nifti(x, code=512, bits=16, sform=((1, 0, 0, 0), (0, 1, 0, 0), (0, 0, 0, 0))))
    file("sform NaN", "The sform has numbers that are not numbers", nifti(x, code=512, bits=16, sform=((float("nan"), 0, 0, 0), (0, 1, 0, 0), (0, 0, 1, 0))))
    file("voxel size 0", "The voxels are 0 long", nifti(x, code=512, bits=16, sform_code=0, pixdim=(1, 0, 0, 0)))
    file("voxel size negative", "The voxels are -1 long along x", nifti(x, code=512, bits=16, sform_code=0, pixdim=(1, -1, 1, 1)))
    file("slope 0", "The scaling is 0, which NIfTI takes as none", nifti(x, code=512, bits=16, slope=0.0))
    file("slope NaN", "The scaling is not a number", nifti(x, code=512, bits=16, slope=float("nan")))
    file("type unknown", "The number type is one NIfTI does not have", nifti(x, code=999, bits=16), None)
    file("type and bits differ", "The type is uint16; the bits a voxel are 8", nifti(x, code=512, bits=8))
    file("cut short", "The file ends halfway", nifti(x, code=512, bits=16)[: 352 + a.size], None)
    file("header only", "The file ends after its header", nifti(x, code=512, bits=16)[:352], None)
    file("not a nifti", "The file is a web page", b"<!DOCTYPE html><html><body>Sign in</body></html>" * 20, None)
    file("empty", "The file has no bytes in it", b"", None)
    file("gz cut short", "The compressed file ends halfway", (lambda g: g[: len(g) // 2])(gzip.compress(nifti(x, code=512, bits=16), mtime=0)), None, "nii.gz")
    file("gz not compressed", "Named .nii.gz, and not compressed", nifti(x, code=512, bits=16), ok, "nii.gz")
    file("compressed, named nii", "Compressed, and named .nii", gzip.compress(nifti(x, code=512, bits=16), mtime=0))
    file("size negative", "A size in the header is negative", nifti(x, code=512, bits=16, dim=[3, 10, -8, 6, 1, 1, 1, 1]), None)
    file("no axes", "The header says 0 axes", nifti(x, code=512, bits=16, dim=[0, 10, 8, 6, 1, 1, 1, 1]), None)
    v = order(vectors(), "czyx", "xyzc")
    file("vectors along the 4th axis", "Directions along the fourth axis, where time goes", nifti(v, code=16, bits=32), None)
    file("vectors along the 5th axis", "Directions along the fifth axis, as NIfTI asks", nifti(v[:, :, :, None], code=16, bits=32), None)


def others() -> None:
    """N5 and precomputed."""
    a = image()
    ok = truth_of(a)
    chunk = [5, 4, 3]
    x = order(a, "zyx", "xyz")

    def n5(name, about, truth=ok, change=None, top=None, x=x, **attributes):
        files = {"attributes.json": js(top if top is not None else {"downsamplingFactors": [[1, 1, 1]], "axes": ["x", "y", "z"], "resolution": [1, 1, 1], "units": ["mm"] * 3}),
                 "s0/attributes.json": js({"dimensions": x.shape, "blockSize": chunk, "dataType": "uint16", "compression": {"type": "raw"}, **attributes})}
        for index in np.ndindex(*(-(-n // c) for n, c in zip(x.shape, chunk))):
            part = x[tuple(slice(i * c, (i + 1) * c) for i, c in zip(index, chunk))]
            head = struct.pack(">HH3I", 0, 3, *part.shape)
            files["s0/" + "/".join(map(str, index))] = head + part.T.astype(x.dtype.newbyteorder(">")).tobytes()
        if change:
            change(files)
        case(f"n5 {name}", about, files, truth, scheme="n5")

    n5("good", "Nothing is wrong")
    n5("type float64", "The voxels are float64", x=x.astype("f8"), dataType="float64")
    n5("type int64", "The voxels are int64", x=x.astype("i8"), dataType="int64")
    n5("said gzip, is raw", "The blocks are not compressed; the metadata says gzip", compression={"type": "gzip", "useZlib": False, "level": -1})
    n5("compression unknown", "The compression is one no reader knows", None, compression={"type": "jpegxs"})
    n5("said uint8, is uint16", "The metadata says uint8; the blocks hold uint16", dataType="uint8")
    n5("block cut short", "A block's file ends halfway", None, change=lambda f: f.update({"s0/0/0/0": f["s0/0/0/0"][:40]}))
    n5("block is a web page", "The server answers a block with a web page", None, change=lambda f: f.update({"s0/0/0/0": b"<!DOCTYPE html><html><body>Sign in</body></html>"}))
    n5("description is a web page", "The server answers the description with a web page", None, change=lambda f: f.update({"attributes.json": b"<!DOCTYPE html><html></html>"}))

    def pre(name, about, truth=ok, change=None, info=None, x=x, **scale):
        files = {"info": js({"@type": "neuroglancer_multiscale_volume", "type": "image", "data_type": "uint16", "num_channels": 1,
                             "scales": [{"key": "1mm", "size": x.shape, "resolution": [1e6] * 3, "voxel_offset": [0, 0, 0], "chunk_sizes": [chunk], "encoding": "raw", **scale}], **(info or {})})}
        for index in np.ndindex(*(-(-n // c) for n, c in zip(x.shape, chunk))):
            lo = [i * c for i, c in zip(index, chunk)]
            part = x[tuple(slice(i, i + c) for i, c in zip(lo, chunk))]
            files["1mm/" + "_".join(f"{b}-{b + n}" for b, n in zip(lo, part.shape))] = part.tobytes(order="F")
        if change:
            change(files)
        case(f"precomputed {name}", about, files, truth, scheme="precomputed")

    pre("good", "Nothing is wrong")
    pre("said jpeg, is raw", "The chunks are raw; the info says jpeg", encoding="jpeg", info={"data_type": "uint8"})
    pre("encoding unknown", "The encoding is one no reader knows", None, encoding="hologram")
    pre("said uint8, is uint16", "The info says uint8; the chunks hold uint16", info={"data_type": "uint8"})
    pre("chunk cut short", "A chunk's file ends halfway", None, change=lambda f: f.update({"1mm/0-5_0-4_0-3": f["1mm/0-5_0-4_0-3"][:50]}))
    pre("three channels said, one stored", "The info says three channels; the chunks hold one", info={"num_channels": 3})
    pre("type float64", "The voxels are float64, which precomputed images do not have", None, info={"data_type": "float64"}, x=x.astype("f8"))
    pre("resolution 0", "The voxels are 0 long along z", resolution=[1e6, 1e6, 0])
    pre("info is a web page", "The server answers the info with a web page", None, change=lambda f: f.update({"info": b"<!DOCTYPE html><html></html>"}))


def built() -> dict:
    CASES.clear()
    images()
    orientations()
    niftis()
    others()
    return CASES


if __name__ == "__main__":
    cases = built()
    OUT.write_bytes(gzip.compress(json.dumps(cases, separators=(",", ":")).encode(), mtime=0))
    print(len(cases), "cases,", OUT.stat().st_size, "bytes")
