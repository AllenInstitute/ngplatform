"""The runner's HTTP server: the job API for the web app, and the files it serves to the viewer.

Only 127.0.0.1 is listened on.  Every API request must carry the pairing
token (``Authorization: Bearer <token>``) and, when it comes from a page,
an Origin the runner allows (ngplatform's site and localhost); the Host
header must name this computer (against DNS rebinding).  Preflights get
CORS headers and Chrome's Private Network Access header, since an https
page is calling http://127.0.0.1.

Files the viewer reads (``/stores/<id>/...``) are not behind the token,
because Neuroglancer cannot send one; each served path has a random id of
128 bits instead, given only to the app that asked for it.

Through an SSH tunnel (``ssh -L 7000:127.0.0.1:8765 host``) the browser
addresses the runner as ``localhost:7000``: ``--public-url
http://localhost:7000`` lets the Host check take that too, and the
addresses the runner hands back (served stores) are made from the address
each request reached, so they work through the tunnel.

Services (``--service NAME=COMMAND``, services.py) are programs of their
own beside the runner; ``/svc/<name>/<rest>`` passes requests to them
(behind the token like the rest of the API), streaming their answers back.
A service whose data layers read can ask to be reached at
``/links/<key>/<name>/<rest>`` too, as stores are: the key, made from the
token, stands in for it.  The service is told that address
(``X-Forwarded-Host``, ``-Proto`` and ``-Prefix``) and hands it to the app.

``/proof?nonce=...`` needs no token: it answers with a digest only this
runner can make, so whoever holds the token can tell, before sending it,
that the program on this port is the runner and not somebody else's.
"""

from __future__ import annotations

import contextlib
import hashlib
import hmac
import html
import http.client
import json
import mimetypes
import os
import re
import secrets
import select
import socket
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from . import RUNNER_API, __version__, atlases, hostinfo
from .idle import Idle, automatic, service_busy
from .jobs import JobManager
from .kinds import BadRequest, check_servable, plan_serve
from .own_account import can_tell, is_ours
from .paths import PathRefused, Roots, find, listing, store_source
from .private_socket import listen_at
from .services import Services, gone
from .toolbox import Toolbox

DEFAULT_ORIGINS = ("https://alleninstitute.github.io",)
LOCAL_ORIGIN = re.compile(r"^https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$")
MAX_BODY = 64 << 20
LOOPBACK_NAMES = ("127.0.0.1", "localhost", "[::1]")
STORE_URL = re.compile(r"^(?:[a-z0-9+]+://)?https?://([^/]+)/stores/([0-9a-f]{32})(/.*)?$")
#: Seconds a service may take to answer (or between parts of a streamed answer): long polls wait a while.
SERVICE_TIMEOUT = 300.0
#: Request headers passed on to a service, besides X-* (the runner's own token is not).
SERVICE_REQUEST_HEADERS = {"accept", "accept-encoding", "accept-language", "cache-control", "content-type", "if-match", "if-modified-since", "if-none-match", "last-event-id", "range"}
#: Answer headers passed back from a service, besides X-*.
SERVICE_ANSWER_HEADERS = ("Content-Type", "Content-Length", "Content-Range", "Content-Encoding", "Content-Disposition", "Accept-Ranges", "Cache-Control", "ETag", "Last-Modified", "Retry-After", "Location")
NO_BODY = {204, 304}


class TooLarge(Exception):
    pass


def serve_prefix(serve: dict[str, Any]) -> str:
    """What the addresses of the process that serves a file start with (tasks/serve_file.py): its key.  One started
    by a runner older than that has none."""
    return f"{serve['key']}/" if serve.get("key") else ""


def proof_of(token: str, port: int | str, nonce: str) -> str:
    """What the runner holding ``token`` and listening on ``port`` (or on a socket, its path) answers to ``nonce``.

    The port is in it, so a program on another port cannot pass the question
    on to the real runner and its answer back.
    """
    return hmac.new(token.encode(), f"ngplatform-runner\n{port}\n{nonce}".encode(), hashlib.sha256).hexdigest()


def link_key(token: str, name: str) -> str:
    """What stands in for the token in the address of a service's data; the same for as long as the token is."""
    return hmac.new(token.encode(), f"ngplatform-service-link\n{name}".encode(), hashlib.sha256).hexdigest()[:32]


def public_netlocs(public_url: str | None) -> set[str]:
    """The Host headers a public address (``http://localhost:7000``) is reached by."""
    if not public_url:
        return set()
    split = urllib.parse.urlsplit(public_url if "://" in public_url else f"http://{public_url}")
    if split.scheme not in ("http", "https") or not split.hostname:
        raise ValueError(f"--public-url takes an address such as http://localhost:7000 (not {public_url!r})")
    host = split.hostname.lower()
    host = f"[{host}]" if ":" in host else host
    port = split.port or (443 if split.scheme == "https" else 80)
    names = [host]
    if host in LOOPBACK_NAMES:
        names = list(LOOPBACK_NAMES)
    found = {f"{n}:{port}" for n in names}
    if split.port is None:
        found |= set(names)
    return found


