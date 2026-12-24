# Streamed volumes: rendering past the GPU's memory

Status: started 8 Dec 2026 (owner asked to "begin to implement the full streaming rendering"). Nothing committed.

## Why

The render service holds the whole volume at one coarse level, plus one finer level in one box around what the view
sees (`detail.py`, `kernels.track`). A box is mostly empty space and tissue interior. On the LADAF-2021-17 heart
(8.01 µm, level 0 13600 × 11856 × 18992, 3.06e12 voxels, 6.1 TB uint16, tissue 9.5 %):

- the wide cut view (2880 × 3840, pixel 43 µm) wanted 32 µm, whose box is 8e9 voxels: it got 64 µm;
- the close surface view got 32 µm, not 16 µm.

With the heart preset, light goes about 20 µm into tissue before it scatters (density 60 per mm × opacity 0.87), so
what the image depends on at fine levels is a thin shell under the visible surface. Estimates for one view of the
whole exterior (to be replaced by measured counts, phase 0):

| page | pages touching the surface | GPU memory (uint16, 1-voxel apron) |
|---|---|---|
| 32³ | ~0.37 M | ~29 GB |
| 16³ | ~1.5 M | ~17 GB |
| 8³ | ~6 M | ~12 GB (apron doubles each page) |

8 µm only shows where a pixel is ≲ 11 µm: close views, or posters ~13k pixels tall.

## Design

A third multires mode, **Streamed**, beside Off and the current Box.

