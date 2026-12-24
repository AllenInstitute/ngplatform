"""Generates the format 0.11 reader fixtures, `format_0_11.json.gz` in this directory.

Run with a Python that has zarr-vectors 0.11:

    python testdata/generate_011.py

Each kind of geometry is written once and, as `<name>_edited`, edited in
place with `EditSession`: vertices moved to other chunks, removed and added,
objects removed, added, split and joined.

The one file holds every store (its files by path, base64) and what
zarr-vectors-py's own readers give back for it, object by object: positions
(all distinct, so the tests use them to name vertices), the `tag` of each
vertex, and edges or faces as rows of the object's vertices.  It also holds a
few links cells and presence lists as zarr-vectors-py packs them.
"""

import base64
import gzip
import json
import os
import shutil
import tempfile
import warnings

import numpy as np

warnings.filterwarnings("ignore")

import zarr_vectors.core.arrays as zv_arrays  # noqa: E402
from zarr_vectors.building import build_fragment_owner_index  # noqa: E402
from zarr_vectors.constants import FORMAT_VERSION  # noqa: E402
from zarr_vectors.core.link_cells import pack_link_cell  # noqa: E402
from zarr_vectors.core.presence import encode_presence  # noqa: E402
from zarr_vectors.core.store import get_resolution_level, open_store  # noqa: E402
from zarr_vectors.ops import EditSession  # noqa: E402
from zarr_vectors.ops.graph import store_implied_links  # noqa: E402
from zarr_vectors.types.graphs import read_graph, write_graph  # noqa: E402
from zarr_vectors.types.meshes import read_mesh, write_mesh  # noqa: E402
from zarr_vectors.types.points import read_points, write_points  # noqa: E402
from zarr_vectors.types.polylines import read_polylines, write_polylines  # noqa: E402

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "format_0_11.json.gz")
WORK = tempfile.mkdtemp(prefix="zv-fixtures-")
CHUNK = (16.0, 16.0, 16.0)
BOUNDS = ([0.0, 0.0, 0.0], [48.0, 32.0, 32.0])
COMMON = {"chunk_shape": CHUNK, "bounds": BOUNDS}


def path(name):
    return os.path.join(WORK, name + ".zarrvectors")


def edited(name, edits):
    """A copy of store `name` with `edits(session)` applied in place."""
    p = path(f"{name}_edited")
    shutil.copytree(path(name), p)
    with EditSession(open_store(p, mode="r+"), atomic=False) as session:
        edits(session)
    return p


def num_objects(p):
    return zv_arrays.object_row_count(get_resolution_level(open_store(p), 0))


def rows(a):
    return np.asarray(a).tolist()


def graph_truth(p, ids=None):
    out = {}
    for oid in range(num_objects(p)) if ids is None else ids:
        r = read_graph(p, object_ids=[oid], attribute_names=["tag"])
        out[oid] = {
            "positions": rows(r["positions"]),
            "tag": rows(r["vertex_attributes"]["tag"]),
            "edges": rows(r["edges"]),
        }
    return out


def polyline_truth(p):
    out = {oid: {"positions": [], "tag": [], "edges": []} for oid in range(num_objects(p))}
    r = read_polylines(p, attribute_names=["tag"])
    tags = np.ravel(r["vertex_attributes"]["tag"])
    at = 0
    for oid, pieces in zip(r["object_ids"], r["polylines"]):
        positions = np.concatenate(pieces)
        n = len(positions)
        out[int(oid)] = {
            "positions": rows(positions),
            "tag": rows(tags[at:at + n]),
            "edges": [[i, i + 1] for i in range(n - 1)],
        }
        at += n
    return out


def mesh_truth(p):
    out = {}
    for oid in range(num_objects(p)):
        r = read_mesh(p, object_ids=[oid], attribute_names=["tag"])
        out[oid] = {
            "positions": rows(r["vertices"]),
            "tag": rows(r["vertex_attributes"]["tag"]),
            "faces": rows(r["faces"]),
        }
    return out


def point_truth(p):
    out = {}
    for oid in range(num_objects(p)):
        r = read_points(p, object_ids=[oid], attribute_names=["tag"])
        out[oid] = {"positions": rows(r["positions"]), "tag": rows(r["vertex_attributes"]["tag"])}
    return out


