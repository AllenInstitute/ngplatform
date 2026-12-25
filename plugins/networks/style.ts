/** The networks' own styles: only what the app's shared parts do not give, in the app's tokens. */
export const NETWORKS_STYLE = `
.nw-view { position: relative; width: 100%; height: 100%; overflow: hidden; background: #000; color: var(--view-ink-text); font-family: var(--ui); }
.nw-view > canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
.nw-canvas { touch-action: none; cursor: grab; }
.nw-canvas:active { cursor: grabbing; }
.nw-canvas.nw-on { cursor: pointer; }
.nw-canvas.nw-cross { cursor: crosshair; }
.nw-canvas:focus-visible { outline: 1px solid var(--text); outline-offset: -1px; }
.nw-over { pointer-events: none; }
.nw-card, .nw-legend { position: absolute; background: var(--ink-2); color: var(--text); border: 1px solid var(--line); padding: var(--sp-2) var(--sp-3); font-size: var(--fs-body); }
.nw-card { pointer-events: none; max-width: 280px; z-index: 2; }
.nw-card dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0 var(--sp-3); margin: var(--sp-1) 0 0; }
.nw-card dl:empty { display: none; }
.nw-card dt { color: var(--muted); }
.nw-card dd { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--mono); font-size: var(--fs-caption); }
.nw-legend { left: var(--sp-3); bottom: var(--sp-3); display: grid; gap: var(--sp-1); min-width: 110px; max-width: 45%; max-height: 45%; overflow: auto; box-sizing: border-box; }
.nw-legend:empty { display: none; }
.nw-name { display: flex; align-items: center; gap: var(--sp-2); padding: 0 var(--sp-1); border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; min-height: 21px; }
.nw-name:hover { background: var(--hover); }
.nw-name[aria-pressed="true"] { outline: 1px solid var(--text); outline-offset: -1px; }
.nw-swatch { width: 10px; height: 10px; flex: none; }
.nw-rest { color: var(--muted); }
.nw-sizes { display: flex; align-items: center; gap: var(--sp-2); font: var(--fs-caption) var(--mono); }
.nw-dot { border-radius: 50%; border: 1px solid currentColor; flex: none; box-sizing: border-box; }
.nw-tools { position: absolute; right: var(--sp-3); top: var(--sp-3); display: flex; gap: var(--sp-1); }
.nw-tools .btn { background: var(--ink-2); }
.nw-wrap { flex-wrap: wrap; }
.nw-grow { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nw-count { margin: 0; font: var(--fs-caption) var(--mono); }
.nw-panel .btn.outline[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
.nw-more > summary { cursor: pointer; color: var(--muted); min-height: var(--ctl-h); line-height: var(--ctl-h); }
.nw-more > summary:hover { color: var(--text); }
.nw-more > .stack { padding-top: var(--sp-2); }
.nw-chart { display: grid; gap: var(--sp-1); min-width: 0; }
`;
