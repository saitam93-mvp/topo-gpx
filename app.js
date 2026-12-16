/* =========================================================================
   1. SERVICE WORKER, ESTADO OFFLINE Y ALMACENAMIENTO PERSISTENTE
   ========================================================================= */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('Error al registrar SW:', err);
    });
  });
}

const offlineBadge = document.getElementById('offlineBadge');
function updateOnlineStatus() {
  offlineBadge.classList.toggle('visible', !navigator.onLine);
}
window.addEventListener('online', updateOnlineStatus);
window.addEventListener('offline', updateOnlineStatus);
updateOnlineStatus();

async function ensurePersistentStorage(silent = true) {
  if (!navigator.storage || !navigator.storage.persist) return false;
  try {
    const already = await navigator.storage.persisted();
    if (already) return true;
    const granted = await navigator.storage.persist();
    if (!silent) {
      showToast(granted ? 'Almacenamiento protegido activado' : 'Instala la PWA para garantizar protección');
    }
    return granted;
  } catch {
    return false;
  }
}

ensurePersistentStorage(true);

/* =========================================================================
   2. INDEXEDDB v3 (RUTAS + TILES/DEM + SENDEROS/CALLES + RÍOS + POIS + ZONAS)
   ========================================================================= */
const DB_NAME = 'TopoGPX_DB';
const DB_VERSION = 3;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('routes')) db.createObjectStore('routes', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('tiles')) db.createObjectStore('tiles', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('osm_trails')) db.createObjectStore('osm_trails', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('osm_water')) db.createObjectStore('osm_water', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('osm_pois')) db.createObjectStore('osm_pois', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('offline_zones')) db.createObjectStore('offline_zones', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const dbPromise = openDB();

async function idbGet(store, key) {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(store, value) {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbPutBatch(store, values) {
  if (!values || values.length === 0) return;
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    for (let i = 0; i < values.length; i++) os.put(values[i]);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGetAll(store) {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function idbDelete(store, key) {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDeleteBatch(store, keys) {
  if (!keys || keys.length === 0) return;
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    for (let i = 0; i < keys.length; i++) os.delete(keys[i]);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbClear(store) {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function getTilesCacheStats() {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    let count = 0;
    let bytes = 0;
    const byLayer = {
      topo: { count: 0, bytes: 0 },
      sat: { count: 0, bytes: 0 },
      osm: { count: 0, bytes: 0 },
      dem: { count: 0, bytes: 0 }
    };
    const tx = db.transaction('tiles', 'readonly');
    const req = tx.objectStore('tiles').openCursor();
    req.onsuccess = (e) => {
      const cursor = e.target.result;
      if (cursor) {
        count++;
        const val = cursor.value;
        const sz = val.size || (val.blob ? val.blob.size : 0);
        bytes += sz;
        if (val.layerId && byLayer[val.layerId]) {
          byLayer[val.layerId].count++;
          byLayer[val.layerId].bytes += sz;
        }
        cursor.continue();
      } else {
        resolve({ count, bytes, byLayer });
      }
    };
    req.onerror = () => reject(req.error);
  });
}

/* =========================================================================
   3. MAPA LEAFLET + 3 CAPAS BASE OFFLINE (TOPO / SATÉLITE / OSM)
   ========================================================================= */
const DEM_ZOOM = 12;
const DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
];

const TILE_LAYERS_CONFIG = {
  topo: {
    id: 'topo',
    label: 'TOPO',
    shortName: 'Topográfico',
    name: 'Topográfico (OpenTopo)',
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    subdomains: ['a', 'b', 'c'],
    maxZoom: 17,
    maxNativeZoom: 15,
    avgKB: 32,
    attribution: '© OpenStreetMap, © OpenTopoMap'
  },
  sat: {
    id: 'sat',
    label: 'SAT',
    shortName: 'Satélite',
    name: 'Imagen Satelital',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    subdomains: [],
    maxZoom: 18,
    maxNativeZoom: 17,
    avgKB: 26,
    attribution: '© Esri, Maxar, Earthstar Geographics'
  },
  osm: {
    id: 'osm',
    label: 'OSM',
    shortName: 'Estándar',
    name: 'Estándar (OSM)',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    subdomains: [],
    maxZoom: 18,
    maxNativeZoom: 17,
    avgKB: 22,
    attribution: '© OpenStreetMap'
  }
};

const OfflineTileLayer = L.TileLayer.extend({
  createTile: function (coords, done) {
    const tile = document.createElement('img');
    tile.alt = '';
    tile.setAttribute('role', 'presentation');
    tile.crossOrigin = 'anonymous';

    const key = `${this.options.layerId}/${coords.z}/${coords.x}/${coords.y}`;
    const networkUrl = this.getTileUrl(coords);

    idbGet('tiles', key).then((record) => {
      if (record && record.blob) {
        const objUrl = URL.createObjectURL(record.blob);
        tile.onload = () => { URL.revokeObjectURL(objUrl); done(null, tile); };
        tile.onerror = () => { URL.revokeObjectURL(objUrl); done(null, tile); };
        tile.src = objUrl;
      } else {
        tile.onload = () => done(null, tile);
        tile.onerror = (err) => done(err, tile);
        tile.src = networkUrl;
      }
    }).catch(() => {
      tile.onload = () => done(null, tile);
      tile.onerror = (err) => done(err, tile);
      tile.src = networkUrl;
    });

    return tile;
  }
});

const map = L.map('map', {
  zoomControl: false,
  attributionControl: true
}).setView([-33.45, -70.66], 6);

map.attributionControl.setPrefix('');

const leafletLayers = {
  topo: new OfflineTileLayer(TILE_LAYERS_CONFIG.topo.url, {
    layerId: 'topo',
    subdomains: TILE_LAYERS_CONFIG.topo.subdomains,
    maxZoom: TILE_LAYERS_CONFIG.topo.maxZoom,
    maxNativeZoom: TILE_LAYERS_CONFIG.topo.maxNativeZoom,
    attribution: TILE_LAYERS_CONFIG.topo.attribution
  }),
  sat: new OfflineTileLayer(TILE_LAYERS_CONFIG.sat.url, {
    layerId: 'sat',
    maxZoom: TILE_LAYERS_CONFIG.sat.maxZoom,
    maxNativeZoom: TILE_LAYERS_CONFIG.sat.maxNativeZoom,
    attribution: TILE_LAYERS_CONFIG.sat.attribution
  }),
  osm: new OfflineTileLayer(TILE_LAYERS_CONFIG.osm.url, {
    layerId: 'osm',
    maxZoom: TILE_LAYERS_CONFIG.osm.maxZoom,
    maxNativeZoom: TILE_LAYERS_CONFIG.osm.maxNativeZoom,
    attribution: TILE_LAYERS_CONFIG.osm.attribution
  })
};

let activeLayerId = localStorage.getItem('topogpx_layer') || 'topo';
if (!TILE_LAYERS_CONFIG[activeLayerId]) activeLayerId = 'topo';
leafletLayers[activeLayerId].addTo(map);
document.getElementById('layerLabel').textContent = TILE_LAYERS_CONFIG[activeLayerId].label;

const vectorCanvasRenderer = L.canvas({ padding: 0.5, tolerance: 12 });
const zonesLayerGroup = L.layerGroup();
const waterLayerGroup = L.layerGroup();
const osmLayerGroup = L.layerGroup();
const poisLayerGroup = L.layerGroup();
const routeGroup = L.layerGroup().addTo(map);
const segmentGroup = L.layerGroup().addTo(map);
const drawGroup = L.layerGroup().addTo(map);
const gpsGroup = L.layerGroup().addTo(map);

/* =========================================================================
   4. ESTADO GLOBAL Y RITMOS DE MONTAÑA (SAC / DIN 33466)
   ========================================================================= */
const PACE_ORDER = ['mochila', 'ligero', 'trail'];
const PACES = {
  mochila: { label: 'Mochila', hSpeed: 3.8, climbMH: 350, descMH: 650 },
  ligero:  { label: 'Ligero',  hSpeed: 4.5, climbMH: 450, descMH: 800 },
  trail:   { label: 'Trail',   hSpeed: 7.5, climbMH: 700, descMH: 1400 }
};

let activePace = localStorage.getItem('topogpx_pace') || 'mochila';
if (!PACES[activePace]) activePace = 'mochila';

let routeOpacityPct = parseInt(localStorage.getItem('topogpx_route_opacity'), 10);
if (Number.isNaN(routeOpacityPct) || routeOpacityPct < 0 || routeOpacityPct > 100) {
  routeOpacityPct = 100;
}

let currentRoute = null;
let idxA = 0;
let idxB = 0;
let destName = '';
let wptTargetMode = 'B';
let elevChart = null;
let baseLine = null;
let routeMarkers = [];
let markerA = null;
let markerB = null;
let segmentLine = null;
let sheetMinimized = false;

// Datos vectoriales OSM en memoria
let osmTrails = []; // senderos + calles
let osmTrailsById = new Map();
let osmGraph = new Map(); // nodeId -> { id, lat, lon, hasTrail, hasRoad, edges: [{ to, dist, kind }] }
let osmGraphNodesList = [];
let osmWater = [];
let osmPois = [];
let savedZones = [];

// Visibilidad de capas destacadas
let osmVisible = localStorage.getItem('topogpx_osm_visible') === '1';
let waterVisible = localStorage.getItem('topogpx_water_visible') === '1';
let poisVisible = localStorage.getItem('topogpx_pois_visible') === '1';
let zonesVisible = localStorage.getItem('topogpx_zones_visible') === '1';

// Estado de dibujo con imán ('all' | 'trail' | 'free')
let isDrawing = false;
let drawSnapMode = 'all';
let drawNodes = [];
let drawPreviewLine = null;
let drawMarkers = [];

// Estado de selección de área offline
let isSelectingArea = false;
let customDownloadArea = null; // { south, west, north, east, kmW, kmH, name }
let downloadMaxZoom = 15;
let downloadController = null;

// GPS
let gpsWatchId = null;
let gpsMarker = null;
let gpsCircle = null;
let gpsLastPos = null;
let gpsProjection = null;
let autoGpsA = false;

/* =========================================================================
   4.1 ORIENTACIÓN Y REAJUSTE DE PANTALLA
   ========================================================================= */
function isCompactLandscape() {
  return window.matchMedia('(orientation: landscape) and (max-height: 600px)').matches;
}

function getMapFitPadding() {
  if (isCompactLandscape()) {
    const panelW = sheetMinimized ? 24 : Math.min(window.innerWidth * 0.46, 400) + 24;
    return { paddingTopLeft: [panelW, 56], paddingBottomRight: [66, 20] };
  }
  return {
    paddingTopLeft: [24, 70],
    paddingBottomRight: [24, sheetMinimized ? 80 : 330]
  };
}

let resizeTimer = null;
function handleViewportChange() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    map.invalidateSize({ animate: false });
    if (elevChart) elevChart.resize();
    if (isSelectingArea) updateAreaPickerMetrics();
  }, 180);
}

window.addEventListener('resize', handleViewportChange);
window.addEventListener('orientationchange', handleViewportChange);

/* =========================================================================
   4.2 CONTROL DE MAPA BASE, CAPAS DESTACADAS Y VISIBILIDAD DE RUTA
   ========================================================================= */
const layersPopover = document.getElementById('layersPopover');
const btnLayerToggle = document.getElementById('btnLayerToggle');
const btnRouteVis = document.getElementById('btnRouteVis');
const routeOpacitySlider = document.getElementById('routeOpacitySlider');

const btnToggleOsmTrails = document.getElementById('btnToggleOsmTrails');
const btnToggleWater = document.getElementById('btnToggleWater');
const btnTogglePois = document.getElementById('btnTogglePois');
const btnToggleZones = document.getElementById('btnToggleZones');
const btnDownloadOsmView = document.getElementById('btnDownloadOsmView');

const EYE_OPEN_SVG =
  '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>';
const EYE_OFF_SVG =
  '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/>';

function setBaseLayer(layerId, silent = false) {
  if (!TILE_LAYERS_CONFIG[layerId]) return;
  if (activeLayerId !== layerId) {
    map.removeLayer(leafletLayers[activeLayerId]);
    activeLayerId = layerId;
    leafletLayers[activeLayerId].addTo(map);
    localStorage.setItem('topogpx_layer', activeLayerId);
  }

  const cfg = TILE_LAYERS_CONFIG[activeLayerId];
  document.getElementById('layerLabel').textContent = cfg.label;
  document.querySelectorAll('[data-layer-pick]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.layerPick === activeLayerId);
  });

  if (!silent) showToast(`Mapa: ${cfg.name}`);
}

function applyRouteVisibility(pct, save = true) {
  routeOpacityPct = Math.max(0, Math.min(100, Math.round(pct)));
  if (save) localStorage.setItem('topogpx_route_opacity', String(routeOpacityPct));

  const alpha = routeOpacityPct / 100;

  if (alpha === 0) {
    if (map.hasLayer(routeGroup)) map.removeLayer(routeGroup);
    if (map.hasLayer(segmentGroup)) map.removeLayer(segmentGroup);
    map.closePopup();
  } else {
    if (!map.hasLayer(routeGroup)) routeGroup.addTo(map);
    if (!map.hasLayer(segmentGroup)) segmentGroup.addTo(map);

    if (baseLine) baseLine.setStyle({ opacity: 0.6 * alpha });
    if (segmentLine) segmentLine.setStyle({ opacity: 0.95 * alpha });

    const markerAlpha = Math.max(0.25, alpha);
    routeMarkers.forEach((m) => m.setOpacity(markerAlpha));
    if (markerA) markerA.setOpacity(markerAlpha);
    if (markerB) markerB.setOpacity(markerAlpha);
  }

  routeOpacitySlider.value = routeOpacityPct;
  document.getElementById('popVisPct').textContent =
    routeOpacityPct === 0 ? 'Oculta' : `${routeOpacityPct}%`;

  document.querySelectorAll('[data-vis-preset]').forEach((btn) => {
    const presetVal = parseInt(btn.dataset.visPreset, 10);
    btn.classList.toggle('active', presetVal === routeOpacityPct);
  });

  const visIcon = document.getElementById('visFabIcon');
  const visLabel = document.getElementById('visFabLabel');
  visIcon.innerHTML = routeOpacityPct === 0 ? EYE_OFF_SVG : EYE_OPEN_SVG;
  visLabel.textContent = routeOpacityPct === 0 ? 'OCULTA' : `${routeOpacityPct}%`;
  btnRouteVis.classList.toggle('muted', routeOpacityPct === 0);
  btnRouteVis.classList.toggle('active', routeOpacityPct > 0 && routeOpacityPct < 100);
}

function openLayersPopover() {
  layersPopover.classList.add('open');
  btnLayerToggle.classList.add('active');
}

function closeLayersPopover() {
  layersPopover.classList.remove('open');
  btnLayerToggle.classList.remove('active');
}

btnLayerToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  if (layersPopover.classList.contains('open')) closeLayersPopover();
  else openLayersPopover();
});

