"""Multi-resolution meshes piece by piece (mesh_levels.py): pieces and their children from a manifest, the choice for
a camera (the coarsest far away, finer pieces near and on screen only, within a budget of triangles), and a session of
the meshes alone whose stills and live view read the pieces their cameras need."""

from __future__ import annotations

import json
import struct

import numpy as np
import pytest

import helpers  # noqa: F401 - puts the runner on the path

pytest.importorskip("DracoPy")

from ngplatform_render import mesh_levels  # noqa: E402
from ngplatform_render.camera import Camera  # noqa: E402
from ngplatform_render.meshes import MeshSource  # noqa: E402

CHUNK = 8  # stored units a level-0 piece's box is wide (a unit is a micrometre: 1000 nm)
LEVELS = 3  # boxes of 8, 16 and 32 units: 64, 8 and 1 pieces
TOP = 2 ** 10 - 1


def _box_mesh(lo: np.ndarray, hi: np.ndarray, n: int) -> tuple[np.ndarray, np.ndarray]:
    """A closed box lo..hi, each face cut into n x n squares of two triangles."""
    verts, faces = [], []
    for axis in range(3):
        a, b = [k for k in range(3) if k != axis]
        for side in (0, 1):
            g = np.linspace(0, 1, n + 1)
            uu, vv = np.meshgrid(g, g, indexing="ij")
            p = np.zeros((n + 1, n + 1, 3))
            p[..., axis] = hi[axis] if side else lo[axis]
            p[..., a] = lo[a] + uu * (hi[a] - lo[a])
            p[..., b] = lo[b] + vv * (hi[b] - lo[b])
            base = sum(len(v) for v in verts)
            verts.append(p.reshape(-1, 3))
            idx = np.arange((n + 1) ** 2).reshape(n + 1, n + 1) + base
            q = np.stack([idx[:-1, :-1], idx[1:, :-1], idx[1:, 1:], idx[:-1, 1:]], -1).reshape(-1, 4)
            t = np.concatenate([q[:, [0, 1, 2]], q[:, [0, 2, 3]]])
            faces.append(t if side else t[:, ::-1])
    return np.concatenate(verts), np.concatenate(faces)


def write_multilod_segmentation(root, sid: int = 9) -> None:
    """A precomputed segmentation of one segment whose multi-resolution mesh has LEVELS levels: at level L, a piece a
    node of 8 * 2^L units, each a box inset in its node, faces cut finer at finer levels (4, 2, 1 squares a side)."""
    import DracoPy

    root.mkdir(parents=True, exist_ok=True)
    (root / "info").write_text(json.dumps({"type": "segmentation", "data_type": "uint64", "num_channels": 1, "mesh": "mesh",
                                           "scales": [{"key": "s0", "size": [32, 32, 32], "resolution": [1000, 1000, 1000],
                                                       "voxel_offset": [0, 0, 0], "chunk_sizes": [[32, 32, 32]], "encoding": "raw"}]}))
    (root / "mesh").mkdir()
    (root / "mesh" / "info").write_text(json.dumps({"@type": "neuroglancer_multilod_draco", "vertex_quantization_bits": 10,
                                                    "transform": [1000, 0, 0, 0, 0, 1000, 0, 0, 0, 0, 1000, 0], "lod_scale_multiplier": 1}))
    data, positions, sizes = b"", [], []
    for L in range(LEVELS):
        step = CHUNK * 2 ** L
        n = 2 ** (LEVELS - 1 - L)
        pos = np.array([[x, y, z] for z in range(n) for y in range(n) for x in range(n)], np.uint32)
        sz = []
        for p in pos:
            lo = p * step + 0.1 * step
            hi = (p + 1) * step - 0.1 * step
            v, f = _box_mesh(lo, hi, 2 ** (LEVELS - 1 - L))
            q = np.round((v - p * step) / step * TOP)
            raw = DracoPy.encode(q.astype(np.float32), f.astype(np.uint32), quantization_bits=10, quantization_range=TOP,
                                 quantization_origin=[0, 0, 0], preserve_order=True)
            data += raw
            sz.append(len(raw))
        positions.append(pos)
        sizes.append(np.array(sz, np.uint32))
    m = struct.pack("<3f", CHUNK, CHUNK, CHUNK) + struct.pack("<3f", 0, 0, 0) + struct.pack("<I", LEVELS)
    m += np.array([2 ** L for L in range(LEVELS)], "<f4").tobytes() + np.zeros((LEVELS, 3), "<f4").tobytes()
    m += np.array([len(p) for p in positions], "<u4").tobytes()
    for p, s in zip(positions, sizes):
        m += p.T.astype("<u4").tobytes() + s.astype("<u4").tobytes()
    (root / "mesh" / f"{sid}.index").write_bytes(m)
    (root / "mesh" / str(sid)).write_bytes(data)


