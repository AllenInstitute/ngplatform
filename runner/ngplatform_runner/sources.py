"""What an image's address in the app means on this computer: the services' one place for it.

The app sends a layer's address, not its data.  The address was made for the
browser, so some of them say something else here: ``http://localhost:7000``
is this runner seen through a tunnel, and nothing at all on this side of it.
The rules, in order (`Sources.resolve`):

1. An image only the browser can read is refused, saying why: one made in
   the page, or one read with the browser's own sign-in.
2. A store this runner serves (``.../stores/<id>/<name>/``) is its folder.
3. An address under one given with ``--same-as ADDRESS=FOLDER`` is that
   folder: this computer's own copy of a public store.
4. ``gs://`` and ``s3://`` are public web addresses, and web addresses are
   read as they are, or only from under the allowed ones when some are given.
   ``localhost`` through a tunnel is the browser's computer: refused.
5. A path must lie under the runner's folders.

A format's prefix (``n5://``, ``precomputed://``) and suffix
(``|zarr-vectors:``) are kept.  Standard library only: services run with a
Python of their own.
"""

from __future__ import annotations

import http.client
import ipaddress
import json
import os
import re
import urllib.parse
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping

from .private_socket import SocketConnection

FORMAT = re.compile(r"^(?:zarr3|zarr2|zarr|ome-zarr|n5|precomputed|nifti)://", re.I)
WEB = ("http://", "https://")
SERVED = re.compile(r"^(https?://([^/]+)/stores/[0-9a-f]{32}/[^/]+)(?:/(.*))?$")
LOOPBACK = re.compile(r"^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(:\d+)?$", re.I)
SIGNED_IN = {"gs+google://": "Google", "s3+aws://": "AWS"}
#: Where cloud machines hand out their own keys: never an image.
KEY_SERVERS = {"metadata.google.internal", "metadata", "instance-data"}


class SourceRefused(ValueError):
    """An address this computer cannot read, or may not; the text is for the person."""


def web_address(url: str) -> str:
    """``gs://`` and ``s3://`` as the public web addresses they are; no trailing slash."""
    if url.startswith("gs://"):
        url = "https://storage.googleapis.com/" + url[5:]
    elif url.startswith("s3://"):
        bucket, _, rest = url[5:].partition("/")
        url = f"https://{bucket}.s3.amazonaws.com/{rest}"
    return url.rstrip("/")


def parse_same_as(text: str) -> tuple[str, str]:
    """``ADDRESS=FOLDER`` as given to ``--same-as`` (either may hold an "=")."""
    m = re.match(r"^(.+?)=([/~].*)$", text.strip())
    if m is None:
        raise ValueError(f"--same-as takes ADDRESS=FOLDER, the folder's full path (not {text!r})")
    address = web_address(FORMAT.sub("", m.group(1).strip()))
    if not address.startswith(WEB):
        raise ValueError(f"--same-as: {m.group(1)!r} is not a web, gs:// or s3:// address")
    return address, str(Path(os.path.expanduser(m.group(2))).resolve())


def _gives_keys(address: str) -> bool:
    host = (urllib.parse.urlsplit(address).hostname or "").lower().rstrip(".")
    if host in KEY_SERVERS:
        return True
    try:
        return ipaddress.ip_address(host).is_link_local
    except ValueError:
        return False


