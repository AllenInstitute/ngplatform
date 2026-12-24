"""Serves one tractogram or table as a store, for the runner alone: its addresses start with a secret.

The secret is read from the job's own folder (SECRET), never given on the command line, which every account on the
computer can list.  Websites are never told they may read what it answers.
"""

from __future__ import annotations

import argparse
import hmac
from http.server import ThreadingHTTPServer
from pathlib import Path

SECRET = "serve.key"


def handler_for(stores: dict, secret: str) -> type:
    from zarr_vectors_tools.virtual.serve import make_handler

    class Handler(make_handler(stores)):  # type: ignore[misc]
        def _answer(self, head: bool) -> None:
            given, _, rest = self.path.lstrip("/").partition("/")
            if not hmac.compare_digest(given.encode(), secret.encode()):
                self._headers(404, 0, "text/plain")
                return
            self.path = "/" + rest
            super()._answer(head)

        def do_OPTIONS(self) -> None:
            self._headers(404, 0, "text/plain")

        def send_header(self, keyword: str, value: str) -> None:
            if not keyword.lower().startswith("access-control-"):
                super().send_header(keyword, value)

    return Handler


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("path")
    p.add_argument("--port", type=int, required=True)
    args = p.parse_args(argv)
    from zarr_vectors_tools.virtual import open_virtual

    secret = Path(SECRET).read_text().strip()
    path = Path(args.path)
    store = open_virtual(path)
    print(f"{path.name}: {store.count:,} objects")
    server = ThreadingHTTPServer(("127.0.0.1", args.port), handler_for({path.name: store}, secret))
    print(f"  http://127.0.0.1:{args.port}/ (for the runner only)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
