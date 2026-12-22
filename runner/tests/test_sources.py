"""What an address in the app means on this computer (sources.py), and the runner proving itself before it is sent its token."""

from __future__ import annotations

import http.client
import json
import shlex
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from forwarder import Forwarder
from helpers import TOKEN, Runner
from test_tunnel import EndToEndTest as Tunnels
from test_tunnel import Recorder

from ngplatform_runner import tunnel
from ngplatform_runner.server import proof_of
from ngplatform_runner.services import Service, Services, free_port
from ngplatform_runner.sources import SourceRefused, Sources, parse_same_as

ID = "0123456789abcdef" * 2


class RulesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory(prefix="ngp-sources-")
        self.root = Path(self.tmp.name).resolve() / "data"
        (self.root / "brain.ome.zarr").mkdir(parents=True)

    def tearDown(self):
        self.tmp.cleanup()

    def refused(self, sources: Sources, address: str, why: str) -> None:
        with self.assertRaisesRegex(SourceRefused, why, msg=address):
            sources.resolve(address)

    def test_paths_and_public_addresses(self):
        s = Sources([self.root])
        brain = str(self.root / "brain.ome.zarr")
        self.assertEqual(s.resolve(brain + "/"), brain)
        self.assertEqual(s.resolve(f"n5://{brain}"), f"n5://{brain}")
        self.assertEqual(s.resolve("gs://bucket/a.zarr/"), "https://storage.googleapis.com/bucket/a.zarr")
        self.assertEqual(s.resolve("precomputed://s3://bucket/a|x:"), "precomputed://https://bucket.s3.amazonaws.com/a|x:")
        self.assertEqual(s.resolve("http://127.0.0.1:9000/a.zarr"), "http://127.0.0.1:9000/a.zarr")
        for bad in ("/etc/passwd", f"{self.root}/../elsewhere", "file:///etc"):
            self.refused(s, bad, "one of the runner's folders")
        self.refused(s, "data/brain.ome.zarr", "neither a web address nor a full path")

    def test_what_only_the_browser_reads_is_refused_with_the_reason(self):
        s = Sources([self.root])
        self.refused(s, "zarr3://gs+google://private/a.zarr", "Google sign-in")
        self.refused(s, "s3+aws://private/a.zarr", "AWS sign-in")
        self.refused(s, "zarr3://https://app.example/virtual/ngp/abc/", "made in the page")
        self.refused(s, "zarr3://https://app.example/virtual/page/masked/x/", "made in the page")
        self.refused(s, "zarr3://https://app.example/ngplatform/local/0123456789ab/a.zarr/", "opened in the browser")
        self.assertEqual(s.resolve("https://data.example/local/brains/a.zarr"), "https://data.example/local/brains/a.zarr")
        self.refused(s, "http://169.254.169.254/latest/meta-data", "not an image")
        self.refused(s, "http://metadata.google.internal/computeMetadata", "not an image")

    def test_the_browsers_localhost_is_not_this_computers(self):
        s = Sources([self.root], tunnelled=True)
        self.refused(s, "http://localhost:9000/a.zarr", "the computer the browser runs on")
        self.assertEqual(s.resolve("https://data.example/a.zarr"), "https://data.example/a.zarr")

    def test_a_store_the_runner_serves_is_its_folder_at_any_port(self):
        asked = []
        s = Sources([self.root], served=lambda url: asked.append(url) or str(self.root / "brain.ome.zarr"), tunnelled=True)
        self.assertEqual(s.resolve(f"zarr3://http://localhost:7000/stores/{ID}/brain.ome.zarr/"), f"zarr3://{self.root}/brain.ome.zarr")
        self.assertEqual(asked, [f"http://localhost:7000/stores/{ID}/brain.ome.zarr"])
        self.assertEqual(s.resolve(f"http://localhost:7000/stores/{ID}/brain.ome.zarr/labels/cells|zarr-vectors:"), f"{self.root}/brain.ome.zarr/labels/cells|zarr-vectors:")
        self.refused(s, f"http://localhost:7000/stores/{ID}/brain.ome.zarr/..%2F..%2Fsecret", "outside the store")
        # Another web site's /stores/ is not asked about; one of another runner's is not guessed at.
        self.assertEqual(s.resolve(f"https://data.example/stores/{ID}/a"), f"https://data.example/stores/{ID}/a")
        self.refused(Sources([self.root], served=lambda url: None), f"http://localhost:7000/stores/{ID}/a/", "another computer")

    def test_same_as(self):
        (self.root / "copy" / "b.zarr").mkdir(parents=True)
        pairs = [parse_same_as(f"gs://bucket/brains={self.root}/copy"), parse_same_as(f"https://storage.googleapis.com/bucket/brains/special={self.root}")]
        s = Sources([self.root], same_as=pairs, allowed=["https://data.example"])
        self.assertEqual(s.resolve("zarr3://gs://bucket/brains/b.zarr/"), f"zarr3://{self.root}/copy/b.zarr")
        self.assertEqual(s.resolve("https://storage.googleapis.com/bucket/brains/special/brain.ome.zarr"), f"{self.root}/brain.ome.zarr")
        self.refused(s, "gs://bucket/brainsX/b.zarr", "allowed sources")
        self.refused(s, "gs://bucket/brains/../../../../etc", "outside the store")
        with self.assertRaisesRegex(ValueError, "ADDRESS=FOLDER"):
            parse_same_as("gs://bucket/brains")
        with self.assertRaisesRegex(ValueError, "not a web"):
            parse_same_as("/data=/copy")


