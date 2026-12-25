/** DICOM: ./archive.ts talks to an archive, ./session.ts keeps the search, ./panel.ts shows both and the reports. */
import type { PlatformContext, PluginModule } from "@ngplatform/sdk";
import { DICOM_PANEL } from "./manifest.js";
import { renderPanel } from "./panel.js";
import { ArchiveSession } from "./session.js";

const STYLE = `
.dicom-study > summary { cursor: pointer; padding: 4px 0; }
.dicom-study[open] > .stack { padding: 2px 0 8px 14px; }
.dicom-report { max-height: 420px; overflow: auto; }
.dicom-line { padding: 1px 0; overflow-wrap: anywhere; }
`;

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const style = document.createElement("style");
    style.textContent = STYLE;
    document.head.append(style);
    const session = new ArchiveSession(ctx);
    ctx.ui.panel(DICOM_PANEL, (host) => renderPanel(ctx, session, host));
    ctx.commands.register("dicom.show", () => ctx.ui.showPanel(DICOM_PANEL));
    ctx.subscriptions.push(() => {
      session.stop();
      style.remove();
    });
  },
};
