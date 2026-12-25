/** The DICOM plugin's manifest: read without loading its code. */
import type { Manifest } from "@ngplatform/sdk";

export const DICOM_PANEL = "dicom.panel";

export const DICOM_MANIFEST: Manifest = {
  id: "org.ngplatform.dicom",
  name: "DICOM",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Searches an archive of scans over DICOMweb, opens a series from it and sends files back; and reads DICOM reports, with the measures in them.",
  license: "Apache-2.0",
  links: [{ title: "DICOMweb", url: "https://www.dicomstandard.org/using/dicomweb" }],
  activation: ["onStartup"],
  contributes: {
    panels: [{ id: DICOM_PANEL, title: "DICOM", slot: "left", group: "Image", order: 60 }],
    commands: [{ id: "dicom.show", title: "Show DICOM: search an archive, read reports", group: "DICOM" }],
  },
};
