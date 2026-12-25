# DICOM

An archive of scans over DICOMweb, DICOM reports, and the DICOM files made from labels. Opening DICOM files from this computer is
the app's own (`src/virtual/images/dicom*.ts`).

| File | What it does |
|---|---|
| `manifest.ts`, `guide.ts`, `plugin.ts`, `panel.ts` | The panel, and what the Plugins panel shows |
| `archive.ts` | DICOMweb: searches (QIDO-RS), reads (WADO-RS, the answer cut into files as it comes), sends (STOW-RS) |
| `session.ts` | The archive in use, its sign-in (kept in the tab), what was found |
| `report.ts` | A structured report as an indented list |
| `write.ts` | DICOM elements as a file (explicit little-endian, UTF-8) |
| `made_from.ts` | What a file made from a scan takes from it: patient, study, frame of reference; the scan's image each slice lies on |
| `segmentation_file.ts` | Labels as a DICOM segmentation (one bit a voxel) |
| `outlines_file.ts` | Labels as a radiotherapy structure set: outlines round each segment, holes joined to their outline |
| `report_file.ts` | Measures as an Imaging Measurement Report (template 1500) |

Segmentation saves through these (`plugins/segmentation/save_dicom.ts`). A scan's own words come from its store: the message
`{ dicom: "source" }` (`DicomSource` in `@ngplatform/sdk/dicom`).

The go-between for archives that do not let pages read them is `runner/ngplatform_runner/dicomweb_service.py`.

## What was checked against

| What | Against |
|---|---|
| Segmentations | highdicom 0.29 and dcmqi 1.5 read ours voxel for voxel, and 3D Slicer 5.12 (Quantitative Reporting); theirs are read the same here |
| Outlines | rt-utils and 3D Slicer (SlicerRT) fill ours to the same voxels, one in 8,844 apart at most in Slicer; theirs are read the same here |
| Reports | highdicom and dcmqi's `tid1500reader` |

A scan whose slices are not evenly apart is written an image at a time, as highdicom does; dcmqi does not take such a file.

Tests: `npx vitest run plugins/dicom tests/dicom.test.ts`, and `python -m unittest runner/tests/test_dicomweb.py`.