document.getElementById('btnCloseLayersPop').addEventListener('click', closeLayersPopover);

document.querySelectorAll('[data-layer-pick]').forEach((btn) => {
  btn.addEventListener('click', () => setBaseLayer(btn.dataset.layerPick));
});

document.querySelectorAll('[data-vis-preset]').forEach((btn) => {
  btn.addEventListener('click', () => applyRouteVisibility(parseInt(btn.dataset.visPreset, 10)));
});

routeOpacitySlider.addEventListener('input', () => {
  applyRouteVisibility(parseInt(routeOpacitySlider.value, 10));
});

btnRouteVis.addEventListener('click', (e) => {
  e.stopPropagation();
  let next = 100;
  if (routeOpacityPct > 50) next = 30;
  else if (routeOpacityPct > 0) next = 0;
  else next = 100;

  applyRouteVisibility(next);
  showToast(next === 0 ? 'Ruta oculta' : next === 30 ? 'Ruta suave (30%)' : 'Ruta visible (100%)');
});

map.on('dragstart', closeLayersPopover);
document.addEventListener('click', (e) => {
  if (
    layersPopover.classList.contains('open') &&
    !layersPopover.contains(e.target) &&
    !btnLayerToggle.contains(e.target)
  ) {
    closeLayersPopover();
  }
});

