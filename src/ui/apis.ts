/**
 * The workspace and viewer APIs plugins see, built over the store and the
 * engine.  They hand out plain data (names, ids, JSON), never Neuroglancer
 * objects.
 */
import { catalogueUrl, loadLookupTable, LOOKUP_TABLES, lookupTitle } from "../engine/lookup_tables.js";
import type { DatasetInfo, Json, LayerInfo, SceneDatasetInfo, ViewerApi, WorkspaceApi } from "../sdk/types.js";
import { allow, decodePipeline, engineSource, ownPython, pipelineCode } from "../virtual/computed.js";
import { exposeForDebugging } from "../platform/debug.js";
import { ViewTools } from "./view_tools.js";
import type { Workbench } from "./workbench.js";

export function createPlatformApis(wb: Workbench): { workspace: WorkspaceApi; viewer: ViewerApi; views: ViewTools } {
  const { store, engine } = wb;
  const info = (d: { id: string; name: string; source: unknown; kind: string }): DatasetInfo => ({
    id: d.id,
    name: d.name,
    source: d.source,
    kind: d.kind,
  });
  const layerInfos = (): LayerInfo[] =>
    engine.layers().map((l) => ({
      name: l.name,
      type: l.type,
      visible: l.visible,
      // (A plugin that read a bent layer's data would find it elsewhere than the layer shows it.)
      sources: l.bent ? [] : l.sources,
      ...(l.bent ? { bent: true } : {}),
      ready: l.ready,
      error: l.error,
      dataset: store.datasetOfLayer(l.name)?.id,
    }));

  const workspace: WorkspaceApi = {
    scenes: () => {
      const p = store.state();
      return p.scenes.map((s) => ({ id: s.id, name: s.name, active: s.id === p.activeScene, ...(s.kind !== undefined ? { kind: s.kind } : {}) }));
    },
    switchScene: (id) => store.switchScene(id),
    newScene: (options) => store.newScene(options),
    renameScene: (id, name) => store.renameScene(id, name),
    datasets: () => store.datasets().map(info),
    sceneDatasets: (): SceneDatasetInfo[] => {
      const layers = new Map(layerInfos().map((l) => [l.name, l]));
      return store.sceneDatasets().map((entry) => {
        const shown = entry.layers.map((n) => layers.get(n)).filter((l): l is LayerInfo => l !== undefined);
        return { ...info(entry.dataset), layers: shown, visible: shown.some((l) => l.visible) };
      });
    },
    addDataset: (spec) => store.addDataset(spec),
    addLayer: (datasetId, layer?: Json, options?: { quiet?: boolean }) => {
      const name = store.showDataset(datasetId, layer ?? {}, options);
      if (name === undefined) throw new Error(`no dataset ${datasetId}`);
      return name;
    },
    removeDatasetFromScene: (id) => store.removeDatasetFromScene(id),
    removeLayer: (name) => store.removeLayer(name),
    renameLayer: (name, newName) => store.renameLayer(name, newName),
    selectedLayer: () => engine.selectedLayer(),
    selectLayer: (name) => store.selectLayer(name),
    selectedDataset: () => {
      const name = engine.selectedLayer();
      const dataset = name === undefined ? undefined : store.datasetOfLayer(name);
      return dataset && info(dataset);
    },
    onChanged: (callback) => {
      const offs = [store.onChange(callback), engine.onSelectionChanged(callback)];
      return () => offs.forEach((off) => off());
    },
    undoSteps: () => store.history.ends(),
    local: {
      locate: (url) => {
        const at = wb.localData.parse(url);
        return at === undefined ? undefined : { writable: wb.localData.writable(at.id) };
      },
      write: async (url, data) => {
        const at = wb.localData.parse(url);
        if (at === undefined) throw new Error(`${url} is not on this computer`);
        await wb.localData.write(at.id, at.path, data as BufferSource | string);
      },
      open: async (file, options) => (await wb.localData.openFile(file, options?.derived === true)).map(({ source, name, kind }) => ({ source, name, kind })),
      show: async (files, name) => (await import("./sheets.js")).openFiles(wb, files, name),
      dicomReports: () => wb.localData.dicomReports(),
      close: (source) => wb.localData.close(source),
      sourceFile: async (source) => (await wb.localData.sourceFile(source))?.file,
      sourceFiles: (source) => wb.localData.sourceFiles(source),
      send: (url, message) => wb.localData.send(url, message),
    },
    computed: {
      url: async (pipeline) => {
        const spec = { ...pipeline, source: engineSource(pipeline.source) };
        // Written or read in a panel: it may run in this tab, and where filters are computed now.
        await allow(spec);
        if (wb.computed.computeOn !== undefined) await allow(spec, wb.computed.computeOn);
        return wb.computed.url(spec);
      },
      ownPython,
      pipelineOf: async (source) => {
        const code = pipelineCode(source);
        return code === undefined ? undefined : decodePipeline(code).catch(() => undefined);
      },
      status: () => wb.computed.status,
      onChanged: (callback) => wb.computed.onChange(callback),
      computers: () => wb.computed.computers(),
      computeOn: () => wb.computed.computeOn,
      setComputeOn: (name) => {
        wb.computed.computeOn = name;
      },
      placeOf: (pipeline) => wb.computed.placeOf({ ...pipeline, source: engineSource(pipeline.source) }),
    },
  };

  const viewer: ViewerApi = {
    getState: () => store.ng(),
    patchState: (edit, options) => store.patchState(edit, options),
    onStateChanged: (callback) => engine.onStateChanged(callback),
    layersGeneration: () => engine.layersGeneration(),
    statePart: (key) => engine.statePart(key),
    layers: layerInfos,
    layerSpec: (name) => engine.layerSpec(name),
    setLayerVisible: (name, visible) => store.setLayerVisible(name, visible),
    onLayersChanged: (callback) => engine.onLayersChanged(callback),
    cursor: () => {
      const c = engine.cursor();
      return { active: c.active, position: c.position, names: c.names, units: c.units, values: c.values };
    },
    onCursorChanged: (callback) => engine.onCursorChanged(callback),
    setPosition: (position, options) => (options?.quiet ? store.quietly(() => engine.setPosition(position)) : engine.setPosition(position)),
    localPosition: (layer) => engine.localPosition(layer),
    setLocalPosition: (layer, position, options) => (options?.quiet ? store.quietly(() => engine.setLocalPosition(layer, position)) : engine.setLocalPosition(layer, position)),
    segmentProperties: (layer) => engine.segmentProperties(layer),
    onSegmentPropertiesChanged: (layer, callback) => engine.onSegmentPropertiesChanged(layer, callback),
    setTemporaryVisibleSegments: (layer, ids) => engine.setTemporaryVisibleSegments(layer, ids),
    setTemporarySegmentColours: (layer, colours) => engine.setTemporarySegmentColours(layer, colours),
    showSegment: (layer, id) => engine.showSegment(layer, id),
    visibleSegments: (layer) => engine.visibleSegments(layer),
    segmentColour: (layer, id) => engine.segmentColour(layer, id),
    colourLook: (layer) => engine.colourLook(layer),
    onSegmentsChanged: (layer, callback) => engine.onSegmentsChanged(layer, callback),
    hideLayerDrawing: (layer, hidden) => engine.hideDrawing(layer, hidden),
    wipeLayer: (layer, at) => engine.wipeLayer(layer, at),
    showAlong: (layer, along) => engine.wipeLayer(layer, along === undefined ? undefined : { along }),
    setImageLook: (layer, look, options) => {
      if (options?.quiet) {
        let set = false;
        store.quietly(() => (set = engine.setImageLook(layer, look)));
        return set;
      }
      const set = engine.setImageLook(layer, look);
      store.scheduleSettle();
      return set;
    },
    annotationInProgress: () => engine.annotationInProgress(),
    setSurfaceOverlay: (layer, map) => engine.setSurfaceOverlay(layer, map),
    setTemporaryBackground: (rgb) => engine.setTemporaryBackground(rgb),
    draw3d: (layer, drawer) => engine.draw3d(layer, drawer),
    panels: () => engine.panels(),
    layerTransform: (layer) => engine.layerTransform(layer),
    hasUnit: (layers) => wb.units.known(layers),
    askUnit: (layers) => wb.units.ask(layers),
    layerBounds: (layer) => engine.layerBounds(layer),
    renderedLevel: (layer) => engine.renderedLevel(layer),
    setLayerTransform: (layer, matrix, options = {}) => {
      if (options.quiet) return store.quietly(() => engine.setLayerTransform(layer, matrix));
      engine.setLayerTransform(layer, matrix);
      store.layerMoved();
    },
    onRendered: (callback) => engine.onRendered(callback),
    thumbnail: (width, height, view) => engine.thumbnail(width, height, view),
    reloadData: (url) => engine.reloadData(url),
    lookupTables: {
      catalogue: () => LOOKUP_TABLES.map((t) => ({ url: catalogueUrl(t), title: t.title, group: t.group, description: t.description, fetched: t.url !== undefined })),
      load: (url) => loadLookupTable(url),
      title: (url) => lookupTitle(url),
      of: (layer) => engine.lookupTable(layer),
      apply: async (layer, url) => {
        await engine.setLookupTable(layer, url);
        store.scheduleSettle();
      },
    },
  };

  // Shapes with handles over the views, for every plugin (each sees its own through `views.api`).
  const views = new ViewTools({
    overlay: () => engine.addOverlay(),
    panels: () => engine.panels(),
    onRendered: (callback) => engine.onRendered(callback),
    position: () => Array.from(engine.viewer.position.value),
    mouse: () => {
      const m = engine.viewer.mouseState;
      return m.active ? Array.from(m.position) : undefined;
    },
  });

  // For debugging from the console and the browser checks, beside window.workbench.
  exposeForDebugging("viewTools", views);

  return { workspace, viewer, views };
}
