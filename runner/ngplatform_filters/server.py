"""The filter service: image filters computed as they are viewed, on the runner's computer.

    python -m ngplatform_runner --root ~/data --service filters="python -m ngplatform_filters.server"

A filtered layer's address in the app carries the whole recipe: the image and the steps.  With this service the page
asks for the pieces it shows here instead of computing them in the browser; the address does not change.

    GET  /info      what it can do
    POST /chunks    {"pipeline": {"source", "ops", "chunk", "select"}, "keys": ["zarr.json", "0/c/0/1/2"], "batch": id}
                    -> the pieces, each as soon as it is computed: four bytes (the header's length, little-endian), the
                    header as JSON ({"key", "status", "type", "length", "error", "packed"}), then the piece
                    ("packed": n: its bytes grouped by their place in each n-byte value, then deflated)
    POST /cancel    {"batch": id, "keys": [...]}: these are no longer waited for (without keys: none of the batch)

The pieces are those of an OME-Zarr image, described and named exactly as the browser's engine does it (as_the_browser),
so a layer may take some from one and some from the other: runner/tests/filter_layout.json holds both to it.  Work
nobody waits for is dropped: asked to cancel, or the connection gone.

What it will do is kept narrow, since a recipe may come from a link somebody sent.  It listens on 127.0.0.1 only and
answers only the runner that started it.  It reads what ngplatform_runner/sources.py allows: folders under the
runner's, and public addresses.  It runs the steps the Filters panel makes, and of Python only the platform's own two
filters, unless it was started with --allow-code.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import math
import os
import queue
import re
import secrets
import sys
import threading
import time
import zlib
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable

import numpy as np

from ngplatform_runner import __version__
from ngplatform_runner.services import gone
from ngplatform_runner.sources import SourceRefused, Sources

from .worker import Processes

OPS = ("gaussian", "uniform", "dog", "threshold", "morphology", "python")
FIELDS = {"source", "ops", "chunk", "select"}
MAX_BODY = 4 << 20
MAX_KEYS = 512
MAX_OPS = 32
MAX_SIDE = 256
#: Voxels read for one piece, its context included: 512 a side.
MAX_READ = 512**3
#: Seconds between looks at whether a local image's description was written again; images kept open.
LOOK_AGAIN = 2.0
MAX_OPEN = 32
GB = 1 << 30


class BadRequest(ValueError):
    pass


class NotAllowed(ValueError):
    pass


def code_digest(code: str) -> str:
    """The platform's own filters by their text, whatever their #halo (the page sets it from the filter's size)."""
    return hashlib.sha256(re.sub(r"^#halo[ \d]*$", "#halo", code, count=1, flags=re.M).encode()).hexdigest()


OWN_PYTHON = {digest for digest in json.loads((Path(__file__).parent / "own_python.json").read_text()).values()}


def checked(spec: Any, allow_code: bool) -> dict[str, Any]:
    """A pipeline as the page sends it, in chunkmirage's words; refused when it asks for more than the page's filters."""
    if not isinstance(spec, dict) or not isinstance(spec.get("source"), str):
        raise BadRequest("pipeline.source is needed")
    unknown = set(spec) - FIELDS
    if "warp" in unknown:
        raise NotAllowed("a warped image is computed in the browser")
    if unknown:
        raise BadRequest(f"a pipeline has {', '.join(sorted(FIELDS))}, not {', '.join(sorted(unknown))}")
    chunk = spec.get("chunk")
    if not (isinstance(chunk, list) and 1 <= len(chunk) <= 5 and all(type(n) is int and 1 <= n <= MAX_SIDE for n in chunk)):
        raise BadRequest(f"pipeline.chunk takes sizes from 1 to {MAX_SIDE}")
    ops = spec.get("ops") or []
    if not isinstance(ops, list) or len(ops) > MAX_OPS or not all(isinstance(o, dict) for o in ops):
        raise BadRequest(f"pipeline.ops is a list of at most {MAX_OPS} steps")
    for o in ops:
        if o.get("op") not in OPS:
            raise NotAllowed(f"this computer runs the steps {', '.join(OPS)}, not {o.get('op')!r}")
        if o["op"] == "python" and not allow_code and code_digest(str(o.get("code", ""))) not in OWN_PYTHON:
            raise NotAllowed("this computer does not run Python written in a layer: compute it in this browser, or start the filter service there with --allow-code")
    select = spec.get("select")
    if select is not None and not (isinstance(select, dict) and all(isinstance(k, str) and type(v) is int and v >= 0 for k, v in select.items())):
        raise BadRequest("pipeline.select gives an index for each axis it names")
    return {"source": spec["source"], "ops": ops, "chunk_shape": chunk, **({"select": select} if select else {})}


PIECE = "application/octet-stream"


def as_the_browser() -> Any:
    """chunkmirage's OME-Zarr 0.5 as its browser engine writes it: levels at 0, 1, ... (here they are s0, s1, ...), and
    the pieces' bytes as they are."""
    from chunkmirage.frontends.base import Metadata
    from chunkmirage.frontends.zarr3 import Zarr3Frontend

    class AsTheBrowser(Zarr3Frontend):
        def resolve(self, pipeline, path):
            level, slash, rest = path.partition("/")
            if slash:
                return super().resolve(pipeline, f"s{level}/{rest}") if level.isdecimal() else None
            if path != "zarr.json":
                return None
            group = json.loads(super().resolve(pipeline, path).body)
            image = group["attributes"]["ome"]["multiscales"][0]
            image["name"] = image["name"].rstrip("/").split("/")[-1]  # not where it is on this computer
            for i, dataset in enumerate(image["datasets"]):
                dataset["path"] = str(i)
            return Metadata.json(group)

    return AsTheBrowser(compressor="none")


