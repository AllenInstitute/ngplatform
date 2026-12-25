"""streaming.pages: bricks built from a sharded store (pages and their aprons, the edge voxel repeated at the
volume's edges), the page tables, and the GPU pool (uploads, empty pages, eviction, freezing). Stores are
written here with zarr-python; GPU tests are small (a few MB)."""

from __future__ import annotations

import itertools

import numpy as np
import pytest

import helpers  # noqa: F401 - puts the runner on the path
from test_streaming_reader import write_store

zarr = pytest.importorskip("zarr")

from ngplatform_render.streaming import pages, reader  # noqa: E402

SHAPE = (70, 50, 90)  # x, y, z: not whole pages, so the far pages run past the edge


def expected_brick(data_xyz: np.ndarray, p) -> np.ndarray:
    """A page's brick (z, y, x) from the whole array (x, y, z): voxels 16 p - 1 .. 16 p + 16, clamped to the volume."""
    idx = [np.clip(np.arange(16 * p[k] - 1, 16 * p[k] + 17), 0, data_xyz.shape[k] - 1) for k in range(3)]
    return np.ascontiguousarray(data_xyz[np.ix_(*idx)].transpose(2, 1, 0))


def all_pages(src: pages.PageSource):
    return list(itertools.product(*[range(n) for n in src.pages]))


@pytest.fixture
def store(tmp_path):
    data = write_store(tmp_path, shape=SHAPE, chunks=(32, 32, 32), shards=(64, 64, 64))
    return tmp_path, data


def test_bricks_match_the_source(store):
    root, data = store
    src = pages.PageSource(reader.ChunkReader(str(root), "0", workers=4))
    assert src.pages == (5, 4, 6)
    ps = all_pages(src)
    got = src.build(ps)
    assert set(got) == set(ps)
    for p in ps:
        assert got[p].shape == (18, 18, 18)
        assert np.array_equal(got[p], expected_brick(data, p)), p
    # Built in a different grouping (one page at a time): the same.
    for p in [(0, 0, 0), (4, 3, 5), (2, 1, 3)]:
        assert np.array_equal(src.build([p])[p], expected_brick(data, p))


def test_bricks_from_zyx_array(tmp_path):
    shape_zyx = (40, 33, 70)
    data = write_store(tmp_path, shape=shape_zyx, names=None)  # unnamed axes: z, y, x
    src = pages.PageSource(reader.ChunkReader(str(tmp_path), "0", workers=4))
    assert src.shape == (70, 33, 40)
    xyz = data.transpose(2, 1, 0)
    for p, b in src.build(all_pages(src)).items():
        assert np.array_equal(b, expected_brick(xyz, p)), p


