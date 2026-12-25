"""BrainGlobe's atlases: found by its own settings, read but never written, and nothing beside them."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from helpers import Runner

from ngplatform_runner import atlases

NAMES = "identifier,parent_identifier,annotation_value,name,abbreviation,color_hex_triplet,root_identifier_path\n997,,997,root,root,#FFFFFF,[997]\n"


def store(path: Path, here=("s0", "s1")) -> None:
    """Levels of 10, 25 and 50 um are described; only those named are here."""
    datasets = [{"path": p, "coordinateTransformations": [{"type": "scale", "scale": [v] * 3}]} for p, v in (("s0", 0.01), ("s1", 0.025), ("s2", 0.05))]
    for d in datasets:
        (path / d["path"]).mkdir(parents=True, exist_ok=True)
        (path / d["path"] / "zarr.json").write_text("{}")
        if d["path"] in here:
            (path / d["path"] / "c").mkdir(exist_ok=True)
            (path / d["path"] / "c" / "0").write_bytes(b"voxels")
    (path / "zarr.json").write_text(json.dumps({"zarr_format": 3, "node_type": "group", "attributes": {"ome": {"multiscales": [{"datasets": datasets}]}}}))


def atlas(root: Path, name: str, voxel: float, kind: str = "mouse", image: str | None = None) -> None:
    here = root / "atlases" / name / "3_1"
    here.mkdir(parents=True, exist_ok=True)
    about = {"name": f"allen_{kind}", "species": "Mus musculus", "resolution": [voxel] * 3, "citation": "Wang et al 2020", "template": {"location": image or f"/templates/{kind}/3_1"}, "annotation_set": {"location": f"/annotation-sets/{kind}/3_1"}, "terminology": {"location": f"/terminologies/{kind}/3_1"}}
    (here / "manifest.json").write_text(json.dumps(about))


class AtlasesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name).resolve()
        self.root = base / "kept" / "brainglobe-atlasapi"
        (base / "settings").mkdir()
        (base / "settings" / "bg_config.conf").write_text(f"[default_dirs]\nbrainglobe_dir = {base / 'kept'}\n")
        patch = mock.patch.dict(os.environ, {"BRAINGLOBE_CONFIG_DIR": str(base / "settings"), "HOME": str(base)})
        patch.start()
        self.addCleanup(patch.stop)

        self.views = base / "own" / "atlases"

    def fill(self, here=("s0", "s1")):
        for name, voxel in (("allen_mouse_25um", 25.0), ("allen_mouse_10um", 10.0)):
            atlas(self.root, name, voxel)
        store(self.root / "templates/mouse/3_1/template.ome.zarr", here)
        store(self.root / "annotation-sets/mouse/3_1/annotations_compressed.ome.zarr", here)
        (self.root / "terminologies/mouse/3_1").mkdir(parents=True, exist_ok=True)
        (self.root / "terminologies/mouse/3_1/terminology.csv").write_text(NAMES)

    def test_none(self):
        self.assertIsNone(atlases.folder())
        self.assertEqual(atlases.atlases(self.views), {"atlases": [], "old": []})
        self.assertIsNone(atlases.names("allen_mouse_25um"))

    def test_one_entry_for_the_files_several_sizes_share_and_none_for_what_is_not_there(self):
        self.fill()
        # Its image was never fetched; its place leads out of the folder; an old one with TIFF files; a manifest that is none.
        atlas(self.root, "rat_40um", 40.0, "rat")
        atlas(self.root, "sly_1um", 1.0, "mouse", image="/../../settings")
        (self.root / "zebrafish_1um_v1.0").mkdir()
        (self.root / "zebrafish_1um_v1.0/annotation.tiff").write_bytes(b"II")
        (self.root / "atlases/bad/1_0").mkdir(parents=True)
        (self.root / "atlases/bad/1_0/manifest.json").write_text("[]")
        answer = atlases.atlases(self.views)
        self.assertEqual(answer["old"], ["zebrafish_1um_v1.0"])
        self.assertEqual([(a["id"], a["title"], a["voxel_um"][0], a["names"]) for a in answer["atlases"]], [("allen_mouse_10um", "allen mouse", 10.0, True)])
        self.assertEqual(atlases.names("allen_mouse_10um"), NAMES)
        for name in ("rat_40um", "../allen_mouse_10um", "", "nothing"):
            self.assertIsNone(atlases.names(name))

    def test_only_the_levels_that_are_here_are_described(self):
        self.fill(here=("s1",))
        (one,) = atlases.atlases(self.views)["atlases"]
        self.assertEqual(one["voxel_um"], [25.0] * 3)
        kept = Path(one["regions"])
        paths = lambda: [d["path"] for d in json.loads((kept / "zarr.json").read_text())["attributes"]["ome"]["multiscales"][0]["datasets"]]  # noqa: E731
        self.assertEqual((paths(), kept.name, (kept / "s1/c/0").read_bytes()), (["s1"], "allen_mouse_regions.ome.zarr", b"voxels"))
        # A size fetched later is there the next time.
        self.fill()
        self.assertEqual(atlases.atlases(self.views)["atlases"][0]["voxel_um"], [10.0] * 3)
        self.assertEqual(paths(), ["s0", "s1"])
        self.assertFalse(list(self.root.rglob(".zarr.json*")))

    def test_the_runner_serves_an_atlas_but_writes_nothing_there(self):
        self.fill()
        state = self.views.parent
        runner = Runner(state=state, read_only=(self.views,))
        self.addCleanup(runner.close)
        status, _, answer = runner.request("GET", "/atlases")
        self.assertEqual(status, 200)
        image = answer["atlases"][0]["image"]
        self.assertEqual(runner.request("GET", "/atlases", token=None)[0], 401)
        self.assertEqual(runner.request("GET", "/atlases/allen_mouse_10um/names")[2], {"names": NAMES})
        self.assertEqual(runner.request("GET", "/atlases/other/names")[0], 404)
        status, _, served = runner.request("POST", "/serve", {"path": image})
        self.assertEqual(status, 200, served)
        self.assertTrue(served["source"].startswith("zarr3://"))
        address = served["source"].split("://", 1)[1].split("127.0.0.1", 1)[1].split("/", 1)[1].rstrip("/")
        self.assertEqual(runner.request("GET", f"/{address}/s1/c/0")[0], 200)
        self.assertEqual(runner.request("GET", f"/{address}/s2/c/0")[0], 404)
        # A link out of a store of one's own leads nowhere.
        own = runner.root / "mine.zarr"
        own.mkdir()
        (own / "zarr.json").write_text('{"node_type": "array"}')
        (own / "s0").symlink_to(self.root / "templates/mouse/3_1/template.ome.zarr/s0")
        mine = runner.request("POST", "/serve", {"path": str(own)})[2]["source"].split("127.0.0.1", 1)[1].split("/", 1)[1].rstrip("/")
        self.assertEqual(runner.request("GET", f"/{mine}/s0/c/0")[0], 404)
        # Neither listed nor written, and its neighbours stay closed.
        self.assertNotIn(str(self.root), json.dumps(runner.request("GET", "/files")[2]))
        self.assertEqual(runner.request("GET", f"/files?path={self.root.parent}")[0], 403)
        self.assertEqual(runner.request("POST", "/serve", {"path": f"{image}/../../../jobs"})[0], 403)
        for path in (f"{self.root}/new.txt", f"{image}/x.txt"):
            self.assertEqual(runner.request("POST", "/jobs", {"kind": "sleep", "args": {"seconds": 0, "output": path}})[0], 403)


if __name__ == "__main__":
    unittest.main()