setBaseLayer(activeLayerId, true);
applyRouteVisibility(routeOpacityPct, false);

/* =========================================================================
   4.3 VECTORES OSM: SENDEROS, CALLES, RÍOS/QUEBRADAS Y CAMPINGS/AGUA
   ========================================================================= */
const TRAIL_HIGHWAYS = new Set(['path', 'footway', 'track', 'bridleway', 'steps', 'cycleway']);

const HIGHWAY_LABELS = {
  path: 'Sendero',
  footway: 'Senda peatonal',
  track: 'Huella / Camino rural',
  bridleway: 'Sendero ecuestre',
  steps: 'Escaleras',
  cycleway: 'Ciclovía',
  pedestrian: 'Paseo peatonal',
  service: 'Camino de acceso',
  unclassified: 'Camino secundario',
  residential: 'Calle',
  living_street: 'Calle residencial',
  tertiary: 'Ruta local',
  secondary: 'Ruta secundaria',
  primary: 'Ruta principal',
  road: 'Camino'
};

const WATERWAY_LABELS = {
  river: 'Río',
  stream: 'Estero / Quebrada',
  brook: 'Arroyo / Quebrada',
  canal: 'Canal'
};

const POI_LABELS = {
  camp_site: 'Camping',
  caravan_site: 'Camping / Motorhome',
  camp_pitch: 'Sitio de carpa',
  alpine_hut: 'Refugio de montaña',
  wilderness_hut: 'Refugio rústico',
  shelter: 'Refugio / Cobertizo',
  drinking_water: 'Agua potable',
  spring: 'Vertiente / Ojo de agua'
};

