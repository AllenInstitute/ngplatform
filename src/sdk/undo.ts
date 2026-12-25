/**
 * One undo for a plugin's own edits and the workspace's: Ctrl+Z takes back
 * whichever came last, so that the two read as one history.
 */

/**
 * Which undo Ctrl+Z (or Ctrl+Y, `redo`) takes, from when the plugin's own
 * edit and the workspace's change it could undo were made (ms since 1970;
 * the workspace's from `ctx.workspace.undoSteps()`): undo takes back
 * whichever came last, and redo brings back whichever of the two undone came
 * first.  Undefined when neither can.
 */
export function chooseUndo(own: number | undefined, workspace: number | undefined, redo: boolean): "own" | "workspace" | undefined {
  if (own === undefined) return workspace === undefined ? undefined : "workspace";
  if (workspace === undefined) return "own";
  // A tie (the same millisecond) goes to the plugin's own: it is the one being worked in.
  return (redo ? own <= workspace : own >= workspace) ? "own" : "workspace";
}