def _cam(eye, target, w=64, h=64, fov=30.0) -> mesh_levels.Camera:
    cam = Camera(np.asarray(eye, float), np.asarray(target, float), np.array([0.0, 1.0, 0.0]), fov)
    return mesh_levels.Camera(cam.view_projection(w, h), h)


@pytest.fixture
def levels(tmp_path):
    mesh_levels.CACHE = mesh_levels._Cache(1 << 30)
    write_multilod_segmentation(tmp_path / "seg")
    return mesh_levels.MeshLevels(MeshSource(f"precomputed://{tmp_path / 'seg'}"), [9])


def test_pieces_their_children_boxes_and_typical_edges(levels):
    p = levels.segs[0]
    assert p.levels == 3 and [len(x) for x in p.pos] == [64, 8, 1]
    assert p.roots == [(2, 0)]
    assert sorted(len(k) for k in p.children[2]) == [8] and all(len(k) == 8 for k in p.children[1])
    # Level 1's piece at node (1, 0, 0) covers level 0's nodes (2..3, 0..1, 0..1).
    i = [tuple(x) for x in p.pos[1].tolist()].index((1, 0, 0))
    assert sorted(tuple(x) for x in p.pos[0][p.children[1][i]].tolist()) == [(x, y, z) for x in (2, 3) for y in (0, 1) for z in (0, 1)]
    # Boxes in physical mm (a unit a micrometre): level 2's node is 32 um a side.
    assert np.allclose(p.lo[2][0], 0) and np.allclose(p.hi[2][0], 0.032)
    # A level's typical edge: its box's side over its squares a side (6.4/4, 12.8/2, 25.6/1 um; diagonals longer).
    assert p.edge[0] < p.edge[1] < p.edge[2]
    assert 0.0016 <= p.edge[0] <= 0.0016 * 1.5 and 0.0256 <= p.edge[2] <= 0.0256 * 1.5
    # The decoded triangles are where the store put them: level 0's first piece, a box 0.8..7.2 um.
    t = p.triangles(0, 0)
    assert len(t) == 6 * 16 * 2 and np.allclose(t.reshape(-1, 3).min(0), 0.0008, atol=2e-5) and np.allclose(t.reshape(-1, 3).max(0), 0.0072, atol=2e-5)


def test_a_far_camera_keeps_the_coarsest_and_a_near_one_reads_finer_pieces_on_screen_only(levels):
    far = levels.choose([_cam([0.016, 0.016, 2.0], [0.016, 0.016, 0.016])])
    assert far.by_level == {"0": 0, "1": 0, "2": 1}
    # Close to the corner at the origin, looking at it from the side away from the rest.
    near = levels.choose([_cam([-0.004, 0.004, 0.004], [0.004, 0.004, 0.004], fov=40)])
    assert near.by_level["0"] > 0
    p = levels.segs[0]
    # Nearest the camera, finest: level 0's node at the corner. Off screen, coarser: level 1's node at y, z = 16 .. 32 um,
    # x = 0 .. 16 um is outside the view (at most 7.3 um off its axis there), so it is not replaced by its children.
    corner = [tuple(x) for x in p.pos[0].tolist()].index((0, 0, 0))
    aside = [tuple(x) for x in p.pos[1].tolist()].index((0, 1, 1))
    assert (0, 0, corner) in near.pieces and (0, 1, aside) in near.pieces
    # Behind the camera nothing is refined: looking away from the object, its coarsest piece only.
    away = levels.choose([_cam([-0.004, 0.004, 0.004], [-0.010, 0.004, 0.004])])
    assert away.by_level == {"0": 0, "1": 0, "2": 1}


