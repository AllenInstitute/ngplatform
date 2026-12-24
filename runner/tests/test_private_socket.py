"""``--socket``: a runner on a file only this account can open, asked by the browser through a tunnel and by its services."""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from forwarder import Forwarder
from helpers import RUNNER, TOKEN

from ngplatform_runner.jobs import JobManager
from ngplatform_runner.kinds import kinds_for
from ngplatform_runner.paths import Roots
from ngplatform_runner.private_socket import SocketConnection, check_path, listen_at
from ngplatform_runner.server import RunnerServer
from ngplatform_runner.services import free_port
from ngplatform_runner.sources import Sources


class SocketTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="ngp-")
        self.addCleanup(folder.cleanup)
        self.at = Path(folder.name).resolve()
        self.path = str(self.at / "runner")

    def test_paths(self):
        self.assertEqual(check_path("/run/me/runner"), "/run/me/runner")
        for text in ("runner", "~/runner", "/a:b", "/a b", "/" + "x" * 120):
            with self.subTest(text), self.assertRaises(ValueError):
                check_path(text)

    def test_only_mine(self):
        with listen_at(self.path) as s:
            self.assertEqual(os.stat(self.path).st_mode & 0o777, 0o600)
            s.listen()
            with self.assertRaisesRegex(OSError, "already listens"):
                listen_at(self.path)
        # Left behind by one that has ended: replaced.
        listen_at(self.path).close()
        os.unlink(self.path)
        Path(self.path).write_text("notes")
        with self.assertRaisesRegex(OSError, "not a socket"):
            listen_at(self.path)
        self.assertEqual(Path(self.path).read_text(), "notes")
        os.chmod(self.at, 0o777)
        with self.assertRaisesRegex(OSError, "nobody else may write"):
            listen_at(str(self.at / "other"))
        with self.assertRaisesRegex(OSError, "nobody else may write"):
            listen_at("/tmp/ngp-runner-test")

    def runner(self) -> RunnerServer:
        import threading

        (self.at / "data").mkdir(exist_ok=True)
        manager = JobManager(self.at / "state", kinds_for(True), python=sys.executable, poll=0.05)
        self.local = free_port()
        try:
            server = RunnerServer(0, TOKEN, Roots([self.at / "data"]), manager, python=sys.executable, public_url=f"http://localhost:{self.local}", socket_path=self.path)
        except OSError:
            manager.stop()
            raise
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

        def end():
            server.shutdown()
            server.server_close()
            manager.stop()

        self.addCleanup(end)
        return server

    def test_a_second_runner_leaves_the_first_alone(self):
        self.runner()
        with self.assertRaisesRegex(OSError, "already listens"):
            self.runner()
        connection = SocketConnection(self.path)
        connection.request("GET", "/status", headers={"Authorization": f"Bearer {TOKEN}"})
        self.assertEqual(connection.getresponse().status, 200)
        connection.close()

    def test_the_browser_and_the_services_reach_it(self):
        import http.client
        import json

        server = self.runner()
        forward = Forwarder(self.local, self.path).start()
        self.addCleanup(forward.close)

        def ask(method, path, body=None, host=f"localhost:{self.local}"):
            c = http.client.HTTPConnection("127.0.0.1", self.local, timeout=10)
            c.request(method, path, body=json.dumps(body) if body else None, headers={"Host": host, "Authorization": f"Bearer {TOKEN}"})
            r = c.getresponse()
            value = r.read()
            c.close()
            return r.status, value

        self.assertEqual(ask("GET", "/status", host=f"evil.example:{self.local}")[0], 403)
        store = self.at / "data" / "a.ome.zarr"
        store.mkdir()
        (store / "zarr.json").write_text('{"zarr_format": 3, "node_type": "group"}')
        status, served = ask("POST", "/serve", {"path": str(store)})
        self.assertEqual(status, 200, served)
        url = json.loads(served)["url"]
        self.assertTrue(url.startswith(f"http://localhost:{self.local}/stores/"), url)
        self.assertEqual(ask("GET", url.split(str(self.local), 1)[1].rstrip("/") + "/zarr.json"), (200, (store / "zarr.json").read_bytes()))
        # A service asks the runner, over the socket, what that address is here.

        class Known:
            services = {}

            def knows(self, token):
                return token == "service-token"

            def info(self):
                return {}

        server.services = Known()
        sources = Sources.from_env(env={"NGP_ROOTS": json.dumps([str(self.at / "data")]), "NGP_RUNNER_URL": server.for_services, "NGP_SERVICE_TOKEN": "service-token", "NGP_PUBLIC_URL": "x"})
        self.assertEqual(sources.resolve(url), str(store))

    def test_the_command(self):
        argv = [sys.executable, "-m", "ngplatform_runner", "--root", str(self.at), "--state-dir", str(self.at / "state"), "--socket", self.path]
        done = subprocess.run(argv, cwd=RUNNER, capture_output=True, text=True, timeout=30)
        self.assertEqual(done.returncode, 2)
        self.assertIn("--socket needs --public-url", done.stderr)
        # Started with a time to stop at, it ends then and takes its socket away.
        started = time.time()
        done = subprocess.run([*argv, "--public-url", "http://localhost:7000", "--stop-at", str(int(started) + 4)], cwd=RUNNER, capture_output=True, text=True, timeout=30)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn(f"listening on {self.path} (PID", done.stdout)
        self.assertIn("its time is over: stopping\nrunner stopped", done.stdout)
        self.assertGreaterEqual(time.time(), int(started) + 4)
        self.assertFalse(os.path.lexists(self.path))
        done = subprocess.run([*argv, "--public-url", "http://localhost:7000", "--stop-at", "5"], cwd=RUNNER, capture_output=True, text=True, timeout=30)
        self.assertEqual(done.returncode, 2)


if __name__ == "__main__":
    unittest.main()