# ---------------------------------------------------------------- stores

def tree(rng, start, n):
    """A branching tree of `n` nodes: positions and [child, parent] rows."""
    positions = [np.array(start, float)]
    edges = []
    for i in range(1, n):
        parent = i - 1 if rng.random() < 0.7 else int(rng.integers(0, i))
        step = rng.normal(size=3)
        positions.append(positions[parent] + 5 * step / np.linalg.norm(step))
        edges.append([i, parent])
    low, high = np.array(BOUNDS)
    return np.clip(np.array(positions), low + 0.5, high - 0.5), edges


def trees(rng, sizes):
    starts = [(8, 8, 8), (24, 20, 8), (40, 8, 24), (24, 8, 24)]
    positions, edges, ids = [], [], []
    for oid, (start, n) in enumerate(zip(starts, sizes)):
        at = sum(len(p) for p in positions)
        p, e = tree(rng, start, n)
        positions.append(p)
        edges += [[a + at, b + at] for a, b in e]
        ids += [oid] * n
    positions = np.concatenate(positions).astype("float32")
    # Clipping can bring two nodes together; positions name vertices here.
    positions += (np.arange(len(positions)) % 97)[:, None].astype("float32") / 1024
    return positions, np.array(edges), np.array(ids)


def skeleton_edits(s):
    # To another chunk and back again; to another chunk, off a branch.
    s.edit_vertex(s.vertex_ref(level=0, object_id=0, vertex_index=5), new_pos=[30.5, 25.25, 20.5])
    s.edit_vertex(s.vertex_ref(level=0, object_id=0, vertex_index=2), new_pos=[20.5, 3.25, 3.5])
    s.edit_vertex(s.vertex_ref(level=0, object_id=1, vertex_index=0), new_pos=[41.5, 25.25, 5.5])
    s.remove_vertex(s.vertex_ref(level=0, object_id=1, vertex_index=4))
    s.remove_object(2)
    s.add_object(level=0, vertices=[[3.5, 3.5, 3.5], [3.5, 9.5, 3.5], [3.5, 20.5, 3.5]],
                 attrs={"tag": np.array([900, 901, 902], "float32")})


def store_files(p):
    """Every file of a store, by path within it."""
    out = {}
    for folder, _dirs, files in os.walk(p):
        for name in files:
            full = os.path.join(folder, name)
            with open(full, "rb") as f:
                data = f.read()
            if name == "zarr.json":
                data = json.dumps(json.loads(data), separators=(",", ":")).encode()
            out[os.path.relpath(full, p)] = base64.b64encode(data).decode("ascii")
    return dict(sorted(out.items()))