def pack(body: bytes, size: int) -> tuple[bytes, int]:
    """A piece made smaller for the way to the browser, and the size of its values; as it is (0) when it hardly shrinks."""
    values = np.frombuffer(body, np.uint8).reshape(-1, size)
    small = zlib.compress(values.T.tobytes() if size > 1 else body, 1)
    return (small, size) if len(small) < 0.9 * len(body) else (body, 0)


class Encoded:
    """Computed pieces kept in memory, the least recently used let go first."""

    def __init__(self, limit: int):
        self.limit = limit
        self.bytes = 0
        self._data: OrderedDict[tuple[str, str], tuple[str, bytes, int]] = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key: tuple[str, str]) -> tuple[str, bytes, int] | None:
        with self._lock:
            found = self._data.get(key)
            if found is not None:
                self._data.move_to_end(key)
            return found

    def put(self, key: tuple[str, str], value: tuple[str, bytes, int]) -> None:
        if len(value[1]) > self.limit:
            return
        with self._lock:
            old = self._data.pop(key, None)
            self.bytes += len(value[1]) - (len(old[1]) if old else 0)
            self._data[key] = value
            while self.bytes > self.limit:
                _, (_, body, _) = self._data.popitem(last=False)
                self.bytes -= len(body)

    def drop(self, pipeline: str) -> None:
        with self._lock:
            for key in [k for k in self._data if k[0] == pipeline]:
                self.bytes -= len(self._data.pop(key)[1])


class Opened:
    def __init__(self, pipeline: Any, stamp: str):
        self.pipeline, self.stamp, self.at = pipeline, stamp, time.monotonic()


