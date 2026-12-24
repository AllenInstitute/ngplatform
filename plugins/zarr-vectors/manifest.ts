/**
 * The zarr-vectors plugin's manifest: what the platform shows and switches.
 * Its code is the neuroglancer-zarr-vectors package in this folder (src/),
 * which registers the data source with Neuroglancer; ../index.ts loads it and
 * ../workers.ts its worker halves.
 */
import type { Manifest } from "@ngplatform/sdk";

export const ZARR_VECTORS_MANIFEST: Manifest = {
  id: "org.ngplatform.zarr-vectors",
  name: "Zarr Vectors",
  version: "0.3.0",
  kind: "datatype",
  enabledByDefault: true,
  description: "Opens Zarr Vectors stores in Neuroglancer, and tractograms, meshes, SWC neurons and point tables as if they were one.",
  links: [
    { title: "zarr-vectors-py (format and Python library)", url: "https://github.com/AllenInstitute/zarr-vectors-py" },
    { title: "zarr-vectors-tools (conversion and pyramids)", url: "https://github.com/AllenInstitute/zarr-vectors-tools" },
    { title: "This plugin's source", url: "https://github.com/AllenInstitute/ngplatform/tree/main/plugins/zarr-vectors" },
  ],
  license: "Apache-2.0",
};
