/**
 * The records of what the shell itself saves (Export as…, Capture), made as
 * the plugins' are (src/sdk/record.ts).  Loaded when something is saved.
 */
import type { RecordContext } from "../sdk/record.js";
import { decodePipeline, pipelineCode } from "../virtual/computed.js";
import type { Workbench } from "./workbench.js";

export { type ImageUse, makerText, makeRecord, pngWithRecord, recordAttributes, recordName, recordText, saveRecord } from "../sdk/record.js";

/** Where records look the scene's images up, and say they were saved. */
export function recordContext(wb: Workbench): RecordContext & { log: { info(message: string): void } } {
  const { engine } = wb;
  return {
    viewer: {
      layerSpec: (name) => engine.layerSpec(name),
      layerBounds: (name) => engine.layerBounds(name),
      renderedLevel: (name) => engine.renderedLevel(name),
    },
    workspace: {
      local: { locate: (url) => (wb.localData.parse(url) === undefined ? undefined : { writable: false }) },
      computed: {
        pipelineOf: async (source) => {
          const code = pipelineCode(source);
          return code === undefined ? undefined : decodePipeline(code).catch(() => undefined);
        },
      },
    },
    log: { info: (message) => wb.log.add(message) },
  };
}