class Filters:
    """The pipelines open, and their pieces."""

    def __init__(self, sources: Sources, *, threads: int, processes: int, cache: int, source_cache: int, allow_code: bool = False):
        from chunkmirage import demand
        from chunkmirage.cache import LRUCache
        from chunkmirage.ops.code import PythonOp
        # Their steps register themselves; installed or not, no other package's are taken.
        from chunkmirage_contrib.ops import filters, pointwise, segment  # noqa: F401

        self.sources, self.allow_code = sources, allow_code
        self.threads = threads
        self.processes = pool = Processes(processes)
        self.read = LRUCache(source_cache)
        self.encoded = Encoded(cache)
        self.frontend = as_the_browser()
        self.counts = {"computed": 0, "kept": 0, "dropped": 0, "failed": 0}
        self._open: OrderedDict[str, Opened] = OrderedDict()
        self._lock = threading.Lock()
        self._opening: dict[str, threading.Lock] = {}

        class Apart(PythonOp):
            """chunkmirage's Python step, run in a process of its own."""

            def apply_at(self, block, box):
                out = pool.run(self.code, self._values(), block, box, demand.cancelled)
                return out.astype(self.output_dtype(block.dtype), copy=False)

        self._python, self._apart = PythonOp, Apart

    def open(self, spec: dict[str, Any]) -> tuple[str, Any]:
        """The pipeline for a checked spec, and its name: opened once, and again when a local image was written again."""
        # The image's address is looked up each time: a store may stop being served.
        spec = {**spec, "source": self._source(spec["source"])}
        name = hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()
        with self._lock:
            opening = self._opening.setdefault(name, threading.Lock())
        with opening:  # the pieces of one view come together: opened by the first
            with self._lock:
                found = self._open.get(name)
                if found is not None:
                    self._open.move_to_end(name)
            if found is not None and time.monotonic() - found.at < LOOK_AGAIN:
                return name, found.pipeline
            stamp = self._stamp(spec["source"])
            if found is not None and found.stamp == stamp:
                found.at = time.monotonic()
                return name, found.pipeline
            if found is not None:  # nothing read or computed from it before is right
                self.read.invalidate()
                self.encoded.drop(name)
            pipeline = self._build(spec)
            with self._lock:
                self._open[name] = Opened(pipeline, stamp)
                while len(self._open) > MAX_OPEN:
                    old, _ = self._open.popitem(last=False)
                    self._opening.pop(old, None)
            return name, pipeline

    def _source(self, source: str) -> str:
        at = self.sources.resolve(source)
        # chunkmirage tells zarr, n5 and precomputed apart by what is there; only this prefix means something to it.
        at = at.split("|")[0]
        return at if at.startswith("precomputed://") else re.sub(r"^[a-z0-9+-]+://(?=https?://|/)", "", at)

    @staticmethod
    def _stamp(source: str) -> str:
        """When a local image's description was last written; "" for one on a server."""
        folder = Path(source.removeprefix("precomputed://"))
        if not folder.is_absolute():
            return ""
        times = []
        for name in ("zarr.json", ".zattrs", ".zgroup", ".zarray", "attributes.json", "info"):
            try:
                times.append(f"{name}:{(folder / name).stat().st_mtime_ns}")
            except OSError:
                continue
        return "|".join(times)

    def _build(self, spec: dict[str, Any]) -> Any:
        from chunkmirage.pipeline import Pipeline, PipelineSpec

        try:
            # What is read is kept for the other pieces: each reads a margin of its neighbours.
            p = Pipeline.from_spec(PipelineSpec.model_validate(spec), cache=self.read)
        except Exception as e:
            raise BadRequest(f"could not open the image, or a step's settings are wrong: {str(e).splitlines()[0] if str(e) else type(e).__name__}") from e
        if any(isinstance(o, self._python) for o in p.ops):
            p.ops = [self._apart.model_validate(o.model_dump()) if type(o) is self._python else o for o in p.ops]
            p = p.rebuilt()
        ndim = p.info(0).ndim
        margins = [sum(m) for m in zip(*(o.halo_for(min(3, ndim)) for o in p.ops))] or [0]
        read = math.prod(c + 2 * m for c, m in zip(p.info(0).chunk_shape[-len(margins):], margins))
        if read > MAX_READ:
            raise BadRequest(f"these steps read {read / 1e6:.0f} million voxels for each piece shown: use smaller sizes")
        return p

    def answer(self, spec: dict[str, Any], key: str, claim: Any) -> tuple[int, str, bytes, int]:
        """A piece: its status, type, bytes, and the size of its values when they are packed (else 0)."""
        from chunkmirage import demand
        from chunkmirage.frontends.base import Metadata

        if claim.cancelled:
            raise demand.Cancelled
        name, pipeline = self.open(spec)
        kept = self.encoded.get((name, key))
        if kept is not None:
            self.counts["kept"] += 1
            return 200, *kept
        asked = self.frontend.resolve(pipeline, key)
        if asked is None:
            return 404, "text/plain", b"not in this image", 0
        if isinstance(asked, Metadata):
            body = asked.body if isinstance(asked.body, bytes) else str(asked.body).encode()
            return 200, asked.content_type, body, 0
        body, size = pack(bytes(demand.claimed(claim, self.frontend.compute, pipeline, asked)), pipeline.info(asked.level).dtype.itemsize)
        self.counts["computed"] += 1
        self.encoded.put((name, key), (PIECE, body, size))
        return 200, PIECE, body, size


class FilterServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, port: int, token: str, filters: Filters):
        super().__init__(("127.0.0.1", port), Handler)
        self.token = token
        self.filters = filters
        self.pool = ThreadPoolExecutor(filters.threads, thread_name_prefix="filter")
        self.batches: dict[str, dict[str, Any]] = {}
        self.lock = threading.Lock()

    def server_close(self) -> None:
        super().server_close()
        self.pool.shutdown(wait=False, cancel_futures=True)
        self.filters.processes.stop()

    def handle_error(self, request: Any, client_address: Any) -> None:
        if not isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):
            super().handle_error(request, client_address)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: FilterServer

    def log_message(self, *args: Any) -> None:
        pass

    def _json(self, status: int, value: Any) -> None:
        body = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            self.close_connection = True
            raise BadRequest("the request is too large")
        try:
            value = json.loads(self.rfile.read(length) or b"{}")
        except ValueError as e:
            raise BadRequest("the body is not JSON") from e
        if not isinstance(value, dict):
            raise BadRequest("the body is not an object")
        return value

    def do_GET(self) -> None:
        self._handle(self._get)

    def do_POST(self) -> None:
        self._handle(self._post)

    def _handle(self, method: Callable[[str], None]) -> None:
        if not hmac.compare_digest((self.headers.get("X-NGP-Service-Token") or "").encode(), self.server.token.encode()):
            self.close_connection = True
            self._json(401, {"error": "token"})
            return
        try:
            method(self.path.split("?")[0].strip("/"))
        except (NotAllowed, SourceRefused) as e:
            self._json(403, {"error": str(e)})
        except BadRequest as e:
            self._json(400, {"error": str(e)})

    def _get(self, path: str) -> None:
        if path not in ("", "info"):
            self._json(404, {"error": "not found"})
            return
        f = self.server.filters
        self._json(200, {"service": "filters", "version": __version__, "ops": list(OPS), "allow_code": f.allow_code, "own_python": sorted(OWN_PYTHON), "threads": f.threads,
                         "processes": f.processes.n, "counts": f.counts, "kept_bytes": f.encoded.bytes})

    def _post(self, path: str) -> None:
        if path == "chunks":
            self._chunks(self._body())
        elif path == "cancel":
            body = self._body()
            with self.server.lock:
                claims = dict(self.server.batches.get(str(body.get("batch")), {}))
            keys = body.get("keys")
            wanted = claims.values() if keys is None else [claims[k] for k in keys if isinstance(k, str) and k in claims]
            for claim in wanted:
                claim.cancel()
            self._json(200, {"cancelled": len(wanted)})
        else:
            self._json(404, {"error": "not found"})

    def _chunks(self, body: dict[str, Any]) -> None:
        from chunkmirage import demand

        S = self.server
        keys = body.get("keys")
        if not (isinstance(keys, list) and 1 <= len(keys) <= MAX_KEYS and all(isinstance(k, str) and len(k) < 256 for k in keys)):
            raise BadRequest(f"keys is a list of 1 to {MAX_KEYS} names")
        keys = list(dict.fromkeys(keys))
        spec = checked(body.get("pipeline"), S.filters.allow_code)
        S.filters.sources.resolve(spec["source"])  # refused before anything is said to have worked
        batch = str(body.get("batch") or secrets.token_hex(8))
        claims = {k: demand.Claim() for k in keys}
        done: queue.Queue[tuple[str, int, str, bytes, int]] = queue.Queue()

        def compute(key: str) -> None:
            try:
                done.put((key, *S.filters.answer(spec, key, claims[key])))
            except demand.Cancelled:
                S.filters.counts["dropped"] += 1
                done.put((key, 499, "", b"", 0))
            except (BadRequest, NotAllowed, SourceRefused) as e:
                S.filters.counts["failed"] += 1
                done.put((key, 400, "text/plain", str(e).encode(), 0))
            except Exception as e:  # noqa: BLE001 - said on the layer, and in the log
                S.filters.counts["failed"] += 1
                print(f"{key} of {spec['source']}: {type(e).__name__}: {e}", flush=True)
                done.put((key, 500, "text/plain", f"{type(e).__name__}: {e}".encode(), 0))

        with S.lock:
            S.batches[batch] = claims
        try:
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ngp-chunks")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            for key in keys:
                S.pool.submit(compute, key)
            left = len(keys)
            while left:
                try:
                    key, status, kind, data, packed = done.get(timeout=0.25)
                except queue.Empty:
                    if gone(self.connection):
                        raise ConnectionResetError from None
                    continue
                left -= 1
                error = data.decode(errors="replace") if status >= 400 else None
                piece = b"" if error is not None else data
                head = json.dumps({"key": key, "status": status, "type": kind, "length": len(piece), **({"error": error} if error is not None else {}), **({"packed": packed} if packed else {})}).encode()
                frame = len(head).to_bytes(4, "little") + head + piece
                self.wfile.write(f"{len(frame):x}\r\n".encode() + frame + b"\r\n")
            self.wfile.write(b"0\r\n\r\n")
        except OSError:
            self.close_connection = True  # nobody is listening
        finally:
            for claim in claims.values():
                claim.cancel()
            with S.lock:
                S.batches.pop(batch, None)


