/**
 * The registration plugin's manifest: aligning one image to another by
 * their brightness and comparing the two, moving a layer by hand (Freeview's
 * Transform Volume), landmark pairs fitted to a transform, transform files
 * and the moved image saved.  Its code is ./plugin.ts.
 */
import type { Manifest } from "@ngplatform/sdk";

export const REGISTRATION_PANEL = "registration.panel";

export const REGISTRATION_MANIFEST: Manifest = {
  id: "org.ngplatform.registration",
  name: "Registration",
  version: "0.3.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Aligns an image to another by their brightness, by hand (as Freeview's Transform Volume) or from landmark pairs, compares the two in the views, and saves the transform or the moved image. Bends one image onto another with ANTs or chunkreg on your own computer, and layers of every kind with a warp file from ANTs, FSL, SPM or FreeSurfer.",
  links: [
    { title: "Freeview's Transform Volume (FreeSurfer)", url: "https://surfer.nmr.mgh.harvard.edu/fswiki/FreeviewGuide/FreeviewTools/TransformVolume" },
    { title: "ngtools (neuroscales)", url: "https://github.com/neuroscales/ngtools" },
    { title: "Neuroglancer: linear registration example (pull request 883)", url: "https://github.com/google/neuroglancer/pull/883" },
  ],
  license: "Apache-2.0",
  activation: [`onView:${REGISTRATION_PANEL}`, "onCommand:registration.fixedHere", "onCommand:registration.movingHere"],
  contributes: {
    panels: [{ id: REGISTRATION_PANEL, title: "Registration", slot: "left", group: "Images", order: 70 }],
    commands: [
      { id: "registration.fixedHere", title: "Registration: a fixed landmark at the mouse", group: "Registration" },
      { id: "registration.movingHere", title: "Registration: a moving landmark at the mouse", group: "Registration" },
    ],
    keybindings: [
      { key: "alt+f", command: "registration.fixedHere" },
      { key: "alt+m", command: "registration.movingHere" },
    ],
    appState: { key: "registration", version: 1 },
  },
};
