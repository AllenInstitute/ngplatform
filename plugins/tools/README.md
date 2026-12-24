# Outside tools

Runs a program somebody else made (SynthSeg, SynthStrip, a trained network) on an image, on the person's own computer,
and adds the result as a layer. Nothing is offered that the computer's owner has not installed at a terminal.

| File | What |
|---|---|
| `manifest.ts` | The panel and its guide |
| `form.ts` | Which images can be used, a setting's value as the card takes it, the direction of an image that does not say, the job's arguments. No page, so tested on its own |
| `plugin.ts` | The panel: the tool with its licence and terms, the image, the settings drawn from the card, the runs with their progress. What is chosen is kept while the app is open and in no link, since it names files on this computer |
| `tests/` | The form, and the panel against a stand-in runner |

How it works together:

- A **card** (one JSON file) describes a tool. The cards and what runs them are the block runner's (`blockrunner/tools.py`).
- `python -m ngplatform_runner tools add NAME` installs one at a terminal, after showing its terms (`runner/ngplatform_runner/toolbox.py`).
- `ctx.runner.tools()` gives the installed ones; `ctx.runner.start("tool", {tool, input, output, settings, orientation?})` runs one.
  The runner takes only an installed name, paths under its folders and settings; the job checks each setting against the card.
- The result's `show` and `names` come from the card: labels become a segmentation layer with a lookup table's names.
