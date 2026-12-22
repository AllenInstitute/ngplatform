"""The filter service (ngplatform_filters): its pieces against the filter applied to the whole image, what it refuses,
and that it stops when nobody waits.  Needs chunkmirage's packages (pip install '.[filters]'); skipped without them."""

from __future__ import annotations

import http.client
import json
import re
import sys
import tempfile
import threading
import time
import zlib
from pathlib import Path

import numpy as np
import pytest
import zarr

pytest.importorskip("tensorstore")
pytest.importorskip("worldarray")
from scipy import ndimage

from forwarder import Forwarder
from helpers import RUNNER, TOKEN, Runner

from ngplatform_filters.server import Filters, FilterServer, checked
from ngplatform_runner.services import Services, free_port
from ngplatform_runner.sources import Sources

PIPELINES = (RUNNER.parent / "plugins" / "filters" / "pipeline.ts").read_text()
MEDIAN = re.search(r"export const MEDIAN = `([\s\S]*?)`;", PIPELINES).group(1)
SLEEP = "#halo 0\n#output float32 image\nimport time\ndef apply(block):\n    time.sleep(0.4)\n    return block.astype(np.float32)\n"
SHAPE = (40, 50, 60)


def image(folder: Path, levels: int = 2) -> np.ndarray:
    data = np.random.default_rng(0).integers(0, 4000, SHAPE, dtype=np.uint16)
    g = zarr.open_group(str(folder), mode="w", zarr_format=3)
    sets = []
    for i in range(levels):
        g.create_array(str(i), data=data[:: 2**i, :: 2**i, :: 2**i], chunks=(16, 16, 16))
        sets.append({"path": str(i), "coordinateTransformations": [{"type": "scale", "scale": [20 * 2**i] * 3}]})
    g.attrs["ome"] = {"version": "0.5", "multiscales": [{"axes": [{"name": n, "type": "space", "unit": "micrometer"} for n in "zyx"], "datasets": sets}]}
    return data


class Client:
    def __init__(self, port: int, headers: dict[str, str], at: str = ""):
        self.port, self.headers, self.at = port, headers, at

    def send(self, path: str, body=None, method: str = "POST"):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=60)
        c.request(method, f"{self.at}/{path}", None if body is None else json.dumps(body), self.headers)
        return c, c.getresponse()

    def json(self, path: str, body=None, method: str = "POST"):
        c, r = self.send(path, body, method)
        try:
            return r.status, json.loads(r.read())
        finally:
            c.close()

    def pieces(self, pipeline: dict, keys: list[str], batch: str = "b") -> dict[str, tuple[dict, bytes]]:
        c, r = self.send("chunks", {"pipeline": pipeline, "keys": keys, "batch": batch})
        try:
            assert r.status == 200, r.read()
            out = {}
            while head := r.read(4):
                h = json.loads(r.read(int.from_bytes(head, "little")))
                body = r.read(h["length"])
                if n := h.get("packed"):
                    body = np.frombuffer(zlib.decompress(body), np.uint8).reshape(n, -1).T.tobytes()
                out[h["key"]] = (h, body)
            return out
        finally:
            c.close()


@pytest.fixture(scope="module")
def service():
    """One service for all: a root with an image in it."""
    with tempfile.TemporaryDirectory(prefix="ngp-filters-") as tmp:
        root = Path(tmp).resolve() / "data"
        root.mkdir()
        data = image(root / "a.ome.zarr")
        filters = Filters(Sources([root]), threads=4, processes=2, cache=64 << 20, source_cache=64 << 20, allow_code=True)
        server = FilterServer(0, "secret", filters)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
        try:
            yield server, Client(server.server_port, {"X-NGP-Service-Token": "secret"}), root, data
        finally:
            server.shutdown()
            server.server_close()


