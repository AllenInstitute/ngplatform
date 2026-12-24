"""On a computer others use: only this account's programs are answered, and what the runner keeps is this account's."""

from __future__ import annotations

import http.client
import os
import re
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from helpers import RUNNER, TOKEN, Runner, tools_available
from test_local import make_build

from ngplatform_local import app_source
from ngplatform_runner import own_account, server
from ngplatform_runner.server import proof_of, run_key

LINUX = Path("/proc/net/tcp").exists()


def mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


@unittest.skipUnless(LINUX, "the system does not say whose a connection is")
class WhoseTest(unittest.TestCase):
    def test_a_connection_is_its_programs_account(self):
        self.assertTrue(own_account.can_tell())
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            port = listener.getsockname()[1]
            client = socket.create_connection(("127.0.0.1", port))
            mine = client.getsockname()[1]
            self.assertEqual(own_account.owner_of(mine, port), os.getuid())
            self.assertIsNone(own_account.owner_of(port, mine + 1 if mine < 65535 else 1))
            # Closed by its program, the system keeps it a while as account 0's: that is nobody's, not root's.
            client.close()
            time.sleep(0.05)
            self.assertIsNone(own_account.owner_of(mine, port))

    def test_through_a_socket_of_the_other_kind(self):
        with socket.socket() as listener, socket.socket(socket.AF_INET6) as client:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            port = listener.getsockname()[1]
            client.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
            client.connect(("::ffff:127.0.0.1", port))
            self.assertEqual(own_account.owner_of(client.getsockname()[1], port), os.getuid())

    def test_whose_are_answered(self):
        for owner, answered in ((os.getuid(), True), (0, True), (os.getuid() + 1, False), (None, False)):
            with mock.patch.object(own_account, "owner_of", return_value=owner):
                self.assertEqual(own_account.is_ours(1, 2), answered, owner)


class RunnerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.runner = Runner()

    @classmethod
    def tearDownClass(cls):
        cls.runner.close()

    @unittest.skipUnless(LINUX, "the system does not say whose a connection is")
    def test_another_accounts_program_gets_nothing(self):
        store = self.runner.root / "a.zarr"
        store.mkdir()
        (store / ".zgroup").write_text("{}")
        _, _, served = self.runner.request("POST", "/serve", {"path": str(store)})
        path = served["url"].split(str(self.runner.port), 1)[1] + ".zgroup"
        self.assertEqual(self.runner.request("GET", path, token=None)[0], 200)
        with mock.patch.object(server, "is_ours", return_value=False):
            for method, where, token in (("GET", path, None), ("GET", "/status", TOKEN), ("GET", "/proof?nonce=" + "n" * 20, None), ("POST", "/jobs", TOKEN)):
                status, _, body = self.runner.request(method, where, token=token)
                self.assertEqual((status, body), (403, {"error": "this runner answers only programs of the account it runs under"}), where)
            self.assertEqual(self.runner.request("OPTIONS", "/jobs", token=None, headers={"Origin": "http://localhost:1"})[0], 403)

    def test_asked_once_for_a_connection(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.runner.port, timeout=10)
        with mock.patch.object(server, "is_ours", return_value=True) as asked:
            for _ in range(3):
                connection.request("GET", "/status", headers={"Host": f"127.0.0.1:{self.runner.port}", "Authorization": f"Bearer {TOKEN}"})
                self.assertEqual(connection.getresponse().read()[:1], b"{")
        connection.close()
        self.assertLessEqual(asked.call_count, 1)

    def test_the_proof_the_page_works_out(self):
        nonce = "n" * 20
        _, _, body = self.runner.request("GET", f"/proof?nonce={nonce}", token=None)
        self.assertEqual(body, {"name": "ngplatform-runner", "at": str(self.runner.port), "run": self.runner.server.run, "proof": proof_of(TOKEN, self.runner.port, nonce)})
        # The same case is in tests/runner.test.ts.
        self.assertEqual(proof_of(TOKEN, 8765, nonce), "5c2aef65ff2b01e20f2e6a7a4bffed1e534cb5ff62527d6346c2921535534654")

    def test_the_key_of_a_run(self):
        # The same case is in tests/runner.test.ts.
        self.assertEqual(run_key(TOKEN, "r" * 32), "d3b480d101b271ac98d7459151a7ca0fefdcad7eddafb0f39d3ae838ac5891a2")
        key = run_key(TOKEN, self.runner.request("GET", "/proof?nonce=" + "n" * 20, token=None)[2]["run"])
        self.assertEqual(self.runner.request("GET", "/status", token=key)[0], 200)
        # The runner's next run does not take it: a program that was sent it when this one ended has nothing.
        self.runner.stop()
        self.runner.start()
        self.assertEqual(self.runner.request("GET", "/status", token=key)[0], 401)
        self.assertEqual(self.runner.request("GET", "/status", token="")[0], 401)
        self.assertEqual(self.runner.request("GET", "/status")[0], 200)

    def test_an_address_that_opens_once(self):
        target = f"/app/#runner=http://127.0.0.1&token={TOKEN}"
        url = self.runner.server.opens_once(target)
        self.assertNotIn(TOKEN, url)
        path = url.split(str(self.runner.port), 1)[1]
        status, headers, _ = self.runner.request("GET", path, token=None)
        self.assertEqual((status, headers["Location"], headers["Cache-Control"]), (302, target, "no-store"))
        status, headers, _ = self.runner.request("GET", path, token=None)
        self.assertEqual((status, headers.get("Location")), (410, None))
        late = self.runner.server.opens_once(target, seconds=0).split(str(self.runner.port), 1)[1]
        self.assertEqual(self.runner.request("GET", late, token=None)[0], 410)
        self.assertEqual(self.runner.request("GET", "/open/", token=None)[0], 410)


