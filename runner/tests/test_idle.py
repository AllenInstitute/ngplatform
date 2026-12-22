"""``--idle-stop``: what counts as use of a runner, and that it stops by itself when there is none."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from helpers import RUNNER, Runner

from ngplatform_runner.idle import clock, seconds
from ngplatform_runner.server import RunnerServer
from ngplatform_runner.services import Services

ECHO = [sys.executable, "-m", "ngplatform_runner.echo_service"]
AFTER = 2.0


class IdleTest(unittest.TestCase):
    """A runner in this process that stops after 2 s without use."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.services = Services([("echo", ECHO)], roots=[], state_dir=Path(folder.name))
        self.addCleanup(self.services.stop)
        real = RunnerServer.__init__
        with mock.patch.object(RunnerServer, "__init__", lambda s, *a, **k: real(s, *a, **k, idle_stop=AFTER)):
            self.runner = Runner(services=self.services)
        self.addCleanup(self.runner.close)
        self.services.start({})
        self.assertTrue(self.services.wait_ready())
        self.idle = self.runner.server.idle
        self.idle.start()

    def stops_within(self, limit: float) -> bool:
        self.runner.thread.join(limit)
        return not self.runner.thread.is_alive()

    def ask(self, method: str, path: str, body=None, **more) -> None:
        """A request that may meet the end of the runner: not waited for longer than that."""
        asked = threading.Thread(target=lambda: self.runner.request(method, path, body, **more), daemon=True)
        asked.start()
        while asked.is_alive() and not self.idle.reached:
            asked.join(0.05)

    def keeps(self, method: str, path: str, body=None, times: int = 8) -> None:
        """Asked every half second for twice the idle time: still there."""
        for _ in range(times):
            self.runner.request(method, path, body)
            time.sleep(0.5)
        self.assertFalse(self.idle.reached, f"{method} {path}")

    def test_an_open_page_is_not_use(self):
        # Until it stops (its port stays open in this process, unanswered, so nothing is asked after).
        deadline = time.monotonic() + 15
        while not self.idle.reached and time.monotonic() < deadline:
            for path in ("/status", "/jobs", "/jobs/1/log", "/serve", "/proof?nonce=" + "n" * 20, "/svc/echo/info", "/svc/echo/wait?seconds=0.3"):
                if not self.idle.reached:
                    self.ask("GET", path)
        self.assertTrue(self.idle.reached)
        self.assertTrue(self.stops_within(5))

    def test_requests_that_are_use(self):
        self.keeps("GET", "/files?path=")
        self.keeps("PUT", "/svc/echo/echo", {"view": 1})
        self.assertLessEqual(self.runner.request("GET", "/status")[-1]["idleStop"]["left"], AFTER)
        self.assertTrue(self.stops_within(6))

    def test_nobody_without_the_token_keeps_it(self):
        deadline = time.monotonic() + 15
        while not self.idle.reached and time.monotonic() < deadline:
            self.ask("PUT", "/svc/echo/echo", {}, token="x" * 43)
            time.sleep(0.3)
        self.assertTrue(self.idle.reached)

    def test_a_job_and_then_the_time_again(self):
        self.runner.request("POST", "/jobs", {"kind": "sleep", "args": {"seconds": 5}})
        while self.runner.manager.working():
            self.assertFalse(self.idle.reached)
            time.sleep(0.05)
        ended = time.monotonic()
        self.assertTrue(self.stops_within(8))
        self.assertGreater(time.monotonic() - ended, AFTER - 1.2)

    def test_a_service_at_work(self):
        self.runner.request("POST", "/svc/echo/busy?for=5")
        time.sleep(4.5)
        self.assertFalse(self.idle.reached)
        self.assertTrue(self.stops_within(8))

    def test_long_requests(self):
        # Waited for by a POST, then a slow download by a GET: longer than the idle time, both whole.
        status, *_ = self.runner.request("POST", "/svc/echo/wait?seconds=4")
        self.assertEqual((status, self.idle.reached), (200, False))
        got = self.runner.request("GET", "/svc/echo/stream?n=20&delay=0.2")
        self.assertEqual(got[0], 200)
        self.assertIn("line 19", str(got[-1]))
        self.assertTrue(self.stops_within(8))


class CommandTest(unittest.TestCase):
    def test_times(self):
        self.assertEqual((seconds("0:30:00", "x"), clock(1800)), (1800, "0:30:00"))
        with self.assertRaisesRegex(ValueError, "--idle-stop is hours"):
            seconds("30", "--idle-stop")

    def run_it(self, *more: str) -> tuple[subprocess.CompletedProcess, Path]:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        argv = [sys.executable, "-m", "ngplatform_runner", "--root", folder.name, "--state-dir", f"{folder.name}/state", "--port", "0", *more]
        return subprocess.run(argv, cwd=RUNNER, capture_output=True, text=True, timeout=40), Path(folder.name)

    def test_the_runner_ends_with_its_services(self):
        done, _ = self.run_it("--idle-stop", "0:00:03", "--service", f"echo={sys.executable} -m ngplatform_runner.echo_service")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("stops by itself after 0:00:03 without use", done.stdout)
        self.assertRegex(done.stdout, r"not used for 0:00:03: stopping\nrunner stopped\n$")
        pid = int(re.search(r"\(PID (\d+)\)", done.stdout)[1])
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)

    def test_refused(self):
        for text in ("30", "0:00:00"):
            done, _ = self.run_it("--idle-stop", text)
            self.assertEqual(done.returncode, 2)
            self.assertIn("--idle-stop", done.stderr)


if __name__ == "__main__":
    unittest.main()