def test_tables_host_side():
    t = pages.PageTables.__new__(pages.PageTables)  # host side only: no GPU arrays
    t.top_side = 8
    t.page_dims = [(850, 741, 1187), (425, 371, 594)]
    t.cell_dims = [tuple(-(-v // 8) for v in d) for d in t.page_dims]
    sizes = [int(np.prod(d)) for d in t.cell_dims]
    t.offsets = np.array([0, sizes[0]])
    t.h_top = np.full(sum(sizes), -1, np.int32)
    t.h_sub = np.full((2, 512), -1, np.int32)
    t.sub_used = np.zeros(2, np.int32)
    t.free_subs = [1, 0]
    t._top_q, t._sub_q, t._grown = {}, {}, False
    assert sizes[0] == 107 * 93 * 149  # the LADAF heart's level 0: 1.48 M top entries
    t.set((0, 849, 740, 1186), 5)
    t.set((1, 3, 4, 5), pages.EMPTY)
    t.set((0, 0, 0, 0), 7)  # a third cell: the sub-table pool grows
    assert t.get((0, 849, 740, 1186)) == 5 and t.get((1, 3, 4, 5)) == pages.EMPTY and t.get((0, 0, 0, 0)) == 7
    assert t.get((0, 848, 740, 1186)) == pages.NOT_LOADED and t.h_sub.shape[0] == 4
    t.set((0, 849, 740, 1186), pages.NOT_LOADED)  # its cell's last entry: the sub-table freed
    assert t.h_top[t._where((0, 849, 740, 1186))[0]] == -1


cp = pytest.importorskip("cupy")


@pytest.fixture
def gpu():
    try:
        cp.cuda.runtime.getDeviceCount()
    except Exception:  # noqa: BLE001
        pytest.skip("no GPU")
    yield
    cp.get_default_memory_pool().free_all_blocks()


def check_consistent(pool: pages.PagePool, data: np.ndarray, level: int = 0) -> None:
    """Host and GPU tables agree; every resident page's slot holds its brick; slots and pages map one to one."""
    pool.wait()
    t = pool.tables
    assert np.array_equal(cp.asnumpy(t.top), t.h_top)
    assert np.array_equal(cp.asnumpy(t.sub).reshape(t.h_sub.shape), t.h_sub)
    atlas = pool.atlas.read()
    assert len(pool.page_slot) <= pool.atlas.slots
    for k, s in pool.page_slot.items():
        assert pool.slot_page[s] == k and t.get(k) == s
        if k[0] == level:
            assert np.array_equal(pool.atlas.brick(s, atlas), expected_brick(data, k[1:])), k
    for s, k in enumerate(pool.slot_page):
        assert k is None or pool.page_slot[k] == s


def test_a_pool_made_while_the_gpu_is_busy_keeps_its_first_pages(store, gpu, monkeypatch):
    """The atlas's cells are zeroed on the maker's stream and the pages come on the pool's: on a busy GPU the zeroing ran
    after the first pages' upload and wiped what they had written. Here work is put on the first stream just before it."""
    root, data = store
    src = pages.PageSource(reader.ChunkReader(str(root), "0", workers=4))
    keys = [(0, *p) for p in all_pages(src)]
    spin = cp.RawKernel("""extern "C" __global__ void spin(float* x, int n) {
      float v = x[threadIdx.x]; for (int i = 0; i < n; ++i) v = sinf(v) + 1.f; x[threadIdx.x] = v; }""", "spin")
    x = cp.zeros(256, cp.float32)
    spin((1,), (256,), (x, np.int32(1)))  # compiled
    zeros = cp.zeros

    def late(*a, **k):
        spin((1,), (256,), (x, np.int32(1_000_000)))
        return zeros(*a, **k)

    # A pool used first: the first upload of a process loads its kernels, which waits for the GPU's work.
    first = pages.PagePool([src], slots=200, batch=16)
    first.request(keys)
    first.wait()
    first.close()
    monkeypatch.setattr(cp, "zeros", late)
    pool = pages.PagePool([src], slots=200, batch=16)
    monkeypatch.undo()
    try:
        pool.request(keys)
        pool.wait()
        cp.cuda.Stream.null.synchronize()
        check_consistent(pool, data)
        held = [int(s) for s in pool.state(keys) if s >= 0]
        assert held and (cp.asnumpy(pool.atlas.cmax)[held].reshape(len(held), -1).max(1) > 0).all()
    finally:
        pool.close()


def test_pool_round_trip(store, gpu):
    from ngplatform_render import renderer

    root, data = store
    src = pages.PageSource(reader.ChunkReader(str(root), "0", workers=4))
    pool = pages.PagePool([src], slots=200, batch=16)
    try:
        ps = all_pages(src)
        pool.request([(0, *p) for p in ps])
        pool.wait()
        st = pool.state([(0, *p) for p in ps])
        # The zero block (x < 64, y < 32, z < 32: pages x 0..3, y 0..1, z 0..1, aprons included, are all 0): empty.
        empty = {p for p in ps if not expected_brick(data, p).any()}
        assert empty and {p for p, s in zip(ps, st) if s == pages.EMPTY} == empty
        assert pool.stats.uploaded == len(ps) - len(empty) and pool.stats.empty == len(empty)
        check_consistent(pool, data)
        # Cells: as renderer.brick_bounds takes 4-voxel bricks of the whole volume (z, y, x), raw values.
        bmin, bmax, _ = renderer.brick_bounds(cp, np.ascontiguousarray(data.transpose(2, 1, 0)))
        bmin, bmax = np.rint(cp.asnumpy(bmin) * 65535), np.rint(cp.asnumpy(bmax) * 65535)
        cmin, cmax = cp.asnumpy(pool.atlas.cmin), cp.asnumpy(pool.atlas.cmax)
        for p, s in zip(ps, st):
            if s < 0:
                continue
            # Cells of the page inside the volume (past the edge brick_bounds has no cells).
            gz, gy, gx = bmin.shape
            for cz, cy, cx in itertools.product(range(4), repeat=3):
                z, y, x = 4 * p[2] + cz, 4 * p[1] + cy, 4 * p[0] + cx
                if z < gz and y < gy and x < gx:
                    assert cmin[s, cz, cy, cx] == bmin[z, y, x] and cmax[s, cz, cy, cx] == bmax[z, y, x], (p, cz, cy, cx)
        # The texture reads the same values (0..1) at a voxel's centre in the atlas.
        args = pool.kernel_args()
        assert args["atlas_grid"] == pool.atlas.grid and args["top_side"] == pages.TOP
        k = cp.RawKernel(r'''
        extern "C" __global__ void rd(unsigned long long tex, const float* p, int n, float* out) {
          int i = blockIdx.x * blockDim.x + threadIdx.x;
          if (i < n) out[i] = tex3D<float>((cudaTextureObject_t)tex, p[3 * i], p[3 * i + 1], p[3 * i + 2]);
        }''', "rd")
        atlas = pool.atlas.read()
        rng = np.random.default_rng(0)
        pts = rng.integers(0, np.asarray(atlas.shape[::-1]), size=(500, 3))  # x, y, z
        out = cp.zeros(500, cp.float32)
        k((4,), (128,), (np.uint64(args["tex"].ptr), cp.asarray((pts + 0.5).astype(np.float32)), np.int32(500), out))
        assert np.allclose(cp.asnumpy(out) * 65535, atlas[pts[:, 2], pts[:, 1], pts[:, 0]], atol=0.02)
        # Asking again: nothing new is uploaded.
        n = pool.stats.uploaded
        pool.request([(0, *p) for p in ps])
        pool.wait()
        assert pool.stats.uploaded == n
    finally:
        pool.close()


def test_eviction_keeps_tables_consistent(store, gpu):
    root, data = store
    src = pages.PageSource(reader.ChunkReader(str(root), "0", workers=4))
    pool = pages.PagePool([src], slots=8, batch=4)
    try:
        assert pool.atlas.slots == 8
        full = [p for p in all_pages(src) if expected_brick(data, p).any()]
        rng = np.random.default_rng(1)
        for _ in range(12):
            pick = [full[i] for i in rng.choice(len(full), 5, replace=False)]
            pool.request([(0, *p) for p in pick])
            pool.wait()
            assert all(pool.state([(0, *p) for p in pick]) >= 0)  # the latest request is all there
            check_consistent(pool, data)
        assert pool.stats.evicted > 0 and len(pool.page_slot) == 8
        # More than the pool holds in one request: as many as fit, the rest counted.
        ask = [(0, *p) for p in full[:20]]
        st = pool.state(ask)
        new, there = int((st == pages.NOT_LOADED).sum()), int((st >= 0).sum())
        pool.request(ask)
        pool.wait()
        assert pool.stats.overflow == new - (8 - there)  # pages of the request already there stay
        assert all(pool.state(ask)[st >= 0] >= 0)
        check_consistent(pool, data)
        # Pages already in RAM come from there, not the store.
        assert pool.stats.from_host > 0
    finally:
        pool.close()


def test_threshold_and_freeze(store, gpu):
    root, data = store
    src = pages.PageSource(reader.ChunkReader(str(root), "0", workers=4))
    pool = pages.PagePool([src], slots=64, batch=8)
    try:
        ps = [(0, 4, 3, 5), (0, 2, 2, 2), (0, 0, 0, 0)]
        pool.freeze()
        pool.request(ps)
        pool.wait()
        assert all(pool.state(ps) == pages.NOT_LOADED)  # frozen: nothing on the GPU changes...
        deadline = 50
        while len(pool.host.minmax) < 3 and deadline:  # ...but the bricks are read into RAM meanwhile
            import time

            time.sleep(0.05)
            deadline -= 1
        # (0, 0, 0) is all the fill value: only its least and greatest value are kept, not its brick.
        assert len(pool.host.minmax) == 3 and len(pool.host) == 2 and ps[2] not in pool.host
        pool.unfreeze()
        pool.wait()
        st = pool.state(ps)
        assert st[0] >= 0 and st[1] >= 0 and st[2] == pages.EMPTY
        # A threshold above a page's greatest value: that page is let go and marked empty, without reading.
        hi = pool.host.minmax[ps[1]][1]
        pool.set_empty_below(hi + 1)
        pool.wait()
        assert pool.state([ps[1]])[0] == pages.EMPTY and ps[1] not in pool.page_slot
        pool.set_empty_below(None)
        assert pool.state([ps[1]])[0] == pages.NOT_LOADED
        pool.request([ps[1]])
        check_consistent(pool, data)
        assert pool.state([ps[1]])[0] >= 0
    finally:
        pool.close()


def test_two_levels(tmp_path, gpu):
    d0 = write_store(tmp_path, shape=(70, 50, 90), path="0", seed=2)
    d1 = write_store(tmp_path, shape=(35, 25, 45), path="1", seed=3)
    srcs = [pages.PageSource(reader.ChunkReader(str(tmp_path), p, workers=4)) for p in ("0", "1")]
    pool = pages.PagePool(srcs, slots=27, batch=8)
    try:
        want = [(1, 0, 0, 0), (1, 2, 1, 2), (0, 4, 3, 5)]
        pool.request(want)
        pool.wait()
        atlas = pool.atlas.read()
        for k in want:
            s = int(pool.state([k])[0])
            d = d0 if k[0] == 0 else d1
            exp = expected_brick(d, k[1:])
            assert (s == pages.EMPTY) == (not exp.any())
            if s >= 0:
                assert np.array_equal(pool.atlas.brick(s, atlas), exp)
        check_consistent(pool, d0)
    finally:
        pool.close()


def test_bricks_onto_the_coarse_levels_scale(store):
    """With a transform, bricks hold the values on the coarse level's scale (volumes.onto_scale with a window
    narrower than the store's range: clipped at either end), aprons and edge pads included; the fill value is
    mapped too."""
    from ngplatform_render import volumes

    root, data = store
    lo, hi = 10000.0, 40000.0
    src = pages.PageSource(reader.ChunkReader(str(root), "0", workers=4), transform=lambda a: volumes.onto_scale(a, lo, hi, np.uint16))
    assert src.dtype == np.uint16 and src.fill == 0.0
    want = volumes.onto_scale(data, lo, hi, np.uint16)
    got = src.build(all_pages(src))
    for p in [(0, 0, 0), (4, 3, 5), (2, 1, 3), (1, 2, 0)]:
        assert np.array_equal(got[p], expected_brick(want, p)), p
    assert any(b.max() == 65535 for b in got.values()) and any(b.min() == 0 for b in got.values())


def test_bricks_cut_by_the_cylinder(store):
    """volume.cylinder in the pages: each brick as the whole volume cut by volumes.hide_outside_cylinder gives it,
    so a page wholly outside is empty."""
    from ngplatform_render import volumes

    root, data = store
    for cyl in (0.8, (0.3, 0.6, 0.35, 0.5)):
        src = pages.PageSource(reader.ChunkReader(str(root), "0", workers=4), cylinder=cyl)
        cut = np.ascontiguousarray(data.transpose(2, 1, 0))  # z, y, x
        volumes.hide_outside_cylinder(cut, cyl)
        xyz = cut.transpose(2, 1, 0)
        mm: dict = {}
        got = src.build(all_pages(src), minmax=mm)
        for p, b in got.items():
            # The apron past the volume's edge repeats the edge voxel's value (cut or not), as the cut volume does.
            assert np.array_equal(b, expected_brick(xyz, p)), (cyl, p)
        assert any(mm[p] == (0, 0) for p in got)  # some pages lie wholly outside
        assert src.outside_pages > 0  # and were found so without being read (their bricks checked above)
        # skip_fill: the pages all the fill value left out, the others as before; every page's least and greatest kept.
        mm2: dict = {}
        some = src.build(all_pages(src), minmax=mm2, skip_fill=True)
        assert mm2 == mm
        assert set(some) == {p for p in got if mm[p] != (src.fill, src.fill)}
        for p, b in some.items():
            assert np.array_equal(b, got[p])


def test_waiting_is_for_the_requests_made_before_it(store, gpu):
    """A still waits for its own pages, not for those a live view beside it goes on asking for."""
    import threading

    root, _ = store
    src = pages.PageSource(reader.ChunkReader(str(root), "0", workers=4))
    build, first, second = src.build, threading.Event(), threading.Event()
    gates = iter([first, second])
    src.build = lambda *a, **k: (next(gates).wait(20), build(*a, **k))[1]
    pool = pages.PagePool([src], slots=200, batch=16)
    try:
        a, b = [(0, 4, 2, 2)], [(0, 3, 2, 2)]
        pool.request(a)
        done = threading.Event()
        t = threading.Thread(target=lambda: (pool.wait(20), done.set()), daemon=True)
        t.start()
        while not pool._busy:
            pass
        pool.request(b)  # asked for once the first is being read: still not come when the wait ends
        first.set()
        assert done.wait(10)
        assert pool.resident(a).all() and not pool.resident(b).any()
        assert not pool.wait(0.2)  # a wait begun now is for the second too
        second.set()
        assert pool.wait(20) and pool.resident(b).all()
    finally:
        second.set()
        pool.close()
