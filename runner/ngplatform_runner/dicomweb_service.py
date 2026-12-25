"""The app's way to a DICOMweb archive that web pages cannot reach themselves.

Most archives (Orthanc, dcm4chee, a hospital's own) do not let a page from
another address read them.  This service stands between: the page asks the
runner, the runner this service, and this service the archive.

    python -m ngplatform_runner --root ~/data \\
      --service dicomweb="python -m ngplatform_runner.dicomweb_service --to http://localhost:8042/dicom-web"

It passes on searches and reads (``GET /studies…``), and with ``--send``
files to keep (``POST /studies``); nothing else.  The archive's sign-in
stays on this computer: ``--login FILE``, a file only you can read that
holds ``name:password``, or ``bearer TOKEN``.  Without it, the sign-in given
in the page is passed on (as ``X-Archive-Authorization``).
"""

from __future__ import annotations

import argparse
import base64
import hmac
import os
import re
import stat
import sys
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# A study, a series or an image by its number (or one of its frames), or a search.
READ = re.compile(r"/studies(/[0-9.]+(/(series|instances|metadata)(/[0-9.]+(/(instances|metadata|frames)(/[0-9.,]+(/metadata)?)?)?)?)?)?")
CHUNK = 1 << 18


class _Stay(urllib.request.HTTPRedirectHandler):
    """An archive that sends elsewhere is not followed: the sign-in goes to the address given, no other."""

    def redirect_request(self, *args, **kwargs):
        return None


def login(path: str) -> str:
    """What a sign-in file holds, as the header that says it."""
    if os.name == "posix" and stat.S_IMODE(os.stat(path).st_mode) & 0o077:
        raise SystemExit(f"others on this computer can read {path}: chmod 600 {path}")
    with open(path, encoding="utf-8") as f:
        said = f.read().strip()
    if said.lower().startswith("bearer "):
        return "Bearer " + said[7:].strip()
    if ":" not in said:
        raise SystemExit(f"{path} should hold name:password, or bearer TOKEN")
    return "Basic " + base64.b64encode(said.encode()).decode()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    token = ""
    to = ""
    authorization = ""
    may_send = False
    opener = urllib.request.build_opener(_Stay)

    def log_message(self, format, *args):  # noqa: A002
        pass

    def _say(self, status: int, text: str) -> None:
        body = text.encode()
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _handle(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None
        given = self.headers.get("X-NGP-Service-Token") or ""
        if not given or not hmac.compare_digest(given.encode(), self.token.encode()):
            return self._say(403, "no service token")
        path, _, query = self.path.partition("?")
        if self.command == "POST":
            if path != "/studies":
                return self._say(404, "only files to keep are sent, to /studies")
            if not self.may_send:
                return self._say(405, "this service only reads the archive: start it with --send to let files be sent")
        elif not READ.fullmatch(path):
            return self._say(404, "only studies, series and images are read")
        headers = {k: self.headers[k] for k in ("Accept", "Content-Type") if self.headers.get(k)}
        who = self.authorization or self.headers.get("X-Archive-Authorization") or ""
        if who:
            headers["Authorization"] = who
        request = urllib.request.Request(self.to + path + (f"?{query}" if query else ""), data=body, headers=headers, method=self.command)
        try:
            answer = self.opener.open(request, timeout=280)
        except urllib.error.HTTPError as e:
            answer = e
        except (urllib.error.URLError, OSError) as e:
            return self._say(502, f"the archive does not answer: {getattr(e, 'reason', e)}")
        with answer:
            status = answer.status
            if 300 <= status < 400:
                return self._say(502, f"the archive sends to another address ({answer.headers.get('Location')}): give that one with --to")
            self.send_response(status)
            self.send_header("Content-Type", answer.headers.get("Content-Type") or "application/octet-stream")
            size = answer.headers.get("Content-Length")
            if status == 204:
                self.end_headers()
                return
            self.send_header(*(("Content-Length", size) if size is not None else ("Transfer-Encoding", "chunked")))
            self.end_headers()
            while data := answer.read1(CHUNK):
                self.wfile.write(data if size is not None else f"{len(data):x}\r\n".encode() + data + b"\r\n")
            if size is None:
                self.wfile.write(b"0\r\n\r\n")

    do_GET = do_POST = _handle


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m ngplatform_runner.dicomweb_service", description="The app's way to a DICOMweb archive.")
    p.add_argument("--to", required=True, metavar="URL", help="the archive's DICOMweb address, such as http://localhost:8042/dicom-web")
    p.add_argument("--login", metavar="FILE", help="a file only you can read, holding name:password or bearer TOKEN")
    p.add_argument("--send", action="store_true", help="let the app send files to the archive too")
    a = p.parse_args(argv)
    if not re.match(r"https?://", a.to):
        p.error("--to is an http or https address")
    Handler.token = os.environ.get("NGP_SERVICE_TOKEN") or ""
    if not Handler.token:
        print("NGP_SERVICE_TOKEN is not set (it is started by the runner's --service)", file=sys.stderr)
        return 1
    Handler.to = a.to.rstrip("/")
    Handler.may_send = a.send
    if a.login:
        Handler.authorization = login(a.login)
    server = ThreadingHTTPServer(("127.0.0.1", int(os.environ.get("NGP_SERVICE_PORT") or 0)), Handler)
    server.daemon_threads = True
    print(f"dicomweb service ready http://127.0.0.1:{server.server_port}", flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
