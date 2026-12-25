/** Compare labels' own styles: only what the app's shared parts do not give, in the app's tokens. */
export const STYLE = `
.cl { display: grid; grid-template-columns: 260px minmax(0, 1fr); gap: 14px; height: 100%; min-height: 0; }
.cl[hidden] { display: none; }
.cl-ask, .cl-result { display: grid; gap: var(--sp-3); align-content: start; }
.cl-ask, .cl-side { overflow: auto; min-height: 0; }
.cl-side { border-left: 1px solid var(--line); padding-left: 14px; }
.cl-tables { display: flex; flex-wrap: wrap; gap: var(--sp-3) 28px; align-items: start; }
.cl table { border-collapse: collapse; font-size: var(--fs-body); }
.cl-result .row select { width: auto; max-width: 220px; }
.cl caption { white-space: nowrap; text-align: left; color: var(--muted); padding-bottom: var(--sp-1); }
.cl th { color: var(--faint); font-weight: 500; text-align: right; padding: 0 var(--sp-3) 0 0; height: 24px; white-space: nowrap; }
.cl td { padding: 0 var(--sp-3) 0 0; height: 21px; border-top: 1px solid var(--line); white-space: nowrap; text-align: right; font: var(--fs-caption) var(--mono); }
.cl :is(td, th):first-child, .cl .cl-name { text-align: left; }
.cl .cl-name { font: var(--fs-body) var(--ui); max-width: 260px; overflow: hidden; text-overflow: ellipsis; }
.cl tr.cl-mean td { border-top-color: var(--line-strong); color: var(--muted); }
.cl-people { display: grid; gap: var(--sp-1); }
`;
