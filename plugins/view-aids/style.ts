/** The view aids' styles: square, the app's greys, 24 px controls. */
export const STYLE = `
.view-aids-labels { position: absolute; pointer-events: none; }

/* The cube: only its round and its buttons take the pointer, so the view beneath keeps the rest. */
.view-aids-cube { position: absolute; width: var(--cube); height: var(--cube); pointer-events: none; }
.view-aids-cube-canvas { display: block; width: 100%; height: 100%; pointer-events: auto; cursor: grab; touch-action: none; clip-path: circle(var(--cube-hit)); }
.view-aids-cube.dragging .view-aids-cube-canvas { cursor: grabbing; }
.view-aids-cube > .btn.icon {
  position: absolute; width: 24px; height: 24px; min-width: 24px; padding: 0; pointer-events: auto;
  background: var(--ink-1); border: 1px solid var(--line); color: var(--muted); opacity: 0; transition: opacity var(--t-fast) var(--ease-out);
}
.view-aids-cube:is(:hover, :has(:focus-visible)):not(.dragging) > .btn.icon { opacity: 1; }
@media (hover: none) { .view-aids-cube > .btn.icon { opacity: 1; } }
.view-aids-cube > .btn.icon:hover { background: var(--ink-3); color: var(--text); border-color: var(--line-hover); }
.view-aids-cube > .btn.icon svg { width: 14px; height: 14px; }
.view-aids-cube > [data-at="ccw"] { left: 0; top: 0; }
.view-aids-cube > [data-at="cw"] { right: 0; top: 0; }
.view-aids-cube > [data-at="up"] { left: calc(50% - 12px); top: 0; }
.view-aids-cube > [data-at="down"] { left: calc(50% - 12px); bottom: 0; }
.view-aids-cube > [data-at="left"] { left: 0; top: calc(50% - 12px); }
.view-aids-cube > [data-at="right"] { right: 0; top: calc(50% - 12px); }
.view-aids-cube > [data-at="straighten"] { right: 0; bottom: 0; }

/* On a small view the View menu opens over the cube's place. */
body:has(.view-switches-menu) .view-aids-cube.small { visibility: hidden; }

/* The bookmarks: the cards over the bar, which stays where it is. */
.view-aids-strip { position: absolute; display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--sp-2); justify-items: start; pointer-events: none; }
.view-aids-bar { display: flex; max-width: 100%; align-items: center; gap: var(--sp-2); }
.view-aids-bar > .btn {
  pointer-events: auto; height: 24px; background: var(--ink-1); border: 1px solid var(--line-strong); color: var(--text); font-size: var(--fs-caption); white-space: nowrap;
}
.view-aids-bar > .btn:hover:not(:disabled) { background: var(--ink-3); border-color: var(--line-hover); }
.view-aids-bar > .btn.on { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
.view-aids-bar > .btn.icon { width: 24px; min-width: 24px; padding: 0; }
.view-aids-bar > .btn svg { width: 14px; height: 14px; }
.view-aids-bar > [aria-expanded="false"] svg { transform: rotate(180deg); }
.view-aids-count { padding: 0 var(--sp-2); font: var(--fs-caption)/18px var(--mono); font-variant-numeric: tabular-nums; color: var(--text); background: var(--view-ink-label); white-space: nowrap; min-width: 0; overflow: hidden; }
.view-aids-bar > .btn { flex: none; }
.view-aids-views {
  position: relative; display: flex; gap: var(--sp-2); max-width: 100%; overflow-x: auto; scrollbar-width: none; pointer-events: auto;
}
.view-aids-views[hidden], .view-aids-marker[hidden] { display: none; }
.view-aids-views::-webkit-scrollbar { display: none; }
.view-aids-view { position: relative; flex: none; width: 98px; border: 1px solid var(--line-strong); background: var(--ink-1); }
.view-aids-view:hover { border-color: var(--line-hover); }
.view-aids-view.current { border-color: var(--accent); }
.view-aids-view.dragged { opacity: 0.45; }
.view-aids-go { display: block; width: 100%; margin: 0; padding: 0; border: 0; border-radius: 0; background: none; color: var(--muted); cursor: pointer; text-align: left; }
.view-aids-views.dragging .view-aids-go { cursor: grabbing; }
.view-aids-picture { display: grid; place-items: center; height: 60px; background: var(--ink-0); }
.view-aids-picture img { display: block; width: 96px; height: 60px; object-fit: cover; }
.view-aids-picture svg { width: 16px; height: 16px; }
.view-aids-name {
  display: flex; align-items: center; gap: var(--sp-2); height: 20px; padding: 0 var(--sp-3); border-top: 1px solid var(--line);
  font: var(--fs-caption)/20px var(--ui); color: var(--text);
}
.view-aids-name > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.view-aids-name svg { flex: none; width: 12px; height: 12px; color: var(--muted); }
.view-aids-view.current .view-aids-name { color: var(--text-strong); font-weight: 600; }
.view-aids-view > .view-aids-more {
  position: absolute; right: 2px; top: 2px; width: 24px; height: 24px; min-width: 24px; padding: 0; opacity: 0;
  background: var(--ink-1); border: 1px solid var(--line-strong); color: var(--text);
}
.view-aids-view:is(:hover, :focus-within) > .view-aids-more { opacity: 1; }
@media (hover: none) { .view-aids-view > .view-aids-more { opacity: 1; } }
.view-aids-view > .view-aids-rename { position: absolute; left: 0; right: 0; bottom: 0; width: 100%; height: 20px; min-height: 0; box-sizing: border-box; padding: 0 var(--sp-2); font: var(--fs-caption)/18px var(--ui); background: var(--ink-0); color: var(--text); border: 1px solid var(--line-focus); }
/* A view with little height: the names alone. */
.view-aids-views.compact .view-aids-picture { display: none; }
.view-aids-views.compact .view-aids-name { height: 24px; line-height: 24px; border-top: 0; padding-right: 26px; }
.view-aids-views.compact .view-aids-view > .view-aids-more { top: 0; right: 0; border-color: transparent; }
.view-aids-views.compact .view-aids-view > .view-aids-rename { height: 24px; }
/* Where a dragged card would go. */
.view-aids-marker { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--accent); box-shadow: 0 0 0 1px var(--ink-1); }
.view-aids-go:focus-visible, .view-aids-view > .btn:focus-visible, .view-aids-bar > .btn:focus-visible, .view-aids-cube > .btn:focus-visible { outline: 1px solid var(--focus); outline-offset: -3px; }
@media (prefers-reduced-motion: reduce) { .view-aids-cube > .btn.icon { transition: none; } }
`;