def normalise_public_url(public_url: str | None) -> str | None:
    if not public_url:
        return None
    text = public_url if "://" in public_url else f"http://{public_url}"
    split = urllib.parse.urlsplit(text)
    return f"{split.scheme}://{split.netloc}"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_key(token: str, run: str) -> str:
    """What the page sends in place of ``token`` while the runner's run named ``run`` lasts.

    A program that takes the port when the runner ends is sent this at most, and no later run accepts it."""
    return hmac.new(token.encode(), f"ngplatform-run\n{run}".encode(), hashlib.sha256).hexdigest()


class RunnerServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        port: int,
        token: str,
        roots: Roots,
        manager: JobManager,
        *,
        origins: list[str] | None = None,
        python: str = "",
        tools: str | None = None,
        public_url: str | None = None,
        services: Services | None = None,
        app_dir: Path | None = None,
        idle_stop: float | None = None,
        socket_path: str | None = None,
        stop_at: float | None = None,
    ):
        public_hosts = public_netlocs(public_url)
        #: The socket file it listens on in place of a port (private_socket.py), if any.
        self.socket_path = socket_path
        self.socket_is_ours = False
        super().__init__(("127.0.0.1", port), Handler)
        self.public_url = normalise_public_url(public_url)
        self.hosts = public_hosts | {"localhost"} if socket_path else {f"{n}:{self.server_port}" for n in LOOPBACK_NAMES} | public_hosts
        #: When it is to stop, in seconds since 1970 (--stop-at), if it has to.
        self.stop_at = stop_at
        self.services = services
        self.token = token
        #: This run of the runner, and the key its page sends in place of the token (run_key).
        self.run = secrets.token_hex(16)
        self.run_key = run_key(token, self.run)
        self.roots = roots
        self.manager = manager
        manager.roots = roots
        self.origins = set(DEFAULT_ORIGINS) | set(o.rstrip("/") for o in (origins or []))
        self.python = python
        self.toolbox = Toolbox(python)
        self.tools = tools
        self.started = time.time()
        # The app's built files (a local app's: ngplatform_local), served at /app/ to anyone who may reach the
        # runner, without the token: they are the same files as the public site's.
        self.app_dir = app_dir.resolve() if app_dir is not None else None
        #: Whether the system says which account a connection comes from; if so only this one's are answered.
        self.own_account_only = socket_path is None and can_tell()
        #: Addresses that open the app once, paired: their code -> (where to go, when they end).  See opens_once.
        self.once: dict[str, tuple[str, float]] = {}
        self.serves_lock = threading.RLock()
        self.serves: dict[str, dict[str, Any]] = {s["id"]: s for s in manager.extra.get("serves", [])}
        self._restore_serves()
        self.idle = Idle(idle_stop, manager.working, self._services_busy, self.shutdown) if idle_stop else None

    def server_bind(self) -> None:
        if self.socket_path is None:
            super().server_bind()
            return
        self.socket.close()  # the one made for a port
        self.socket = listen_at(self.socket_path)
        self.socket_is_ours = True
        self.server_address = self.socket_path
        self.server_name, self.server_port = "localhost", 0

    def server_close(self) -> None:
        super().server_close()
        if self.socket_is_ours:  # not one another runner listens on
            self.socket_is_ours = False
            with contextlib.suppress(OSError):
                os.unlink(self.socket_path)

    @property
    def listens_on(self) -> int | str:
        """Its port, or its socket's path."""
        return self.socket_path or self.server_port

    @property
    def for_services(self) -> str:
        """Where its services ask it questions (NGP_RUNNER_URL)."""
        return f"unix:{self.socket_path}" if self.socket_path else self.local_base

    def _services_busy(self) -> bool:
        targets = [s.target() for s in self.services.services.values()] if self.services is not None else []
        return any(service_busy(*t) for t in targets if t is not None)

    @property
    def local_base(self) -> str:
        return f"http://127.0.0.1:{self.server_port}"

    @property
    def base(self) -> str:
        """The address to print and pair with: the public one (through a tunnel), else 127.0.0.1's."""
        return self.public_url or self.local_base

    def opens_once(self, target: str, seconds: float = 300.0) -> str:
        """An address that goes to ``target`` (the app, paired) the first time it is asked for, and never again.

        A browser is started with its address on its command line, which other accounts on the computer can list:
        so it gets this one, not the token."""
        code = secrets.token_urlsafe(24)
        self.once[code] = (target, time.monotonic() + seconds)
        return f"{self.local_base}/open/{code}"

    # ---------------------------------------------------------------- serving

    def _save_serves(self) -> None:
        self.manager.save_extra("serves", list(self.serves.values()))

    def _restore_serves(self) -> None:
        """Serves from before a restart: files served by a process are started again if it ended."""
        with self.serves_lock:
            for serve in list(self.serves.values()):
                if serve["mode"] != "virtual":
                    if serve["mode"] == "store":  # what it holds may have changed, or been labelled by an older runner
                        serve["source"] = store_source(Path(serve["path"]), serve["url"])
                    continue
                job = self.manager.jobs.get(serve.get("job") or "")
                if job is not None and job["state"] in ("queued", "running"):
                    self._watch_ready(serve, job["id"], already=True)
                    continue
                path = Path(serve["path"])
                if not path.exists():
                    del self.serves[serve["id"]]
                    continue
                self._start_virtual(serve)
            self._save_serves()

    def _start_virtual(self, serve: dict[str, Any]) -> None:
        port, key = free_port(), secrets.token_hex(16)
        job = self.manager.submit("serve", plan_serve(Path(serve["path"]), port, key), serve={"id": serve["id"], "url": serve["url"]})
        serve.update(job=job["id"], port=port, key=key, ready=False, error=None)
        self._watch_ready(serve, job["id"])

    def _watch_ready(self, serve: dict[str, Any], job_id: str, already: bool = False) -> None:
        def hook(line: str) -> None:
            if "http://127.0.0.1:" in line and not serve.get("ready"):
                serve["ready"] = True
                job = self.manager.jobs.get(job_id)
                if job is not None:
                    job["message"] = f"Serving {serve['name']}"
                self._save_serves()

        if already and serve.get("ready"):
            return
        self.manager.watch_lines(job_id, hook)

    def serve(self, path_text: str, base: str | None = None) -> dict[str, Any]:
        path = self.roots.existing(path_text)
        mode = check_servable(path)
        with self.serves_lock:
            for serve in self.serves.values():
                if serve["path"] == str(path):
                    if serve["mode"] == "virtual":
                        job = self.manager.jobs.get(serve.get("job") or "")
                        if job is None or job["state"] not in ("queued", "running"):
                            self._start_virtual(serve)
                            self._save_serves()
                    elif mode == "store":
                        serve["source"] = store_source(path, serve["url"])
                    return self.serve_info(serve, base)
            sid = secrets.token_hex(16)
            name = path.name
            quoted = urllib.parse.quote(name)
            if mode == "file":
                url = f"{self.base}/stores/{sid}/{quoted}"
                source = f"nifti://{url}"
            else:
                url = f"{self.base}/stores/{sid}/{quoted}/"
                source = store_source(path, url) if mode == "store" else f"{url}|zarr-vectors:"
            serve = {"id": sid, "path": str(path), "name": name, "mode": mode, "url": url, "source": source, "created": time.time(), "ready": mode != "virtual"}
            self.serves[sid] = serve
            if mode == "virtual":
                self._start_virtual(serve)
            self._save_serves()
            return self.serve_info(serve, base)

    def serve_info(self, serve: dict[str, Any], base: str | None = None) -> dict[str, Any]:
        """A serve as the app sees it; its url and source made from ``base``, the address the request reached."""
        info = {k: serve.get(k) for k in ("id", "path", "name", "mode", "url", "source", "ready", "job", "created")}
        if base is not None:
            m = STORE_URL.match(serve["url"])
            if m is not None:
                old = serve["url"][: m.start(2) - len("/stores/")]
                info["url"] = base + serve["url"][len(old):]
                info["source"] = serve["source"].replace(old + "/stores/", base + "/stores/", 1)
        if serve["mode"] == "virtual":
            job = self.manager.jobs.get(serve.get("job") or "")
            if job is not None and job["state"] in ("failed", "cancelled", "done"):
                info["ready"] = False
                info["error"] = job.get("message") or f"The serving process {job['state']}"
        return info

    def stop_serving(self, sid: str) -> bool:
        with self.serves_lock:
            serve = self.serves.pop(sid, None)
            if serve is None:
                return False
            if serve.get("job"):
                self.manager.cancel(serve["job"])
            self._save_serves()
            return True

    def resolve_url(self, url: str) -> str | None:
        """The path a URL this runner serves reads (a layer's source), if it is one."""
        m = STORE_URL.match(url.split("|")[0])
        if m is None or m.group(1).lower() not in self.hosts:
            return None
        serve = self.serves.get(m.group(2))
        return None if serve is None else serve["path"]

    def source_here(self, url: str) -> str | None:
        """What a service on this computer reads for a store served here: its folder, or for a file read through a
        process of its own the address it is served at on this side of any tunnel."""
        m = STORE_URL.match(url.split("|")[0])
        # Any localhost port: the one a tunnel has on the browser's computer says nothing here, the store's id does.
        if m is None or not (m.group(1).lower() in self.hosts or LOCAL_ORIGIN.match(f"http://{m.group(1).lower()}")):
            return None
        serve = self.serves.get(m.group(2))
        if serve is None:
            return None
        if serve["mode"] != "virtual":
            return serve["path"]
        if self.socket_path:  # no address of its own here: that of the process serving the file
            return f"http://127.0.0.1:{serve['port']}/{serve_prefix(serve)}{urllib.parse.quote(serve['name'])}"
        return f"{self.local_base}/stores/{serve['id']}/{urllib.parse.quote(serve['name'])}"

    def status(self, base: str | None = None) -> dict[str, Any]:
        return {
            "name": "ngplatform-runner",
            "version": __version__,
            "runnerApi": RUNNER_API,
            "pid": os.getpid(),
            "started": self.started,
            "address": base or self.base,
            "publicUrl": self.public_url,
            **hostinfo.host(),
            "gpus": hostinfo.gpus(),
            "services": self.services.info() if self.services is not None else {},
            "roots": [str(r) for r in self.roots],
            "python": self.python,
            "tools": self.tools,
            "maxRunning": self.manager.max_running,
            "idleStop": {"after": round(self.idle.after), "left": self.idle.left()} if self.idle is not None else None,
            "stopAt": self.stop_at,
            "kinds": [{"kind": k.name, "title": k.title, "description": k.description} for k in self.manager.kinds.values()],
        }


