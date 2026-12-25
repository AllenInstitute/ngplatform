# Outside tools

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the **Outside tools** panel ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/tools)

Tools that bend one image onto another (`ants-fit`, `chunkreg-fit`, `ants-template`) are added the same way and used in the
[Registration](registration.md#bending-one-image-onto-another) panel.

Runs a program somebody else made on an image, on your own computer, and adds the result as a layer. The page sends the
tool's name and your settings, never a command, and only tools you installed at a terminal are offered.

## Before the first run

1. Start the [runner](../guide/local-jobs.md) and pair it. The Python its jobs run with needs the block runner, which runs the tools.
2. In a terminal, see what there is a description for, and add one:

    ```
    python -m ngplatform_runner tools list
    python -m ngplatform_runner tools add synthseg
    ```

    It shows what the tool is for, its licence and its terms, asks whether you accept them, and looks for the program. It does not
    install the program itself: it says where to get it.

    To see that a tool works on this computer, run it on a small made picture whose answer is known:

    ```
    python -m ngplatform_runner tools test stardist-nuclei
    ```

| Tool | What it does | You need |
|---|---|---|
| `synthseg` | Labels the regions of a whole brain in a head scan of any contrast | FreeSurfer 7.4 or later, and its licence |
| `synthstrip` | Finds the brain in a head scan | FreeSurfer 7.3 or later, and its licence |
| `stardist-nuclei` | Labels nuclei, one section at a time | Nothing: it makes a Python environment of its own (about 2 GB) after you say yes |
| `microscope-files` | Converts Zeiss `.czi`, Nikon `.nd2`, Leica `.lif` and Imaris `.ims` files to OME-Zarr | Nothing: it makes a Python environment of its own (0.5 GB) after you say yes |
| `bio-formats` | Converts Olympus `.oir` and `.vsi` and many other formats to OME-Zarr | [Bio-Formats' command line tools](https://github.com/ome/bioformats/releases) (`bftools.zip`) on the `PATH`, and Java |

## Running one

1. Choose the tool. Read what it is **made for** and **not for**: most tools answer on any image, and do not say when the answer is wrong.
2. Choose the image. One opened in the browser from a file has to be found once under the runner's folders, since the browser does not say
   where a file is. One read from the web must be saved to this computer first.
   Tools read NIfTI and OME-Zarr images of one channel. For a TIFF, a DICOM scan or an image of several channels, write what you
   need first: in the **Layers** panel, the row's **⋯ → Export as…**, and choose the channel.
3. If the panel asks which way the image points, say it. A NIfTI scan states this itself; most OME-Zarr images do not. A tool that takes left
   for right gives labels that look sound and are on the wrong side.
4. For a tool that can use a graphics card, choose where it **Runs on**. The memory in use is given with each card: on a shared computer,
   leave a card to whoever is using it.
5. Press **Run…** and choose where the result goes. The run is also in the **Activity** dock with its log, and carries on if you close the page.

## Microscope makers' files

A browser cannot read these (but for Imaris `.ims`, which also opens directly), so a tool on your computer copies them into an OME-Zarr image, which then opens at any size.

1. Choose **Microscope files to OME-Zarr**, or the one by Bio-Formats, and under **File** choose the file.
2. A file may hold several pictures: scenes, stage positions, the images of a project. The run lists them in its log. **Which picture of the file** says
   which one is converted, the first unless you change it.
3. Press **Run…** and choose the folder to write.

Values are copied as they are. Channel names, their colours, the voxel size and the time between frames are kept; where the file does not
say how large its pixels are, the log says so. The stage's position and other settings of the microscope are not kept, so keep the original. A Zeiss scene that
was taken in tiles is put together by Zeiss's own reader. Bio-Formats needs free disk space for a copy, which is removed at the end.

Checked on public files of each kind against Bio-Formats 9.0.0: the same values, channels and voxel sizes for `.czi`, `.nd2`, `.lif` and `.ims`. For
`.oir` and `.vsi` Bio-Formats is itself the reader, and the copy equals what it gives.

## The result

A NIfTI scan gives a NIfTI in the same place, voxel for voxel what the tool gives when you run it yourself. An OME-Zarr image gives an OME-Zarr.
Labels are shown as a segmentation, with their names when the tool uses a table the app has. A file `NAME.made.json` beside a NIfTI result says
which tool made it, from what, with which settings, and the command that makes it again.

## A tool of your own

A tool is one JSON file. Its format is at the top of the block runner's `tools.py`. Check it with `blocks tools check FILE.json`, then add it with
`python -m ngplatform_runner tools add FILE.json`.
