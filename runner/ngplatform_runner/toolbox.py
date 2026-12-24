"""Outside tools a person installed at a terminal, for the ``tool`` job kind.

A tool is described by a card (blockrunner's ``tools.py``): what runs, its settings with their limits, its licence and
terms.  Installing one is done at a terminal of this computer, never from the page:

    python -m ngplatform_runner tools list
    python -m ngplatform_runner tools add synthseg

The page is told what is installed (:meth:`Toolbox.tools`), and starts one by its name, with an image, an output and
settings.  The job process checks every setting against the card before anything runs.  Nothing here knows how to run a
command: that is written in the installed card.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
from typing import Any

MODULE = "blockrunner.cli"
NAME = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
#: How long a list is kept before the tools are asked for again.
KEEP_SECONDS = 20.0


def _none(why: str) -> dict[str, Any]:
    return {"tools": [], "offered": [], "why": why}


class Toolbox:
    """The installed tools, as the Python the jobs run with sees them."""

    def __init__(self, python: str):
        self.python = python
        self.lock = threading.Lock()
        self.asked = 0.0
        self.answer: dict[str, Any] = {"tools": [], "offered": [], "why": None}

    def list(self, fresh: bool = False) -> dict[str, Any]:
        """``{"tools": [...], "offered": [cards that could be added], "why": why there can be no tools, or None}``."""
        with self.lock:
            if fresh or not self.asked or time.monotonic() - self.asked > KEEP_SECONDS:
                self.answer = self._ask()
                self.asked = time.monotonic()
            return self.answer

    def _ask(self) -> dict[str, Any]:
        try:
            out = subprocess.run([self.python, "-m", MODULE, "tools", "list", "--json", "--offered"], capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
        except (OSError, subprocess.TimeoutExpired) as e:
            return _none(f"the installed tools could not be listed: {e}")
        if out.returncode != 0:
            if "No module named" in out.stderr:
                return _none(f"outside tools need the block runner in the Python that jobs run with ({self.python}): pip install blockrunner")
            last = [line for line in out.stderr.splitlines() if line.strip()][-1:] or ["no message"]
            return _none(f"the installed tools could not be listed: {last[0][:300]}")
        try:
            answer = json.loads(out.stdout)
            tools, offered = answer["installed"], answer["offered"]
        except (ValueError, TypeError, KeyError):
            return _none("the installed tools could not be listed: the block runner's answer is not as expected")
        named = [[t for t in some if isinstance(t, dict) and isinstance(t.get("name"), str)] for some in (tools, offered)]
        return {"tools": named[0], "offered": named[1], "why": None}

    def get(self, name: Any) -> dict[str, Any] | None:
        """An installed tool by its name; looked up again when it is not known yet (it may just have been installed)."""
        if not isinstance(name, str) or not NAME.match(name):
            return None
        for fresh in (False, True):
            for tool in self.list(fresh)["tools"]:
                if tool["name"] == name:
                    return tool
        return None


def main(argv: list[str], python: str) -> int:
    """``python -m ngplatform_runner tools ...``: the block runner's own command, at this terminal."""
    if argv[:1] == ["--python"] and len(argv) > 1:
        python, argv = argv[1], argv[2:]
    try:
        return subprocess.run([python, "-m", MODULE, "tools", *(argv or ["list"])], env=os.environ).returncode
    except KeyboardInterrupt:
        return 130
