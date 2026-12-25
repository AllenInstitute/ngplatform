/** The Outside tools plugin's user guide, in Markdown: read when "About" is opened, so apart from the manifest, which loads with the page. */
export const GUIDE = `Some work is best done by a program somebody else wrote and tested. This panel runs such programs on an image, on your own computer, and adds the result as a layer.

## Before the first run
1. Start the runner on this computer and pair it (**Settings › Compute**).
2. Install a tool at a terminal: \`python -m ngplatform_runner tools list\` names those there is a description for, and \`python -m ngplatform_runner tools add synthseg\` adds one. It shows the tool's licence and terms and asks whether you accept them.

Only tools installed this way are offered. The page sends a tool's name and settings, never a command.

## Running one
Choose the **tool** and the **image**. An image opened from a file on this computer has to be found once under the runner's folders, because the browser does not tell the page where it is. An image read from the web must be saved to this computer first.

If the tool has to know which way the image points and the image does not say (an OME-Zarr image, usually), say it: a tool that takes left for right gives an answer that looks sound and is wrong.

Set what there is to set, press **Run…** and choose where the result goes. The job is listed in **Activity** too, with its log. It carries on if you close the page.

If the tool can use a graphics card, **Runs on** offers the working ones, with how much of their memory is in use: on a shared computer, take one that nobody is using.

Tools that bend one image onto another (ANTs, chunkreg) are in the **Registration** plugin, which knows where the two images lie.

## Microscope makers' files
A browser cannot read \`.czi\`, \`.nd2\`, \`.lif\`, \`.oir\` or \`.vsi\`. The tools \`microscope-files\` and \`bio-formats\` copy one picture of such a file into an OME-Zarr image. Values, channel names, colours and the voxel size are kept. The run's log lists the pictures in the file; **Which picture of the file** chooses one.

## The result
A scan in NIfTI gives a NIfTI, in the same place. A store gives a store. Labels are shown as a segmentation, with their names when the tool uses a table the app knows.

Read what the tool is **made for**. Most were trained on one kind of image and answer on any other as well, without saying that the answer is wrong.`;
