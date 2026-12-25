"""What can be wrong with an image's data, in words: data_problems.json, which the page has too (src/sdk/data_problems.ts).

Every reader here tells of a problem as one of these, by its code: what is wrong, what was done about it, and what
can be done."""

from __future__ import annotations

import functools
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

#: From the most serious: it cannot be read; parts of it are missing; it is in doubt; it was put right; good to know.
LEVELS = ("stopped", "missing", "unsure", "changed", "note")


@functools.lru_cache(maxsize=1)
def _words() -> dict[str, dict[str, str]]:
    return json.loads((Path(__file__).parent / "data_problems.json").read_text("utf-8"))["problems"]


@dataclass
class Problem:
    code: str
    where: str = ""
    said: str = ""
    found: str = ""
    more: int = 0  # other files with something wrong
    offer: dict[str, Any] = field(default_factory=dict)  # the choices for the other reading, of one in doubt

    def _text(self, part: str) -> str:
        words = _words().get(self.code) or _words()["unknown"]
        return re.sub(r"\{(where|said|found)\}", lambda m: str(getattr(self, m[1])), words.get(part, ""))

    @property
    def level(self) -> str:
        return (_words().get(self.code) or _words()["unknown"])["level"]

    def __str__(self) -> str:
        more = "" if not self.more else " So does 1 more file." if self.more == 1 else f" So do {self.more:,} more files."
        return " ".join(t for t in (self._text("what") + more, self._text("done"), self._text("todo")) if t)

    def as_dict(self) -> dict[str, Any]:
        """As the page has it."""
        return {k: v for k, v in (("code", self.code), ("where", self.where), ("said", self.said), ("found", self.found), ("more", self.more), ("offer", self.offer)) if v}


class BadData(ValueError):
    """An image that cannot be read, and why."""

    def __init__(self, problem: Problem, where: str = ""):
        super().__init__(f"{where}: {problem}" if where else str(problem))
        self.problem = problem
