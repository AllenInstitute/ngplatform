/** Connections' own styles: only what the app's shared parts do not give, in the app's tokens. */
export const STYLE = `
.dock-pane.cn-host { height: 100%; }
.cn { display: grid; grid-template: minmax(0, 1fr) / 260px minmax(0, 1fr); gap: 14px; height: 100%; min-height: 0; }
.cn-ask { display: grid; gap: var(--sp-3); align-content: start; overflow: auto; min-height: 0; }
.cn-columns { display: grid; gap: var(--sp-1); max-height: 130px; overflow: auto; }
.cn-side { border-left: 1px solid var(--line); padding-left: 14px; min-height: 0; min-width: 0; display: flex; flex-direction: column; gap: var(--sp-3); }
.cn-result { flex: 1; min-height: 0; display: grid; grid-template: minmax(0, 1fr) / auto 236px minmax(0, 1fr); gap: 18px; }
.cn-result[hidden] { display: none; }
.cn-result.cn-working { opacity: 0.6; }
.cn-middle, .cn-right { display: flex; flex-direction: column; gap: var(--sp-2); min-height: 0; min-width: 0; }
.cn-middle { overflow: auto; }
.cn-middle .row select { width: auto; max-width: 200px; }
.cn-middle .row input[type="number"], .cn-look input[type="number"] { width: 64px; }
.cn-matrix { height: 100%; aspect-ratio: 1; min-height: 0; overflow: hidden; }
.cn-canvas { display: block; color: var(--text); background: var(--hover); cursor: crosshair; }
.cn-hint { flex: none; min-height: 34px; color: var(--muted); overflow-wrap: anywhere; }
.cn-bar { display: flex; align-items: center; gap: var(--sp-2); color: var(--faint); font: var(--fs-caption) var(--mono); }
.cn-colours { flex: 1; max-width: 200px; height: 8px; }
.cn-look { flex: none; }
.cn-look .field { flex-direction: row; align-items: center; width: auto; }
.cn-look select { width: auto; }
.cn-regions { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: var(--sp-2); }
.cn-whole { display: flex; flex-wrap: wrap; gap: var(--sp-1) 16px; margin: 0; }
.cn-whole div { display: flex; gap: var(--sp-2); }
.cn-whole dt { color: var(--faint); }
.cn-whole dd { margin: 0; font: var(--fs-caption) var(--mono); align-self: center; }
.cn-table { flex: 1; min-height: 0; overflow: auto; }
.cn-table table { border-collapse: collapse; width: 100%; font-size: var(--fs-body); }
.cn-table th { position: sticky; top: 0; background: var(--ink-2); text-align: right; height: 24px; padding: 0 var(--sp-3) 0 0; white-space: nowrap; }
.cn-sort { all: unset; cursor: pointer; color: var(--faint); font-weight: 500; }
.cn-sort:is(:hover, :focus-visible), .cn-table th[aria-sort] .cn-sort { color: var(--text); }
.cn-table td { padding: 0 var(--sp-3) 0 0; height: 21px; border-top: 1px solid var(--line); white-space: nowrap; text-align: right; font: var(--fs-caption) var(--mono); }
.cn-table .cn-name { text-align: left; font: var(--fs-body) var(--ui); max-width: 260px; overflow: hidden; text-overflow: ellipsis; }
.cn-table tbody tr { cursor: pointer; }
.cn-table tbody tr:hover { background: var(--hover); }
.cn-table tbody tr.cn-chosen { background: var(--selected, var(--hover)); box-shadow: inset 2px 0 var(--accent, var(--text)); }
`;
