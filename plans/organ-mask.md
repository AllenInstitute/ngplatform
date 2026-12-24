# Mask the organ: a 3-D mask from MobileSAM

*Written 2026-12-22. The mask, its corrections and the boxes are built (`organ_*.ts` in `plugins/segmentation/`), on the
local `dev` branch. So is its first use, an image shown through the mask in sections and renders (`mask*.ts`). The saved
copy is not. Test scripts and pictures:
`~/renders/organ_mask_2026-12-22` (outside the repository).*

**Decided 2026-12-22**: everything here runs in the page (WebAssembly or WebGPU), with no runner and no render computer.

**Goal**: one 3-D mask of the whole organ, at an image level the user chooses, with nothing drawn in the usual case.
It leaves the background out of renders and out of a smaller saved copy.

**Why it can be cheap.** MobileSAM has two halves. The encoder reads a section (slow, about 0.8 s on the CPU here). The
decoder turns a prompt into a mask (fast). The encoding does not depend on the prompt, so each section is encoded once
and prompted as often as needed. The decoder also takes an earlier mask as a prompt; the plugin does not use that today.

## The pipeline

1. **Read** the working level: about 150-200 voxels along the longest side (about 1 mm for a brain).
2. **Set the contrast.** Black = the jar medium's median value, white = the 95th percentile of the tissue.
3. **Rough start, no model.** Voxels brighter than 35 % of the way from medium to tissue, inside 0.93 of the scan's half
   width; opened by two voxels; pieces over 5 % of the largest kept; holes filled. It only says where to look.
4. **Encode** 24 sections in each of the three directions, within the rough start's bounds. Once.
5. **Pass.** For every encoded section, cut the current 3-D mask there and prompt the decoder with: the box round the
   cut, a click at its deepest point, and (from the second pass) the cut itself as the earlier mask.
   - Refuse a section whose mask is under 8 % of its box, or is darker than the rest of the box: it took the medium.
   - Put the decoder's scores (not yes/no) back in the volume, linear between sections, one volume a direction.
   - Average the three volumes and smooth lightly. Above zero is the new 3-D mask; small pieces dropped, holes filled.
6. **Repeat** step 5 from the new mask. Two passes are enough from a good start; four were run in the test.
7. **Keep tissue** (on by default; next section).
8. **Write** the mask at the user's **Mask level**, resampled so that a finer level gets a smooth edge.

The model is 2-D; the 3-D comes from step 5. Every section is prompted from a mask that all three directions made, so a
section that goes wrong is outvoted and prompted correctly in the next pass, instead of misleading its neighbour.

## Keep tissue

Cutting tissue is worse than keeping background, so the mask is loosened after the last pass:

1. **Lower the score cut** from 0 to -2 (MobileSAM's scores, held within -8 to 8).
2. **Add attached tissue**: voxels brighter than the medium, joined to the mask through such voxels, within 5 mm.
   "Brighter" is 4 times the medium's own spread above its median, held within 12-35 % of the way to tissue.
3. **Add separate pieces** within 15 mm of the mask that are over 0.2 % of its size and do not touch the image's sides.
4. **Add a margin** of 1 mm, or one working voxel if larger, then fill holes. Where a jar wall is in view, stop at 0.93
   of the scan's half width.

**Decided 2026-12-22**: the owner looked at both outlines and chose Keep tissue (the green line in
`mobilesam_3d_conservative.png`). It is the default for renders and saved copies alike. One control changes it: **Tight /
Keep tissue / Extra margin** (shown as Tighter, Keep tissue and Wider; steps none / 1-4 / 1-4 with 3 mm). Tight is there if a rim of medium shows in a render.

Tested on the same nine scans (lung from five boxes). "Bright tissue cut" is the share of clearly tissue-bright voxels
within 15 mm of the mask that it leaves out. Step 2 adds voxels by brightness too, so the "after" figure is low partly by
construction: the pictures are the real check. "Chunks left out" are the finest level's chunks holding no mask.

| Organ | Bright tissue cut, before -> after | Background added, % of the mask | Chunks left out, before -> after |
|---|---|---|---|
| Brain | 0.3 -> 0.0 % | 10 | 67 -> 64 % |
| Kidney | 3.3 -> 0.0 % | 18 | 71 -> 66 % |
| Spleen | 3.7 -> 0.1 % | 19 | 57 -> 49 % |
| Liver | 2.6 -> 0.0 % | 17 | 80 -> 76 % |
| Placenta | 14.0 -> 2.7 % | 35 | 86 -> 79 % |
| Prostate | 3.3 -> 0.0 % | 29 | 74 -> 67 % |
| Testis | 5.1 -> 0.0 % | 32 | 71 -> 60 % |
| Uterus | 4.4 -> 0.0 % | 23 | 74 -> 67 % |
| Lung | 12.6 -> 0.6 % | 15 | 73 -> 68 % |

"Background" there includes dim tissue, so it is an upper limit. Still cut: the thin dim wall of the sac beside the liver,
and faint wisps at the placenta. A fixed margin alone (3 mm) added up to 66 % and still cut the placenta's end.

**An image whose background was already taken away.** Where the image is exactly 0 all round the mask (99.5 % of the
voxels more than 6 working voxels from it), there is no medium to measure, and every value but 0 near the mask is
tissue. Before this the fixed threshold cut the dim outer cortex of a skull-stripped brain. MNI152 T1 at 1 mm (0 outside
the brain), Keep tissue, against all voxels above 0:

| | Brain left out | FreeSurfer's labels left out | Background added | Dice |
|---|---|---|---|---|
| Before | 6.30 % | 1.75 % | 0.9 % | 0.963 |
| After | 0.04 % | 0.04 % | 4.6 % | 0.977 |

The same brain moved and with another contrast (`t1_moved`) was not changed: 0.0014 % left out, 6.0 % added.

## When the automatic start is wrong

- **How the app knows**: how well the three directions agree after the first pass. It was 0.69 for the one failure (the
  lung) and 0.92-0.96 for the eight others. Below 0.9 the app asks for boxes. One failure is too few to fix that number.
- **Boxes**: the user drags a tight box in five sections along one direction. The first pass then uses that direction
  only, with box edges interpolated between the five; later passes are as above.
- **Correcting any result**: a click (or a box) says "this piece": the model outlines it in that section, it is followed
  in 3-D in sections of its own, and it is added to the mask or (with Shift) taken away. Nothing else changes. The first
  design, one more pass with the click as a prompt, was built and dropped: told "this whole organ but not that point",
  the model shaved the edge of a piece and left the rest.

One 3-D box instead of five was tried. It worked for the brain and the liver and failed where the scan is cropped close
to the organ, because the box is then the whole image.

## Test (before Keep tissue)

Nine Human Organ Atlas scans; the plugin's own MobileSAM files, run in Python on the CPU. There is no hand-drawn
reference. Agreement is Dice (1 = identical) with a brightness-threshold mask that has its own errors: it includes the
jar's base in the kidney and spleen and the jar's wall in the placenta, so a lower number there is partly its fault.

| Organ | Nothing drawn | Five boxes | In the pictures (nothing drawn) |
|---|---|---|---|
| Brain | 0.98 | 0.92 | good, cortex and cerebellum in |
| Liver | 0.97 | 0.95 | good; the attached tissue at the side left out |
| Prostate | 0.93 | 0.93 | good; edge slightly tight in places |
| Uterus | 0.92 | 0.90 | good; a small separate piece left out |
| Testis | 0.91 | 0.92 | good; thin attached tissue left out |
| Spleen | 0.89 | 0.87 | good, jar base left out; a small separate piece left out |
| Kidney | 0.84 | 0.82 | good, jar base left out; some vessels missed |
| Placenta | 0.75 | 0.72 | mostly good; one end cut in the middle section |
| Lung | fails | no reference | nothing drawn: about half; five boxes: most of it, some of the base cut |

- Time an organ: 54-62 s to encode with nine running at once (31 s with two), then about 4 s a pass.
- **Not fully automatic in the test**: the sections' range, and the contrast for all but the placenta and testis, came
  from the bounds of the brightness mask. In the app both come from the rough start.
- The five boxes were taken from the brightness mask, and the lung's by eye. No user has drawn any.
- Not tested: time in the browser, corrections, the colon, a finer Mask level.

## Test of what is built

The plugin's code on the same nine scans, against the outlines the owner approved (Dice; the approved masks came from the
Python test, so this checks the port, not the truth). Contrast and sections now come from the rough start alone.

| Organ | Dice | Organ | Dice |
|---|---|---|---|
| Brain | 0.986 | Testis | 1.000 |
| Kidney | 0.994 | Uterus | 0.998 |
| Liver | 0.996 | Spleen | 0.990 |
| Placenta | 0.996 | Lung, five boxes | 0.977 |
| Prostate | 0.998 | Lung, one click on the missing part | 0.90 |

- Lung with nothing drawn: the directions agreed to 0.76, so the card warns, as it should.
- In a browser (headless Chromium, WebAssembly, no cross-origin isolation): brain 0.986, placenta 0.994, lung from boxes
  0.976, saved and compared. 63-75 s on a 64-core machine (6 workers), 93 s on 8 cores. On 4 cores the test was stopped
  at 160 s with 66 of 72 sections encoded: about 3 minutes.
- A mark took 8-27 s there: the first in a place encodes a few sections, later ones less.
- Not tested: WebGPU, the colon (several pieces), an image with tissue darker than its surroundings, other modalities.

## Limits

- MobileSAM's mask is 256 x 256 over a section: about 0.6 mm for the brain. A finer Mask level has a smoother edge, not
  a more exact one. Tiles along the edge at the finer level could sharpen it (not tested).
- 24 sections a direction leaves about 6-7 mm between them in the brain. A "Fine" setting encodes every section.
- Very thin, dim tissue can still be left out. Look at the mask before saving a copy.
- Tissue is assumed brighter than the medium; a "tissue is darker" switch reverses it.

## Renders: the image shown through the mask

Built 2026-12-22, as Freeview does it: the mask is put on the image's own layer (**Use as a mask**). The layer reads a masked
OME-Zarr made in the page (`masks.ts`, `mask_worker.ts`), so sections and every browser render get it, and the renderer
needed no second test of what is empty. The render computer refuses a masked image.

## What is left

- **Saved copy.** The page reads the image chunk by chunk and writes a new OME-Zarr folder to the user's disk without the
  chunks outside the mask, telling the saving first and never touching the original. This needs a browser that can write
  folders (Chrome, Edge), and every kept chunk passes through the user's connection: for the 3.9 TB brain that is about
  2 TB, so in the page it suits coarser levels or smaller scans. **Left out for now** (owner, 2026-12-22).
