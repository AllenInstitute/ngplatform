/**
 * The navigator's styles, in the status line (DESIGN.md): names in the
 * interface's face, sizes as readouts; the layer the views are on in the
 * strong white, a hidden one faint; a crumb under the pointer tinted.
 */
export const STYLE = `
.scale-nav-crumbs { display: flex; align-items: center; min-width: 0; overflow: hidden; white-space: nowrap; }
.scale-nav-list { display: flex; align-items: center; min-width: 0; }
.scale-nav-list > [hidden], .scale-nav-more[hidden] { display: none; }
.scale-nav-more::before { content: "\\2026"; }
.scale-nav-more { color: var(--faint); font-family: var(--ui); padding-right: var(--sp-2); }
.scale-nav-sep { color: var(--faint); font-family: var(--ui); white-space: pre; }
.status-item .scale-nav-crumb {
  display: inline-block; height: var(--ctl-h); line-height: var(--ctl-h); padding: 0 var(--sp-2); margin: 0;
  border: 0; background: transparent; color: var(--muted); font: inherit; white-space: nowrap; cursor: pointer;
}
.status-item .scale-nav-crumb .status-label { color: inherit; }
.status-item .scale-nav-crumb .readout-value { color: inherit; }
.status-item .scale-nav-crumb.current { color: var(--text-strong); }
.status-item .scale-nav-crumb.hidden-layer { color: var(--faint); }
.status-item .scale-nav-crumb:hover { background: var(--hover); color: var(--text-strong); }
.status-item .scale-nav-crumb:focus-visible { outline: 1px solid var(--focus); outline-offset: -2px; }
.status-item .scale-nav-level { display: block; white-space: nowrap; }
/* The level chip is never cut: the breadcrumb and the activity message give way first. */
.status-item:has(> .scale-nav-level) { flex: none; }
.status-item > .scale-nav-level { overflow: visible; }
.scale-nav-approx { color: var(--muted); }
.scale-nav-dot { color: var(--faint); white-space: pre; }
/* The map, in the first section's corner. */
.scale-nav-locator { position: absolute; pointer-events: auto; font: var(--fs-caption)/1.3 var(--ui); }
.scale-nav-map { width: 142px; padding: 4px; background: var(--ink-1); border: 1px solid var(--line-strong); color: var(--muted); }
.scale-nav-map-view { position: relative; display: flex; justify-content: center; background: var(--ink-0); }
.scale-nav-map-canvas { display: block; cursor: crosshair; touch-action: none; }
.scale-nav-map-view > .btn.icon, .scale-nav-open.btn.icon {
  width: 24px; height: 24px; min-width: 24px; min-height: 0; padding: 0; background: var(--ink-1); border: 1px solid var(--line-strong); color: var(--muted);
}
.scale-nav-map-view > .btn.icon { position: absolute; right: 0; top: 0; opacity: 0; }
.scale-nav-map:hover .scale-nav-map-view > .btn.icon, .scale-nav-map-view > .btn.icon:focus-visible { opacity: 1; }
@media (hover: none) { .scale-nav-map-view > .btn.icon { opacity: 1; } }
.scale-nav-locator .btn.icon:hover { color: var(--text); border-color: var(--line-hover); }
.scale-nav-locator .btn.icon svg { width: 14px; height: 14px; }
.scale-nav-scale { position: relative; height: 20px; margin-top: 4px; }
.scale-nav-zoom { position: absolute; inset: 0; width: 100%; height: 20px; margin: 0; cursor: pointer; }
/* Marks where a range's thumb (16 px) stands at those values. */
.scale-nav-marks { position: absolute; left: 8px; right: 8px; top: 0; bottom: 0; pointer-events: none; }
.scale-nav-marks > span { position: absolute; bottom: 0; width: 1px; height: 4px; background: var(--muted); }
.scale-nav-sizes { display: flex; justify-content: space-between; gap: var(--sp-2); white-space: nowrap; }
`;