def cores() -> int:
    try:
        return len(os.sched_getaffinity(0))
    except AttributeError:
        return os.cpu_count() or 1


def main(argv: list[str] | None = None) -> int:
    n = cores()
    p = argparse.ArgumentParser(prog="python -m ngplatform_filters.server", description=(__doc__ or "").split("\n\n")[0], formatter_class=argparse.ArgumentDefaultsHelpFormatter)
    p.add_argument("--port", type=int, default=int(os.environ.get("NGP_SERVICE_PORT", 0)), help="the runner gives it")
    p.add_argument("--threads", type=int, default=min(32, n), help="pieces computed at once")
    p.add_argument("--processes", type=int, default=max(1, min(16, n - 1)), help="processes for the median and Frangi filters")
    p.add_argument("--memory", type=float, default=1.0, metavar="GB", help="computed pieces kept in memory")
    p.add_argument("--source-memory", type=float, default=2.0, metavar="GB", help="of the images read, kept in memory")
    p.add_argument("--allow-source", action="append", default=[], metavar="ADDRESS", help="read remote images only from under this address (repeat for more)")
    p.add_argument("--allow-code", action="store_true", help="also run Python written in a layer. It can do whatever your account can on this computer")
    args = p.parse_args(argv)
    token = os.environ.get("NGP_SERVICE_TOKEN")
    if not token:
        token = secrets.token_urlsafe(24)
        print(f"token: {token}  (started without a runner: send it as X-NGP-Service-Token)", flush=True)
    try:
        filters = Filters(Sources.from_env(allowed=args.allow_source), threads=max(1, args.threads), processes=max(1, args.processes),
                          cache=int(args.memory * GB), source_cache=int(args.source_memory * GB), allow_code=args.allow_code)
    except ImportError as e:
        print(f"the filter service needs {e.name or e}: pip install './runner[filters]' in this Python, from ngplatform's source, or start it with one that has it", flush=True)
        return 1
    server = FilterServer(args.port, token, filters)
    if os.environ.get("NGP_SERVICE_TOKEN"):
        # Started by a runner: ends with it, however it ends.
        parent = os.getppid()

        def watch() -> None:
            while os.getppid() == parent:
                time.sleep(2)
            os._exit(0)

        threading.Thread(target=watch, daemon=True).start()
    print(f"ngplatform filters {__version__}: {filters.threads} at once, {filters.processes.n} processes" + ("; runs Python written in a layer" if args.allow_code else ""), flush=True)
    print(f"ready http://127.0.0.1:{server.server_port}", flush=True)
    try:
        server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
