"""Path-traced ("cinematic") rendering of OME-Zarr volumes on a CUDA GPU, for ngplatform.

The renderer (`renderer.py`, kernels in `kernels.py`) follows the
published methods: Monte Carlo volumetric path tracing with delta and
ratio tracking over a majorant grid (Novák et al. 2018), hybrid surface
and volume scattering (Kroes et al. 2012), image-based and directional
light, progressive refinement.  `server.py` serves it to the app
through the runner.
"""

__version__ = "0.1.0"

# glibc malloc arenas, capped before any thread starts (env NGP_MALLOC_ARENAS; 0: glibc's own, 8 a core). With glibc's
# own, the streaming loader's build and read threads each kept freed chunk and region arrays in their arenas: the
# placenta's wide view at half size peaked at 42 GB of RAM with a 5 GB page pool; with 4, 33 GB, as fast (an mmap
# threshold of 1 MB as well: 30 GB, but loading 40 % slower). Set too late (after the threads have made theirs) it does
# nothing.
def _cap_malloc_arenas() -> None:
    import os

    n = int(os.environ.get("NGP_MALLOC_ARENAS", 4))
    if n <= 0:
        return
    try:
        import ctypes

        ctypes.CDLL("libc.so.6").mallopt(-8, n)  # M_ARENA_MAX
    except (OSError, AttributeError):
        pass


_cap_malloc_arenas()
