"""``--idle-stop H:MM:SS``: the runner stops by itself after that long without use, and with it its services and what
they hold of the GPU.

An open page asks things by itself (is the runner there, what are its jobs, is there a new frame), so not every
request is use: a tab left open overnight would hold the GPU.  What is use:

- files it serves being read, the folders listed, a job started, anything sent to a service (a changed view, pieces
  to filter, a movie to make),
- a job running or waiting, and a service that says it is at work (``"busy": true`` in its ``GET /info``),
- an answer being sent, such as a long download.

What is not: ``GET`` for the status, the jobs and their logs, and ``GET`` to a service.
"""

from __future__ import annotations

import http.client
import json
import re
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager

#: Seconds between the questions to the services.
ASK_EVERY = 15.0
#: A read that took this long to send was somebody's download, not a page's own question.
LONG_ANSWER = 5.0


def seconds(text: str, what: str) -> int:
    """``4:00:00`` (hours, minutes, seconds)."""
    m = re.match(r"^(\d{1,4}):([0-5]\d):([0-5]\d)$", text.strip())
    if m is None:
        raise ValueError(f"{what} is hours:minutes:seconds, such as 4:00:00 (not {text!r})")
    h, m_, s = (int(x) for x in m.groups())
    return h * 3600 + m_ * 60 + s


def clock(n: int) -> str:
    return f"{n // 3600}:{n // 60 % 60:02d}:{n % 60:02d}"


def automatic(method: str, parts: list[str]) -> bool:
    """Whether a page asks the runner this by itself."""
    return method in ("GET", "HEAD") and parts[:1] in (["status"], ["info"], ["jobs"], ["serve"])


def service_busy(port: int, token: str, timeout: float = 5.0) -> bool:
    """Whether a service says it is at work.  One too busy to answer in time is."""
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        connection.request("GET", "/info", headers={"X-NGP-Service-Token": token})
        response = connection.getresponse()
        info = json.loads(response.read())
        return response.status == 200 and isinstance(info, dict) and info.get("busy") is True
    except TimeoutError:
        return True
    except (OSError, http.client.HTTPException, ValueError):
        return False
    finally:
        connection.close()


class Idle:
    """Counts the time without use, and calls ``stop`` once, from its own thread, when it reaches ``after`` seconds."""

    def __init__(self, after: float, jobs: Callable[[], bool], services: Callable[[], bool], stop: Callable[[], None]):
        self.after = after
        self.jobs, self.services, self.stop = jobs, services, stop
        self.lock = threading.Lock()
        self.last = time.monotonic()
        self.open = 0
        #: Whether it stopped the runner.
        self.reached = False
        self.ended = threading.Event()

    def start(self) -> None:
        self.note()
        threading.Thread(target=self._watch, name="idle-stop", daemon=True).start()

    def note(self) -> None:
        self.last = time.monotonic()

    @contextmanager
    def request(self, use: bool) -> Iterator[None]:
        """Around a request: never stopped inside it, and the time starts again after it if it is use, or was long."""
        started = time.monotonic()
        with self.lock:
            self.open += 1
        if use:
            self.note()
        try:
            yield
        finally:
            if use or time.monotonic() - started > LONG_ANSWER:
                self.note()
            with self.lock:
                self.open -= 1

    def left(self) -> int:
        """Seconds until it stops, if nothing uses it."""
        return max(0, round(self.after - (time.monotonic() - self.last)))

    def _due(self) -> bool:
        return self.open == 0 and time.monotonic() - self.last >= self.after

    def _watch(self) -> None:
        every = min(ASK_EVERY, self.after / 4)
        asked = time.monotonic()
        while not self.ended.wait(min(1.0, every)):
            if self.jobs():
                self.note()
            elif time.monotonic() - asked >= every:
                asked = time.monotonic()
                if self.services():
                    self.note()
            if not self._due():
                continue
            # The services were last asked a little while ago: once more, now.
            if self.services():
                self.note()
            elif self._due():
                self.reached = True
                self.stop()
                return
