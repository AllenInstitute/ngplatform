# Compare labels

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the **Compare labels** tab of the Activity dock ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/compare-labels)

How well two segmentations of the same image agree, and one segmentation made from several people's. The panel is in the **Activity** dock, under **Compare labels**. The layers may have voxels of different sizes: all are read on the first one's.

A label file opens as labels when its name says so (`labels`, `seg`, `dseg`, `aseg` …), else as an image. To make it labels, choose **Show as labels** in its **⋯** menu under **Layers**.

## Score one against another
Choose the **Reference** and the one **Scored**, then press **Score**. Labels are matched by their number. Each has:
- **Dice** and **Jaccard**: how much the two overlap, from 0 (nothing) to 1 (the same).
- **Mean distance**, **95 %** and **Largest** (the Hausdorff distance): how far each border lies from the other. The largest is decided by one stray voxel; 95 % leaves out the worst twentieth.
- **Surface Dice**: the share of both borders that lies within the distance you give. Set it to how far two people's borders usually are.
- both volumes, and how much larger or smaller the scored one is.

**Show where they differ** adds a layer: orange where only the reference has a label, blue where only the other has, pink where both have, not the same one. **Save CSV** also holds sensitivity and precision.

The numbers are MONAI's and SimpleITK's. Dice is kind to large structures and hard on thin ones, so read it with the distances.

## Combine several people's
Tick the layers, choose how, and press **Combine**. The result is a layer of its own.
- **STAPLE** finds how reliable each person is for each label, and weighs their labels by it. It needs three people or more to do that well. It is the same as ITK's.
- **Most votes** counts everybody alike. Where labels tie, the voxel is left empty.

The first table says how each person did against the result, the second how much each two agree. **Add as an image** makes a map of how likely one label is at each voxel (with votes, its share of them), from 0 to 1. The Segmentation plugin can keep it with a segment and set the segment's border by it.

## How large
Up to 512 million voxels are held at once, of all the images together; the finest level that fits is chosen. Labels are kinds of tissue or structures, whose numbers mean the same in each image: the cells of two segmentations, numbered each in its own way, cannot be matched here.

## Methods
- Dice and distances: Maier-Hein and others, *Metrics reloaded*, Nature Methods 2024.
- STAPLE: Warfield, Zou and Wells, IEEE Transactions on Medical Imaging 2004; for many labels, Rohlfing, Russakoff and Maurer, 2004.