def main():
    zv_arrays.OBJECT_ATTRIBUTE_ROW_BUCKET = 8
    zv_arrays.OBJECT_INDEX_MANIFEST_BUCKET = 8
    rng = np.random.default_rng(11)
    truth = {}

    positions, edges, ids = trees(rng, [14, 12, 6, 9])
    tag = np.arange(len(positions), dtype="float32")
    skeleton = {"kind": "skeleton", "object_ids": ids, "vertex_attributes": {"tag": tag}, **COMMON}
    write_graph(path("skel"), positions, edges, **skeleton)
    edited("skel", skeleton_edits)
    truth["skel"] = graph_truth(path("skel"))
    truth["skel_edited"] = graph_truth(path("skel_edited"))

    # The same skeletons with every edge stored (convention `explicit`), as a
    # proofreading tool keeps them; then one cut in two, and two joined.
    shutil.copytree(path("skel"), path("skel_explicit"))
    store_implied_links(open_store(path("skel_explicit"), mode="r+"))
    truth["skel_explicit"] = graph_truth(path("skel_explicit"))

    def split_and_join(s):
        s.split_below(s.vertex_ref(level=0, object_id=0, vertex_index=6))
        s.join(s.vertex_ref(level=0, object_id=2, vertex_index=0),
               s.vertex_ref(level=0, object_id=3, vertex_index=4))

    edited("skel_explicit", split_and_join)
    truth["skel_explicit_edited"] = graph_truth(path("skel_explicit_edited"))

    # A graph with loops and values on its links, uncompressed and sharded.
    loops = np.array([[3, 0], [9, 2], [20, 15], [25, 17]])
    graph_edges = np.concatenate([edges, loops])
    write_graph(
        path("graph"), positions, graph_edges, kind="graph", object_ids=ids,
        vertex_attributes={"tag": tag},
        link_attributes={"weight": np.arange(len(graph_edges), dtype="float32"),
                         "kind": (np.arange(len(graph_edges)) % 3).astype("uint8")},
        compressor="none", shard_shape=2, **COMMON,
    )
    # Each fragment's object, as rows (`segment_id`, which an edit leaves as it
    # was) and as ids (`object_id`, which an edit keeps right).
    build_fragment_owner_index(path("graph"))
    level = get_resolution_level(open_store(path("graph"), mode="r+"), 0)
    zv_arrays.create_fragment_attribute_array(level, "segment_id", dtype="uint64")
    for chunk in zv_arrays.list_chunk_keys(level):
        owners = np.asarray(zv_arrays.read_chunk_fragment_attributes(level, "object_id", chunk, dtype=np.int64))
        zv_arrays.write_chunk_fragment_attributes(level, "segment_id", chunk, owners.astype("uint64"), dtype=np.uint64)
    truth["graph"] = graph_truth(path("graph"))

    def graph_edits(s):
        s.edit_vertex(s.vertex_ref(level=0, object_id=0, vertex_index=3), new_pos=[36.5, 3.25, 5.5])
        s.remove_vertex(s.vertex_ref(level=0, object_id=1, vertex_index=2))
        new = s.add_vertex(level=0, pos=[12.5, 12.5, 25.5], object_id=0,
                           attrs={"tag": np.float32(950)})
        end = s.vertex_ref(level=0, object_id=0, vertex_index=0)
        s.add_link(level=0, endpoints=[(new.chunk, s._builder(0, new.chunk).start_of(new.fragment) + new.local),
                                       (end.chunk, s._builder(0, end.chunk).start_of(end.fragment) + end.local)],
                   attrs={"weight": np.float32(77), "kind": np.uint8(9)})
        s.remove_object(3)

    edited("graph", graph_edits)
    truth["graph_edited"] = graph_truth(path("graph_edited"))

    # Object ids that are not row numbers, which the fragments' column holds.
    names = np.array([70, 50, 9, 2**40])
    write_graph(path("graph_ids"), positions, edges, kind="graph", object_ids=names[ids],
                vertex_attributes={"tag": tag}, **COMMON)
    build_fragment_owner_index(path("graph_ids"))
    truth["graph_ids"] = graph_truth(path("graph_ids"), rows(names))
    edited("graph_ids", lambda s: s.edit_vertex(
        s.vertex_ref(level=0, object_id=50, vertex_index=3), new_pos=[36.5, 3.25, 5.5]))
    truth["graph_ids_edited"] = graph_truth(path("graph_ids_edited"), rows(names))

    lines = [
        np.clip(np.cumsum(rng.normal(scale=3.0, size=(n, 3)), axis=0) + start, 0.5, 31.5).astype("float32")
        + (np.arange(n) % 97)[:, None].astype("float32") / 1024
        for n, start in ((14, (8, 8, 8)), (12, (24, 20, 10)), (9, (30, 8, 24)), (1, (5, 5, 5)))
    ]
    first = np.cumsum([0] + [len(l) for l in lines])
    write_polylines(
        path("lines"), lines,
        vertex_attributes={"tag": [np.arange(a, a + len(l), dtype="float32") for a, l in zip(first, lines)]},
        object_attributes={"length": np.array([len(l) for l in lines], "float32")}, **COMMON,
    )
    truth["lines"] = polyline_truth(path("lines"))

    def line_edits(s):
        s.edit_vertex(s.vertex_ref(level=0, object_id=0, vertex_index=4), new_pos=[40.5, 25.25, 25.5])
        s.edit_vertex(s.vertex_ref(level=0, object_id=1, vertex_index=0), new_pos=[2.5, 25.25, 25.5])
        s.remove_vertex(s.vertex_ref(level=0, object_id=1, vertex_index=6))
        s.add_vertex(level=0, pos=[44.5, 28.5, 3.5], object_id=0, attrs={"tag": np.float32(970)})
        s.remove_object(2)
        s.add_object(level=0, vertices=[[4.5, 28.5, 3.5], [12.5, 28.5, 3.5], [20.5, 28.5, 3.5]],
                     attrs={"tag": np.array([980, 981, 982], "float32")})

    edited("lines", line_edits)
    truth["lines_edited"] = polyline_truth(path("lines_edited"))

    # Two sheets of triangles, one above the other, reaching over the same
    # chunks; uncompressed, so an object's own rows can be read by byte range.
    gx, gy = np.meshgrid(np.arange(6), np.arange(5), indexing="ij")
    sheet = np.stack([gx * 7.0 + 3, gy * 6.0 + 2, np.sin(gx + gy) * 3 + 8], -1).reshape(-1, 3)
    quads = [(i * 5 + j, i * 5 + j + 1, i * 5 + j + 5, i * 5 + j + 6) for i in range(5) for j in range(4)]
    tri = np.array([t for a, b, c, d in quads for t in ((a, b, c), (b, d, c))])
    mesh_v = np.concatenate([sheet, sheet + [0.5, 0.5, 3]]).astype("float32")
    mesh_f = np.concatenate([tri, tri + len(sheet)])
    write_mesh(
        path("mesh"), mesh_v, mesh_f, object_ids=np.repeat([0, 1], len(sheet)),
        vertex_attributes={"tag": np.arange(len(mesh_v), dtype="float32")}, compressor="none", **COMMON,
    )
    truth["mesh"] = mesh_truth(path("mesh"))

    def mesh_edits(s):
        s.edit_vertex(s.vertex_ref(level=0, object_id=0, vertex_index=1), new_pos=[25.5, 3.5, 5.5])
        s.remove_vertex(s.vertex_ref(level=0, object_id=1, vertex_index=3))

    edited("mesh", mesh_edits)
    truth["mesh_edited"] = mesh_truth(path("mesh_edited"))

    points = (rng.random((30, 3)) * [47, 31, 31]).astype("float32")
    write_points(
        path("points"), points, object_ids=np.repeat([0, 1, 2], 10),
        vertex_attributes={"tag": np.arange(30, dtype="float32")}, **COMMON,
    )
    truth["points"] = point_truth(path("points"))

    def point_edits(s):
        s.edit_vertex(s.vertex_ref(level=0, object_id=0, vertex_index=1), new_pos=[25.5, 3.5, 5.5])
        s.remove_vertex(s.vertex_ref(level=0, object_id=1, vertex_index=3))
        s.add_vertex(level=0, pos=[5.5, 5.5, 5.75], object_id=1, attrs={"tag": np.float32(960)})
        s.remove_object(2)

    edited("points", point_edits)
    truth["points_edited"] = point_truth(path("points_edited"))

    # Presence lists and packed cells, as they are stored.
    scattered = sorted({tuple(int(x) for x in rng.integers(-40, 400, 3)) for _ in range(300)})
    presence = {
        "filled": [f"{x}.{y}.{z}" for x in range(-2, 5) for y in range(7) for z in range(3, 10)],
        "scattered": [".".join(map(str, c)) for c in scattered],
    }
    cells = {
        "narrow": {"0.0.0": b"\x01\x02\x03", "0.0.+1": b"\x04\x05", "0.-1.0": b"\x06"},
        "wide": {"0.0.+300": b"\x07\x08", "-2.0.0": b"\x09"},
        "faces": {"0.0.0_0.0.0": b"\x0a", "0.0.0_0.0.+1": b"\x0b\x0c", "0.0.+1_0.+1.0": b"\x0d"},
        "widest": {"0.0.+70000": b"\x0e"},
        "empty": {},
    }
    expected = {
        "format_version": FORMAT_VERSION,
        "stores": {name: {"files": store_files(path(name)), "objects": objects}
                   for name, objects in truth.items()},
        "presence": {k: {"keys": v, "stored": encode_presence(v)} for k, v in presence.items()},
        "cells": {
            k: {"segments": {s: list(b) for s, b in v.items()}, "packed": pack_link_cell(v).hex()}
            for k, v in cells.items()
        },
    }
    with open(OUT, "wb") as f, gzip.GzipFile("", "wb", 9, f, mtime=0) as z:
        z.write(json.dumps(expected, separators=(",", ":")).encode())
    shutil.rmtree(WORK)


if __name__ == "__main__":
    main()
