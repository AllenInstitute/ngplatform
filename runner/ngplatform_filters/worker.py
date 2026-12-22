"""Python filters (the platform's median and Frangi) in processes of their own: numpy code holds Python's lock, so
threads run them one at a time."""

from __future__ import annotations

import multiprocessing
import os
import threading
import time
from concurrent.futures import CancelledError, ProcessPoolExecutor, TimeoutError
from concurrent.futures.process import BrokenProcessPool
from typing import Any

import numpy as np


def _begin(parent: int) -> None:
    """In a new process: ends with the service, however that ends (a killed runner tells nobody)."""

    def watch() -> None:
        while os.getppid() == parent:
            time.sleep(2)
        os._exit(0)

    threading.Thread(target=watch, daemon=True).start()


def _run(code: str, values: dict[str, Any], block: np.ndarray, box: Any) -> np.ndarray:
    from chunkmirage.ops.code import _compiled

    fn, wants_box = _compiled(code)
    return np.asarray(fn(block, **values, **({"box": box} if wants_box else {})))


class Processes:
    """At most ``n`` at once, started when first needed."""

    def __init__(self, n: int):
        self.n = n
        self._pool: ProcessPoolExecutor | None = None
        self._lock = threading.Lock()

    def _get(self, broken: ProcessPoolExecutor | None = None) -> ProcessPoolExecutor:
        with self._lock:
            if self._pool is None or self._pool is broken:
                # One thread each: as many processes as cores already.
                for name in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"):
                    os.environ.setdefault(name, "1")
                self._pool = ProcessPoolExecutor(self.n, multiprocessing.get_context("spawn"), _begin, (os.getpid(),))
            return self._pool

    def run(self, code: str, values: dict[str, Any], block: np.ndarray, box: Any, cancelled) -> np.ndarray:
        """The code's result on ``block``; chunkmirage's Cancelled once nobody waits for it (a process that has begun
        finishes its block)."""
        from chunkmirage.demand import Cancelled

        pool = self._get()
        for again in (True, False):
            if cancelled():
                raise Cancelled
            try:
                future = pool.submit(_run, code, values, block, box)
                while True:
                    try:
                        return future.result(timeout=0.2)
                    except TimeoutError:
                        if future.done():
                            raise  # the filter's own
                        if cancelled():
                            future.cancel()
                            raise Cancelled from None
            except (BrokenProcessPool, CancelledError) as e:
                # One was killed (out of memory, most likely): a fresh set, once.
                if not again:
                    raise RuntimeError("the filter's process ended before it answered: this computer may be out of memory") from e
                pool = self._get(broken=pool)
        raise AssertionError("unreachable")

    def stop(self) -> None:
        with self._lock:
            if self._pool is not None:
                self._pool.shutdown(wait=False, cancel_futures=True)
                self._pool = None
