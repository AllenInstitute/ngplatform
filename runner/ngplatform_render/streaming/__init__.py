"""Streamed volumes: a volume larger than the GPU's memory, held as small pages that are read and uploaded
as a view needs them (plans/streamed-volumes.md).

* reader: the inner chunks of a sharded zarr v3 level, read by byte ranges from each shard's index, many
  requests at once (or a zarr v2 or N5 level's chunks, an object each), through a capped disk cache of the
  chunks as stored (compressed).
* pages: 16-voxel pages built from those chunks (each with a one-voxel apron), a host cache of them, and a
  pool of page slots in one GPU atlas texture, found through per-level page tables.
* dryrun: how many pages of each level a view would need (phase 0), from where camera rays first meet tissue
  in a coarse level.
* bench: the reader's throughput against zarr-python's chunk-by-chunk read (phase 0).

Nothing here is used by the renderer yet: the kernel side (paged sampling) is phase 2.
"""