class ServiceAsksTest(unittest.TestCase):
    """A service that is given the address the browser has, through a tunnel whose port means nothing on its side."""

    def test_it_reads_the_folder(self):
        local = free_port()
        services = Services([], roots=[], state_dir=Path("/nonexistent"))
        service = Service("fake", ["true"], roots=[], state_dir=Path("/nonexistent"))
        service.token = "service-token"
        services.services["fake"] = service
        runner = Runner(public_url=f"http://localhost:{local}", services=services)
        forwarder = Forwarder(local, runner.port).start()
        try:
            store = runner.root / "small.ome.zarr"
            store.mkdir()
            (store / "zarr.json").write_text(json.dumps({"zarr_format": 3, "node_type": "group", "attributes": {"ome": {"version": "0.5", "multiscales": [{}]}}}))
            status, _, served = runner.request("POST", "/serve", {"path": str(store)}, port=local, headers={"Host": f"localhost:{local}"})
            self.assertEqual(status, 200, served)
            self.assertTrue(served["source"].startswith(f"zarr3://http://localhost:{local}/stores/"), served["source"])
            env = {"NGP_ROOTS": json.dumps([str(runner.root)]), "NGP_RUNNER_URL": runner.server.local_base, "NGP_SERVICE_TOKEN": "service-token", "NGP_PUBLIC_URL": f"http://localhost:{local}"}
            here = Sources.from_env(env=env)
            self.assertEqual(here.resolve(served["source"]), f"zarr3://{store.resolve()}")
            with self.assertRaisesRegex(SourceRefused, "no longer served"):
                here.resolve(f"http://localhost:{local}/stores/{ID}/small.ome.zarr/")
            # Only its own services may ask: not the page's token, not nobody.
            for headers in ({}, {"X-NGP-Service-Token": "wrong"}, {"X-NGP-Service-Token": TOKEN}):
                self.assertEqual(runner.request("GET", "/service/source?url=x", headers=headers)[0], 401)
        finally:
            forwarder.close()
            runner.close()


