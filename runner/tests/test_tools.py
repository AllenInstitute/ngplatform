"""Outside tools through the runner: only what was installed at a terminal, only with settings the card allows.

Needs the block runner, nibabel and zarr in this Python (skipped without them), as jobs do:

    PYTHONPATH=~/scripts/blockrunner/src python -m pytest runner/tests/test_tools.py
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import time
import unittest
from pathlib import Path

from helpers import RUNNER, Runner, alive

from ngplatform_runner.toolbox import Toolbox

READY = all(importlib.util.find_spec(m) for m in ("blockrunner", "nibabel", "zarr", "numpy"))

ADDER = """
import sys, time, os, nibabel as nib, numpy as np
a = sys.argv[1:]; i = nib.load(a[a.index("--i") + 1]); x = np.asarray(i.dataobj).astype("float32")
if "--slow" in a:
    open(os.environ["ADDER_PID"], "w").write(str(os.getpid())); time.sleep(60)
nib.save(nib.Nifti1Image(x + float(a[a.index("--add") + 1]), i.affine), a[a.index("--o") + 1])
"""
CARD = {
    "card": 1, "name": "adder", "title": "Adder", "about": "Adds a number.", "made_for": "Tests", "how": "whole",
    "licence": {"name": "Own", "terms": "For tests only.", "accept": True},
    "run": {"kind": "program", "command": ["adder", "--i", "{image}", "--o", "{result}", "{options}"], "results": {"result": {"kind": "image"}}},
    "settings": {
        "add": {"title": "Add", "type": "number", "default": 1, "low": 0, "high": 10, "words": ["--add", "{add}"]},
        "slow": {"title": "Slow", "type": "bool", "default": False, "words": ["--slow"]},
    },
    "results": {"result": {"title": "Sum", "show": "image"}}, "needs": {"programs": ["adder"]},
}
# Moves everything by "--by" mm along x: the warp says so, and the template is the first image.
BENDER = """
import json, os, sys, nibabel as nib, numpy as np
a = sys.argv[1:]; d = json.load(open(a[0])); i = nib.load((d.get("fixed") or d["images"][0])["path"]); s = (d.get("start") or d["images"][0]["start"])[3]
def warp(f): u = np.zeros((*i.shape, 1, 3), "f4"); u[..., 0] = -(float(a[-1]) + s); w = nib.Nifti1Image(u, i.affine); w.header.set_intent("vector"); nib.save(w, f)
if "images" in d: nib.save(i, a[1]); [warp(os.path.join(a[2], f"{k}.nii.gz")) for k in range(len(d["images"]))]
else: warp(a[1])
print("[says] moved")
"""
BY = {"by": {"title": "By", "type": "number", "default": 1, "low": 0, "high": 10, "words": ["--by", "{by}"]}, "detail": {"title": "Detail", "type": "choice", "choices": ["all"], "default": "all"}}
FIT, TEMPLATE = (
    {"card": 1, "name": name, "title": name.title(), "about": "Moves.", "made_for": "Tests", "how": how, "licence": {"name": "Own"}, "options": {"copies": {"all": 1}}, "settings": BY,
     "run": {"kind": "program", "command": ["bender", "{images}", "{result}", *more, "{options}"]}, "needs": {"programs": ["bender"]}}
    for name, how, more in (("bender", "fit", []), ("averager", "template", ["{warps}"]))
)


class WithoutTheBlockRunner(unittest.TestCase):
    def test_the_page_is_told_why_there_are_no_tools(self):
        box = Toolbox(sys.executable)
        hidden = {**os.environ, "PYTHONPATH": ""}
        if subprocess.run([sys.executable, "-c", "import blockrunner"], env=hidden, capture_output=True).returncode == 0:
            self.skipTest("the block runner is installed in this Python")
        kept = os.environ.get("PYTHONPATH")
        os.environ["PYTHONPATH"] = ""
        try:
            answer = box.list()
        finally:
            os.environ.pop("PYTHONPATH")
            if kept is not None:
                os.environ["PYTHONPATH"] = kept
        self.assertEqual(answer["tools"], [])
        self.assertIn("pip install blockrunner", answer["why"])
        self.assertIsNone(Toolbox("/no/such/python").get("adder"))


@unittest.skipUnless(READY, "needs the block runner, nibabel and zarr")
class ToolsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import nibabel as nib
        import numpy as np

        cls.runner = Runner()
        base = Path(cls.runner.tmp.name)
        cls.kept = {k: os.environ.get(k) for k in ("BLOCKS_TOOLS", "PATH", "ADDER_PID")}
        cls.installed = base / "installed"
        (base / "bin").mkdir()
        cls.program = base / "bin" / "adder"
        cls.program.write_text(f"#!{sys.executable}\n{ADDER}")
        cls.program.chmod(0o755)
        cls.pid = base / "pid"
        os.environ.update(BLOCKS_TOOLS=str(cls.installed), PATH=f"{base / 'bin'}{os.pathsep}{os.environ['PATH']}", ADDER_PID=str(cls.pid))
        card = base / "adder.json"
        card.write_text(json.dumps(CARD))
        from blockrunner import tools

        tools.add_tool(str(card), ask=lambda q: "yes", say=lambda t: None)
        bender = base / "bin" / "bender"
        bender.write_text(f"#!{sys.executable}\n{BENDER}")
        bender.chmod(0o755)
        for more in (FIT, TEMPLATE):
            card = base / f"{more['name']}.json"
            card.write_text(json.dumps(more))
            tools.add_tool(str(card), ask=lambda q: "yes", say=lambda t: None)
        cls.values = np.arange(12 * 10 * 8, dtype="int16").reshape(12, 10, 8)
        cls.affine = np.array([[0, 0, 1.5, -20], [-2, 0, 0, 30], [0, 2.5, 0, 7], [0, 0, 0, 1.0]])
        cls.scan = cls.runner.root / "scan.nii.gz"
        nib.save(nib.Nifti1Image(cls.values, cls.affine), str(cls.scan))

    @classmethod
    def tearDownClass(cls):
        cls.runner.close()
        for k, v in cls.kept.items():
            os.environ.pop(k, None)
            if v is not None:
                os.environ[k] = v

    def start(self, **args):
        return self.runner.request("POST", "/jobs", {"kind": "tool", "args": {"tool": "adder", "input": str(self.scan), "output": str(self.runner.root / "out.nii.gz"), **args}})

    def test_the_list_says_what_a_page_needs_and_no_paths(self):
        status, _, answer = self.runner.request("GET", "/tools?fresh=1")
        self.assertEqual(status, 200)
        self.assertIsNone(answer["why"])
        self.assertIn("synthstrip", [t["name"] for t in answer["offered"]])
        self.assertEqual({t["name"]: t["how"] for t in answer["tools"]}, {"adder": "whole", "bender": "fit", "averager": "template"})
        tool = next(t for t in answer["tools"] if t["name"] == "adder")
        self.assertEqual((tool["name"], tool["problem"], tool["settings"]["add"]["high"]), ("adder", None, 10))
        self.assertNotIn(str(self.program.parent), json.dumps(answer))
        self.assertNotIn("command", json.dumps(answer))
        self.assertEqual(self.runner.request("GET", "/tools", token=None)[0], 401)

    def test_a_scan_gives_a_result_in_the_same_place(self):
        import nibabel as nib
        import numpy as np

        out = self.runner.root / "sum.nii.gz"
        status, _, job = self.start(output=str(out), settings={"add": 2})
        self.assertEqual(status, 201, job)
        self.assertEqual(job["title"], "Adder: scan.nii.gz")
        job = self.runner.wait(job["id"])
        self.assertEqual((job["state"], job["progress"]), ("done", 1.0), self.runner.request("GET", f"/jobs/{job['id']}/log")[2])
        self.assertEqual(job["outputs"], [{"path": str(out.resolve()), "type": "nifti", "show": "image"}])
        got = nib.as_closest_canonical(nib.load(str(out)))
        want = nib.as_closest_canonical(nib.Nifti1Image((self.values + 2).astype("float32"), self.affine))
        self.assertTrue(np.array_equal(np.asarray(got.dataobj), np.asarray(want.dataobj)))
        self.assertTrue(np.allclose(got.affine, want.affine, atol=1e-4))

    def test_a_converter_takes_its_own_files_and_gives_a_store(self):
        from ngplatform_runner.kinds import BadRequest, plan_tool
        from ngplatform_runner.paths import PathRefused, Roots

        root = self.runner.root
        (root / "a.czi").write_bytes(b"x")
        roots = Roots([root])
        args = {"tool": "conv", "input": str(root / "a.czi"), "output": str(root / "a.ome.zarr"), "_takes": [".czi"]}
        plan = plan_tool(roots, args)
        self.assertEqual(plan.outputs[0]["type"], "ome-zarr")
        for wrong in ({"_takes": None}, {"input": str(self.scan)}, {"output": str(root / "a.nii.gz")}):
            with self.assertRaises((BadRequest, PathRefused)):
                plan_tool(roots, {**args, **wrong})
        # What a page says of the endings is not taken.
        self.assertEqual(self.start(input=str(root / "a.czi"), output=str(root / "a.ome.zarr"), _takes=[".czi"])[0], 400)

    def test_an_image_of_several_channels_is_not_mixed(self):
        import json

        from ngplatform_runner.kinds import channels_of

        for name, n in (("two.ome.zarr", 2), ("one.ome.zarr", 1)):
            store = self.runner.root / name
            (store / "0").mkdir(parents=True)
            axes = [{"name": "c", "type": "channel"}, *({"name": a, "type": "space", "unit": "micrometer"} for a in "zyx")]
            (store / "zarr.json").write_text(json.dumps({"zarr_format": 3, "node_type": "group", "attributes": {"ome": {"version": "0.5", "multiscales": [{"axes": axes, "datasets": [{"path": "0"}]}]}}}))
            (store / "0" / "zarr.json").write_text(json.dumps({"zarr_format": 3, "node_type": "array", "shape": [n, 4, 4, 4]}))
            self.assertEqual(channels_of(store), n)
        self.assertEqual(channels_of(self.runner.root / "none.ome.zarr"), 1)
        status, *said = self.start(input=str(self.runner.root / "two.ome.zarr"), output=str(self.runner.root / "out.ome.zarr"))
        self.assertEqual(status, 400)
        self.assertIn("2 channels", str(said))

    def second(self, name="other.nii.gz"):
        import nibabel as nib

        path = self.runner.root / name
        nib.save(nib.Nifti1Image(self.values[::-1], self.affine), str(path))
        return path

    def post(self, kind, **args):
        return self.runner.request("POST", "/jobs", {"kind": kind, "args": args})

    def test_what_a_warp_shows_is_written_on_the_others_voxels(self):
        import nibabel as nib
        import numpy as np

        root = self.runner.root
        field = np.zeros((*self.values.shape, 1, 3), "f4")
        field[..., 0] = -1.0  # One mm to the right, as ANTs writes it (its x runs left).
        nib.save(nib.Nifti1Image(field, self.affine), str(root / "known_warp.nii.gz"))
        out = root / "brought.nii.gz"
        given = dict(warp=str(root / "known_warp.nii.gz"), image=str(self.scan), like=str(self.scan), output=str(out))
        status, _, job = self.post("bring", **given)
        self.assertEqual(status, 201, job)
        job = self.runner.wait(job["id"])
        self.assertEqual(job["state"], "done", self.runner.request("GET", f"/jobs/{job['id']}/log")[2])
        self.assertEqual(job["outputs"], [{"path": str(out.resolve()), "type": "nifti", "show": "image"}])
        self.assertEqual(nib.load(str(out)).shape, self.values.shape)
        for wrong in ({"labels": 1}, {"voxel_um": 0}, {"voxel_um": "25; ls"}, {"warp": str(root)}, {"output": str(root / "x.ome.zarr")}, {"tool": "bender"}, {"like": "/etc/passwd"}):
            self.assertIn(self.post("bring", **{**given, "output": str(root / "y.nii.gz"), **wrong})[0], (400, 403), wrong)

    def test_a_fit_writes_its_warp(self):
        import nibabel as nib

        other, out = self.second(), self.runner.root / "warp.nii.gz"
        start = [1, 0, 0, 2, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
        status, _, job = self.post("fit", tool="bender", moving=str(self.scan), fixed=str(other), output=str(out), start=start, settings={"by": 3})
        self.assertEqual(status, 201, job)
        self.assertEqual(job["title"], "Bender: scan.nii.gz onto other.nii.gz")
        job = self.runner.wait(job["id"])
        self.assertEqual((job["state"], job["message"]), ("done", "moved"), self.runner.request("GET", f"/jobs/{job['id']}/log")[2])
        self.assertEqual(job["outputs"], [{"path": str(out.resolve()), "type": "warp"}])
        self.assertEqual(float(nib.load(str(out)).dataobj[3, 3, 3, 0, 0]), -5)
        self.assertEqual([p.name for p in self.runner.root.glob(".bending_*")], [])

    def test_a_template_writes_a_warp_for_each_image(self):
        other, out = self.second("third.nii.gz"), self.runner.root / "average.nii.gz"
        status, _, job = self.post("template", tool="averager", images=[str(self.scan), str(other)], output=str(out))
        self.assertEqual(status, 201, job)
        job = self.runner.wait(job["id"])
        self.assertEqual(job["state"], "done", self.runner.request("GET", f"/jobs/{job['id']}/log")[2])
        self.assertEqual(job["outputs"], [{"path": str(out.resolve()), "type": "nifti", "show": "image"}])
        self.assertEqual(sorted(p.name for p in (self.runner.root / "average_warps").iterdir()), ["01_scan_warp.nii.gz", "02_third_warp.nii.gz"])

    def test_a_fit_that_cannot_be_is_refused(self):
        other, out, one = str(self.second("fourth.nii.gz")), str(self.runner.root / "no.nii.gz"), [1.0] * 16
        good = {"tool": "bender", "moving": str(self.scan), "fixed": other, "output": out}
        for more, want in (({"fixed": str(self.scan)}, 400), ({"fixed": "/etc/passwd"}, 403), ({"output": "/tmp/w.nii.gz"}, 403), ({"output": other}, 403), ({"start": one[:15]}, 400), ({"start": ["1"] * 16}, 400), ({"start": "x"}, 400),
                           ({"tool": "adder"}, 400), ({"tool": "averager"}, 400), ({"command": "rm"}, 400), ({"cards": ["; rm"]}, 400), ({"settings": {"by": []}}, 400)):
            self.assertEqual(self.post("fit", **{**good, **more})[0], want, more)
        self.assertEqual(self.start(tool="bender")[0], 400)
        for images in ([other], [other, other], "x", [other, 5], [other, "/etc/passwd"]):
            self.assertIn(self.post("template", tool="averager", images=images, output=out)[0], (400, 403), images)
        self.assertEqual(self.post("template", tool="averager", images=[other, str(self.scan)], output=out, starts=[one])[0], 400)
        self.assertFalse(Path(out).exists())

    def test_only_installed_tools_by_name(self):
        for name in ("synthseg", "../adder", "adder; ls", "/bin/sh", "", None, 3, ["adder"], {"command": "ls"}):
            status, _, body = self.start(tool=name)
            self.assertEqual(status, 400, (name, body))
        status, _, body = self.start(tool="synthseg")
        self.assertIn("tools add", body["error"])

    def test_a_command_cannot_be_sent(self):
        for extra in ({"command": ["ls"]}, {"run": {"kind": "python"}}, {"env": {"PATH": "/tmp"}}, {"card": CARD}, {"title": "x"}):
            status, _, body = self.start(**extra)
            self.assertEqual(status, 400, body)
        for settings in ([1], "add=1", {"add": ["1"]}, {"add": {"a": 1}}, {"add": "x" * 20_000}):
            self.assertEqual(self.start(settings=settings)[0], 400, str(settings)[:40])
        for more in ({"orientation": "SPR; ls"}, {"orientation": "--help"}, {"cards": "0"}, {"cards": ["0; ls"]}, {"cards": []}, {"cards": [0]}):
            self.assertEqual(self.start(**more)[0], 400, more)

    def test_a_setting_the_card_does_not_allow_fails_before_the_program(self):
        out = self.runner.root / "never.nii.gz"
        for settings in ({"add": 11}, {"add": "--slow"}, {"--o": "/tmp/x"}):
            status, _, job = self.start(output=str(out), settings=settings)
            self.assertEqual(status, 201)
            job = self.runner.wait(job["id"])
            self.assertEqual(job["state"], "failed", settings)
            self.assertFalse(out.exists())

    def test_places_outside_the_folders_are_refused(self):
        self.assertEqual(self.start(input="/etc/passwd")[0], 403)
        self.assertEqual(self.start(output="/tmp/elsewhere.nii.gz")[0], 403)
        self.assertEqual(self.start(output=str(self.scan))[0], 403)
        self.assertEqual(self.start(output=str(self.runner.root / "a.ome.zarr"))[0], 403)
        note = self.runner.root / "note.txt"
        note.write_text("x")
        self.assertEqual(self.start(input=str(note))[0], 400)

    def test_cancel_ends_the_program(self):
        status, _, job = self.start(output=str(self.runner.root / "slow.nii.gz"), settings={"slow": True})
        self.assertEqual(status, 201)
        deadline = time.time() + 30
        while time.time() < deadline and not (self.pid.exists() and self.pid.read_text()):
            time.sleep(0.05)
        program = int(self.pid.read_text())
        self.assertTrue(alive(program))
        self.runner.request("POST", f"/jobs/{job['id']}/cancel")
        self.assertEqual(self.runner.wait(job["id"])["state"], "cancelled")
        deadline = time.time() + 10
        while alive(program) and time.time() < deadline:
            time.sleep(0.05)
        self.assertFalse(alive(program))
        self.assertFalse((self.runner.root / "slow.nii.gz").exists())


@unittest.skipUnless(READY, "needs the block runner, nibabel and zarr")
class TerminalTest(unittest.TestCase):
    def test_the_command_hands_over_to_the_block_runner(self):
        out = subprocess.run([sys.executable, "-m", "ngplatform_runner", "tools", "--python", sys.executable, "show", "synthstrip"], cwd=RUNNER, capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertIn("SynthStrip", out.stdout)
        out = subprocess.run([sys.executable, "-m", "ngplatform_runner", "tools", "add", "synthstrip"], cwd=RUNNER, capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(out.returncode, 2)
        self.assertIn("terminal", out.stderr)


if __name__ == "__main__":
    unittest.main()
