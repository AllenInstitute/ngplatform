"""The runner's image readers against the shared test images (data/reader_vectors.json, written by
make_reader_vectors.py; the page's readers are checked against the same file by
plugins/volume-view/tests/readers_agree.test.ts): each point's place in mm and value, or a refusal in words, and the
table of units."""

from __future__ import annotations

import base64
import json
from pathlib import Path

import numpy as np
import pytest

import helpers  # noqa: F401 - puts the runner on the path

pytest.importorskip("zarr")
from ngplatform_render import detail, units, volumes  # noqa: E402
from ngplatform_render.streaming import reader  # noqa: E402

VECTORS = json.loads((Path(__file__).with_name("data") / "reader_vectors.json").read_text())
CASES = VECTORS["cases"]


def _written(case: dict, root: Path) -> str:
    for key, text in case["files"].items():
        p = root / key
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(base64.b64decode(text))
    return f"{case['scheme']}://{root}"


@pytest.mark.parametrize("name", [n for n, c in CASES.items() if "points" in c])
def test_every_points_place_and_value(name, tmp_path):
    case = CASES[name]
    url = _written(case, tmp_path)
    ms = volumes.open_multiscale(url)
    levels = {lv.path: lv for lv in ms.levels}
    assert set(levels) == {p["level"] for p in case["points"]}
    for p in case["points"]:
        lv, v = levels[p["level"]], p["voxel"]
        np.testing.assert_allclose((lv.affine @ [*v, 1])[:3], p["mm"], rtol=0, atol=1e-9 * max(map(abs, p["mm"])))
        got = detail.read_region(url, ms, lv, tuple(v), tuple(i + 1 for i in v), cache=detail.ChunkCache(1 << 20))
        assert got.ravel().tolist() == [p["value"]]
        # The whole level, as the renderer first loads it.
        z, y, x = v[::-1]
        assert volumes._read(url, lv, ms, None)[z, y, x] == p["value"]
        # And as it streams it, a chunk at a time, in the array's own order.
        if case["scheme"] == "n5":
            chunks = reader.ChunkReader(url, lv.path, workers=1)
            assert chunks.level.shape == lv.shape
            at = [v[ms.spatial.index(a)] if a in ms.spatial else 0 for a in range(len(lv.shape))]
            index = tuple(i // c for i, c in zip(at, chunks.level.chunk))
            assert chunks.read([index])[index][tuple(i % c for i, c in zip(at, chunks.level.chunk))] == p["value"]
    # A store that names no unit is read as it always was, and says so.
    assert [lv.unit_assumed for lv in ms.levels] == [case.get("assumed")] * len(ms.levels)


@pytest.mark.parametrize("name", [n for n, c in CASES.items() if c.get("refused") == "furlong"])
def test_a_unit_no_one_knows_is_told_of(name, tmp_path):
    """Read as an image that gives none, and said so (examine.py), as on the page."""
    url = _written(CASES[name], tmp_path)
    ms = volumes.open_multiscale(url)
    assert {lv.unit_assumed for lv in ms.levels} == {"micrometer" if ms.n5 else "millimeter"}
    assert ["furlong" in str(p) for p in volumes.problems_of(url)] == [True]


@pytest.mark.parametrize("name", [n for n, c in CASES.items() if c.get("refused", "furlong") != "furlong"])
def test_refused_in_words(name, tmp_path):
    with pytest.raises(ValueError, match=CASES[name]["refused"]):
        volumes.open_multiscale(_written(CASES[name], tmp_path))


def test_the_shared_table_of_units():
    assert units.UNIT_MM == VECTORS["units"]
    assert units.unit_mm("Micrometer", "x") == 1e-3 and units.unit_mm("Mm", "x") == 1e9
    with pytest.raises(ValueError, match='"MM"'):
        units.unit_mm("MM", "x")


def test_the_file_is_what_the_script_writes():
    import make_reader_vectors as mk

    built = json.loads(json.dumps(mk.built()))

    # Compressed bytes may differ from one version of a compressor to another: the rest is compared.
    def listed(vectors: dict) -> dict:
        return {**vectors, "cases": {n: {**c, "files": sorted(c["files"])} for n, c in vectors["cases"].items()}}

    assert listed(built) == listed(VECTORS)
