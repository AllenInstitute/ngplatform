"""Images with one thing wrong each (data/bad_data.json.gz): the render computer tells of the same as the page
(tests/examine.test.ts), by the same hand-written list, and reads the right numbers wherever they can be read."""

import base64
import gzip
import json
import math
from pathlib import Path

import numpy as np
import pytest

from ngplatform_render import examine, volumes
from ngplatform_render.data_problems import BadData, Problem

DATA = Path(__file__).parent / "data"
CASES = json.loads(gzip.decompress((DATA / "bad_data.json.gz").read_bytes()))
EXPECTED = json.loads((DATA / "bad_data_expected.json").read_text())
SOUND = json.loads((DATA / "reader_vectors.json").read_text())["cases"]
STORES = [n for n, c in CASES.items() if c["kind"] != "file"]


def files_of(case):
    files = {k: base64.b64decode(v) for k, v in case["files"].items()}
    return lambda path, head: None if path not in files else (files[path][:head], len(files[path]))


def written(case, folder):
    for k, v in case["files"].items():
        p = folder / k
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(base64.b64decode(v))
    return f"{case['scheme']}://{folder}"


@pytest.mark.parametrize("name", STORES)
def test_tells_of_what_the_page_does(name):
    c = CASES[name]
    seen = examine.examine(files_of(c), c["scheme"])
    assert [p.code for p in seen.problems] == EXPECTED.get("runner", {}).get(name, EXPECTED["opening"].get(name, []))
    for p in seen.problems:
        assert not any(x in str(p) for x in ("{", "None)", " nan")), str(p)


@pytest.mark.parametrize("name", [n for n in SOUND if "unknown-unit" not in n])
def test_leaves_a_sound_image_as_it_is(name):
    seen = examine.examine(files_of(SOUND[name]), SOUND[name]["scheme"])
    assert (seen.problems, seen.files) == ([], {})


def test_choices_in_an_address():
    assert examine.split_choices("zarr://http://a/b#as=%7B%22type%22%3A%22int16%22%7D#mm=1,1,1") == ("zarr://http://a/b#mm=1,1,1", {"type": "int16"})
    assert examine.split_choices("zarr://http://a/b") == ("zarr://http://a/b", {})
    assert Problem("piece-short", "0/1.2.3", "8", "4").as_dict() == {"code": "piece-short", "where": "0/1.2.3", "said": "8", "found": "4"}


#: What it reads of images of one number a voxel.
IMAGES = [n for n in STORES if CASES[n]["kind"] == "image"]


@pytest.mark.parametrize("name", IMAGES)
def test_reads_the_right_numbers_or_says_why_not(name, tmp_path):
    c = CASES[name]
    url = written(c, tmp_path)
    codes = EXPECTED.get("runner", {}).get(name, EXPECTED["opening"].get(name, []))
    try:
        ms = volumes.open_multiscale(url)
        level = max(ms.levels, key=lambda lv: math.prod(lv.shape))
        got = volumes._read(url, level, ms, None)
    except BadData as e:
        assert e.problem.level == "stopped" or e.problem.code in ("axes-2d", "axes-wrong"), str(e)
        assert e.problem.code in codes
        return
    assert not any(Problem(k).level == "stopped" for k in codes)
    for p in c["truth"] or []:
        x, y, z = p["voxel"]
        if isinstance(p["value"], list):
            continue
        assert got[z, y, x] == pytest.approx(p["value"], rel=2e-3, abs=1e-6, nan_ok=True)
    later = EXPECTED["later"].get(name)
    if later is not None:
        assert [p.code for p in volumes.problems_of(url)] == [later]
        assert np.count_nonzero(got) > got.size / 2  # the rest of it is there


def test_reads_as_someone_said(tmp_path):
    """A choice in the address goes before the description and the files, and is kept apart from the image without it."""
    from urllib.parse import quote

    url = written(CASES["type said uint8, is uint16"], tmp_path)
    said = f"{url}#as={quote(json.dumps({'asDescribed': True}))}"
    assert volumes.open_multiscale(url).levels[0].dtype == "uint16"
    assert volumes.open_multiscale(said).levels[0].dtype == "uint8"
    assert volumes.problems_of(said) == [] and volumes.identity(said) != volumes.identity(url)
    turned = f"{url}#as={quote(json.dumps({'axes': ['x', 'y', 'z']}))}"
    ms = volumes.open_multiscale(turned)
    assert ms.axes == ["x", "y", "z"] and ms.spatial == [0, 1, 2]


def test_a_check_of_more_files(tmp_path):
    url = written(CASES["file with wrong bytes"], tmp_path)
    found = examine.survey(volumes.store_files(url), volumes.examined(url))
    assert (found.looked, found.gone, [p.code for p in found.damaged]) == (8, 0, ["piece-broken"])
    assert str(found) == "Of the 8 files looked at, 1 is damaged."


@pytest.mark.parametrize("name", ["type said uint8, is uint16", "axes capital", "n5 said uint8, is uint16", "precomputed said jpeg, is raw", "precomputed resolution 0"])
def test_reads_an_image_exactly_as_it_is_described(name):
    c = CASES[name]
    assert examine.examine(files_of(c), c["scheme"]).files
    seen = examine.examine(files_of(c), c["scheme"], {"asDescribed": True})
    assert not seen.files and not seen.problems and seen.group is not None