function updateVectorControlsUI() {
  document.getElementById('cntOsmTrails').textContent = osmTrails.length ? `${osmTrails.length} vías` : 'Sin datos';
  btnToggleOsmTrails.classList.toggle('active', osmVisible && osmTrails.length > 0);
  btnToggleOsmTrails.disabled = osmTrails.length === 0;

  document.getElementById('cntOsmWater').textContent = osmWater.length ? `${osmWater.length} cursos` : 'Sin datos';
  btnToggleWater.classList.toggle('active', waterVisible && osmWater.length > 0);
  btnToggleWater.disabled = osmWater.length === 0;

  document.getElementById('cntOsmPois').textContent = osmPois.length ? `${osmPois.length} puntos` : 'Sin datos';
  btnTogglePois.classList.toggle('active', poisVisible && osmPois.length > 0);
  btnTogglePois.disabled = osmPois.length === 0;

  document.getElementById('cntZones').textContent = savedZones.length ? `${savedZones.length} zonas` : 'Ninguna';
  document.getElementById('tabZonesCount').textContent = String(savedZones.length);
  btnToggleZones.classList.toggle('active', zonesVisible && savedZones.length > 0);
  btnToggleZones.disabled = savedZones.length === 0;

  const btnZModal = document.getElementById('btnToggleZonesModal');
  btnZModal.textContent = zonesVisible
    ? 'Ocultar zonas en el mapa'
    : 'Mostrar zonas descargadas en el mapa';
}

