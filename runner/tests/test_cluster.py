"""``python -m ngplatform_runner cluster``: the settings it takes, and the job script it writes, run here by bash.

No scheduler is asked for anything: bash runs the script with the variables Grid Engine would set, and the test sends
the signals it would.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from forwarder import Forwarder
from helpers import RUNNER

from ngplatform_runner import cluster, tunnel
from ngplatform_runner.services import free_port

BASH = Path("/bin/bash")


def settings(**changed) -> str:
    given = {
        "login": "me@login.cluster", "wall_time": "4:00:00", "resources": "\n  -l gpu=true,gpu_type=h100\n  -pe gpu 1\n  -l tmem=48G",
        "source": "/project/ngplatform", "python": "/project/env/bin/python", "state": "/project/jobs", "folders": "\n  /project/data\n  /project/more",
        **changed,
    }  # fmt: skip
    return "[cluster]\n" + "".join(f"{k} = {v}\n" for k, v in given.items() if v is not None)


def script(**changed) -> str:
    return cluster.job_script(cluster.read_settings("hpc", settings(**changed)))


class SettingsTest(unittest.TestCase):
    def test_the_example_is_good_settings(self):
        s = cluster.read_settings("hpc", cluster.EXAMPLE)
        self.assertEqual((s.wall_time, s.idle_stop, s.services, s.container, s.setup), (4 * 3600, 1800, ["filters", "render"], "", []))

    def test_directives(self):
        lines = [line for line in script().splitlines() if line.startswith("#$")]
        self.assertEqual(lines, [
            "#$ -N ngplatform", "#$ -S /bin/bash", "#$ -j y", "#$ -o /project/jobs/$JOB_NAME.$JOB_ID.log", "#$ -wd /project/jobs",
            "#$ -l gpu=true,gpu_type=h100", "#$ -pe gpu 1", "#$ -l tmem=48G", "#$ -l h_rt=4:00:00,s_rt=3:58:00", "#$ -notify",
        ])  # fmt: skip

    def test_the_idle_stop(self):
        self.assertIn("--idle-stop 0:30:00", script())
        self.assertIn("--idle-stop 1:00:00", script(idle_stop="1:00:00"))
        self.assertNotIn("--idle-stop", script(idle_stop=""))
        self.assertIn("It does not stop when nobody uses it", cluster.notes(cluster.read_settings("hpc", settings(idle_stop=""))))

    def test_what_is_refused(self):
        for changed, why in [
            ({"login": None}, "missing settings: login"),
            ({"login": "-oProxyCommand=x"}, "login"),
            ({"scheduler": "slurm"}, "only the sge"),
            ({"wall_time": "4h"}, "hours:minutes:seconds"),
            ({"wall_time": "0:05:00"}, "at least 0:10:00"),
            ({"idle_stop": "30"}, "idle_stop is hours"),
            ({"idle_stop": "0:00:10"}, "at least 0:01:00"),
            ({"resources": "-l h_rt=48:00:00"}, "from the other settings"),
            ({"resources": "-l tmem=4G,s_rt=1:00:00"}, "from the other settings"),
            ({"resources": "-o /tmp/x"}, "from the other settings"),
            ({"resources": "rm -r x"}, "one qsub option"),
            ({"state": "~/jobs"}, "full path"),
            ({"folders": "/data/$(id)"}, "full path"),
            ({"folders": "/"}, "not the whole computer"),
            ({"source": "/a/../b"}, "full path"),
            ({"services": "filters, shell"}, "services"),
            ({"cores": "many"}, "whole numbers"),
            ({"wal_time": "1:00:00"}, "unknown settings: wal_time"),
        ]:
            with self.subTest(changed), self.assertRaisesRegex(cluster.SettingsError, why):
                cluster.read_settings("hpc", settings(**changed))

    def test_the_command(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder, "hpc.ini")
            path.write_text(settings())

            def run(*argv):
                out, err = io.StringIO(), io.StringIO()
                # Nothing is started, here or elsewhere.
                with mock.patch.object(subprocess, "Popen", side_effect=AssertionError("ran a program")), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    return cluster.main(list(argv)), out.getvalue(), err.getvalue()

            code, out, err = run("start", str(path), "--dry-run")
            self.assertEqual(code, 0)
            self.assertTrue(out.startswith("#!/bin/bash\n"))
            self.assertIn("Nothing was submitted", err)
            self.assertNotIn("Nothing was submitted", out)
            code, out, err = run("start", str(path))
            self.assertEqual((code, out), (2, ""))
            self.assertIn("nothing was submitted", err)
            code, out, err = run("start", str(Path(folder, "none.ini")), "--dry-run")
            self.assertEqual((code, out), (1, ""))
            self.assertIn("cluster example", err)


@unittest.skipUnless(BASH.is_file(), "no bash")
class ScriptTest(unittest.TestCase):
    """The script itself, with a small service in place of the two that need packages and a GPU."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.at = Path(folder.name).resolve()
        for name in ("jobs", "data", "disk"):
            (self.at / name).mkdir()
        self.folder = self.at / "jobs" / "job-41"

    def start(self, **changed) -> subprocess.Popen:
        text = script(source=str(RUNNER.parent), python=sys.executable, state=str(self.at / "jobs"), folders=str(self.at / "data"), **changed)
        for module in cluster.SERVICES.values():
            text = text.replace(module, "ngplatform_runner.echo_service")
        # The echo service takes none of the filter service's options.
        text = text.replace(" --threads 4 --processes 4", "")
        # Settings take a minute or more; a test does not wait for one.
        text = text.replace("--idle-stop 0:01:00", "--idle-stop 0:00:03")
        path = self.at / "job.sh"
        path.write_text(text)
        self.assertEqual(subprocess.run([BASH, "-n", path]).returncode, 0)
        env = {**os.environ, "JOB_ID": "41", "JOB_NAME": "ngplatform", "TMPDIR": str(self.at / "disk")}
        # A group of its own, as a job is: the scheduler signals all of it.
        job = subprocess.Popen([BASH, path], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)

        def end():
            with contextlib.suppress(ProcessLookupError):
                os.killpg(job.pid, signal.SIGKILL)
            job.wait(10)
            job.stdout.close()

        self.addCleanup(end)
        return job

    def connection(self, job: subprocess.Popen) -> dict:
        deadline = time.monotonic() + 40
        while not (self.folder / "connection.json").exists():
            if job.poll() is not None or time.monotonic() > deadline:
                self.fail(f"no runner: {job.stdout.read() if job.poll() is not None else 'still starting'}")
            time.sleep(0.1)
        return json.loads((self.folder / "connection.json").read_text())

    def ended(self, job: subprocess.Popen) -> str:
        said, _ = job.communicate(timeout=30)
        self.assertFalse((self.folder / "token").exists())
        self.assertFalse((self.folder / "connection.json").exists())
        self.assertEqual(list((self.at / "disk").iterdir()), [])
        with self.assertRaises(ProcessLookupError):
            os.killpg(job.pid, 0)
        return said

    def test_runs_until_the_scheduler_warns(self):
        before, local = time.time(), free_port()
        job = self.start(services="filters", local_port=local)
        at = self.connection(job)
        self.assertEqual((at["job"], at["stateDir"]), ("41", str(self.folder)))
        self.assertAlmostEqual(at["ends"], before + 4 * 3600 - cluster.WARNING, delta=30)
        self.assertEqual(self.folder.stat().st_mode & 0o777, 0o700)
        # What the tunnel command would do with it.
        token = (self.folder / "token").read_text().strip()
        forward = Forwarder(local, at["socket"]).start()
        self.addCleanup(forward.close)
        self.assertTrue(tunnel.proves_itself(local, at["socket"], token))
        status, info = tunnel.request_info(local, token)
        self.assertEqual(info["stopAt"], at["ends"])
        self.assertEqual((status, info["roots"], list(info["services"])), (200, [str(self.at / "data")], ["filters"]))
        self.assertEqual(len(list((self.at / "disk").iterdir())), 1)
        os.killpg(job.pid, signal.SIGUSR1)
        said = self.ended(job)
        self.assertEqual(job.returncode, 0, said)
        self.assertIn("stopping: the wall time is near", said)
        self.assertNotIn(token, said)

    def test_qdel(self):
        job = self.start()
        self.connection(job)
        os.killpg(job.pid, signal.SIGUSR2)
        self.assertIn("stopping: asked to by the scheduler", self.ended(job))

    def test_ends_when_nobody_uses_it(self):
        job = self.start(services="filters", idle_stop="0:01:00")
        self.connection(job)
        said = self.ended(job)
        self.assertEqual(job.returncode, 0, said)
        self.assertIn("not used for 0:00:03", (self.folder / "runner.log").read_text())

    def test_ends_in_time_without_a_warning(self):
        # A scheduler that sends no signal: the runner knows its time. (Here its warning time is most of the job's.)
        with mock.patch.object(cluster, "WARNING", cluster.SHORTEST - 6):
            job = self.start(services="filters", wall_time="0:10:00")
        self.connection(job)
        said = self.ended(job)
        self.assertEqual(job.returncode, 0, said)
        self.assertIn("its time is over", (self.folder / "runner.log").read_text())

    def test_in_a_container(self):
        # A stand-in that notes what it was asked, then runs the command as the container would.
        fake = self.at / "bin" / "apptainer"
        fake.parent.mkdir()
        fake.write_text(f'#!/bin/bash\nprintf "%s\\n" "$@" > {self.at}/asked\nwhile [ "$1" != {self.at}/env.sif ]; do shift; done\nshift\nexec "$@"\n')
        fake.chmod(0o755)
        (self.at / "env.sif").write_text("")
        with mock.patch.dict(os.environ, PATH=f"{fake.parent}:{os.environ['PATH']}"):
            job = self.start(container=str(self.at / "env.sif"))
        self.connection(job)
        asked = (self.at / "asked").read_text().splitlines()
        self.assertEqual(asked[:2], ["exec", "--nv"])
        for folder in (self.at / "data", RUNNER.parent, self.at / "jobs"):
            self.assertIn(f"{folder}:{folder}", asked)
        os.killpg(job.pid, signal.SIGUSR1)
        self.ended(job)

    def test_says_why_it_did_not_start(self):
        text = script(source=str(RUNNER.parent), python=sys.executable, state=str(self.at / "jobs"), folders=str(self.at / "nowhere"))
        done = subprocess.run([BASH, "-c", text], env={**os.environ, "JOB_ID": "42"}, capture_output=True, text=True, timeout=30)
        self.assertEqual(done.returncode, 1)
        self.assertIn("nowhere is not there on", done.stderr)
        self.assertEqual(list((self.at / "jobs").iterdir()), [])


if __name__ == "__main__":
    unittest.main()