@unittest.skipIf(os.name == "nt", "Windows keeps a home folder private in another way")
class FilesTest(unittest.TestCase):
    def test_what_the_runner_keeps_is_private(self):
        before = os.umask(0o022)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                state = Path(tmp) / "state"
                # As an older version left them.
                (state / "jobs").mkdir(parents=True)
                (state / "state.json").write_text("{}")
                runner = Runner(state=state)
                try:
                    _, _, job = runner.request("POST", "/jobs", {"kind": "sleep", "args": {"seconds": 0.1, "steps": 1}})
                    runner.wait(job["id"])
                    self.assertEqual({p.name: oct(mode(p)) for p in (state / "jobs", state / "state.json", state / "pkg")}, {"jobs": "0o700", "state.json": "0o600", "pkg": "0o700"})
                finally:
                    runner.close()
        finally:
            os.umask(before)

    def test_a_folder_given_that_is_there_keeps_its_permissions(self):
        # --state-dir may be a folder used for other things too: only what the runner makes in it is narrowed.
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "shared"
            state.mkdir()
            state.chmod(0o755)
            runner = Runner(state=state)
            runner.close()
            self.assertEqual(mode(state), 0o755)


@unittest.skipIf(os.name == "nt", "the stand-in browser is a shell script")
class WindowTest(unittest.TestCase):
    """The ``ngplatform`` command: what its browser is started with, which other accounts can list."""

    def test_the_browser_is_given_an_address_that_opens_once(self):
        with tempfile.TemporaryDirectory(prefix="ngp-window-") as tmp:
            home, build, told = Path(tmp) / "home", Path(tmp) / "home" / "app" / "c9", Path(tmp) / "told"
            build.mkdir(parents=True)
            make_build(build, "c9", "2999-01-01T00:00:00Z")
            (build / app_source.COMPLETE).write_text("{}")
            browser = Path(tmp) / "browser"
            browser.write_text(f'#!/bin/sh\necho "$@" > "{told}.part"; mv "{told}.part" "{told}"; exec sleep 60\n')
            browser.chmod(0o755)
            env = {**os.environ, "NGPLATFORM_HOME": str(home), "PYTHONPATH": str(RUNNER)}
            proc = subprocess.Popen([sys.executable, "-m", "ngplatform_local", "--offline", "--no-gpu", "--port", "0", "--browser", str(browser)],
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env, cwd=tmp, start_new_session=True)
            try:
                deadline = time.time() + 40
                while not told.exists() and time.time() < deadline and proc.poll() is None:
                    time.sleep(0.05)
                token = (home / "runner" / "token").read_text().strip()
                line = told.read_text()
                self.assertNotIn(token, line)
                port, path = re.search(r"--app=http://127\.0\.0\.1:(\d+)(/open/\S+)", line).groups()
                client = Runner.__new__(Runner)
                client.port = int(port)
                status, headers, _ = client.request("GET", path, token=None)
                self.assertEqual(status, 302)
                self.assertIn(f"&token={token}", headers["Location"])
                self.assertEqual(mode(home / "browser"), 0o700)
            finally:
                os.killpg(proc.pid, signal.SIGTERM)
                out, _ = proc.communicate(timeout=30)
            self.assertNotIn(token, out)


@unittest.skipUnless(tools_available(), "zarr-vectors-tools is not installed here")
class ServeFileTest(unittest.TestCase):
    """The process that serves one file: nothing without its key, and no website told it may read."""

    def test_only_with_the_key(self):
        from ngplatform_runner.tasks.serve_file import handler_for

        class Store:
            count = 1

            def get(self, key):
                return b"{}" if key == "zarr.json" else None

            def list(self, key):
                return ["zarr.json"] if key == "" else None

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler_for({"a.trk": Store()}, "k" * 32))
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        try:
            def ask(path, method="GET"):
                c = http.client.HTTPConnection("127.0.0.1", httpd.server_port, timeout=10)
                c.request(method, path, headers={"Origin": "https://evil.example"})
                r = c.getresponse()
                out = (r.status, r.read(), r.getheader("Access-Control-Allow-Origin"))
                c.close()
                return out

            self.assertEqual(ask(f"/{'k' * 32}/a.trk/zarr.json"), (200, b"{}", None))
            for path in ("/", "/a.trk/", "/a.trk/zarr.json", f"/{'x' * 32}/a.trk/zarr.json", f"//{'x' * 32}/a.trk/zarr.json"):
                self.assertEqual(ask(path), (404, b"", None), path)
            self.assertEqual(ask(f"/{'k' * 32}/a.trk/zarr.json", "OPTIONS"), (404, b"", None))
        finally:
            httpd.shutdown()
            httpd.server_close()


if __name__ == "__main__":
    unittest.main()