1. **Pages on the GPU, found through page tables.** A pool of 16³ pages (with an apron wide enough for the gradient
   stencil) in one atlas texture; a page table per level: slot, not loaded, or known empty. `objects.py` already pages
   an image this way (pages, a top table of cells of 16 pages, sub-tables, an atlas): one shared paged-volume module
   for both. Each loaded page keeps its own 4³ majorant cells (as today's 4-voxel bricks). The coarse level stays
   whole as the fallback.
2. **The level a sample uses depends only on the view and where the sample is, never on what is loaded.** Camera
   paths: the level whose voxel matches the pixel's width at that distance (as `detail.plan`). After the first
   scattering: two levels coarser. Shadow rays: fine for the first few fine voxels, then coarse. A sample whose page
   is not loaded uses the nearest coarser loaded level, counts a miss, and sets the page's bit in a request bitmask
   (atomicOr; level 0 ≈ 93 MB of bits).
3. **Stills and movie frames in two phases.** Find: 4–16 samples a pixel, load what was requested, repeat until
   almost nothing new is asked for. Render: freeze the pool, clear, accumulate every sample. Data never changes during
   accumulation (no bias); the miss rate is reported.
4. **Screen tiles when the pages do not fit.** Each tile its own find and render; least-recently-used eviction between
   tiles. Rule 2 makes tiles meet without seams. (Rather than pausing paths and sorting them by page: that needs the
   whole tracer split into stages.)
5. **Where pages come from.** Remote store (zarr v3 sharded; the read unit is a 64³ inner chunk = eight 16³ pages)
   → local disk chunk cache (capped) → host RAM page cache (this machine ~960 GB free) → GPU by asynchronous copies
   from pinned memory. Each page's min/max kept on the host: a page empty under the transfer function is never
   uploaded; a new transfer function re-derives majorants without reading again.
6. **Settings and UI.** `volume.streaming: {gpu_bytes, host_bytes, disk_cache, finest_level, page}` in the session,
   the movie plan and the CLI; the Multires control becomes Off / Box / Streamed. Box stays the default; the streamed
   tracking is compiled as a separate kernel option so the current path does not slow.

## Phases

0. **Measure.** (a) Reader throughput: level-3 reads ran at ~6 MB/s; one 8 µm view needs ~46 GB of chunks. Read
   inner chunks of sharded zarr v3 by byte range from each shard's index, many requests at once; target ≥ 150 MB/s
   from GCS; a capped local disk cache. (b) Dry run: count the pages each level would need for a few heart views,
   from where camera paths first reach tissue (the renderer's first-hit depth) and a shell behind it, at the level
   rule 2 gives.
1. **Paged pool and page tables** (shared with objects), host page cache, uploads. Unit tests with synthetic stores.
2. **Kernel**: paged sampling, tracking at two levels (coarse cells, then a loaded page's 4³ cells), rule 2, the
   request bitmask.
3. **Still and movie driver**: find, freeze, render; tiles past the pool; miss counts; progress.
4. **Interactive**: requests each frame, accumulation reset when pages arrive (as now); UI; README; CHANGELOG.
5. Optional: 8-bit pages quantised in the window; labels paged.

## Tests

- Pool big enough for everything: Streamed matches Box at the same level (same seed, within noise).
- Tiled render matches a single pass pixel for pixel when there are no misses.
- A tiny pool forces tiles and still matches.
- A phantom with texture only at level 0 shows it.
- Heart close view at level 0 against today's level 2.

## Limits

- Requests start where the coarse level shows tissue, or is within `SEEK_MARGIN` (2,000 of 65,535) of what the preset
  shows; a thinner or fainter structure than that can be missed. Until 24 Dec 2026 there was no margin: thin vessels and
  debris in fluid were drawn only when a page beside them was in the pool, so a frame drawn in tiles, or with a smaller
  pool, lost some. On the I74 close view (1280 x 720) the margin gives the picture of looking everywhere (no 16 x 16 patch
  off by more than 3 of 255; 4 % of them were off by more than 10 before), for 168 k pages asked against 81 k, and the find
  settles in 8 rounds instead of running out at 24. Shadow and scattered rays do not look for them (kernels: `seek`).
- An orbit of the whole organ needs pages from every side: the disk and host caches matter more than the pool.

## Progress

- 8 Dec 2026: plan written; phases 0 and 1 started (new files only: `runner/ngplatform_render/streaming/`,
  `runner/tests/test_streaming_*.py`).
- 8 Dec 2026 (evening): phases 0 and 1 built, not wired into the renderer; 13 tests pass
  (`runner/tests/test_streaming_reader.py`, `test_streaming_pages.py`).
  - `streaming/reader.py`: inner chunks by byte range from each shard's index (read once a shard, crc32c checked),
    neighbouring chunks of a shard merged into ranges of up to 2 MB, 128 threads with kept-open connections,
    disk cache of stored chunks (`~/.cache/ngplatform/chunks`, 20 GB by default: the home disk has ~48 GB free;
    `NGP_STREAM_DISK_CACHE`, `NGP_STREAM_DISK_CACHE_GB`). Byte-identical to zarr-python on the heart (levels 0, 1)
    and in the tests.
  - Throughput, heart, 384 chunks (8 x 8 x 6) where tissue is, new readers each (MB/s stored / decoded):
    zarr-python as `detail.read_region` reads: level 1 16.9 / 24.2, level 0 11.6 / 15.8; here, 128 threads:
    64.2 / 101.9 and 54.6 / 80.6; here, a reader kept warm, 1,528 chunks: 98.0 / 142.4 and 90.9 / 132.2.
    One request a chunk (no merging): 52 / 79 and 44 / 68. `curl` with 64-128 parallel ranges reached
    85-100 MB/s from this machine: the link, not the reader, is the limit; 150 MB/s stored was not reached.
  - Dry run (`streaming/dryrun.py`; first hit in level 4, tissue above 20,940 raw (windowed 0.12, where the
    heart preset's opacity is ~0.4), every 2nd pixel; shell from 2 level-4 voxels before the hit to 0.1 / 0.3 mm
    behind it; level = finest with voxel >= 0.7 x pixel footprint). 16³ pages with apron (11,664 bytes each):

    | view | pixel at hit (µm) | level: pages, 0.1 mm / 0.3 mm | GPU GB, 0.3 mm | 64³ chunks with apron, 0.3 mm |
    |---|---|---|---|---|
    | surface wide | 34-39 | L2 122 k / 137 k; L3 2.3 k / 2.5 k | 1.63 | 18.5 k |
    | surface close | 10-13 | L0 69 k / 93 k; L1 80 k / 96 k; L2 1.3 k / 1.4 k | 2.23 | 11.5 k |
    | cut wide | 42-43 | L2 91 k / 119 k; L3 4.6 k / 5.0 k | 1.45 | 11.2 k |
    | cut close | 10 | L0 112 k / 200 k; L1 6.4 k / 8.8 k | 2.44 | 11.7 k |

    Every 4th pixel counted 4-13 % fewer pages (two views checked). 73-97 % of the pages have tissue in level 4
    within one level-4 voxel (least: surface close, level 0); the rest would be empty under the preset. Far
    below the plan's estimate (~1.5 M pages): views this size want 32 µm (wide) or 8-16 µm (close) only on the
    surface they see. Chunks to read: ~11-18 k a view (6-9 GB decoded, ~4-6 GB stored: ~1 min from GCS cold).
  - `streaming/pages.py`: PageSource (bricks of 18³ from chunks, edge voxel repeated at the volume's edges),
    HostPages (RAM cache + each page's min/max), Atlas (3-D CUDA array with surface writes, texture as
    `renderer._tex_for`, per-slot 4³ cells' min/max equal to `renderer.brick_bounds`), PageTables (top cells of
    8 pages: the dry runs touched at most 3.4 k cells a view, 2 KB a sub-table; heart level-0 top table 5.9 MB),
    PagePool (request / state / resident / wait / freeze / unfreeze / set_empty_below / kernel_args, LRU
    eviction that never takes a page of the same request, pinned staging, own stream).
  - Pool on the heart, level 1, 8,192 pages (45 % empty below 20,940): from GCS 3.2 s (2.6 k pages/s, reading),
    from the disk cache 0.55 s (15 k pages/s), from RAM 0.06 s (135 k pages/s, 1.6 GB/s to the GPU).
- 8 Dec 2026 (night, ~20:30 GMT): phase 2 built: the path tracer reads the finer levels from the page pool
  (`Renderer.set_streamed(Streamed(pool, world_from_voxel per level, coarse=k))`), uncommitted; server, params UI,
  plugin and objects not wired (phase 3).
  - `kernels.py`: the streamed path is compiled only with `#define STREAMED` (`kernels.STREAMED_SOURCE`); the
    existing source, `kernels.SOURCE`, builds and runs as before (its `trace` still 96 registers). Under
    STREAMED: pages found through the top and sub tables; values read from the atlas texture; the level a sample
    reads is the finest whose voxel is at least `STREAM_RATIO` (0.7) of the pixel footprint where it is (camera
    path: pixel angle x distance from the eye; shadow rays: the footprint at the collision, growing 0.25 a unit of
    distance; after a bounce: 4 x the footprint at the collision, growing 0.25), falling back to the nearest
    coarser level's page on the GPU, then the coarse level. Tracking: coarse bricks with the greater of the coarse
    majorant and the majorants of their pages on the GPU, then within each brick the chosen level's 4³-voxel cells,
    each with its page cell's majorant (or a coarser page's, or the brick's; 0 in pages known empty). A page the
    tracking wants and does not find sets its bit (atomicOr) in a request mask. `cellmajorant` turns the cells'
    min/max into majorants through the transfer table; `pagebricks` raises the coarse bricks' majorants to their
    pages'. Edge colour and gradients read the same pages. `streamat` is not inlined and the streamed module is
    compiled with `--maxrregcount=128`: inlined and uncapped, `trace` took 255 registers, spilled 1 KB a thread
    and ran 1.5-2x slower on the heart.
  - `renderer.py`: `set_streamed`, `stream_find` (passes that ask for pages, the pool loading them, until a round
    adds fewer than 0.2 % new pages or 12 rounds; then the pool frozen), `take_requests`, `misses`,
    `check_majorants`, `streamed_bytes`; the empty threshold from the transfer table (`set_empty_below`).
    `detail.py`: the 0.7 x footprint rule in `finer_than_pixel` / `level_for_footprint` / `pixel_angle`, which
    `plan` now uses. `volumes.Loaded.scale()`; `PageSource(transform=...)` puts finer levels on the coarse level's
    scale. `params.json`: STREAM fields appended.
  - Tests (`test_streaming_render.py`, 4; `test_streaming_pages.py` +1): a 64³ image with level 1 held whole:
    every level-0 page on the GPU gives the image the box of detail gives, to sampling noise (384 spp, 96 x 72:
    mean absolute difference 0.9-1.0 per channel against 2.9-3.4 between two seeds of the box render; level 1
    alone differs by 10); a pool of 8 slots overflows, draws the ball from level 1, misses counted; majorants
    never below the extinction at 200 k random points (full pool and 8 slots).
  - Heart, surface close view (shots.json), 960 x 540, 'Cinematic: heart', black background, 128 spp, level 4
    held whole, levels 0-3 paged. The GPU was shared with two other jobs at 100 % use throughout, so times are
    upper bounds. Coarse-only first image 0.5 s after the view is set. Pages found in 12 rounds: 18,985 asked,
    11,785 on the GPU (levels 2 and 3 only: the pixel is ~46 µm at this size), 7,200 empty, no overflow; 477
    level-2 and 1,007 level-3 chunks; 35 s from GCS cold, 12 s from the disk cache. 128 spp in 48 s, against
    9 s for level 4 alone in the same process, 99 s before the register cap, and 26 s for the service's
    box-of-detail still earlier the same evening (GPU idle then). GPU memory: 4.0 GB for the process with a
    100 k-slot pool (1.22 GB; 6.3 GB with 300 k slots). 1,051 pages were still wanted during the 128 spp (the
    find stopped at 12 rounds). The level switch is a hard edge: a visible seam where 32 µm gives way to 64 µm.
    PNG: scratchpad heart/streamed2_heart_surface_close.png; side by side with cmp_dnew:
    heart/side_streamed2_vs_dnew_surface_close.png.
  - Left for phase 3: server sessions and stills (set_streamed, pool per image, budget), params UI and plugin,
    objects.py with pages (trace_obj ignores pages), pages arriving while the view is interactive (reset when the
    pool's version moves), the fast tracking mode in the streamed path, softening the level switch (a random
    choice of level within a band about the switch distance), requests where the coarse level shows no medium,
    and the remaining cost (4-5x the coarse-only render under contention).
- **8 Dec 2026 (evening), phase 3: service, plugin, level band.**
  - Level band (`kernels.py`, `renderer.Streamed.band`, `params.json` STREAM_BAND): each camera path draws u
    from 1 to STREAM_BAND (2) at its first tracking and asks for the finest level whose voxel is at least
    STREAM_RATIO x u (0.7-1.4) of its footprint; its shadow rays and bounces keep u. A shadow ray keeps its
    collision's level for up to its first 4 voxels of it (`shadowstart`), never starting finer. Test
    (`test_the_level_switch_is_spread_over_a_band`): a ramp image with two paged levels, mean brightness along
    the switch distance; the hard cut-off shows a step (213 -> 184), the band none above noise.
  - Requests: a page is asked for where a sample reads it at its own level (`streamat`), no longer for every cell
    the tracking walks through (`cellmaj`). With the walk asking, the full-size cut view asked 2.55 M pages in
    its first round. A bug found on the way: with STREAM_SPREAD x 4 >= 1 the shadow start footprint fell to 0, so
    shadow rays from coarse samples started at level 0 and asked for level-0 pages everywhere (quarter-size
    surface view: 392,603 asked, pool overflowing, not converged in 24 rounds). With the start clamped to the
    collision's level: 45,097 asked in 4 rounds (14,646 on the GPU, 30,451 empty), find 6 s.
  - Service (`server.py`): `volume.streaming: {gpu_bytes, host_bytes, finest_level}` (or `true`), off by default;
    one pool per image source, level, channel, time point and settings, shared through `gpu.Textures` (kind
    `pages`, closed on last release) and counted once; each renderer adds `streamed_renderer_bytes`. Stills and
    movie frames: `stream_find` (rounds of 2 spp until fewer than 0.2 % new pages, at most 24), frozen, then
    samples; unfrozen after. Live views: requests after each batch, reset (with a hold) when the pool's version
    moves; stop asking once the pool overflows in that view. Refused with `cylinder`; non-sharded stores fall
    back to the box with `detail.streaming_error`. Splats draw on the coarse level.
  - Plugin: Finer detail Off / Box / Streamed and a Pages (GB) slider; the text says only the render computer
    streams. objects.py unchanged: segments with the image within trace their own copy (`trace_obj`); noted in
    the docs.
  - Tests: `test_streaming_server.py` (3): a streamed still and a live view on a 96³ sharded zarr against a box
    render held at level 0 (mean absolute difference 3.7-4.4 still, 4.7-5.5 live, coarse control > 3x further;
    shadow spread 0 and bounce 1 in this test, since the default shadows read a 24-voxel level there), the pool
    shared and counted once and given back, and the option's errors.
  - End to end through a fresh service on port 7312 (6 GB of pages, 537,920 slots; level 4 held whole), the four
    views of heart/shots.json at full size, 128 spp, 'Cinematic: heart', black, one after another. The GPU was
    shared with another user's job (13 GB, 0-100 % use) throughout. Session open 60 s; the service process
    held 9.0-9.5 GB of GPU memory.

    | view | size | find | rounds | pages asked | overflow | samples (128) | misses | total |
    |---|---|---|---|---|---|---|---|---|
    | heart_cut_wide | 2880 x 3840 | 180 s | 5 | 1,170,036 | 0 | 160 s | 19,733 | 340 s |
    | heart_cut_close | 3840 x 2160 | 263 s | 21 | 649,254 | 0 | 194 s | 81,477 | 457 s |
    | heart_surface_close | 3840 x 2160 | 391 s | 5 | 2,477,857 | 398,295 | 448 s | 274,771 | 839 s |
    | heart_surface_wide | 2880 x 3840 | 619 s | 3 | 3,839,028 | 1,696,448 | 426 s | 284,015 | 1046 s |

    All four finished; none needed the 10-minute stop. The pool was full (537,920 pages) from the first view on,
    so later views evicted earlier views' pages; the empty count is the pool's running total (4,178,732 at the
    end). The two surface views asked for more pages than fit and overflowed: they rendered with coarser levels
    where pages were missing. The process's GPU memory peaked at 9.0-9.5 GB; `/info` at the end: pages 6,144 MB
    counted once, image 1,912 MB, view 619 MB. PNGs: scratchpad heart/stream_<view>.png.
  - Seen, not yet explained: in heart_surface_close at full size a regular pattern of stripes about 20 px apart
    lies over the surface, about one level-1 page (256 µm) at that distance. It may come from page edges or from
    neighbouring pages read at different levels where the pool overflowed. Not checked further (time-boxed).
  - Cheap wins noted, not done: skip the 4³-cell walk in a page whose cell majorants all equal its brick's; merge
    neighbouring cells with equal majorants. Open: the find's cost at full size (3-11 min here; not yet split into
    reading chunks, building pages and the passes), and pools larger than 6 GB for the surface views.
- **8-9 Dec 2026 (night), finishing streaming: stripes, colour, tiles, find time, movies.**
  - Stripes (the grid over the heart's surface at full size). Synthetic ball, 3 levels, 'Cinematic: heart':
    every page of one level resident gives the box render of that level to noise (page addressing, apron,
    half-voxel origin, atlas coordinates and cell majorants are right). Camera paths at level 1 with only level-1
    pages: black and white rings, mean absolute difference 71 against noise 2-3. Cause: shadow rays and scattered
    paths widened and read the coarse level at once, next to the surface; the coarse level's version of the
    surface lies a little in front of or behind the finer one's by an amount that repeats with its voxels, so
    paths shadowed themselves in a regular pattern; and a scattered path took its level from where its shadow ray's
    tracking ended (often the coarse level), not from its collision. Fix (kernels.py, STREAM_HOLD, Streamed.hold
    = 2): the collision's level is kept at the hit (FOOT_HIT, Foot.kc); a shadow ray or scattered path reads it,
    and a coarser level only once it is 2 voxels of that level from its start (replaces shadowstart's clamp).
    Ball: 2.06 against noise 2.03 (hold 0: 82). Heart surface close, a 960 x 540 crop of the full-size frame at the
    same pixel footprint, 128 spp, nothing overflowing: no grid (heart/crop_before_after.png). Test:
    test_shadow_rays_and_bounces_keep_the_collision_level_near_surfaces.
  - Colour per level: P_INSET (the depth a surface's colour is read at) was in the read level's voxels, so level 1
    read twice as deep as level 0 and came out whiter (Box too). Now in voxels of the loaded level at every level.
    Ball mean colour: level 0 188.8/174.8/168.0, level 1 190.3/176.5/169.5, streamed with the band 193.1/179.0/171.7.
    Test: test_a_surface_has_the_same_colour_at_every_level.
  - Tiles (renderer.still, P_RECT): a find that overflows sends the still to tiles sized from the pages asked for;
    each tile found (as many samples a round as the whole frame's, up to 16 passes), frozen, sampled, its few missed
    pages loaded and sampled again (up to 3 times); a tile that does not fit is split in four. A find keeps the
    pages it asked for from eviction (PagePool.keep) and reports `missing`: before, later rounds evicted earlier
    rounds' pages without counting overflow (the E2E's "overflow 0" with a full pool). Test (24 slots, a cloud
    whose bounces reach the whole ball): 98 % of pixels identical to the single pass in tiles that missed nothing,
    the rest within 0.033 of a 0..32 sum (shadow rays crossing a page resident in one render and not the other
    use a different majorant: the same expectation, another estimate).
  - Pool size: gpu_bytes left out or "auto": 0.6 of the budget free beside the session's other needs, 256 MB to
    32 GB (server.session_need, volume.streaming.pool_bytes); the plugin's Pages slider defaults to 0 (automatic).
  - Find time. heart_cut_close at full size (no clips), 23 k pages: passes 147 s of 158 s. heart_surface_close at
    full size, first round only, 2.48 M pages asked (1.5 M empty): passes 11 s, chunk reads 195 s (from Cloud
    Storage), building bricks 77 s, uploads 5 s. Changes: frames of 1 Mpx or more take their first rounds over a
    quarter of the pixels (a different quarter a round, each pixel its own footprint), then every pixel (test:
    the same pages); disk-cache hits read and decoded on the reader's threads; a chunk group's bricks cut in one
    strided copy, least and greatest values in one pass; pages found empty keep only those values in RAM. Same
    surface view after (disk cache warm): passes 3 s, reads 22 s, bricks 64 s, uploads 5 s. What remains is per-page
    bookkeeping in Python for 2.5 M pages, 60 % of them empty; no exact way found to ask for fewer.
  - Sample speed: tracking neighbouring cells with equal majorants in one woodcock call measured slower on the heart
    crop at 64 spp (13.4 s against 10.8 s, the GPU shared at 17-39 %): reverted; skipping pages of uniform cells
    rests on the same saving and was not done.
  - Movies: Movie frames go through renderer.still (find, freeze, render, unfreeze; tiles when needed) with the pool
    kept between frames; Movie.info()["frame_pages"]; `movie render plan.json --streaming [GB]`; rotation.axis may be
    a world direction ([x, y, z]). Test: frames after the first load under half the first frame's pages.
  - Objects: trace_obj reads the objects' own copy of the image, not the volume or its pages; left as documented.
  - 9 Dec, the end to end through a fresh service on port 7312 (LADAF-2021-17 heart, 'Cinematic: heart', black
    background, 128 spp, level 4 whole on the GPU, levels 0-3 as pages; the GPU shared with other jobs):

    | View | Size | Find | Render | Pages asked | Resident | Tiles | Misses | GPU peak |
    |---|---|---|---|---|---|---|---|---|
    | heart_cut_wide | 2880 x 3840 | 205 s (8 rounds) | 1177 s | 1,176,304 | 572,265 | 1 | 140 | 11.7 GB |
    | heart_cut_close | 3840 x 2160 | 253 s (24 rounds, not settled) | 269 s | 679,429 | 712,800 (full) | 1 | 67,442 | 11.1 GB |
    | heart_surface_close | 3840 x 2160 | 525 s | stopped at 4129 s, tile 12 of 12 | - | - | 12 | - | 11.4 GB |
    | heart_surface_close, half | 1920 x 1080 | 70 s (10 rounds) | 129 s | 333,879 | 107,336 | 1 | 7,599 | 9.2 GB |
    | heart_surface_wide, half | 1440 x 1920 | 26 s (3 rounds) | 328 s | 523,995 | 288,205 | 1 | 0 | 9.1 GB |

    Pools: 8 GB (712,800 slots) for the first three, 6 GB (537,920) for the half-size pair. heart_cut_close's find
    used its 24 rounds still finding pages with the pool full, and its samples then wanted 67 k pages it did not
    have: from this, a find that ends unsettled while the pool has fewer free slots than 0.1 of the pages it asked
    for (renderer.TAIL_ROOM) sends the still to tiles. heart_surface_close at full size was drawn in 12 tiles and
    stopped by the script's own limit (60 min after its find) on its last tile; a cancelled still kept nothing then.
    Now a still stopped part way saves `<name>_partial.png` (its finished tiles and the tile it was sampling) and
    says `partial` (test_a_cancelled_still_keeps_what_it_has_as_a_partial_png,
    test_a_still_stopped_in_its_second_tile_keeps_its_first_tile_and_the_samples_it_has), and a cancel is honoured
    between a find's rounds (the full-size heart_surface_wide took 10 min to stop inside its find).
  - 9 Dec, the turning heart. One turn about the world axis [0, 0, -1] (the up vector of heart_surface_wide), 75
    frames at 15 fps, framed as heart_surface_wide, `movie render --streaming`.
    At 1920 x 1080 the camera is 306 mm away with a 30 degree view: 0.152 mm a pixel, so level 4 (0.128 mm, at
    least 0.7 of the footprint) is already the finest level the pixels justify and no frame asks for a page (75
    frames at 128 spp in 1646 s, 22 s a frame: heart_turn_level4.mp4). Streamed at 3840 x 2160 (0.076 mm a pixel,
    level 3, 0.064 mm), 64 spp: frames 1 and 26 (a fresh pool) 281 s and 265 s, loading 228 k and 198 k pages;
    the other 73 frames: median 126 s (quartiles 85 and 146 s, 69 to 367 s), finds 37 s mean (16-72 s), pages
    loaded a frame median 3.7 k (0.7 to 6.3 k: about 1.5 % of frame 1's), misses about 300 pages a frame (read a
    level coarser). Frame 18 was drawn in 21 tiles (587 s, 420 s finding) and frame 26 began to tile: the
    unsettled-find rule above had no room test then, and a movie frame asks only for the pages not on the GPU (about
    10 k), so 0.2 % of them (about 20 pages a round) is below what the rare paths keep finding; with the room test
    (test_frames_in_a_row_whose_pages_fit_are_drawn_in_one_pass_though_their_finds_do_not_settle) the movie went on
    from frame 26 (`--from-frame`, new) and no frame tiled again. Frame 37 (367 s) took its samples three times
    over (pages its samples missed loaded each time). The restart first failed to open (out of memory: the
    other jobs had grown to 35 GB of the 48 GB) and went on with a 6 GB pool. The renderer's denoiser fades out by
    12 samples, so the 64-spp frames are not denoised.
  - Open: misses of about 300 pages in most movie frames are above the retry threshold (2 % of the frame's newly
    asked pages, about 200) and are read a level coarser; the find's 0.2 % settle rule counts only newly asked pages,
    so later movie frames take 15-24 rounds (a quarter to a third of a frame's time).
  - Efficiency, 9 Dec (measured on the LADAF-2021-17 heart, RTX A6000):
    - Denoiser: OIDN (`pyoidn`, denoise.py) on the GPU at any sample count, guided by the albedo and normal where each
      ray first scatters (summed with the samples, kernels ADD_AUX; prefiltered for stills and movie frames). Against
      1,024 plain samples at 960 x 540: 16 denoised 32.7 dB (both shots), 64 plain 28.6-29.4 dB, 64 denoised 35 dB.
      16 denoised softens the finest specks; 64 denoised keeps them. 30 ms a 1080p frame, 0.15 s at 4K; the guides
      cost about 2 % a pass. Owner, 9 Dec: too aggressive (X-ray data's grain and fine structure are lost with the
      noise), so it is used only for the live view's first 12 samples, fading out as before; stills and movie frames
      are not denoised unless Smoothing (a view's denoise_strength, 0..1, default 0) asks; then the view at rest, stills
      and movies mix in that share of the denoised image, and sum the guides.
    - Skipping empty pages before reading them, from the coarse level: not done. Of the 333,881 pages the surface
      close view asks for at 1920 x 1080, 226,543 are empty, but their coarse maxima sit just under the threshold
      as the non-empty pages' do: a rule that skipped 99 % of the empty pages also skipped 49,336 of the 107,338
      non-empty ones (some up to 44 k above the threshold: thin bright structures the coarse level averages
      away); with a margin of 2,000 it skips none. The coarse level cannot tell which pages are empty.
    - Pixels taken again: the trace kernel marks pixels whose samples asked for a page (Foot.missed, smiss); once the
      pages are loaded only those pixels are sampled again, from the same random numbers (a pass over a list of
      them, P_REDO). Retries are allowed while the misses are few against the pool's free slots, not only against
      2 % of the pages asked. 2,000 listed pixels at 4K: 11 ms a pass.
    - Movie frames after the first: at most 4 find rounds (server.MOVIE_FIND_ROUNDS). 4K, 64 spp, same 7 frames,
      GPU otherwise idle: frames 2-7 before 67-71 s (find 17-21 s, 15+ rounds, 319-545 pages missed and read a level
      coarser); after 61-64 s (find 3.3-4.2 s, 0 pages missed, about 2,000 pixels taken again), with whole-frame
      redo launches then still costing about 6 s a frame, since replaced by the list (not timed again: another job
      took the GPU).
    - `detail_ratio` (a view's, `movie render --detail-ratio`): at 1.0 the surface close view at 1920 x 1080 asked
      for 128,913 pages (334 k at 0.7), held 46,985 on the GPU (107 k) and found them in 21 s (40 s).
    - Disk cache on /hdd: not moved. /hdd is a spinning disk: random 256 KB reads 8.6 ms each (29 MB/s), no faster
      than Cloud Storage here; the NVMe disk has 26 GB free.
