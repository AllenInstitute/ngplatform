/** The object table's own styles: only what the app's shared parts do not give, in the app's tokens. */
export const STYLE = `
.ob { display: flex; flex-direction: column; gap: var(--sp-3); height: 100%; min-height: 0; }
.ob-bar select { height: 24px; width: auto; max-width: 220px; }
.ob-bar .ob-search { flex: 1 1 220px; min-width: 150px; max-width: 460px; height: 24px; }
.ob-count { font: var(--fs-caption) var(--mono); white-space: nowrap; }
.ob-measure { display: flex; flex-wrap: wrap; align-items: end; gap: var(--sp-3) 14px; padding-bottom: var(--sp-3); border-bottom: 1px solid var(--line); }
.ob-measure .field { min-width: 180px; }
.ob-measure .hint { flex-basis: 100%; order: 1; margin: 0; }
.ob-classes { display: grid; gap: var(--sp-2); padding-bottom: var(--sp-3); border-bottom: 1px solid var(--line); }
.ob-classes .hint { margin: 0; }
.ob-classes .row { flex-wrap: wrap; }
.ob-class { display: inline-flex; align-items: center; gap: var(--sp-1); }
.ob-class .text-input { width: 110px; height: 24px; }
.ob-swatch { width: 10px; height: 10px; flex: none; }
.ob-learnt { display: flex; flex-wrap: wrap; gap: var(--sp-1) 14px; max-height: 120px; overflow: auto; }
.ob-rows .ob-give { padding: 0; }
.ob-rows .ob-give button { width: 100%; height: 100%; padding: 0 var(--sp-2); border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.ob-rows .ob-give button:hover { background: var(--hover); }
.ob-body { display: grid; grid-template-columns: minmax(0, 1fr) 560px; gap: 10px; flex: 1; min-height: 0; }
.ob-rows { overflow: auto; min-height: 0; }
.ob-rows:focus-visible { outline: 1px solid var(--text); outline-offset: -1px; }
.ob-rows table { border-collapse: collapse; table-layout: fixed; font-size: var(--fs-body); }
.ob-rows th { position: sticky; top: 0; z-index: 1; background: var(--ink-2); color: var(--faint); font-weight: 500; text-align: left; padding: 0 var(--sp-2); height: 24px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; user-select: none; }
.ob-rows th:hover { color: var(--text); }
.ob-rows th svg { width: 12px; height: 12px; vertical-align: -2px; }
.ob-rows td { padding: 0 var(--sp-2); height: 21px; border-top: 1px solid var(--line); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ob-rows .num { text-align: right; font-family: var(--mono); font-size: var(--fs-caption); }
.ob-rows tr.ob-space td { padding: 0; border: 0; }
.ob-rows tr[data-row] { cursor: pointer; }
.ob-rows tr[data-row]:hover td { background: var(--hover); }
.ob-rows tr.ob-current { outline: 1px solid var(--text); outline-offset: -1px; }
.ob-side { overflow: auto; min-height: 0; border-left: 1px solid var(--line); padding-left: 10px; display: grid; grid-template-columns: 220px minmax(0, 1fr); gap: 14px; align-content: start; }
.ob-side div:has(> .field, > .ob-kepts) { display: grid; gap: var(--sp-3); align-content: start; min-width: 0; }
.ob-side .ob-pair { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: var(--sp-2); }
.ob-map { height: 8px; border: 1px solid var(--line); box-sizing: border-box; background-origin: border-box; }
.ob-ends { display: flex; justify-content: space-between; font: var(--fs-caption) var(--mono); color: var(--muted); }
.ob-kepts { display: flex; flex-wrap: wrap; gap: var(--sp-2); }
.ob-kepts:empty { display: none; }
.ob-plot { width: 100%; height: auto; display: block; touch-action: none; }
.ob-grid { stroke: var(--line); stroke-width: 1; }
.ob-axis { stroke: var(--line-strong); stroke-width: 1; }
.ob-tick { fill: var(--faint); font: var(--fs-caption) var(--mono); }
.ob-all { fill: var(--line-strong); background: var(--line-strong); }
.ob-found { fill: var(--select); background: var(--select); }
.ob-kept { fill: none; stroke: var(--text); stroke-width: 1; pointer-events: none; }
.ob-hit { cursor: crosshair; }
.ob-drag { fill: var(--hover); stroke: var(--text); stroke-width: 1; pointer-events: none; }
.ob-scatter { position: relative; }
.ob-scatter .ob-points { position: absolute; left: ${(100 * 46) / 300}%; top: ${(100 * 8) / 150}%; width: ${(100 * 244) / 300}%; height: ${(100 * 112) / 150}%; }
.ob-scatter .ob-plot { position: relative; }
.ob-names { display: grid; }
.ob-name { display: grid; grid-template-columns: minmax(0, 1fr) 90px auto; gap: var(--sp-2); align-items: center; height: 21px; padding: 0 var(--sp-1); border: 0; background: none; color: var(--text); font: var(--fs-body) var(--ui); text-align: left; cursor: pointer; }
.ob-name:hover { background: var(--hover); }
.ob-name[aria-pressed="true"] { outline: 1px solid var(--text); outline-offset: -1px; }
.ob-name-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ob-name-bar { position: relative; height: 8px; }
.ob-name-bar > span { position: absolute; inset: 0 auto 0 0; }
.ob-name-count { font: var(--fs-caption) var(--mono); color: var(--muted); min-width: 4ch; text-align: right; }
.ob-box { fill: var(--select); }
.ob-whisker { stroke: var(--muted); stroke-width: 1; }
.ob-median { stroke: var(--ink-2); stroke-width: 2; }
@media (max-width: 1300px) { .ob-body { grid-template-columns: minmax(0, 1fr) 300px; } .ob-side { grid-template-columns: minmax(0, 1fr); } }
@media (max-width: 900px) { .ob-body { grid-template-columns: minmax(0, 1fr); } .ob-side { border-left: 0; padding-left: 0; } }
`;
