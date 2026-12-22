"""Image filters computed as they are viewed, on the computer a runner runs on: a runner service (server.py).

chunkmirage does the filtering: the same pipelines the browser's engine computes, so a layer looks the same wherever
it is computed.  It is used from the platform's own copy (vendor/chunkmirage) when it is not installed.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

if importlib.util.find_spec("chunkmirage") is None:
    _vendored = Path(__file__).resolve().parents[2] / "vendor" / "chunkmirage" / "src"
    if _vendored.is_dir():
        sys.path.append(str(_vendored))
