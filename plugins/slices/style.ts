/** Slabs and curves' own styles: only what the app's shared parts do not give, in the app's tokens. */
export const STYLE = `
.dock-pane.sc-host { height: 100%; }
.sc { display: grid; grid-template: minmax(0, 1fr) / 260px minmax(0, 1fr); gap: 14px; height: 100%; min-height: 0; }
.sc-form { display: grid; gap: var(--sp-3); align-content: start; overflow: auto; min-height: 0; }
.sc-form .row .field { flex: 1; min-width: 0; }
.sc-side { border-left: 1px solid var(--line); padding-left: 14px; min-width: 0; min-height: 0; display: flex; flex-direction: column; gap: var(--sp-2); }
.sc-picture { flex: 1; min-height: 0; overflow: hidden; }
.sc-canvas { display: block; cursor: crosshair; background: var(--hover); }
.sc-told { flex: none; min-height: 18px; margin: 0; }
.sc-mark { position: absolute; left: -6px; top: -6px; width: 12px; height: 12px; box-sizing: border-box; border: 2px solid #fff; border-radius: 50%; outline: 1px solid #000; pointer-events: none; }
`;