class LabelTest(unittest.TestCase):
    def test_images_and_vectors(self):
        runner = Runner()
        try:
            def store(name: str, files: dict) -> str:
                folder = runner.root / name
                folder.mkdir()
                for file, value in files.items():
                    (folder / file).write_text(json.dumps(value))
                status, _, served = runner.request("POST", "/serve", {"path": str(folder)})
                self.assertEqual(status, 200, served)
                return served["source"]

            v3 = {"zarr_format": 3, "node_type": "group"}
            self.assertTrue(store("a.ome.zarr", {"zarr.json": {**v3, "attributes": {"ome": {"multiscales": [{}]}}}}).startswith("zarr3://http://"))
            self.assertTrue(store("b.ome.zarr", {".zgroup": {"zarr_format": 2}, ".zattrs": {"multiscales": [{}]}}).startswith("zarr2://http://"))
            self.assertTrue(store("c.zarr", {"zarr.json": {**v3, "node_type": "array"}}).startswith("zarr3://http://"))
            # Zarr Vectors' levels are OME multiscales too: its own mark decides.
            both = store("d.zarrvectors", {"zarr.json": {**v3, "attributes": {"zarr_vectors": {}, "ome": {"multiscales": [{}]}}}})
            self.assertTrue(both.startswith("http://") and both.endswith("/|zarr-vectors:"), both)
            self.assertTrue(store("e.zarr", {"zarr.json": v3}).endswith("/|zarr-vectors:"))
            # Resolved back to the folder, whichever format it was labelled with.
            _, _, listed = runner.request("GET", "/serve")
            for serve in listed["serves"]:
                _, _, resolved = runner.request("GET", "/resolve?url=" + serve["source"].replace("|", "%7C"))
                self.assertEqual(resolved["path"], serve["path"])
        finally:
            runner.close()


class Impostor:
    """Somebody else's program on the runner's port: answers like one, and keeps what it is told.  With `behind`, it
    passes every question on to the real runner."""

    def __init__(self, port: int, behind: int | None = None):
        told = self.told = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                told.append((self.path, self.headers.get("Authorization")))
                body = json.dumps({"name": "ngplatform-runner", "proof": "0" * 64}).encode()
                if behind is not None:
                    c = http.client.HTTPConnection("127.0.0.1", behind, timeout=10)
                    c.request("GET", self.path, headers={"Host": f"127.0.0.1:{behind}"})
                    body = c.getresponse().read()
                    c.close()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class ProofTest(Tunnels):
    """The token goes only to the program that proves it is the runner."""

    # The tunnel's own tests are test_tunnel.py's.
    test_start_check_pair_and_reconnect = test_a_port_in_use_and_a_runner_without_public_url = test_main_prints_the_link = test_terminating_it_closes_the_tunnel = None

    def test_an_impostor_gets_no_token(self):
        self.state.mkdir()
        (self.state / "token").write_text("the-real-token\n")
        for behind in (None, "runner"):
            runner = Runner(public_url=f"http://localhost:{self.local}") if behind else None
            if runner is not None:
                (self.state / "token").write_text(runner.server.token)
            impostor = Impostor(self.remote, runner.port if runner else None)
            try:
                with self.assertRaisesRegex(tunnel.TunnelError, "did not prove that it is your runner"):
                    tunnel.connect(self.args(start_remote=None), Recorder(), say=lambda _: None)
                self.assertTrue(any(path.startswith("/proof?") for path, _ in impostor.told))
                self.assertEqual([a for _, a in impostor.told if a], [])
            finally:
                impostor.close()
                if runner is not None:
                    runner.close()

    def test_the_answer(self):
        runner = Runner()
        try:
            nonce = "n" * 32
            status, _, body = runner.request("GET", f"/proof?nonce={nonce}", token=None)
            self.assertEqual((status, body["proof"]), (200, proof_of(TOKEN, runner.port, nonce)))
            self.assertNotIn(TOKEN, json.dumps(body))
            self.assertEqual(runner.request("GET", "/proof", token=None)[0], 400)
            self.assertEqual(runner.request("GET", f"/proof?nonce={nonce}", token=None, headers={"Origin": "https://evil.example"})[0], 403)
        finally:
            runner.close()


del Tunnels

if __name__ == "__main__":
    unittest.main()