def test_the_choice_stays_within_its_triangles_and_cameras_together_ask_for_the_most(levels):
    near = _cam([-0.004, 0.004, 0.004], [0.004, 0.004, 0.004], fov=40)
    other = _cam([0.036, 0.028, 0.028], [0.028, 0.028, 0.028], fov=40)
    a, b = levels.choose([near]), levels.choose([other])
    both = levels.choose([near, other])
    assert set(both.pieces) != set(a.pieces) and set(both.pieces) != set(b.pieces)
    assert both.by_level["0"] >= max(a.by_level["0"], b.by_level["0"])
    levels.max_triangles = 200
    small = levels.choose([near, other])
    assert small.estimate <= 200 and small.stopped_by_budget > 0 and small.by_level["0"] == 0
    tris, obj = levels.load(small)
    assert len(tris) == small.triangles and (obj == 0).all()


cp = None
try:
    import cupy as cp  # noqa: F811

    cp.cuda.runtime.getDeviceCount()
except Exception:  # pragma: no cover - no GPU
    cp = None


@pytest.mark.skipif(cp is None, reason="no CUDA device")
def test_a_session_of_meshes_alone_draws_the_pieces_each_view_needs(tmp_path):
    import threading
    import time
    import urllib.request

    from PIL import Image

    from ngplatform_render import server

    mesh_levels.CACHE = mesh_levels._Cache(1 << 30)
    write_multilod_segmentation(tmp_path / "seg")
    srv = server.RenderServer(0, "tok", [tmp_path], 0, tmp_path / "renders")
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_port}"

    def call(method, path, body=None):
        r = urllib.request.Request(base + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                   headers={"X-NGP-Service-Token": "tok", "Content-Type": "application/json"})
        with urllib.request.urlopen(r, timeout=60) as f:
            return json.loads(f.read() or b"null")

    seg = f"precomputed://{tmp_path / 'seg'}"
    # A piece's typical edge at most 20 pixels: far away (a pixel about 2.4 um) the coarsest box, 26 um wide, is enough.
    s = call("POST", "/sessions", {"volume": {"url": server.OBJECTS_ONLY}, "objects": {"url": seg, "ids": ["9"], "edge_px": 20}})
    for _ in range(400):
        info = call("GET", f"/sessions/{s['id']}")
        if info["status"] != "loading":
            break
        time.sleep(0.05)
    assert info["status"] == "ready", info
    assert info["objects"]["lod"] == "auto" and info["objects"]["pieces"] == {"0": 0, "1": 0, "2": 1}

    def view(eye, target, fov=40):
        cam = Camera(np.asarray(eye, float), np.asarray(target, float), np.array([0.0, 1.0, 0.0]), fov)
        return {"inv_view_projection": np.linalg.inv(cam.view_projection(64, 64)).T.ravel().tolist(), "width": 64, "height": 64,
                "max_samples": 4, "preset": "HiP-CT brain", "objects": {"surface": 1.0, "image": False, "colors": {"9": [0.9, 0.3, 0.2]}}}

    def still(v):
        j = call("POST", f"/sessions/{s['id']}/stills", {"view": v, "width": 64, "height": 64, "samples": 8, "background": [0, 0, 0, 0]})
        for _ in range(600):
            got = call("GET", f"/stills/{j['id']}")
            if got["status"] in ("done", "failed", "cancelled"):
                return got
            time.sleep(0.1)
        raise AssertionError("the still did not finish")

    far = still(view([0.016, 0.016, 0.25], [0.016, 0.016, 0.016]))
    assert far["status"] == "done", far
    assert far["objects"]["pieces"] == {"0": 0, "1": 0, "2": 1}
    img = np.asarray(Image.open(far["file"]).convert("RGBA"))
    assert img[32, 32, :3].max() > 40 and img[0, 0, :3].max() == 0  # the box in the middle, nothing at the corners
    near_view = view([-0.004, 0.004, 0.004], [0.004, 0.004, 0.004])
    near = still(near_view)
    assert near["status"] == "done", near
    assert near["objects"]["pieces"]["0"] > 0 and near["objects"]["triangles"] > far["objects"]["triangles"]
    img = np.asarray(Image.open(near["file"]).convert("RGBA"))
    assert img[32, 32, :3].max() > 40 and img[32, 32, 0] > img[32, 32, 2]  # a face of a level-0 box, in the segment's colour
    # The live view reads the pieces its camera needs once it is still, and draws them.
    call("PUT", f"/sessions/{s['id']}/view", near_view)
    for _ in range(300):
        o = call("GET", f"/sessions/{s['id']}")["objects"]
        if o["pieces"]["0"] > 0:
            break
        time.sleep(0.05)
    assert o["pieces"] == near["objects"]["pieces"], o
    srv.shutdown()