def grid(shape, chunk) -> list[str]:
    n = [-(-s // c) for s, c in zip(shape, chunk)]
    return [f"c/{z}/{y}/{x}" for z in range(n[0]) for y in range(n[1]) for x in range(n[2])]


def whole(client: Client, pipeline: dict, level: int, shape, out: Path) -> np.ndarray:
    """A level of the filtered image, put together from its pieces and read as any OME-Zarr."""
    keys = ["zarr.json", f"{level}/zarr.json", *(f"{level}/{k}" for k in grid(shape, pipeline["chunk"]))]
    for key, (head, body) in client.pieces(pipeline, keys).items():
        assert head["status"] == 200, head
        (out / key).parent.mkdir(parents=True, exist_ok=True)
        (out / key).write_bytes(body)
    return zarr.open_group(str(out), mode="r")[str(level)][:]


def test_the_pieces_are_the_filter_of_the_whole_image(service, tmp_path):
    _, client, root, data = service
    source = str(root / "a.ome.zarr")
    median = {"op": "python", "code": MEDIAN.replace("#halo 1", "#halo 2"), "params": {"radius": 2}}

    def padded(steps, a: np.ndarray, by: int = 8) -> np.ndarray:
        # Several steps: the image's outermost voxels are repeated once, for all of them (as in the browser), not
        # each step's own.
        return steps(np.pad(a.astype(np.float32), by, mode="edge"))[by:-by, by:-by, by:-by]

    for i, (ops, expected) in enumerate((
        # Past the image's edge its outermost voxels are repeated: scipy's "nearest".
        ([{"op": "gaussian", "sigma": 1.5}], lambda a: ndimage.gaussian_filter(a.astype(np.float32), 1.5, mode="nearest", truncate=3)),
        ([median], lambda a: ndimage.median_filter(a.astype(np.float32), 5, mode="nearest")),
        ([{"op": "uniform", "size": 3}, median], lambda a: padded(lambda v: ndimage.median_filter(ndimage.uniform_filter(v, 3), 5), a)),
        ([{"op": "threshold", "low": 1000, "high": 3000}], lambda a: ((a >= 1000) & (a < 3000)).astype(np.uint8)),
    )):
        for level in (0, 1):
            of = data[:: 2**level, :: 2**level, :: 2**level]
            got = whole(client, {"source": source, "ops": ops, "chunk": [16, 24, 32]}, level, of.shape, tmp_path / f"{i}-{level}")
            assert got.shape == of.shape
            np.testing.assert_allclose(got.astype(np.float64), expected(of).astype(np.float64), atol=2e-2, err_msg=f"{ops} at level {level}")


def test_it_describes_the_image_as_the_browser_does(service):
    """filter_layout.json is what the browser's engine says of this image (tests/compute_host.test.ts holds it to that)."""
    _, client, root, _ = service
    expected = json.loads((Path(__file__).parent / "filter_layout.json").read_text())
    got = client.pieces({"source": str(root / "a.ome.zarr"), "ops": [{"op": "gaussian", "sigma": 1}], "chunk": [16, 24, 32]}, [*expected, "s0/zarr.json", ".zattrs"])
    for key, value in expected.items():
        said = json.loads(got[key][1])
        if key == "zarr.json":  # the engine names each view itself
            assert said["attributes"]["ome"]["multiscales"][0]["name"] == "a.ome.zarr"  # and not the folders it is in
            said["attributes"]["ome"]["multiscales"][0]["name"] = value["attributes"]["ome"]["multiscales"][0]["name"]
        assert said == value, key
    assert got["s0/zarr.json"][0]["status"] == got[".zattrs"][0]["status"] == 404


def test_pieces_are_kept_until_the_image_is_written_again(service, tmp_path):
    server, client, root, _ = service
    image(root / "b.ome.zarr", levels=1)
    pipeline = {"source": str(root / "b.ome.zarr"), "ops": [{"op": "gaussian", "sigma": 1}], "chunk": [16, 16, 16]}
    first = client.pieces(pipeline, ["0/c/0/0/0"])["0/c/0/0/0"][1]
    computed, kept = server.filters.counts["computed"], server.filters.counts["kept"]
    assert client.pieces(pipeline, ["0/c/0/0/0"])["0/c/0/0/0"][1] == first
    assert (server.filters.counts["computed"], server.filters.counts["kept"]) == (computed, kept + 1)
    z = zarr.open_group(str(root / "b.ome.zarr"), mode="r+")
    z["0"][:] = 7
    z.attrs["again"] = True  # its description, which writing an image again writes last
    time.sleep(2.1)
    assert client.pieces(pipeline, ["0/c/0/0/0"])["0/c/0/0/0"][1] != first


def test_what_it_refuses(service):
    server, client, root, _ = service
    good = {"source": str(root / "a.ome.zarr"), "ops": [], "chunk": [16, 16, 16]}
    refused = lambda pipeline: client.json("chunks", {"pipeline": pipeline, "keys": ["zarr.json"]})  # noqa: E731
    for source, status, why in (
        ("/etc", 403, "runner's folders"), (f"{root}/../x", 403, "runner's folders"), ("file:///etc", 403, "runner's folders"),
        ("synthetic://blobs?shape=9,9,9", 403, "neither a web address"), ("dataset://a", 403, "neither a web address"),
        (f"warp://{root}/a.ome.zarr?field=swirl", 403, "neither a web address"), ("http://169.254.169.254/latest", 403, "not an image"),
        ("https://app.example/virtual/ngp/abc/", 403, "made in the page"),
    ):
        got, body = refused({**good, "source": source})
        assert got == status and why in body["error"], (source, got, body)
    for change, status, why in (
        ({"ops": [{"op": "hillshade"}]}, 403, "runs the steps"), ({"warp": {}}, 403, "in the browser"), ({"mesh": {}}, 400, "a pipeline has"),
        ({"chunk": [4096, 4096, 4096]}, 400, "sizes from 1"), ({"chunk": []}, 400, "sizes from 1"), ({"select": {"c": -1}}, 400, "an index"),
    ):
        got, body = refused({**good, **change})
        assert got == status and why in body["error"], (change, got, body)
    # Too much read for a piece, or a step's setting out of range: said on the piece.
    head, _ = client.pieces({**good, "ops": [{"op": "gaussian", "sigma": 200}]}, ["zarr.json"])["zarr.json"]
    assert head["status"] == 400 and "million voxels" in head["error"]
    head, _ = client.pieces({**good, "ops": [{"op": "morphology", "radius": 99}]}, ["zarr.json"])["zarr.json"]
    assert head["status"] == 400 and "settings" in head["error"]
    head, _ = client.pieces({**good, "source": str(root / "nothing.zarr")}, ["zarr.json"])["zarr.json"]
    assert head["status"] == 400 and "could not open" in head["error"]
    assert client.pieces(good, ["0/c/9/9/9"])["0/c/9/9/9"][0]["status"] == 404
    for token in ({}, {"X-NGP-Service-Token": "wrong"}):
        assert Client(server.server_port, token).json("chunks", {"pipeline": good, "keys": ["zarr.json"]})[0] == 401
        assert Client(server.server_port, token).json("info", method="GET")[0] == 401


def test_only_the_platforms_own_python_unless_told():
    spec = lambda code: {"source": "/x", "chunk": [8, 8, 8], "ops": [{"op": "python", "code": code}]}  # noqa: E731
    for halo in ("#halo 1", "#halo 9", "#halo 2 2 2"):
        assert checked(spec(MEDIAN.replace("#halo 1", halo)), False)["ops"]
    for code in (SLEEP, MEDIAN + "\nimport os\n", MEDIAN.replace("#halo 1", "#halo 1\nimport os"), "", "#halo 1\n" + MEDIAN):
        with pytest.raises(ValueError, match="does not run Python"):
            checked(spec(code), False)
        assert checked(spec(code), True)["ops"]


def settled(server: FilterServer) -> dict[str, int]:
    """The counts once nothing more is being done."""
    before = None
    while before != (now := dict(server.filters.counts)):
        before = now
        time.sleep(1.0)
    return now


@pytest.mark.parametrize("how", ["asked", "hung up"])
def test_it_stops_when_nobody_waits(service, how):
    server, client, root, _ = service
    slow = {"source": str(root / "a.ome.zarr"), "ops": [{"op": "python", "code": SLEEP + f"# {how}\n"}], "chunk": [8, 8, 8]}
    keys = [f"0/{k}" for k in grid(SHAPE, (8, 8, 8))][:200]  # 40 s of work for the two processes
    start = dict(server.filters.counts)
    c, r = client.send("chunks", {"pipeline": slow, "keys": keys, "batch": how})
    r.read(4)  # the first has come
    if how == "asked":
        assert client.json("cancel", {"batch": how, "keys": keys[:100]}) == (200, {"cancelled": 100})
        assert client.json("cancel", {"batch": how}) == (200, {"cancelled": 200})
    r.close()
    c.close()
    end = settled(server)
    assert end["computed"] - start["computed"] < 20 and end["dropped"] - start["dropped"] > 180, (start, end)
    assert server.batches == {}


def test_through_a_tunnel_to_a_runner():
    """As the page reaches it: the image named by its address in the browser, whose port is not one of this side."""
    local = free_port()
    with tempfile.TemporaryDirectory(prefix="ngp-filters-state-") as tmp:
        state = Path(tmp)
        services = Services([("filters", [sys.executable, "-m", "ngplatform_filters.server", "--threads", "2", "--processes", "1"])], roots=[], state_dir=state)
        runner = Runner(state=state, public_url=f"http://localhost:{local}", services=services)
        services.get("filters").roots = [str(runner.root)]
        data = image(runner.root / "a.ome.zarr")
        forwarder = Forwarder(local, runner.port).start()
        try:
            services.start({"NGP_RUNNER_URL": runner.server.local_base, "NGP_PUBLIC_URL": f"http://localhost:{local}", "NGP_SAME_AS": "[]", "PYTHONPATH": str(RUNNER)})
            deadline = time.time() + 40
            while time.time() < deadline and not services.get("filters").info()["ready"]:
                time.sleep(0.1)
            assert services.get("filters").info()["ready"], services.get("filters").info()
            headers = {"Authorization": f"Bearer {TOKEN}", "Host": f"localhost:{local}"}
            _, _, served = runner.request("POST", "/serve", {"path": str(runner.root / "a.ome.zarr")}, port=local, headers=headers)
            page = Client(local, headers, "/svc/filters")
            got = whole(page, {"source": served["source"], "ops": [{"op": "gaussian", "sigma": 1}], "chunk": [32, 32, 32]}, 0, SHAPE, state / "out")
            np.testing.assert_allclose(got, ndimage.gaussian_filter(data.astype(np.float32), 1, mode="nearest", truncate=3), atol=2e-2)
            assert page.json("chunks", {"pipeline": {"source": f"http://localhost:{local + 1}/a.zarr", "chunk": [8, 8, 8]}, "keys": ["zarr.json"]})[0] == 403
            assert page.json("info", method="GET")[1]["allow_code"] is False
        finally:
            forwarder.close()
            services.stop()
            runner.close()