class Handler(BaseHTTPRequestHandler):
    server: RunnerServer
    protocol_version = "HTTP/1.1"
    server_version = f"ngplatform-runner/{__version__}"
    own: bool | None = None

    def log_message(self, format, *args):  # noqa: A002 - BaseHTTPRequestHandler's name
        pass

    # ---------------------------------------------------------------- checks

    def _origin(self) -> str | None:
        return self.headers.get("Origin")

    def _origin_allowed(self, origin: str | None) -> bool:
        if origin is None:
            return True
        origin = origin.rstrip("/")
        return origin in self.server.origins or LOCAL_ORIGIN.match(origin) is not None

    def _host_allowed(self) -> bool:
        return (self.headers.get("Host") or "").lower() in self.server.hosts

    def _own_account(self) -> bool:
        """Whether this connection is from a program of the runner's own account (asked once for each connection)."""
        if self.own is None:
            self.own = not self.server.own_account_only or is_ours(self.client_address[1], self.server.server_port)
        return self.own

    def _reached(self) -> str:
        """The address this request was sent to (``http://localhost:7000`` through a tunnel), for URLs handed back."""
        return f"http://{(self.headers.get('Host') or '').lower()}"

    def _cors(self, public: bool = False, expose: list[str] | None = None) -> None:
        # Served stores too answer only the allowed origins (the app's): their addresses travel in shared
        # links, and another site that learned one must not read the files while the runner runs.
        origin = self._origin()
        if public or expose:
            self.send_header("Access-Control-Expose-Headers", ", ".join(["Content-Range", "Content-Length", *(expose or [])]))
        if origin is not None and self._origin_allowed(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")

    def _send(self, status: int, body: bytes, content_type: str, public: bool = False, extra: dict | None = None) -> None:
        self.send_response(status)
        self._cors(public)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status: int, value: Any, extra: dict | None = None) -> None:
        self._send(status, json.dumps(value).encode(), "application/json", extra=extra)

    def _error(self, status: int, message: str) -> None:
        self._json(status, {"error": message})

    def _authorised(self) -> bool:
        header = self.headers.get("Authorization") or ""
        given = header[7:].strip() if header.lower().startswith("bearer ") else ""
        return any(hmac.compare_digest(given.encode(), known.encode()) for known in (self.server.run_key, self.server.token))

    def _raw_body(self) -> bytes | None:
        """The request's body (None when it has none), at most MAX_BODY bytes."""
        if "chunked" in (self.headers.get("Transfer-Encoding") or "").lower():
            out = bytearray()
            while True:
                line = self.rfile.readline(1024)
                try:
                    size = int(line.split(b";")[0].strip() or b"0", 16)
                except ValueError as e:
                    raise BadRequest("the request's chunked body cannot be read") from e
                if size == 0:
                    while self.rfile.readline(1024) not in (b"\r\n", b"\n", b""):
                        pass
                    return bytes(out)
                if len(out) + size > MAX_BODY:
                    raise TooLarge()
                out += self.rfile.read(size)
                self.rfile.readline(4)
        if self.headers.get("Content-Length") is None:
            return None
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError as e:
            raise BadRequest("Content-Length is not a number") from e
        if length > MAX_BODY:
            raise TooLarge()
        return self.rfile.read(length) if length > 0 else b""

    def _body(self) -> Any:
        raw = self._raw_body()
        if not raw:
            return {}
        try:
            return json.loads(raw)
        except ValueError as e:
            raise BadRequest(f"the body is not JSON: {e}") from e

    # ---------------------------------------------------------------- methods

    def do_OPTIONS(self) -> None:
        if not self._own_account() or not self._host_allowed():
            self._send(403, b"", "text/plain")
            return
        path = urllib.parse.urlsplit(self.path).path
        public = path.startswith("/stores/")
        origin = self._origin()
        if not self._origin_allowed(origin):
            self._send(403, b"", "text/plain")
            return
        self.send_response(204)
        self._cors(public)
        allowed = ["Authorization", "Content-Type", "Range"]
        # A service's requests may carry headers of their own (X-*) and the usual request headers.
        for name in (self.headers.get("Access-Control-Request-Headers") or "").split(","):
            name = name.strip()
            lower = name.lower()
            if name and lower not in (a.lower() for a in allowed) and (lower.startswith("x-") or lower in SERVICE_REQUEST_HEADERS) and re.match(r"^[A-Za-z0-9-]+$", name):
                allowed.append(name)
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", ", ".join(allowed))
        self.send_header("Access-Control-Max-Age", "600")
        if self.headers.get("Access-Control-Request-Private-Network", "").lower() == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self) -> None:
        self._route("HEAD")

    def do_GET(self) -> None:
        self._route("GET")

    def do_POST(self) -> None:
        self._route("POST")

    def do_PUT(self) -> None:
        self._route("PUT")

    def do_DELETE(self) -> None:
        self._route("DELETE")

    def _in_use(self, use: bool):
        """Around what is done for a request, for --idle-stop (idle.py): whether it is somebody's use of the runner."""
        return self.server.idle.request(use) if self.server.idle is not None else contextlib.nullcontext()

    def _route(self, method: str) -> None:
        try:
            if not self._own_account():
                self.close_connection = True
                self._error(403, "this runner answers only programs of the account it runs under")
                return
            if not self._host_allowed():
                self._error(403, "this runner answers only requests addressed to 127.0.0.1 or localhost at its port (or its --public-url)")
                return
            split = urllib.parse.urlsplit(self.path)
            path = split.path
            query = urllib.parse.parse_qs(split.query)
            if path.startswith("/stores/") and method in ("GET", "HEAD"):
                with self._in_use(True):
                    self._stores(path)
                return
            if path == "/service/source" and method == "GET":
                self._source_for_service((query.get("url") or [""])[0])
                return
            if path.startswith("/open/") and method == "GET":
                self._open_once(path[len("/open/"):])
                return
            if self.server.app_dir is not None and method in ("GET", "HEAD") and (path == "/" or path == "/app" or path.startswith("/app/")):
                self._app(path)
                return
            if not self._origin_allowed(self._origin()):
                self._error(403, f"the origin {self._origin()} is not allowed (start the runner with --allow-origin {self._origin()})")
                return
            if path == "/proof" and method == "GET":
                nonce = (query.get("nonce") or [""])[0]
                if not re.match(r"^[A-Za-z0-9_-]{16,128}$", nonce):
                    raise BadRequest("nonce must be 16 to 128 letters, digits, - or _")
                self._json(200, {"name": "ngplatform-runner", "at": str(self.server.listens_on), "run": self.server.run, "proof": proof_of(self.server.token, self.server.listens_on, nonce)})
                return
            if path.startswith("/links/"):
                key, _, rest = path[len("/links/"):].partition("/")
                name = urllib.parse.unquote(rest.partition("/")[0])
                service = self.server.services.get(name) if self.server.services is not None else None
                if service is None or not service.links or not hmac.compare_digest(key.encode(), link_key(self.server.token, name).encode()):
                    self._error(404, "nothing is at this address")
                    return
                with self._in_use(True) if method not in ("GET", "HEAD") else contextlib.nullcontext():
                    self._service(method, rest, split.query)
                return
            if not self._authorised():
                self._error(401, "the pairing token is missing or wrong")
                return
            if path.startswith("/svc/"):
                # A page asks a service for news by itself (GET); what it sends one is somebody's doing.
                with self._in_use(True) if method not in ("GET", "HEAD") else contextlib.nullcontext():
                    self._service(method, path[len("/svc/"):], split.query)
                return
            if automatic(method, [p for p in path.split("/") if p]):
                self._api(method, path, query)
            else:
                with self._in_use(True):
                    self._api(method, path, query)
        except TooLarge:
            self.close_connection = True
            self._error(413, f"the request is larger than {MAX_BODY >> 20} MB")
        except PathRefused as e:
            self._error(403, str(e))
        except BadRequest as e:
            self._error(400, str(e))
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # noqa: BLE001 - reported to the app, not a crash
            self._error(500, f"{type(e).__name__}: {e}")

    def _source_for_service(self, url: str) -> None:
        """A service asks what a store served here is on this computer (sources.py), with the token it was started with."""
        services = self.server.services
        if services is None or not services.knows(self.headers.get("X-NGP-Service-Token") or ""):
            self._error(401, "only the runner's own services may ask")
            return
        self._json(200, {"source": self.server.source_here(url)})

    def _open_once(self, code: str) -> None:
        """Goes to the app, paired (RunnerServer.opens_once)."""
        target, ends = self.server.once.pop(code, ("", 0.0))
        if time.monotonic() >= ends:
            self._send(410, b"This address opens the app once, and has been used or is too old. Start ngplatform again.", "text/plain; charset=utf-8")
            return
        self.send_response(302)
        self.send_header("Location", target)
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def _app(self, path: str) -> None:
        """The app's files (RunnerServer.app_dir) at /app/; / and /app go to /app/."""
        if path in ("/", "/app"):
            self.send_response(302)
            self.send_header("Location", "/app/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        root = self.server.app_dir
        rel = urllib.parse.unquote(path[len("/app/"):]) or "index.html"
        target = (root / rel).resolve()
        # Nothing outside the app's folder, and no hidden files.
        if root not in target.parents or any(part.startswith(".") for part in Path(rel).parts) or not target.is_file():
            self._error(404, f"no such file in the app: {rel}")
            return
        kind = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        if target.suffix in (".js", ".mjs"):
            kind = "text/javascript"
        elif target.suffix == ".wasm":
            kind = "application/wasm"
        if kind.startswith("text/") or kind in ("application/json", "image/svg+xml"):
            kind += "; charset=utf-8"
        body = target.read_bytes()
        # Built assets are named by their contents: kept. The page, the service worker and the build's
        # description change from build to build: asked for again each time.
        hashed = rel.startswith("assets/")
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "public, max-age=31536000, immutable" if hashed else "no-cache")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _api(self, method: str, path: str, query: dict) -> None:
        s = self.server
        m = s.manager
        parts = [p for p in path.split("/") if p]
        if parts in (["status"], ["info"]) and method == "GET":
            self._json(200, s.status(self._reached()))
        elif parts == ["tools"] and method == "GET":
            self._json(200, s.toolbox.list(fresh=(query.get("fresh") or ["0"])[0] == "1"))
        elif parts == ["atlases"] and method == "GET":
            self._json(200, atlases.atlases(self.server.manager.state_dir / atlases.VIEWS))
        elif len(parts) == 3 and parts[0] == "atlases" and parts[2] == "names" and method == "GET":
            table = atlases.names(parts[1])
            self._json(200, {"names": table}) if table is not None else self._error(404, "no such atlas, or it has no table of names")
        elif parts == ["jobs"] and method == "GET":
            self._json(200, {"jobs": m.list()})
        elif parts == ["jobs"] and method == "POST":
            body = self._body()
            kind = body.get("kind")
            if not isinstance(kind, str):
                raise BadRequest("kind is missing")
            args = body.get("args") or {}
            if not isinstance(args, dict):
                raise BadRequest("args must be an object")
            for key in ("input", "moving", "fixed", "image", "like"):
                if isinstance(args.get(key), str):
                    args[key] = s.resolve_url(args[key]) or args[key]
            if kind in ("tool", "fit", "template"):
                # Known by name only: what it runs is in the card installed at a terminal.
                tool = s.toolbox.get(args.get("tool"))
                if tool is None:
                    raise BadRequest(f"{str(args.get('tool'))[:60]!r} is not installed on this computer. At a terminal: python -m ngplatform_runner tools add NAME")
                if tool.get("problem"):
                    raise BadRequest(str(tool["problem"]))
                how = tool.get("how") if tool.get("how") in ("fit", "template") else "tool"
                if how != kind:
                    raise BadRequest(f"{tool.get('title')} does not do that: it is started as a job of the kind {how!r}")
                args = {**args, "_title": tool.get("title"), "_result": (tool.get("results") or {}).get("result"), "_takes": tool.get("takes")}
            self._json(201, m.start(kind, args))
        elif len(parts) == 2 and parts[0] == "jobs" and method == "GET":
            job = m.get(parts[1])
            self._json(200, job) if job else self._error(404, "no such job")
        elif len(parts) == 2 and parts[0] == "jobs" and method == "DELETE":
            if m.forget(parts[1]):
                self._json(200, {"forgotten": parts[1]})
            else:
                self._error(409 if m.get(parts[1]) else 404, "only a finished job can be taken off the list")
        elif len(parts) == 3 and parts[0] == "jobs" and parts[2] == "log" and method == "GET":
            try:
                tail = int((query.get("tail") or ["65536"])[0])
            except ValueError as e:
                raise BadRequest("tail must be a whole number of bytes") from e
            log = m.log(parts[1], tail=max(1, min(tail, 4 << 20)))
            self._json(200, log) if log else self._error(404, "no such job")
        elif len(parts) == 3 and parts[0] == "jobs" and parts[2] == "cancel" and method == "POST":
            job = m.cancel(parts[1])
            self._json(200, job) if job else self._error(404, "no such job")
        elif parts == ["files"] and method == "GET":
            self._json(200, listing(s.roots, (query.get("path") or [""])[0]))
        elif parts == ["find"] and method == "GET":
            self._json(200, find(s.roots, (query.get("name") or [""])[0]))
        elif parts == ["resolve"] and method == "GET":
            url = (query.get("url") or [""])[0]
            self._json(200, {"url": url, "path": s.resolve_url(url)})
        elif parts == ["serve"] and method == "GET":
            with s.serves_lock:
                self._json(200, {"serves": [s.serve_info(v, self._reached()) for v in s.serves.values()]})
        elif parts == ["serve"] and method == "POST":
            body = self._body()
            self._json(200, s.serve(body.get("path") or "", self._reached()))
        elif len(parts) == 2 and parts[0] == "serve" and method == "DELETE":
            self._json(200, {"stopped": parts[1]}) if s.stop_serving(parts[1]) else self._error(404, "nothing served with that id")
        else:
            self._error(404, f"no {method} {path}")

    # ---------------------------------------------------------------- services

    def _service(self, method: str, rest: str, query: str) -> None:
        """Passes ``/svc/<name>/<rest>?<query>`` to the service, and streams its answer back."""
        name, _, rest = rest.partition("/")
        services = self.server.services
        service = services.get(urllib.parse.unquote(name)) if services is not None else None
        body = self._raw_body()
        if service is None:
            self._error(404, f"this runner has no service {urllib.parse.unquote(name)!r} (start it with --service {urllib.parse.unquote(name)}=COMMAND)")
            return
        target = service.target()
        if target is None:
            info = service.info()
            self._json(503, {"error": info["error"] or f"the service {service.name} is starting", "service": info}, extra={"Retry-After": "2"})
            return
        port, token = target
        headers = {"X-NGP-Service-Token": token}
        for key, value in self.headers.items():
            lower = key.lower()
            if lower == "x-ngp-service-token" or lower.startswith("x-forwarded-"):
                continue
            if lower in SERVICE_REQUEST_HEADERS or lower.startswith("x-"):
                headers[key] = value
        if service.links:
            reached = urllib.parse.urlsplit(self._reached())
            headers.update({"X-Forwarded-Proto": reached.scheme, "X-Forwarded-Host": reached.netloc,
                            "X-Forwarded-Prefix": f"/links/{link_key(self.server.token, service.name)}/{urllib.parse.quote(service.name)}"})
        if body is not None:
            headers["Content-Length"] = str(len(body))
        target_path = "/" + rest + (f"?{query}" if query else "")
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=SERVICE_TIMEOUT)
        done = threading.Event()
        try:
            try:
                connection.request(method, target_path, body=body, headers=headers)
                upstream = connection.sock
                # Most answers come at once; while one is waited for, or streams, the browser may stop wanting it.
                slow = not select.select([upstream], [], [], 0.2)[0]
                if slow:
                    self._watch(upstream, done)
                response = connection.getresponse()
            except (OSError, http.client.HTTPException) as e:
                self._error(502, f"the service {service.name} did not answer: {e}")
                return
            if not slow and response.getheader("Content-Length") is None:
                self._watch(upstream, done)
            with self._in_use(False):
                self._stream_back(response, method)
        finally:
            done.set()
            connection.close()

    def _watch(self, upstream: socket.socket, done: threading.Event) -> None:
        """Hangs up on the service once the browser has hung up here, so that it stops working for nobody."""
        client = self.connection

        def watch() -> None:
            while not done.wait(0.5):
                if gone(client):
                    try:
                        upstream.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    return

        threading.Thread(target=watch, daemon=True).start()

    def _stream_back(self, response: http.client.HTTPResponse, method: str) -> None:
        passed = [(k, v) for k, v in ((h, response.getheader(h)) for h in SERVICE_ANSWER_HEADERS) if v is not None]
        own = [(k, v) for k, v in response.getheaders() if k.lower().startswith("x-")]
        self.send_response(response.status, response.reason)
        self._cors(expose=sorted({k for k, _ in own}))
        for k, v in passed + own:
            self.send_header(k, v)
        if response.getheader("Cache-Control") is None:
            self.send_header("Cache-Control", "no-store")
        length = response.getheader("Content-Length")
        empty = method == "HEAD" or response.status in NO_BODY or 100 <= response.status < 200
        chunked = not empty and length is None
        if chunked:
            self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        if empty:
            return
        try:
            sent = 0
            while True:
                data = response.read1(1 << 16)
                if not data:
                    break
                sent += len(data)
                if chunked:
                    self.wfile.write(f"{len(data):x}\r\n".encode() + data + b"\r\n")
                else:
                    self.wfile.write(data)
            if chunked:
                self.wfile.write(b"0\r\n\r\n")
            elif length is not None and sent < int(length):
                # The service ended before the length it promised: closing tells the browser the answer is cut short.
                self.close_connection = True
        except (OSError, http.client.HTTPException):
            # The service or the browser went away mid-answer: nothing more can be said on this connection.
            self.close_connection = True

    # ---------------------------------------------------------------- stores

    def _stores(self, path: str) -> None:
        parts = path.split("/", 3)  # "", "stores", id, rest
        sid = parts[2] if len(parts) > 2 else ""
        rest = urllib.parse.unquote(parts[3]) if len(parts) > 3 else ""
        serve = self.server.serves.get(sid)
        if serve is None:
            self._send(404, b"not served", "text/plain", public=True)
            return
        if serve["mode"] == "virtual":
            self._proxy(serve, parts[3] if len(parts) > 3 else "")
            return
        base = Path(serve["path"])
        if serve["mode"] == "file":
            if rest != serve["name"]:
                self._send(404, b"", "text/plain", public=True)
                return
            self._file(base)
            return
        name, _, key = rest.partition("/")
        if name != serve["name"]:
            self._send(404, b"", "text/plain", public=True)
            return
        target = (base / key).resolve() if key else base
        if target != base and base not in target.parents and not self._atlas_level(base, target):
            self._send(404, b"", "text/plain", public=True)
            return
        if target.is_dir():
            if key and not key.endswith("/"):
                self._send(404, b"", "text/plain", public=True)
                return
            names = sorted(n + ("/" if (target / n).is_dir() else "") for n in os.listdir(target) if not n.startswith("."))
            body = ("<!DOCTYPE html><html><body><ul>" + "".join(f'<li><a href="{html.escape(urllib.parse.quote(n))}">{html.escape(n)}</a></li>' for n in names) + "</ul></body></html>").encode()
            self._send(200, body, "text/html", public=True)
        elif target.is_file():
            self._file(target)
        else:
            self._send(404, b"", "text/plain", public=True)

    def _atlas_level(self, base: Path, target: Path) -> bool:
        """Whether ``target`` lies in BrainGlobe's folder, where the runner's own description of an atlas (``base``) links to."""
        views = (self.server.manager.state_dir / atlases.VIEWS).resolve()
        return views in base.parents and (kept := atlases.folder()) is not None and kept in target.parents

    def _file(self, target: Path) -> None:
        size = target.stat().st_size
        start, end = 0, size
        status = 200
        extra = {"Accept-Ranges": "bytes"}
        m = re.match(r"bytes=(\d*)-(\d*)$", self.headers.get("Range", "") or "")
        if m:
            if m.group(1) == "":
                start = max(0, size - int(m.group(2) or 0))
            else:
                start = int(m.group(1))
                end = min(size, int(m.group(2)) + 1) if m.group(2) else size
            if start >= size and size > 0:
                self._send(416, b"", "text/plain", public=True, extra={"Content-Range": f"bytes */{size}"})
                return
            status = 206
            extra["Content-Range"] = f"bytes {start}-{max(start, end - 1)}/{size}"
        length = max(0, end - start)
        self.send_response(status)
        self._cors(public=True)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(length))
        for k, v in extra.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command == "HEAD":
            return
        with open(target, "rb") as f:
            f.seek(start)
            left = length
            while left > 0:
                chunk = f.read(min(left, 1 << 20))
                if not chunk:
                    break
                self.wfile.write(chunk)
                left -= len(chunk)

    def _proxy(self, serve: dict[str, Any], rest: str) -> None:
        if not serve.get("ready") or not serve.get("port"):
            self._send(503, b"still reading the file", "text/plain", public=True, extra={"Retry-After": "2"})
            return
        connection = http.client.HTTPConnection("127.0.0.1", serve["port"], timeout=60)
        headers = {}
        if self.headers.get("Range"):
            headers["Range"] = self.headers["Range"]
        try:
            connection.request(self.command, "/" + serve_prefix(serve) + rest, headers=headers)
            response = connection.getresponse()
            body = response.read()
        except OSError as e:
            self._send(502, f"the serving process did not answer: {e}".encode(), "text/plain", public=True)
            return
        finally:
            connection.close()
        extra = {}
        for name in ("Content-Range", "Accept-Ranges"):
            if response.getheader(name):
                extra[name] = response.getheader(name)
        self.send_response(response.status)
        self._cors(public=True)
        self.send_header("Content-Type", response.getheader("Content-Type") or "application/octet-stream")
        self.send_header("Content-Length", response.getheader("Content-Length") or str(len(body)))
        for k, v in extra.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)
