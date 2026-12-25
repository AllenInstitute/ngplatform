/** The Registration plugin's user guide, in Markdown: read when "About" is opened, so apart from the manifest, which loads with the page. */
export const GUIDE = `Registration places one layer, the one that **moves**, onto another, which **stays**: automatically by their brightness, by hand, from pairs of landmarks, or from a transform file. Then a tool on your own computer can bend one onto the other. Compare the two in the views, and save the transform, or the moved image.

Only 3-D layers can be moved: a 2-D section, an image with channels or a time series is not offered, and the panel says which layers it leaves out and why.

## Align
- Choose what **Moves** and what **Stays**, then **Align**. It looks for the placement where the brightness of one image best predicts the other's (mutual information), so a dark tissue in one may be bright in the other. It starts from where the layer is now, reads a level of each image of at most 256 × 256 × 256 voxels (the numbers say which), and runs in this browser. **Cancel** stops it. The result is one undo step.
- **May change**: position and angle; size too; or shear as well. Two scans of one head differ in position and angle only. When the images show different parts of the body, allowing size and shear can stretch one wrongly, so the image is then also placed by position and angle only.
- **Search**: every way round, for an image lying in any direction; or only near where it is, for one already roughly placed.
- **Before** and **Aligned** switch the layer between the two placements, each switch one undo step. When the size changed and that puts the image clearly elsewhere, there are three: **Before**, **Position, angle** and **With size**, and the panel says how many mm the last two are apart. The size is applied first only if the images match better with it away from their outlines; when they show different parts, they cannot say which is right, so look at both.
- **Match** says how well one image's brightness predicts the other's, from 0 (not at all) to 1 (fully). It gives no error in mm, and a better match is not proof of the right place: compare the images in the views. **Two searches** says how far apart a second search, from another start, ended.
- When the images overlap too little, have nothing to do with one another, or match about as well in another place, the layer stays where it was and the panel says why. Place it roughly by hand or from a few pairs, then align again near where it is.
- Images only: labels are placed by hand, from pairs, or by following their image (**Apply to all visible volumes**).

## Bend
- After **Align**, bends the image that moves onto the one that stays, place by place. A tool installed on this computer does it, through the runner: ANTs, or chunkreg, which works piece by piece and suits large images. Add one at a terminal: \`python -m ngplatform_runner tools add ants-fit\`.
- It begins where the views show the two images, so place them first (Align, by hand, or pairs). **Bend it onto the one that stays…** asks where the warp goes, and shows its progress; **Cancel** stops it. It goes on if the panel or the page is closed.
- You get a bent layer beside the image, compared with the one that stays; the images themselves are not changed. **Look at**, under Check, goes between the image as it was placed and as it is bent. **Take off again** removes the layer; the warp file stays.
- Pairs marked before are not used by the fit, so they judge it: the panel says how far apart they were and are. A few pairs on small features inside, not on the outline, say more than how alike the images look: a fit can make two images alike by bending tissue where it does not belong. Look also at how far it bends and whether it folds, under Warp file.
- To take labels, tracts or points along, or the atlas's labels back (**The other way round**), use **Warp file** below: it holds the new warp.
- **Template from several images** makes the average of several images, each bent onto it: the common shape of a group. The images begin where the views show them. **Show each image bent** then adds each one bent onto the template.
- The two images must be on this computer, as NIfTI or OME-Zarr with one channel. elastix is not offered.

## Check
- **Blend** shows both at once, **Squares** alternates them as a checkerboard, and **Wipe** has the image that moves left of a line and the one that stays right of it: drag the line in a view, or move it with the arrow keys. Edges both images show should run on across the squares or the line. **Off**, or turning the plugin off, draws them as before.

## By hand (as Freeview's Transform Volume)
- **Edit in views** drags the layer's box in the 2-D views; **Exact values** has the same in numbers. **Rotate**, **Translate**, **Scale** or **Flip** it along X (L-R), Y (P-A) and Z (I-S): drag a slider and the layer moves with it, or type a value (any value; the sliders cover Freeview's ranges: ±180° in half degrees, the volume's size either way, scale 0.5 to 2).
- Rotations turn about the centre of the volume or the cursor (the views' centre), chosen before turning; flips turn about the same point and scaling about the volume's centre. As in Freeview, the volume is flipped, then scaled, then turned about X, Y and Z in that order, then translated.
- **Move centre to cursor** translates the volume's centre to the views' centre. **Restore to original** puts back the transform the layer had before registering. **Apply to all visible volumes** moves every other visible image and segmentation with it (cleared, they go back).

## Straighten
- As Freeview's landmarks: mark four points at the views' centre (**#1 here** to **#4 here**), choose where the lines go, then **Straighten**: the line #1 → #2 is turned onto one axis (the AC to the PC onto P → A, say) and #3 → #4 as near another as it can, about the volume's centre.

## Marking landmark pairs
- **Place pairs**: click a feature in the fixed data, then the same feature in the moving layer, and so on (as BigWarp's landmark mode), until **Stop placing**. Or point at a feature in the fixed data and press **Alt+F**, and at the same feature in the moving layer and press **Alt+M**. Pairs match in the order they are marked. (Without a mouse over the views, the views' centre is used.)
- Landmarks show in the views as numbered points: drag one to move it (its pair is fitted again); its card goes to the pair or removes it.
- Moving points are kept in the moving layer's own coordinates, so they stay on its features however it is moved. Drag a point in the *landmarks (fixed)* or *landmarks (moving)* layer to move it; its pair follows. Each pair's target button goes to it.
- **Translation** (1 pair or more), **rigid** (3), **similarity** (3: rigid and one scale) or **affine** (4, not all in a plane). Rigid and similarity never mirror (Horn's quaternion method); affine is least squares. Fits are in millimetres, whatever the voxel sizes. A fit replaces any moving by hand, which then starts again from it.
- With **Live** on, the layer moves with every pair; otherwise **Apply**. Each pair's error (the distance, after the fit, between its moving point and its fixed point) and the RMS and largest show how good the fit is; untick a pair to leave it out.
- **Warp through the pairs** adds a new layer: the moving image bent so each fixed point lands exactly on its pair, smoothly between (a thin-plate spline; four pairs or more, not all in one plane). It is computed as you view it, nothing is written, and its link carries the pairs. The moving layer stays as it was.

## Transform files
- **Save transform**: the layer's new placement relative to its file's, moving to fixed RAS millimetres: FreeSurfer LTA (RAS to RAS, with both volumes' geometry, as Freeview's Save Reg, so \`mri_vol2vol --lta\` and \`lta_convert\` take it alone; the fixed volume is the grid chosen under Moved image, else the moving one), ITK / ANTs (\`.txt\`) or a plain 4 × 4. When a volume's geometry cannot be read, it asks before saving an LTA without it.
- **Import…** reads any of these (and Freeview's VOX to VOX LTAs), MNI \`.xfm\` (FreeSurfer's \`talairach.xfm\`), ANTs' binary \`.mat\` (\`0GenericAffine.mat\`), FreeSurfer \`register.dat\` (tkregister, bbregister) and FSL FLIRT \`.mat\`. The last two are relative to both images' voxel grids: they are read against the image that stays, or the one chosen under **Onto the grid of**.

## Warp files
- **Open warp files…** reads the bending another program found between two images. ANTs: choose \`1Warp.nii.gz\` and \`0GenericAffine.mat\` together, or the composite \`.h5\`. FSL: FNIRT's coefficients (\`--cout\`) or a field (\`--fout\`, \`convertwarp\`); its millimetres are along the voxels of the images, so choose the image that was moved, and for coefficients the one that stayed. SPM: \`y_….nii\`. FreeSurfer: \`.m3z\`, or a warp as \`.mgz\`. The panel says how far it bends, and whether it folds anywhere.
- **Add warped layers** puts a warped layer beside each one ticked, starting from where that layer is now. Images, labels, and precomputed meshes, skeletons and annotations are bent as you view them, nothing written. Tracts, surfaces, neurons, points and drawn annotations are copied, with every point moved. A box becomes the box round its moved corners.
- **The other way round** takes layers of the image that stayed (its labels, an atlas) onto the image that moved.
- **Or an address**: an OME-Zarr transformation on a server, for layers bent as you view them.
- Tools that read an image's voxels (aligning, filters, segmentation, saving) do not take a layer bent as you view it, for its voxels are elsewhere than it shows them. The copies and the warp last for this visit: open the files again next time.
- Read against each program's own answer for 1,000 places in one head: within 0.0002 mm for ANTs, FSL, SPM 12 and FreeSurfer. That says the files are read rightly, not that the program found the right bending: look at both images (**Check**, with the warped layer as the one that stays).
- Not read: ANTs' \`1InverseWarp\` (open \`1Warp\` and tick the other way round), warps in 2-D, FNIRT's cosine coefficients, TOPUP's and NiftyReg's files. A surface or a table on a server is moved from its own file, not its store.

## Saving the image
- **Save image…**: the moving image as NIfTI (\`.nii.gz\`, \`.nii\`), FreeSurfer (\`.mgz\`, \`.mgh\`) or OME-Zarr, on this computer. **Resampled** moves the voxels into a grid (its own, its own enlarged to hold all of it, or another image's: onto the grid of), nearest neighbour, trilinear or cubic, as Freeview's Save Volume As; labels are always nearest neighbour. **Unchanged** keeps the voxels and writes the new placement in the header (OME-Zarr 0.6's affine when it turns).
- Into a file or folder chosen here (Chrome and Edge), the full resolution is written in slabs or blocks, however large. A download instead takes the finest level whose save fits in 512 MB of memory (cubic needs about eight bytes more a voxel than trilinear), and one that would need more than 2 GB is refused, with what to do instead. **Cancel** stops a save and removes the OME-Zarr folder it had started.
- OME-Zarr is written into a folder you choose (in Chrome and Edge), else downloaded as a zip.

After Freeview's Transform Volume tool (FreeSurfer), the landmark registration of Neuroglancer by Forrest Collman and Sean Martin, and [ngtools](https://github.com/neuroscales/ngtools) by Yaël Balbastre.`;
