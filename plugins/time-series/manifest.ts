/**
 * The time series plugin's manifest: the time course of the voxel at the
 * crosshair in an image with a time axis, pinned voxels and regions beside
 * it, playing through time, and a map of the voxels whose curves change
 * alike.  Its code is ./plugin.ts.
 */
import type { Manifest } from "@ngplatform/sdk";

export const TIME_SERIES_PANEL = "timeSeries.panel";

export const TIME_SERIES_MANIFEST: Manifest = {
  id: "org.ngplatform.time-series",
  name: "Time series",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Plots the time course of the voxel at the crosshair in an image with a time axis (a 4-D NIfTI, OME-Zarr with t), keeps pinned voxels and region means, plays through time, and maps how closely every voxel's curve follows a chosen one or stimulus blocks; on a surface with a CIFTI time series, the vertex under the mouse, pinned vertices and the mean (with its SD) over a parcel.",
  license: "Apache-2.0",
  activation: ["onStartup"],
  contributes: {
    panels: [{ id: TIME_SERIES_PANEL, title: "Time series", slot: "bottom", order: 50, minSize: 280 }],
    commands: [
      { id: "timeSeries.pin", title: "Time series: pin the voxel (or vertex) under the mouse, or at the crosshair", group: "Time series" },
      { id: "timeSeries.play", title: "Time series: play or pause", group: "Time series" },
      { id: "timeSeries.pinParcel", title: "Time series: pin the mean over the parcel of the vertex under the mouse", group: "Time series" },
      { id: "timeSeries.saveCsv", title: "Time series: save the plotted series as CSV", group: "Time series" },
    ],
    keybindings: [
      { key: "alt+p", command: "timeSeries.pin" },
      { key: "alt+shift+p", command: "timeSeries.play" },
      { key: "alt+shift+m", command: "timeSeries.pinParcel" },
    ],
    appState: { key: "timeSeries", version: 1 },
  },
};
