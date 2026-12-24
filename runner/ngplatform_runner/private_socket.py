"""``--socket PATH``: the runner listens on a file only your account can open, in place of a port.

A port of 127.0.0.1 is open to everybody on the computer: when the runner has ended, another user's program can take
it, and a page that is still paired would send that program the token.  A socket in a folder of yours cannot be taken
over.  ``ssh -L 7000:PATH`` forwards to it as to a port.
"""

from __future__ import annotations

import errno
import http.client
import os
import re
import socket
import stat
from pathlib import Path

#: What the system keeps for a socket's path (108 on Linux, 104 on macOS), less its end mark.
LONGEST = 103


def check_path(text: str) -> str:
    """A full path ssh can forward to."""
    if not text.startswith("/") or ":" in text or re.search(r"\s", text):
        raise ValueError(f"a socket is given by its full path, without spaces or colons (not {text!r})")
    if len(os.fsencode(text)) > LONGEST:
        raise ValueError(f"the socket's path is longer than the {LONGEST} letters the system allows: {text}")
    return text


def listen_at(path: str) -> socket.socket:
    """A socket bound to ``path``, for this account only.  One left by a runner that has ended is replaced."""
    folder = Path(path).parent
    try:
        info = folder.stat()
    except OSError as e:
        raise OSError(e.errno, f"{folder}: {os.strerror(e.errno or 0)}") from e
    if info.st_uid != os.getuid() or info.st_mode & 0o022:
        # Somebody else could put a socket of theirs in its place.
        raise PermissionError(errno.EACCES, f"{folder} must be a folder of yours that nobody else may write to")
    if os.path.lexists(path):
        if not stat.S_ISSOCK(os.lstat(path).st_mode):
            raise FileExistsError(errno.EEXIST, f"{path} is there, and is not a socket")
        with socket.socket(socket.AF_UNIX) as old:
            old.settimeout(5)
            try:
                old.connect(path)
            except ConnectionRefusedError:
                os.unlink(path)
            else:
                raise OSError(errno.EADDRINUSE, f"a program already listens on {path}")
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    before = os.umask(0o177)
    try:
        s.bind(path)
    except BaseException:
        s.close()
        raise
    finally:
        os.umask(before)
    return s


class SocketConnection(http.client.HTTPConnection):
    """HTTP to a server listening on a socket file."""

    def __init__(self, path: str, timeout: float = 10.0):
        super().__init__("localhost", timeout=timeout)
        self.path = path

    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)