function buildOsmGraph() {
  osmGraph = new Map();
  osmTrailsById = new Map();

  for (let i = 0; i < osmTrails.length; i++) {
    const w = osmTrails[i];
    const kind = w.kind || (TRAIL_HIGHWAYS.has(w.highway) ? 'trail' : 'road');
    w.kind = kind;
    osmTrailsById.set(w.id, w);

    const coords = w.coords;
    const nids = w.nodeIds;
    if (!coords || !nids || coords.length < 2) continue;

    for (let j = 0; j < nids.length; j++) {
      const nid = nids[j];
      let node = osmGraph.get(nid);
      if (!node) {
        node = { id: nid, lat: coords[j][0], lon: coords[j][1], hasTrail: false, hasRoad: false, edges: [] };
        osmGraph.set(nid, node);
      }
      if (kind === 'trail') node.hasTrail = true;
      else node.hasRoad = true;

      if (j > 0) {
        const prevId = nids[j - 1];
        const d = haversineKm(coords[j - 1][0], coords[j - 1][1], coords[j][0], coords[j][1]);
        osmGraph.get(prevId).edges.push({ to: nid, dist: d, kind });
        node.edges.push({ to: prevId, dist: d, kind });
      }
    }
  }

  osmGraphNodesList = Array.from(osmGraph.values());
}

