"""``python -m ngplatform_runner cluster movie``: the job script it writes for a movie, run here by bash as one task of
the array would be. No scheduler is asked for anything, and a small program stands in for the render."""

from __future__ import annotations

import contextlib
import io
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

from helpers import RUNNER
from test_cluster import BASH, settings

from ngplatform_render.camera import orbit
from ngplatform_runner import cluster, movie_job

#: In place of the render: notes how it was started, then draws until it is told to stop.
STAND_IN = """
import json, os, pathlib, signal, sys, time
into = pathlib.Path(sys.argv[sys.argv.index("--into") + 1])
into.mkdir(parents=True, exist_ok=True)
keep = {k: os.environ[k] for k in ("NGP_RENDER_CACHE", "NGP_STREAM_DISK_CACHE", "NGP_STREAM_DISK_CACHE_GB", "TMPDIR")}
(into / "started.json").write_text(json.dumps({"argv": sys.argv[1:], "plan": json.loads(pathlib.Path(sys.argv[2]).read_text()), "env": keep}))
signal.signal(signal.SIGTERM, lambda *_: sys.exit(130))
time.sleep(float(os.environ.get("STAND_IN_TAKES", "0")))
"""


def plan(**movie) -> dict:
    vp = orbit((0, 0, 0), 100, 0, 0).view_projection(64, 48)
    view = {"inv_view_projection": np.linalg.inv(vp).T.ravel().tolist(), "width": 64, "height": 48, "orbit_center": [0, 0, 0]}
    return {"format": "ngplatform-movie", "version": 1, "scene": {"volume": {"url": "https://example.org/$HOME/`id`/it's.ome.zarr", "streaming": {}}},
            "movie": {"fps": 4, "width": 64, "height": 48, "samples": 8, "name": "a turn", "format": "mp4", **movie},
            "keyframes": [{"time": 0, "view": view}, {"time": 5, "view": view}]}  # fmt: skip


class MovieJobTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.at = Path(folder.name).resolve()
        for name in ("jobs", "data", "disk"):
            (self.at / name).mkdir()

    def write(self, given: dict | None = None, *argv: str, **changed) -> tuple[int, str, str]:
        (self.at / "hpc.ini").write_text(settings(**{"source": str(RUNNER.parent), "python": sys.executable, "state": str(self.at / "jobs"), "folders": str(self.at / "data"), **changed}))
        (self.at / "plan.json").write_text(json.dumps(given or plan()))
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(subprocess, "Popen", side_effect=AssertionError("ran a program")), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cluster.main(["movie", str(self.at / "hpc.ini"), str(self.at / "plan.json"), *argv])
        return code, out.getvalue(), err.getvalue()

    def task(self, text: str, part: int, **env) -> subprocess.Popen:
        (self.at / "stand_in.py").write_text(STAND_IN)
        text = text.replace("-m ngplatform_render.movie render", f"{self.at}/stand_in.py render")
        path = self.at / "job.sh"
        path.write_text(text)
        job = subprocess.Popen([BASH, path], env={**os.environ, "SGE_TASK_ID": str(part), "TMPDIR": str(self.at / "disk"), **env},
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)  # fmt: skip

        def end():
            with contextlib.suppress(ProcessLookupError):
                os.killpg(job.pid, signal.SIGKILL)
            job.wait(10)
            job.stdout.close()

        self.addCleanup(end)
        return job

    def test_what_it_asks_the_scheduler_for(self):
        code, out, err = self.write(None, "--parts", "5", "--at-once", "2", "--dry-run")
        self.assertEqual(code, 0, err)
        self.assertEqual([line for line in out.splitlines() if line.startswith("#$")], [
            "#$ -N ngp-movie", "#$ -S /bin/bash", "#$ -j y", f"#$ -o {self.at}/jobs/$JOB_NAME.$JOB_ID.$TASK_ID.log", f"#$ -wd {self.at}/jobs", "#$ -t 1-5",
            "#$ -l gpu=true,gpu_type=h100", "#$ -pe gpu 1", "#$ -l tmem=48G", "#$ -tc 2", "#$ -l h_rt=4:00:00,s_rt=3:58:00", "#$ -notify",
        ])  # fmt: skip
        self.assertIn("Nothing was submitted", err)
        self.assertIn("21 frames in 5 parts: at most 5 frames a GPU", err)
        self.assertIn("a GPU node can reach them", err)

    def test_what_is_refused(self):
        secret = plan()
        secret["scene"]["volume"]["url"] = "https://example.org/a.ome.zarr?X-Signature=abc"
        for given, argv, why in [
            (None, ["--parts", "22"], "a movie of 21 frames is 1 to 21 parts"),
            (None, ["--parts", "0"], "is 1 to 21 parts"),
            (secret, [], "a sign-in or a query"),
            ({"format": "other"}, [], "not a movie plan"),
            (plan(width=100_000), [], "width and height"),
        ]:
            with self.subTest(why):
                code, out, err = self.write(given, *argv, "--dry-run")
                self.assertEqual((code, out), (1, ""))
                self.assertIn(why, err)
                self.assertNotIn("X-Signature", err)
        self.assertEqual(self.write(None)[0], 2)  # without --dry-run

    @unittest.skipUnless(BASH.is_file(), "no bash")
    def test_a_task_draws_its_part(self):
        _, text, _ = self.write(None, "--parts", "3", "--disk-cache", "7", "--dry-run")
        self.assertEqual(subprocess.run([BASH, "-n"], input=text, text=True).returncode, 0)
        job = self.task(text, 2)
        said, _ = job.communicate(timeout=30)
        self.assertEqual(job.returncode, 0, said)
        started = json.loads((self.at / "jobs/movies/a-turn/started.json").read_text())
        # The plan as it was given, nothing in it read by the shell; its frames kept as pictures.
        self.assertEqual(started["plan"], plan(format="png"))
        self.assertEqual(started["argv"][started["argv"].index("--part") + 1], "2/3")
        self.assertEqual(started["env"]["NGP_STREAM_DISK_CACHE_GB"], "7")
        for name in ("NGP_RENDER_CACHE", "NGP_STREAM_DISK_CACHE", "TMPDIR"):
            self.assertTrue(started["env"][name].startswith(f"{self.at}/disk/ngplatform."))
        self.assertEqual(list((self.at / "disk").iterdir()), [])

    @unittest.skipUnless(BASH.is_file(), "no bash")
    def test_the_wall_time(self):
        _, text, _ = self.write(None, "--dry-run")
        job = self.task(text, 1, STAND_IN_TAKES="60")
        deadline = time.monotonic() + 30
        while not (self.at / "jobs/movies/a-turn/started.json").exists():
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.05)
        time.sleep(0.3)
        os.killpg(job.pid, signal.SIGUSR1)
        said, _ = job.communicate(timeout=30)
        self.assertEqual(job.returncode, 130, said)
        self.assertRegex(said, re.compile("stopping: the wall time is near.*part 1 ended", re.S))
        self.assertEqual(list((self.at / "disk").iterdir()), [])


if __name__ == "__main__":
    unittest.main()
