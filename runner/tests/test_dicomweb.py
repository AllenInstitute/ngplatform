"""The DICOMweb go-between: what it passes on to an archive, what it does not, and whose sign-in."""

from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

RUNNER = Path(__file__).resolve().parent.parent


class Archive(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    asked: list = []

    def log_message(self, *a):
        pass

    def _handle(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        Archive.asked.append((self.command, self.path, self.headers.get("Authorization"), body))
        if self.path.startswith("/dw/studies/3"):
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:1/elsewhere")
            self.send_header("Content-Length", "0")
            self.end_headers()
        elif self.path.startswith("/dw/studies/2"):
            # Of unknown length, in pieces.
            self.send_response(200)
            self.send_header("Content-Type", "multipart/related; boundary=x")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            for part in (b"a" * 1000, b"\r\n--x--"):
                self.wfile.write(f"{len(part):x}\r\n".encode() + part + b"\r\n")
            self.wfile.write(b"0\r\n\r\n")
        elif self.path.startswith("/dw/studies/4"):
            self.send_response(204)
            self.end_headers()
        else:
            out = json.dumps({"path": self.path}).encode()
            self.send_response(401 if self.headers.get("Authorization") is None else 200)
            self.send_header("Content-Type", "application/dicom+json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)

    do_GET = do_POST = do_DELETE = _handle


class GoBetween:
    def __init__(self, *options: str):
        env = {**os.environ, "NGP_SERVICE_TOKEN": "tok", "NGP_SERVICE_PORT": "0", "PYTHONPATH": str(RUNNER)}
        self.process = subprocess.Popen([sys.executable, "-m", "ngplatform_runner.dicomweb_service", *options], stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, text=True)
        line = self.process.stdout.readline()
        self.url = line.split("ready ")[1].strip() if "ready " in line else None

    def ask(self, path: str, method: str = "GET", token: str | None = "tok", data: bytes | None = None, **headers: str):
        all_headers = {k.replace("_", "-"): v for k, v in headers.items()} | ({"X-NGP-Service-Token": token} if token else {})
        try:
            with urllib.request.urlopen(urllib.request.Request(self.url + path, data=data, method=method, headers=all_headers), timeout=20) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    def close(self):
        self.process.terminate()
        self.process.wait(10)
        self.process.stdout.close()
        self.process.stderr.close()


class DicomWeb(unittest.TestCase):
    def setUp(self):
        Archive.asked = []
        self.archive = ThreadingHTTPServer(("127.0.0.1", 0), Archive)
        threading.Thread(target=self.archive.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
        self.to = f"http://127.0.0.1:{self.archive.server_port}/dw/"
        self.addCleanup(lambda: (self.archive.shutdown(), self.archive.server_close()))

    def service(self, *options: str) -> GoBetween:
        s = GoBetween("--to", self.to, *options)
        self.addCleanup(s.close)
        return s

    def test_reads_only_what_dicomweb_names(self):
        s = self.service()
        self.assertEqual(s.ask("/studies?PatientName=*a*", token=None)[0], 403)
        status, body = s.ask("/studies?PatientName=*a*", X_Archive_Authorization="Bearer me")
        self.assertEqual((status, json.loads(body)), (200, {"path": "/dw/studies?PatientName=*a*"}))
        self.assertEqual(Archive.asked[-1][2], "Bearer me")
        self.assertEqual(s.ask("/studies/1.2/series")[0], 401)  # The archive's own refusal is passed on.
        self.assertEqual(s.ask("/studies/2.1/series/1.3")[1], b"a" * 1000 + b"\r\n--x--")
        self.assertEqual(s.ask("/studies/4/series")[0], 204)
        before = len(Archive.asked)
        for path in ("/", "/instances", "/studies/../../system", "/studies/1.2/delete", "/studies/1.2/series/../../../x", "//elsewhere/studies"):
            self.assertEqual(s.ask(path)[0], 404, path)
        self.assertEqual(s.ask("/studies", "POST", data=b"x")[0], 405)
        self.assertEqual(s.ask("/studies/1.2", "DELETE")[0], 501)
        self.assertEqual(len(Archive.asked), before)

    def test_does_not_follow_the_archive_elsewhere(self):
        status, body = self.service().ask("/studies/3/series", X_Archive_Authorization="Bearer me")
        self.assertEqual(status, 502)
        self.assertIn(b"elsewhere", body)

    def test_its_own_sign_in_and_sending(self):
        with tempfile.TemporaryDirectory() as tmp:
            login = Path(tmp) / "login"
            login.write_text("anna:pass:word\n")
            login.chmod(0o644)
            open_to_all = GoBetween("--to", self.to, "--login", str(login))
            self.assertIsNone(open_to_all.url)
            self.assertIn("chmod 600", open_to_all.process.stderr.read())
            open_to_all.close()
            login.chmod(0o600)
            s = self.service("--login", str(login), "--send")
            self.assertEqual(s.ask("/studies", "POST", data=b"\x00file", X_Archive_Authorization="Bearer other")[0], 200)
        method, path, who, body = Archive.asked[-1]
        self.assertEqual((method, path, body), ("POST", "/dw/studies", b"\x00file"))
        self.assertEqual(base64.b64decode(who.split()[1]), b"anna:pass:word")
        self.assertEqual(s.ask("/studies/1.2", "POST", data=b"x")[0], 404)


if __name__ == "__main__":
    unittest.main()