function findNearestGraphNode(lat, lon, mode = 'all', maxMeters = 280) {
  if (osmGraphNodesList.length === 0) return null;
  const cosLat = Math.cos((lat * Math.PI) / 180);
  let bestNode = null;
  let bestSq = Infinity;

  for (let i = 0; i < osmGraphNodesList.length; i++) {
    const n = osmGraphNodesList[i];
    if (mode === 'trail' && !n.hasTrail) continue;
    const dLat = n.lat - lat;
    const dLon = (n.lon - lon) * cosLat;
    const sq = dLat * dLat + dLon * dLon;
    if (sq < bestSq) {
      bestSq = sq;
      bestNode = n;
    }
  }

  if (!bestNode) return null;
  const distM = haversineKm(lat, lon, bestNode.lat, bestNode.lon) * 1000;
  return distM <= maxMeters ? bestNode : null;
}

class MinHeap {
  constructor() { this.a = []; }
  push(item) {
    const a = this.a;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].d <= a[i].d) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    if (a.length === 0) return null;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      const n = a.length;
      while (true) {
        let l = (i << 1) + 1;
        let r = l + 1;
        let s = i;
        if (l < n && a[l].d < a[s].d) s = l;
        if (r < n && a[r].d < a[s].d) s = r;
        if (s === i) break;
        [a[i], a[s]] = [a[s], a[i]];
        i = s;
      }
    }
    return top;
  }
  get size() { return this.a.length; }
}

function dijkstraPath(startId, endId, mode = 'all') {
  if (startId === endId) {
    const n = osmGraph.get(startId);
    return n ? [[n.lat, n.lon]] : null;
  }
  if (!osmGraph.has(startId) || !osmGraph.has(endId)) return null;

  const dist = new Map([[startId, 0]]);
  const prev = new Map();
  const heap = new MinHeap();
  heap.push({ id: startId, d: 0 });

  while (heap.size > 0) {
    const cur = heap.pop();
    if (cur.d > dist.get(cur.id)) continue;
    if (cur.id === endId) break;

    const node = osmGraph.get(cur.id);
    for (let i = 0; i < node.edges.length; i++) {
      const e = node.edges[i];
      if (mode === 'trail' && e.kind !== 'trail') continue;
      const nd = cur.d + e.dist;
      if (nd < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, nd);
        prev.set(e.to, cur.id);
