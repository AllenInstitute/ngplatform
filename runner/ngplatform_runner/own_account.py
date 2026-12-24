"""Private to one account on a computer that others use too.

A port of 127.0.0.1 is open to every account on the computer.  On Linux the system says which account a connection
comes from (``/proc/net/tcp``), so the runner answers its own account's programs, and root's, and nobody else's.  A
tunnel's connections come from the ssh server's process, which runs as the account that signed in.

What the runner writes for itself (its jobs' logs, the list of files served) is for its account alone too.
"""

from __future__ import annotations

import os
import socket
import time
from pathlib import Path

TABLES = ("/proc/net/tcp", "/proc/net/tcp6")  # a program may reach 127.0.0.1 through a socket of the other kind


def owner_of(client_port: int, server_port: int) -> int | None:
    """The account (its number) whose program holds the ``client_port`` end of a connection to ``server_port`` on
    this computer; None when the system does not say, or the program has closed it."""
    ends = (f":{client_port:04X}", f":{server_port:04X}")
    for table in TABLES:
        try:
            with open(table) as f:
                next(f, None)
                for line in f:
                    row = line.split()
                    # Closed by its program, a connection is kept a while by the system with no file (inode 0) and
                    # account 0: that is not root's.
                    if row[1].endswith(ends[0]) and row[2].endswith(ends[1]) and row[9] != "0":
                        return int(row[7])
        except (OSError, ValueError, IndexError):
            continue
    return None


def can_tell() -> bool:
    """Whether this computer says whose a connection is: asked of one made here."""
    if not hasattr(os, "getuid"):
        return False
    try:
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            port = listener.getsockname()[1]
            with socket.create_connection(("127.0.0.1", port), timeout=5) as client:
                return owner_of(client.getsockname()[1], port) == os.getuid()
    except OSError:
        return False


def is_ours(client_port: int, server_port: int) -> bool:
    """Whether a connection is from a program of this account, or root's."""
    for wait in (0.0, 0.01, 0.05):  # the table changes while it is read, and a line can be missed
        if wait:
            time.sleep(wait)
        owner = owner_of(client_port, server_port)
        if owner is not None:
            return owner in (os.getuid(), 0)
    return False


def private_folder(path: Path) -> Path:
    """``path``, made if it is not there, and open to this account only."""
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if os.name != "nt" and path.stat().st_mode & 0o077:
        path.chmod(0o700)
    return path


def write_private(path: Path, text: str) -> None:
    """Writes a file only this account can read, from its first byte, in place of the one there."""
    tmp = path.with_name(path.name + ".tmp")
    tmp.unlink(missing_ok=True)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)
