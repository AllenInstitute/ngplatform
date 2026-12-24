# Outside tools

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the **Outside tools** panel ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/tools)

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

| Tool | What it does | You need |
|---|---|---|
| `synthseg` | Labels the regions of a whole brain in a head scan of any contrast | FreeSurfer 7.4 or later, and its licence |
| `synthstrip` | Finds the brain in a head scan | FreeSurfer 7.3 or later, and its licence |

## Running one

1. Choose the tool. Read what it is **made for** and **not for**: most tools answer on any image, and do not say when the answer is wrong.
2. Choose the image. One opened in the browser from a file has to be found once under the runner's folders, since the browser does not say
   where a file is. One read from the web must be saved to this computer first.
3. If the panel asks which way the image points, say it. A NIfTI scan states this itself; most OME-Zarr images do not. A tool that takes left
   for right gives labels that look sound and are on the wrong side.
4. Press **Run…** and choose where the result goes. The run is also in the **Activity** dock with its log, and carries on if you close the page.

## The result

A NIfTI scan gives a NIfTI in the same place, voxel for voxel what the tool gives when you run it yourself. An OME-Zarr image gives an OME-Zarr.
Labels are shown as a segmentation, with their names when the tool uses a table the app has. A file `NAME.made.json` beside a NIfTI result says
which tool made it, from what, with which settings, and the command that makes it again.

## A tool of your own

A tool is one JSON file. Its format is at the top of the block runner's `tools.py`. Check it with `blocks tools check FILE.json`, then add it with
`python -m ngplatform_runner tools add FILE.json`.