class Sources:
    def __init__(
        self,
        roots: Iterable[str | Path],
        *,
        allowed: Iterable[str] = (),
        same_as: Iterable[tuple[str, str]] = (),
        served: Callable[[str], str | None] | None = None,
        tunnelled: bool = False,
    ):
        self.roots = [Path(r).resolve() for r in roots]
        #: Web addresses are read only from under these, when any are given.
        self.allowed = [web_address(FORMAT.sub("", a.strip())) for a in allowed if a.strip()]
        # The longest first, so that a store named inside another wins.
        self.same_as = sorted(same_as, key=lambda pair: -len(pair[0]))
        #: The folder (or address on this computer) of a store this runner serves; None when it serves none such.
        self.served = served
        #: Whether the browser is on another computer, whose localhost is not this one's.
        self.tunnelled = tunnelled

    @classmethod
    def from_env(cls, roots: Iterable[str | Path] | None = None, allowed: Iterable[str] = (), env: Mapping[str, str] | None = None) -> "Sources":
        """As the runner that started this service says (services.py)."""
        env = os.environ if env is None else env
        runner, token = env.get("NGP_RUNNER_URL"), env.get("NGP_SERVICE_TOKEN")
        return cls(
            json.loads(env.get("NGP_ROOTS", "[]")) if roots is None else roots,
            allowed=allowed,
            same_as=[(a, f) for a, f in json.loads(env.get("NGP_SAME_AS", "[]"))],
            served=(lambda url: ask_runner(runner, token, url)) if runner and token else None,
            tunnelled=bool(env.get("NGP_PUBLIC_URL")),
        )

    def resolve(self, source: str) -> str:
        """``source`` as this computer reads it; SourceRefused when it cannot, or may not."""
        text = str(source).strip()
        m = FORMAT.match(text)
        prefix = m.group(0) if m else ""
        address, bar, suffix = text[len(prefix):].partition("|")
        return prefix + self._address(address.rstrip("/")) + bar + suffix

    def _address(self, address: str) -> str:
        for scheme, who in SIGNED_IN.items():
            if address.startswith(scheme):
                raise SourceRefused(f"{address} is read with your {who} sign-in, which stays in the browser: this computer cannot read it. Render or filter it in this browser")
        if address.startswith(WEB) and re.search(r"/local/(derived-)?[0-9a-f]{12}(/|$)", address):
            raise SourceRefused("this image is a file opened in the browser, which another computer cannot read. Open it from the runner's files instead, or render it in this browser")
        if address.startswith(WEB) and re.search(r"/virtual/(page|ngp)/", address):
            raise SourceRefused("this image is made in the page as you look at it (a filtered or masked image), so another computer cannot read it. Render it in this browser")
        served = SERVED.match(address)
        if served is not None and LOOPBACK.match(served.group(2)) and self.served is not None:
            found = self.served(served.group(1))
            if found is not None:
                return self._inside(found, urllib.parse.unquote(served.group(3) or ""))
            raise SourceRefused("this image is served by a runner on another computer, or is no longer served: open it again from this computer's files")
        web = web_address(address)
        for known, folder in self.same_as:
            if web == known or web.startswith(known + "/"):
                return self._inside(folder, urllib.parse.unquote(web[len(known):].lstrip("/")))
        if web.startswith(WEB):
            if _gives_keys(web):
                raise SourceRefused(f"{web} is not an image")
            if self.tunnelled and LOOPBACK.match(urllib.parse.urlsplit(web).netloc):
                raise SourceRefused(f"{web} is on the computer the browser runs on, which this one cannot reach")
            if self.allowed and not any(web == a or web.startswith(a + "/") for a in self.allowed):
                raise SourceRefused("this computer reads remote stores only from its allowed sources")
            return web
        return self._path(address)

    def _inside(self, base: str, rest: str) -> str:
        if base.startswith(WEB):
            return base.rstrip("/") + (f"/{urllib.parse.quote(rest)}" if rest else "")
        folder = Path(self._path(base))
        target = (folder / rest).resolve() if rest else folder
        if target != folder and folder not in target.parents:
            raise SourceRefused(f"{rest} is outside the store")
        return self._path(str(target))

    def _path(self, text: str) -> str:
        path = Path(text.removeprefix("file://")).expanduser()
        if not path.is_absolute():
            raise SourceRefused(f"{text}: neither a web address nor a full path")
        path = path.resolve()
        if not any(path == r or r in path.parents for r in self.roots):
            raise SourceRefused("a store on this computer must be under one of the runner's folders")
        return str(path)


def ask_runner(runner: str, token: str, url: str) -> str | None:
    """What a store the runner serves is on this computer: its folder, or an address on this computer."""
    if runner.startswith("unix:"):
        connection: http.client.HTTPConnection = SocketConnection(runner.removeprefix("unix:"))
    else:
        at = urllib.parse.urlsplit(runner)
        connection = http.client.HTTPConnection(at.hostname or "127.0.0.1", at.port, timeout=10)
    try:
        connection.request("GET", "/service/source?" + urllib.parse.urlencode({"url": url}), headers={"X-NGP-Service-Token": token})
        answer = connection.getresponse()
        value: Any = json.loads(answer.read() or b"null")
        return value.get("source") if answer.status == 200 and isinstance(value, dict) else None
    except (OSError, ValueError, http.client.HTTPException) as e:
        raise SourceRefused(f"the runner did not say where this image is ({e})") from e
    finally:
        connection.close()
