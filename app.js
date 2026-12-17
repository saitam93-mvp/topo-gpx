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
  if (typeof isDrawing !== 'undefined' && isDrawing) updateSnapButtonUI();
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
   2. INDEXEDDB v4 (RUTAS + TILES/DEM + SENDEROS + RÍOS + POIS + ZONAS + COLA)
   ========================================================================= */
const DB_NAME = 'TopoGPX_DB';
const DB_VERSION = 4;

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
      if (!db.objectStoreNames.contains('download_jobs')) db.createObjectStore('download_jobs', { keyPath: 'id' });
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

async function idbGetAllKeys(store) {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAllKeys();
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

async function getExistingTileInfo(keys) {
  const db = await dbPromise;
  const existingKeys = new Set(await idbGetAllKeys('tiles'));
  let existingBytes = 0;
  const missingKeys = [];

  for (let i = 0; i < keys.length; i++) {
    if (!existingKeys.has(keys[i])) missingKeys.push(keys[i]);
  }

  const alreadyPresent = keys.length - missingKeys.length;
  if (alreadyPresent > 0 && alreadyPresent <= 400) {
    await new Promise((resolve) => {
      const tx = db.transaction('tiles', 'readonly');
      const os = tx.objectStore('tiles');
      for (let i = 0; i < keys.length; i++) {
        if (!existingKeys.has(keys[i])) continue;
        const req = os.get(keys[i]);
        req.onsuccess = () => {
          if (req.result) existingBytes += req.result.size || (req.result.blob ? req.result.blob.size : 0);
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } else if (alreadyPresent > 400) {
    existingBytes = alreadyPresent * 26 * 1024;
  }

  return { existingKeys, missingKeys, existingBytes };
}

/* =========================================================================
   3. MAPA LEAFLET + 3 CAPAS BASE OFFLINE (TOPO / SATÉLITE / OSM)
   ========================================================================= */
const DEM_ZOOM = 12;
const DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const BROUTER_URL = 'https://brouter.de/brouter';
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

// Vectores offline (solo senderos de montaña, ríos y campings/agua)
let osmTrails = [];
let osmTrailsById = new Map();
let osmGraph = new Map();
let osmGraphNodesList = [];
let osmWater = [];
let osmPois = [];
let savedZones = [];

let osmVisible = localStorage.getItem('topogpx_osm_visible') === '1';
let waterVisible = localStorage.getItem('topogpx_water_visible') === '1';
let poisVisible = localStorage.getItem('topogpx_pois_visible') === '1';
let zonesVisible = localStorage.getItem('topogpx_zones_visible') === '1';

// Estado de dibujo híbrido: 'brouter' (online calles+senderos) | 'offline' (solo senderos locales) | 'free'
let isDrawing = false;
let isRoutingLeg = false;
let drawSnapMode = 'brouter';
let drawNodes = [];
let drawPreviewLine = null;
let drawMarkers = [];

let isSelectingArea = false;
let customDownloadArea = null;
let downloadController = null;
let activeBgFetchReg = null;
let currentPendingJob = null;
let wakeLockSentinel = null;

let gpsWatchId = null;
let gpsMarker = null;
let gpsCircle = null;
let gpsLastPos = null;
let gpsProjection = null;
let autoGpsA = false;

/* =========================================================================
   4.1 ORIENTACIÓN, WAKE LOCK Y REAJUSTE DE PANTALLA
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

async function acquireWakeLock() {
  if (!('wakeLock' in navigator) || wakeLockSentinel) return;
  try {
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    wakeLockSentinel.addEventListener('release', () => { wakeLockSentinel = null; });
  } catch {
    wakeLockSentinel = null;
  }
}

async function releaseWakeLock() {
  if (!wakeLockSentinel) return;
  try { await wakeLockSentinel.release(); } catch {}
  wakeLockSentinel = null;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (downloadController) acquireWakeLock();
    syncActiveJobsUI();
  }
});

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
const btnDownloadTrailsView = document.getElementById('btnDownloadTrailsView');
const btnDownloadWaterPoisView = document.getElementById('btnDownloadWaterPoisView');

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
   4.3 VECTORES OSM LIVIANOS (SOLO SENDEROS + RÍOS/CAMPINGS POR SEPARADO)
   ========================================================================= */
const TRAIL_HIGHWAYS = new Set(['path', 'footway', 'track', 'bridleway', 'steps']);

const HIGHWAY_LABELS = {
  path: 'Sendero',
  footway: 'Senda peatonal',
  track: 'Huella / Camino rural',
  bridleway: 'Sendero ecuestre',
  steps: 'Escaleras'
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
  document.getElementById('cntOsmTrails').textContent = osmTrails.length ? `${osmTrails.length} tramos` : 'Sin datos';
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
    osmTrailsById.set(w.id, w);

    const coords = w.coords;
    const nids = w.nodeIds;
    if (!coords || !nids || coords.length < 2) continue;

    for (let j = 0; j < nids.length; j++) {
      const nid = nids[j];
      let node = osmGraph.get(nid);
      if (!node) {
        node = { id: nid, lat: coords[j][0], lon: coords[j][1], edges: [] };
        osmGraph.set(nid, node);
      }

      if (j > 0) {
        const prevId = nids[j - 1];
        const d = haversineKm(coords[j - 1][0], coords[j - 1][1], coords[j][0], coords[j][1]);
        osmGraph.get(prevId).edges.push({ to: nid, dist: d });
        node.edges.push({ to: prevId, dist: d });
      }
    }
  }

  osmGraphNodesList = Array.from(osmGraph.values());
}

function findNearestGraphNode(lat, lon, maxMeters = 280) {
  if (osmGraphNodesList.length === 0) return null;
  const cosLat = Math.cos((lat * Math.PI) / 180);
  let bestNode = null;
  let bestSq = Infinity;

  for (let i = 0; i < osmGraphNodesList.length; i++) {
    const n = osmGraphNodesList[i];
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

function dijkstraPath(startId, endId) {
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
      const nd = cur.d + e.dist;
      if (nd < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, nd);
        prev.set(e.to, cur.id);
        heap.push({ id: e.to, d: nd });
      }
    }
  }

  if (!prev.has(endId)) return null;

  const path = [];
  let curId = endId;
  while (curId !== undefined) {
    const n = osmGraph.get(curId);
    path.push([n.lat, n.lon]);
    curId = prev.get(curId);
  }
  path.reverse();
  return path;
}

function stitchTrailWays(clickedWay) {
  const targetKey = clickedWay.relName || clickedWay.name;
  if (!targetKey) {
    return {
      title: HIGHWAY_LABELS[clickedWay.highway] || 'Sendero',
      coords: clickedWay.coords.slice()
    };
  }

  const candidates = osmTrails.filter((w) => {
    if (w.id === clickedWay.id) return false;
    return clickedWay.relName ? w.relName === clickedWay.relName : w.name === clickedWay.name;
  });

  let chainCoords = clickedWay.coords.slice();
  let chainNids = clickedWay.nodeIds.slice();
  const used = new Set([clickedWay.id]);

  let extended = true;
  let guard = 0;
  while (extended && guard++ < 220) {
    extended = false;
    const firstN = chainNids[0];
    const lastN = chainNids[chainNids.length - 1];

    for (let i = 0; i < candidates.length; i++) {
      const w = candidates[i];
      if (used.has(w.id)) continue;
      const wFirst = w.nodeIds[0];
      const wLast = w.nodeIds[w.nodeIds.length - 1];

      if (wFirst === lastN) {
        chainCoords.push(...w.coords.slice(1));
        chainNids.push(...w.nodeIds.slice(1));
        used.add(w.id);
        extended = true;
        break;
      } else if (wLast === lastN) {
        chainCoords.push(...w.coords.slice(0, -1).reverse());
        chainNids.push(...w.nodeIds.slice(0, -1).reverse());
        used.add(w.id);
        extended = true;
        break;
      } else if (wLast === firstN) {
        chainCoords = [...w.coords.slice(0, -1), ...chainCoords];
        chainNids = [...w.nodeIds.slice(0, -1), ...chainNids];
        used.add(w.id);
        extended = true;
        break;
      } else if (wFirst === firstN) {
        chainCoords = [...w.coords.slice(1).reverse(), ...chainCoords];
        chainNids = [...w.nodeIds.slice(1).reverse(), ...chainNids];
        used.add(w.id);
        extended = true;
        break;
      }
    }
  }

  return { title: targetKey, coords: chainCoords };
}

function coordsLengthKm(coords) {
  let d = 0;
  for (let i = 1; i < coords.length; i++) {
    d += haversineKm(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
  }
  return d;
}

window.analyzeOsmTrailById = async function (trailId) {
  const way = osmTrailsById.get(trailId);
  if (!way) return;
  map.closePopup();
  showToast('Calculando perfil altimétrico...');

  try {
    const stitched = stitchTrailWays(way);
    const verts = stitched.coords.map((c) => ({ lat: c[0], lon: c[1] }));
    const points = densifyVertices(verts);
    const hasEle = await sampleElevationsForPoints(points);
    const full = computeSegmentMetrics(points, 0, points.length - 1);

    const route = {
      id: 'osm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      name: stitched.title,
      createdAt: Date.now(),
      isOsm: true,
      reversed: false,
      hasEle,
      points,
      waypoints: [],
      totalDist: full.dist,
      totalGain: full.gain
    };

    await ensurePersistentStorage(true);
    await idbPut('routes', route);
    autoGpsA = false;
    updateGpsLockBtn();
    loadRouteToView(route, { forceVisible: true });

    showToast(
      hasEle
        ? `${stitched.title}: ${route.totalDist.toFixed(2)} km · +${route.totalGain} m`
        : `${stitched.title}: ${route.totalDist.toFixed(2)} km (sin DEM offline)`
    );
  } catch (err) {
    console.error(err);
    showToast('No se pudo analizar el sendero');
  }
};

window.startSnapDrawAt = function (lat, lon) {
  map.closePopup();
  startDrawMode(navigator.onLine ? 'brouter' : 'offline');
  addDrawPoint({ lat, lng: lon });
};

function renderOsmTrailsLayer() {
  osmLayerGroup.clearLayers();

  if (!osmVisible || osmTrails.length === 0) {
    if (map.hasLayer(osmLayerGroup)) map.removeLayer(osmLayerGroup);
    updateVectorControlsUI();
    return;
  }

  for (let i = 0; i < osmTrails.length; i++) {
    const w = osmTrails[i];
    const isHikingRel = Boolean(w.relName);
    const line = L.polyline(w.coords, {
      renderer: vectorCanvasRenderer,
      color: isHikingRel ? '#9333ea' : '#a855f7',
      weight: isHikingRel ? 3.5 : 2.6,
      opacity: isHikingRel ? 0.88 : 0.72,
      dashArray: isHikingRel ? null : '5, 5'
    });

    line.on('click', (e) => {
      if (isSelectingArea) return;
      L.DomEvent.stopPropagation(e);
      closeLayersPopover();
      if (isDrawing) {
        addDrawPoint(e.latlng);
        return;
      }

      const stitched = stitchTrailWays(w);
      const km = coordsLengthKm(stitched.coords);
      const typeTxt = HIGHWAY_LABELS[w.highway] || w.highway;
      const sacTxt = w.sacScale ? ` · ${w.sacScale}` : '';

      const html = `
        <strong>${escapeHtml(stitched.title)}</strong>
        <div style="font-size:11px;color:#64748b;">${escapeHtml(typeTxt)}${escapeHtml(sacTxt)} · ~${km.toFixed(2)} km</div>
        <div class="popup-ab-row">
          <button class="popup-ab-btn" style="background:#9333ea;" onclick="window.analyzeOsmTrailById('${w.id}')">Analizar sendero</button>
          <button class="popup-ab-btn" style="background:#f97316;" onclick="window.startSnapDrawAt(${e.latlng.lat.toFixed(6)}, ${e.latlng.lng.toFixed(6)})">Trazar aquí</button>
        </div>
      `;

      L.popup({ closeButton: true, offset: [0, -4] })
        .setLatLng(e.latlng)
        .setContent(html)
        .openOn(map);
    });

    line.addTo(osmLayerGroup);
  }

  if (!map.hasLayer(osmLayerGroup)) osmLayerGroup.addTo(map);
  updateVectorControlsUI();
}

function renderWaterLayer() {
  waterLayerGroup.clearLayers();

  if (!waterVisible || osmWater.length === 0) {
    if (map.hasLayer(waterLayerGroup)) map.removeLayer(waterLayerGroup);
    updateVectorControlsUI();
    return;
  }

  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const colorMain = isDark ? '#38bdf8' : '#0284c7';

  for (let i = 0; i < osmWater.length; i++) {
    const w = osmWater[i];
    const isRiver = w.waterway === 'river';
    const line = L.polyline(w.coords, {
      renderer: vectorCanvasRenderer,
      color: colorMain,
      weight: isRiver ? 4 : 2.5,
      opacity: isRiver ? 0.92 : 0.78
    });

    line.on('click', (e) => {
      if (isSelectingArea) return;
      L.DomEvent.stopPropagation(e);
      closeLayersPopover();
      if (isDrawing) {
        addDrawPoint(e.latlng);
        return;
      }

      const typeLbl = WATERWAY_LABELS[w.waterway] || 'Curso de agua';
      const title = w.name || typeLbl;
      const html = `
        <strong>💧 ${escapeHtml(title)}</strong>
        <div style="font-size:11px;color:#64748b;">${escapeHtml(typeLbl)}</div>
        <div class="popup-ab-row">
          <button class="popup-ab-btn" style="background:#f97316;" onclick="window.startSnapDrawAt(${e.latlng.lat.toFixed(6)}, ${e.latlng.lng.toFixed(6)})">Trazar desde aquí</button>
        </div>
      `;

      L.popup({ closeButton: true, offset: [0, -4] })
        .setLatLng(e.latlng)
        .setContent(html)
        .openOn(map);
    });

    line.addTo(waterLayerGroup);
  }

  if (!map.hasLayer(waterLayerGroup)) waterLayerGroup.addTo(map);
  updateVectorControlsUI();
}

function renderPoisLayer() {
  poisLayerGroup.clearLayers();

  if (!poisVisible || osmPois.length === 0) {
    if (map.hasLayer(poisLayerGroup)) map.removeLayer(poisLayerGroup);
    updateVectorControlsUI();
    return;
  }

  for (let i = 0; i < osmPois.length; i++) {
    const p = osmPois[i];
    const isCamp = p.category === 'camp';
    const iconHtml = isCamp
      ? '<div class="custom-pin pin-camp" style="width:24px;height:24px;">⛺</div>'
      : '<div class="custom-pin pin-water" style="width:22px;height:22px;">💧</div>';

    const m = L.marker([p.lat, p.lon], {
      icon: L.divIcon({
        className: '',
        html: iconHtml,
        iconSize: isCamp ? [24, 24] : [22, 22],
        iconAnchor: isCamp ? [12, 12] : [11, 11]
      }),
      zIndexOffset: 250
    });

    m.on('click', (e) => {
      if (isSelectingArea) return;
      L.DomEvent.stopPropagation(e);
      closeLayersPopover();
      if (isDrawing) {
        addDrawPoint({ lat: p.lat, lng: p.lon });
        return;
      }

      let gpsDistHtml = '';
      if (gpsLastPos) {
        const dKm = haversineKm(gpsLastPos.lat, gpsLastPos.lon, p.lat, p.lon);
        gpsDistHtml = `<div class="popup-gps-box">📍 En línea recta desde tu GPS: ${dKm.toFixed(2)} km</div>`;
      }

      const html = `
        <strong>${isCamp ? '⛺' : '💧'} ${escapeHtml(p.name || p.typeLabel)}</strong>
        <div style="font-size:11px;color:#64748b;">${escapeHtml(p.typeLabel)}</div>
        ${gpsDistHtml}
        <div class="popup-ab-row">
          <button class="popup-ab-btn" style="background:#f97316;" onclick="window.startSnapDrawAt(${p.lat.toFixed(6)}, ${p.lon.toFixed(6)})">Trazar aquí</button>
        </div>
      `;

      L.popup({ closeButton: true, offset: [0, -8] })
        .setLatLng([p.lat, p.lon])
        .setContent(html)
        .openOn(map);
    });

    m.addTo(poisLayerGroup);
  }

  if (!map.hasLayer(poisLayerGroup)) poisLayerGroup.addTo(map);
  updateVectorControlsUI();
}

function renderZonesLayer() {
  zonesLayerGroup.clearLayers();

  if (!zonesVisible || savedZones.length === 0) {
    if (map.hasLayer(zonesLayerGroup)) map.removeLayer(zonesLayerGroup);
    updateVectorControlsUI();
    return;
  }

  for (let i = 0; i < savedZones.length; i++) {
    const z = savedZones[i];
    const b = z.bbox;
    if (!b) continue;
    const rect = L.rectangle(
      [[b.south, b.west], [b.north, b.east]],
      {
        color: z.incompleteCount > 0 ? '#f59e0b' : '#14b8a6',
        weight: 2,
        dashArray: '6, 5',
        fillColor: z.incompleteCount > 0 ? '#f59e0b' : '#14b8a6',
        fillOpacity: 0.09,
        interactive: false
      }
    );
    const layersTxt = (z.layers || []).map((id) => TILE_LAYERS_CONFIG[id]?.label || id).join('+');
    rect.bindTooltip(`${z.name} (${layersTxt})`, {
      permanent: true,
      direction: 'center',
      className: 'zone-label'
    });
    rect.addTo(zonesLayerGroup);
  }

  if (!map.hasLayer(zonesLayerGroup)) zonesLayerGroup.addTo(map);
  updateVectorControlsUI();
}

function setOsmVisible(v) { osmVisible = v; localStorage.setItem('topogpx_osm_visible', v ? '1' : '0'); renderOsmTrailsLayer(); }
function setWaterVisible(v) { waterVisible = v; localStorage.setItem('topogpx_water_visible', v ? '1' : '0'); renderWaterLayer(); }
function setPoisVisible(v) { poisVisible = v; localStorage.setItem('topogpx_pois_visible', v ? '1' : '0'); renderPoisLayer(); }
function setZonesVisible(v) { zonesVisible = v; localStorage.setItem('topogpx_zones_visible', v ? '1' : '0'); renderZonesLayer(); }

async function loadAllVectorsFromIDB() {
  const [rawTrails, water, pois, zones] = await Promise.all([
    idbGetAll('osm_trails'),
    idbGetAll('osm_water'),
    idbGetAll('osm_pois'),
    idbGetAll('offline_zones')
  ]);

  // Limpieza automática de calles urbanas heredadas de v9–v11 para mantener el grafo rápido
  const staleRoadIds = [];
  const cleanTrails = [];
  for (let i = 0; i < rawTrails.length; i++) {
    const w = rawTrails[i];
    if (w.kind === 'road' || !TRAIL_HIGHWAYS.has(w.highway)) {
      staleRoadIds.push(w.id);
    } else {
      cleanTrails.push(w);
    }
  }
  if (staleRoadIds.length > 0) {
    idbDeleteBatch('osm_trails', staleRoadIds).catch(() => {});
  }

  osmTrails = cleanTrails;
  osmWater = water;
  osmPois = pois;
  savedZones = zones.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  buildOsmGraph();
  renderZonesLayer();
  renderWaterLayer();
  renderOsmTrailsLayer();
  renderPoisLayer();
}

/* --- Consultas Overpass rápidas, sin calles urbanas y con filtro por corredor --- */
async function postOverpassQuery(query, signal) {
  let sawRateLimit = false;
  let lastErr = null;

  for (let i = 0; i < OVERPASS_ENDPOINTS.length; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 18000);
    const onExtAbort = () => ctrl.abort();
    if (signal) signal.addEventListener('abort', onExtAbort, { once: true });

    try {
      const res = await fetch(OVERPASS_ENDPOINTS[i], {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: 'data=' + encodeURIComponent(query),
        signal: ctrl.signal
      });
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExtAbort);

      if (res.status === 429) {
        sawRateLimit = true;
        continue;
      }
      if (!res.ok) throw new Error('Overpass HTTP ' + res.status);
      return await res.json();
    } catch (err) {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExtAbort);
      if (signal && signal.aborted) throw err;
      lastErr = err;
    }
  }

  if (sawRateLimit) throw new Error('RATE_LIMIT');
  throw lastErr || new Error('Overpass sin respuesta');
}

function buildCorridorFilter(routePoints, radiusMeters = 2500) {
  const maxPts = 55;
  const n = routePoints.length;
  const coords = [];
  if (n <= maxPts) {
    for (let i = 0; i < n; i++) coords.push(`${routePoints[i].lat.toFixed(4)},${routePoints[i].lon.toFixed(4)}`);
  } else {
    const step = (n - 1) / (maxPts - 1);
    for (let s = 0; s < maxPts; s++) {
      const p = routePoints[Math.round(s * step)];
      coords.push(`${p.lat.toFixed(4)},${p.lon.toFixed(4)}`);
    }
  }
  return `around:${radiusMeters},${coords.join(',')}`;
}

function buildBboxChunks(bbox, maxSpan = 0.55) {
  const rows = Math.min(2, Math.max(1, Math.ceil((bbox.north - bbox.south) / maxSpan)));
  const cols = Math.min(2, Math.max(1, Math.ceil((bbox.east - bbox.west) / maxSpan)));
  const latStep = (bbox.north - bbox.south) / rows;
  const lonStep = (bbox.east - bbox.west) / cols;
  const out = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const s = bbox.south + r * latStep;
      const n = r === rows - 1 ? bbox.north : bbox.south + (r + 1) * latStep;
      const w = bbox.west + c * lonStep;
      const e = c === cols - 1 ? bbox.east : bbox.west + (c + 1) * lonStep;
      out.push(`${s.toFixed(4)},${w.toFixed(4)},${n.toFixed(4)},${e.toFixed(4)}`);
    }
  }
  return out;
}

function parseTrailsResponse(json) {
  const elements = json.elements || [];
  const nodeMap = new Map();
  const wayRelName = new Map();

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (el.type === 'node') {
      nodeMap.set(el.id, [el.lat, el.lon]);
    } else if (el.type === 'relation' && el.members) {
      const rName = (el.tags && (el.tags.name || el.tags.ref)) || '';
      if (rName) {
        for (let m = 0; m < el.members.length; m++) {
          const mem = el.members[m];
          if (mem.type === 'way' && !wayRelName.has(mem.ref)) wayRelName.set(mem.ref, rName);
        }
      }
    }
  }

  const ways = [];
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (el.type !== 'way' || !el.nodes || el.nodes.length < 2) continue;
    const tags = el.tags || {};
    if (!TRAIL_HIGHWAYS.has(tags.highway)) continue;

    const coords = [];
    const nodeIds = [];
    for (let j = 0; j < el.nodes.length; j++) {
      const nid = el.nodes[j];
      const c = nodeMap.get(nid);
      if (!c) continue;
      coords.push(c);
      nodeIds.push(nid);
    }
    if (coords.length < 2) continue;

    ways.push({
      id: 'w_' + el.id,
      osmId: el.id,
      kind: 'trail',
      name: tags.name || '',
      relName: wayRelName.get(el.id) || '',
      highway: tags.highway,
      sacScale: tags.sac_scale || '',
      coords,
      nodeIds
    });
  }
  return ways;
}

function parseWaterPoisResponse(json) {
  const elements = json.elements || [];
  const water = [];
  const pois = [];

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    const t = el.tags || {};

    if (el.type === 'way' && t.waterway && Array.isArray(el.geometry) && el.geometry.length >= 2) {
      water.push({
        id: 'wat_' + el.id,
        name: t.name || '',
        waterway: t.waterway,
        coords: el.geometry.map((g) => [g.lat, g.lon])
      });
    } else if (el.type === 'way' && el.center && t.tourism) {
      pois.push({
        id: 'pw_' + el.id,
        category: 'camp',
        typeLabel: POI_LABELS[t.tourism] || 'Camping',
        name: t.name || '',
        lat: el.center.lat,
        lon: el.center.lon
      });
    } else if (el.type === 'node') {
      if (
        t.tourism === 'camp_site' ||
        t.tourism === 'caravan_site' ||
        t.tourism === 'camp_pitch' ||
        t.tourism === 'alpine_hut' ||
        t.tourism === 'wilderness_hut' ||
        t.amenity === 'shelter'
      ) {
        const keyType = t.tourism || t.amenity;
        pois.push({
          id: 'pn_' + el.id,
          category: 'camp',
          typeLabel: POI_LABELS[keyType] || 'Camping / Refugio',
          name: t.name || '',
          lat: el.lat,
          lon: el.lon
        });
      } else if (t.amenity === 'drinking_water' || t.natural === 'spring') {
        const keyType = t.amenity || t.natural;
        pois.push({
          id: 'pn_' + el.id,
          category: 'water',
          typeLabel: POI_LABELS[keyType] || 'Fuente de agua',
          name: t.name || '',
          lat: el.lat,
          lon: el.lon
        });
      }
    }
  }
  return { water, pois };
}

async function fetchTrailsForTarget(target, signal, onProgress) {
  const filters = target.corridorPoints
    ? [buildCorridorFilter(target.corridorPoints, 2500)]
    : buildBboxChunks(target.bbox, 0.55);

  let totalWays = 0;
  for (let i = 0; i < filters.length; i++) {
    if (onProgress && filters.length > 1) onProgress(i + 1, filters.length);
    const f = filters[i];
    const q = `[out:json][timeout:20];
way["highway"~"^(path|footway|track|bridleway|steps)$"](${f})->.trails;
rel(bw.trails)["route"~"^(hiking|foot)$"]->.rels;
(.trails; .rels;);
out body;
.trails >;
out skel qt;`;
    const json = await postOverpassQuery(q, signal);
    const ways = parseTrailsResponse(json);
    if (ways.length > 0) await idbPutBatch('osm_trails', ways);
    totalWays += ways.length;
    if (i < filters.length - 1) await new Promise((r) => setTimeout(r, 800));
  }
  await loadAllVectorsFromIDB();
  return totalWays;
}

async function fetchWaterPoisForTarget(target, signal, onProgress) {
  const filters = target.corridorPoints
    ? [buildCorridorFilter(target.corridorPoints, 2500)]
    : buildBboxChunks(target.bbox, 0.65);

  let totalWater = 0;
  let totalPois = 0;

  for (let i = 0; i < filters.length; i++) {
    if (onProgress && filters.length > 1) onProgress(i + 1, filters.length);
    const f = filters[i];
    const q = `[out:json][timeout:20];
way["waterway"~"^(river|stream|brook|canal)$"](${f})->.wat;
(
  node["tourism"~"^(camp_site|caravan_site|alpine_hut|wilderness_hut|camp_pitch)$"](${f});
  node["amenity"~"^(drinking_water|shelter)$"](${f});
  node["natural"="spring"](${f});
)->.pn;
way["tourism"~"^(camp_site|caravan_site|alpine_hut|wilderness_hut)$"](${f})->.pw;
.wat out geom tags;
.pn out body;
.pw out center tags;`;
    const json = await postOverpassQuery(q, signal);
    const parsed = parseWaterPoisResponse(json);
    await Promise.all([
      idbPutBatch('osm_water', parsed.water),
      idbPutBatch('osm_pois', parsed.pois)
    ]);
    totalWater += parsed.water.length;
    totalPois += parsed.pois.length;
    if (i < filters.length - 1) await new Promise((r) => setTimeout(r, 700));
  }
  await loadAllVectorsFromIDB();
  return { water: totalWater, pois: totalPois };
}

btnToggleOsmTrails.addEventListener('click', () => {
  if (osmTrails.length === 0) return;
  setOsmVisible(!osmVisible);
  showToast(osmVisible ? 'Senderos visibles' : 'Senderos ocultos');
});

btnToggleWater.addEventListener('click', () => {
  if (osmWater.length === 0) return;
  setWaterVisible(!waterVisible);
  showToast(waterVisible ? 'Ríos y quebradas destacados' : 'Ríos ocultos');
});

btnTogglePois.addEventListener('click', () => {
  if (osmPois.length === 0) return;
  setPoisVisible(!poisVisible);
  showToast(poisVisible ? 'Campings y agua visibles' : 'Campings ocultos');
});

btnToggleZones.addEventListener('click', () => {
  if (savedZones.length === 0) return;
  setZonesVisible(!zonesVisible);
  showToast(zonesVisible ? 'Zonas offline visibles en el mapa' : 'Zonas offline ocultas');
});

btnDownloadTrailsView.addEventListener('click', async () => {
  if (!navigator.onLine) {
    showToast('Necesitas conexión para cargar senderos.');
    return;
  }
  const mb = map.getBounds();
  if (mb.getNorth() - mb.getSouth() > 1.2 || mb.getEast() - mb.getWest() > 1.2) {
    showToast('Acerca un poco más el mapa (máx. ~120 km).');
    return;
  }

  btnDownloadTrailsView.disabled = true;
  btnDownloadTrailsView.textContent = 'Cargando...';
  try {
    await ensurePersistentStorage(true);
    const cnt = await fetchTrailsForTarget(
      { bbox: { south: mb.getSouth(), west: mb.getWest(), north: mb.getNorth(), east: mb.getEast() } },
      null,
      (cur, tot) => { btnDownloadTrailsView.textContent = `Bloque ${cur}/${tot}...`; }
    );
    if (cnt > 0) setOsmVisible(true);
    showToast(cnt > 0 ? `+${cnt} senderos guardados offline` : 'No hay senderos OSM en esta vista');
  } catch (err) {
    showToast(err.message === 'RATE_LIMIT' ? 'Overpass saturado: espera 1–2 min' : 'Error al cargar senderos');
  } finally {
    btnDownloadTrailsView.disabled = false;
    btnDownloadTrailsView.textContent = '⬇ Senderos aquí';
  }
});

btnDownloadWaterPoisView.addEventListener('click', async () => {
  if (!navigator.onLine) {
    showToast('Necesitas conexión para cargar ríos y campings.');
    return;
  }
  const mb = map.getBounds();
  if (mb.getNorth() - mb.getSouth() > 1.5 || mb.getEast() - mb.getWest() > 1.5) {
    showToast('Acerca un poco más el mapa (máx. ~150 km).');
    return;
  }

  btnDownloadWaterPoisView.disabled = true;
  btnDownloadWaterPoisView.textContent = 'Cargando...';
  try {
    await ensurePersistentStorage(true);
    const res = await fetchWaterPoisForTarget(
      { bbox: { south: mb.getSouth(), west: mb.getWest(), north: mb.getNorth(), east: mb.getEast() } },
      null,
      (cur, tot) => { btnDownloadWaterPoisView.textContent = `Bloque ${cur}/${tot}...`; }
    );
    if (res.water > 0) setWaterVisible(true);
    if (res.pois > 0) setPoisVisible(true);
    showToast(`+${res.water} ríos · ${res.pois} campings/agua`);
  } catch (err) {
    showToast(err.message === 'RATE_LIMIT' ? 'Overpass saturado: espera 1–2 min' : 'Error al cargar ríos/campings');
  } finally {
    btnDownloadWaterPoisView.disabled = false;
    btnDownloadWaterPoisView.textContent = '⬇ Ríos y camp.';
  }
});

/* =========================================================================
   4.4 SELECCIÓN VISUAL DE ÁREA OFFLINE SOBRE EL MAPA (HASTA ~200×200 KM)
   ========================================================================= */
const areaOverlay = document.getElementById('areaOverlay');
const areaFrame = document.getElementById('areaFrame');
const areaBar = document.getElementById('areaBar');
const areaDimsText = document.getElementById('areaDimsText');
const areaHintText = document.getElementById('areaHintText');
const areaNameInput = document.getElementById('areaNameInput');
const btnAreaConfirm = document.getElementById('btnAreaConfirm');

function getFrameGeographicBounds() {
  const mapRect = document.getElementById('map').getBoundingClientRect();
  const frameRect = areaFrame.getBoundingClientRect();

  const nw = map.containerPointToLatLng([
    frameRect.left - mapRect.left,
    frameRect.top - mapRect.top
  ]);
  const se = map.containerPointToLatLng([
    frameRect.right - mapRect.left,
    frameRect.bottom - mapRect.top
  ]);

  const south = Math.min(nw.lat, se.lat);
  const north = Math.max(nw.lat, se.lat);
  const west = Math.min(nw.lng, se.lng);
  const east = Math.max(nw.lng, se.lng);
  const midLat = (south + north) / 2;

  const kmW = haversineKm(midLat, west, midLat, east);
  const kmH = haversineKm(south, west, north, west);

  return { south, west, north, east, kmW, kmH };
}

function updateAreaPickerMetrics() {
  if (!isSelectingArea) return;
  const b = getFrameGeographicBounds();
  const tilesZ14 = computeBboxTiles(b, 11, 14).length;
  const tilesZ15 = computeBboxTiles(b, 11, 15).length;
  const mb14 = ((tilesZ14 * 28) / 1024).toFixed(0);
  const mb15 = ((tilesZ15 * 28) / 1024).toFixed(0);

  areaDimsText.textContent = `Área: ${b.kmW.toFixed(1)} km × ${b.kmH.toFixed(1)} km`;

  if (tilesZ14 > 9000) {
    areaHintText.textContent = '⚠ Demasiado grande (>250 km): acerca un poco el zoom';
    btnAreaConfirm.disabled = true;
  } else if (tilesZ15 > 2600) {
    areaHintText.textContent = `Zona amplia: ~${mb14} MB en z14 · ~${mb15} MB en z15 (recomendado z14)`;
    btnAreaConfirm.disabled = false;
  } else {
    areaHintText.textContent = `~${mb14} MB (z14) · ~${mb15} MB (z15) por cada mapa`;
    btnAreaConfirm.disabled = false;
  }
}

function startAreaSelectionMode() {
  if (isDrawing) exitDrawMode();
  closeModal('offlineModal');
  closeLayersPopover();
  map.closePopup();

  isSelectingArea = true;
  bottomSheet.classList.add('hidden');
  areaOverlay.classList.remove('hidden');
  areaBar.classList.remove('hidden');
  areaNameInput.value = document.getElementById('offZoneNameInput').value.trim();

  if (savedZones.length > 0 && !zonesVisible) setZonesVisible(true);

  updateAreaPickerMetrics();
}

function exitAreaSelectionMode() {
  isSelectingArea = false;
  areaOverlay.classList.add('hidden');
  areaBar.classList.add('hidden');
  bottomSheet.classList.remove('hidden');
}

map.on('move zoom', () => {
  if (isSelectingArea) updateAreaPickerMetrics();
});

document.getElementById('btnPickAreaMap').addEventListener('click', startAreaSelectionMode);

document.getElementById('btnAreaCancel').addEventListener('click', () => {
  exitAreaSelectionMode();
  openModal('offlineModal');
});

btnAreaConfirm.addEventListener('click', async () => {
  const b = getFrameGeographicBounds();
  const typedName = areaNameInput.value.trim();
  customDownloadArea = {
    south: b.south,
    west: b.west,
    north: b.north,
    east: b.east,
    kmW: b.kmW,
    kmH: b.kmH,
    name: typedName
  };

  const z15Count = computeBboxTiles(b, 11, 15).length;
  if (z15Count > 3000) {
    ['topo', 'sat', 'osm'].forEach((id) => { layerZoomSelects[id].value = '14'; });
    showToast('Zona amplia: preseleccionado z14 (puedes cambiarlo por mapa)');
  }

  exitAreaSelectionMode();
  if (typedName) document.getElementById('offZoneNameInput').value = typedName;
  await refreshOfflineModalInfo();
  openModal('offlineModal');
});

document.getElementById('btnUseRouteArea').addEventListener('click', async () => {
  customDownloadArea = null;
  if (currentRoute) document.getElementById('offZoneNameInput').value = currentRoute.name;
  await refreshOfflineModalInfo();
});

/* =========================================================================
   4.5 DIBUJO HÍBRIDO: BROUTER ONLINE (CALLES+SENDEROS) + IMÁN OFFLINE
   ========================================================================= */
const btnDraw = document.getElementById('btnDraw');
const drawBar = document.getElementById('drawBar');
const drawStatsText = document.getElementById('drawStatsText');
const drawHintText = document.getElementById('drawHintText');
const drawNameInput = document.getElementById('drawNameInput');
const btnDrawSnap = document.getElementById('btnDrawSnap');
const btnDrawGpsPt = document.getElementById('btnDrawGpsPt');
const btnDrawUndo = document.getElementById('btnDrawUndo');
const btnDrawFinish = document.getElementById('btnDrawFinish');

function getEffectiveDrawMode() {
  if (drawSnapMode === 'brouter') {
    if (navigator.onLine) return 'brouter';
    return osmGraphNodesList.length > 0 ? 'offline' : 'free';
  }
  if (drawSnapMode === 'offline') {
    return osmGraphNodesList.length > 0 ? 'offline' : 'free';
  }
  return 'free';
}

function getDrawPolylineCoords() {
  if (drawNodes.length === 0) return [];
  const out = [[drawNodes[0].lat, drawNodes[0].lon]];
  for (let i = 1; i < drawNodes.length; i++) {
    const leg = drawNodes[i].legCoords;
    if (leg && leg.length > 1) out.push(...leg.slice(1));
    else out.push([drawNodes[i].lat, drawNodes[i].lon]);
  }
  return out;
}

function updateSnapButtonUI() {
  const mode = getEffectiveDrawMode();

  btnDrawSnap.classList.remove('on-all', 'on-trail');
  if (mode === 'brouter') {
    btnDrawSnap.classList.add('on-all');
    btnDrawSnap.textContent = '⚡ BRouter';
    drawHintText.textContent = 'Online: sigue cualquier calle o sendero automáticamente';
  } else if (mode === 'offline') {
    btnDrawSnap.classList.add('on-trail');
    btnDrawSnap.textContent = '🥾 Offline';
    drawHintText.textContent = 'Sin señal: imán sobre tus senderos descargados';
  } else {
    btnDrawSnap.textContent = '✏ Libre';
    drawHintText.textContent = 'Trazo libre en línea recta (arrastra puntos para ajustar)';
  }
}

function updateDrawUI() {
  const coords = getDrawPolylineCoords();
  const distKm = coordsLengthKm(coords);
  const n = drawNodes.length;
  drawStatsText.textContent = `${n} ${n === 1 ? 'punto' : 'puntos'} · ${distKm.toFixed(2)} km`;
  btnDrawUndo.disabled = n === 0 || isRoutingLeg;
  btnDrawFinish.disabled = n < 2 || isRoutingLeg;
  btnDrawGpsPt.classList.toggle('hidden', !gpsLastPos);
  updateSnapButtonUI();
}

function redrawPolylinePreview() {
  const latLngs = getDrawPolylineCoords();
  if (!drawPreviewLine) {
    drawPreviewLine = L.polyline(latLngs, {
      color: '#f97316',
      weight: 5,
      opacity: 0.95
    }).addTo(drawGroup);
  } else {
    drawPreviewLine.setLatLngs(latLngs);
  }
  updateDrawUI();
}

async function fetchBrouterLeg(pA, pB) {
  const profiles = ['hiking-mountain', 'trekking'];
  for (let i = 0; i < profiles.length; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9000);
    try {
      const url =
        `${BROUTER_URL}?lonlats=${pA.lon.toFixed(5)},${pA.lat.toFixed(5)}|${pB.lon.toFixed(5)},${pB.lat.toFixed(5)}` +
        `&profile=${profiles[i]}&alternativeidx=0&format=geojson`;
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) continue;
      const geo = await res.json();
      const raw = geo?.features?.[0]?.geometry?.coordinates;
      if (Array.isArray(raw) && raw.length >= 2) {
        return { coords: raw.map((c) => [c[1], c[0]]), routed: true };
      }
    } catch {
      clearTimeout(timer);
    }
  }
  return { coords: [[pA.lat, pA.lon], [pB.lat, pB.lon]], routed: false };
}

async function computeLegBetween(nodeA, nodeB, mode) {
  if (mode === 'brouter' && navigator.onLine) {
    return await fetchBrouterLeg(nodeA, nodeB);
  }
  if (mode === 'offline' && nodeA.snappedNodeId !== null && nodeB.snappedNodeId !== null) {
    const path = dijkstraPath(nodeA.snappedNodeId, nodeB.snappedNodeId);
    if (path && path.length > 1) return { coords: path, routed: true };
  }
  return { coords: [[nodeA.lat, nodeA.lon], [nodeB.lat, nodeB.lon]], routed: false };
}

async function addDrawPoint(latlng) {
  if (isRoutingLeg) return;
  const mode = getEffectiveDrawMode();

  let lat = latlng.lat;
  let lon = latlng.lng;
  let snappedNodeId = null;

  if (mode === 'offline') {
    const nearest = findNearestGraphNode(lat, lon, 280);
    if (nearest) {
      lat = nearest.lat;
      lon = nearest.lon;
      snappedNodeId = nearest.id;
    } else {
      showToast('Sin sendero cerca (<280 m): punto libre');
    }
  }

  let legCoords = [];
  let routed = false;

  if (drawNodes.length > 0) {
    const prev = drawNodes[drawNodes.length - 1];
    if (mode === 'brouter') {
      isRoutingLeg = true;
      drawHintText.textContent = 'Calculando ruta en calles/senderos...';
      btnDrawUndo.disabled = true;
      btnDrawFinish.disabled = true;
      const res = await computeLegBetween(prev, { lat, lon, snappedNodeId }, 'brouter');
      isRoutingLeg = false;
      legCoords = res.coords;
      routed = res.routed;
      if (routed && legCoords.length >= 2) {
        const endPt = legCoords[legCoords.length - 1];
        lat = endPt[0];
        lon = endPt[1];
      } else {
        showToast('Sin ruta OSM aquí: tramo recto');
      }
    } else if (mode === 'offline' && snappedNodeId !== null && prev.snappedNodeId !== null) {
      const res = await computeLegBetween(prev, { lat, lon, snappedNodeId }, 'offline');
      legCoords = res.coords;
      routed = res.routed;
      if (!routed) showToast('Senderos sin conexión: unido en línea recta');
    } else {
      legCoords = [[prev.lat, prev.lon], [lat, lon]];
    }
  }

  const idx = drawNodes.length;
  const isSnappedPin = mode === 'brouter' || snappedNodeId !== null;
  drawNodes.push({ lat, lon, snappedNodeId, modeToHere: mode, legCoords });

  const m = L.marker([lat, lon], {
    icon: makePinIcon(String(idx + 1), isSnappedPin ? 'pin-draw-snap' : 'pin-draw', 24),
    draggable: true,
    zIndexOffset: 700
  }).addTo(drawGroup);

  m.on('dragend', async () => {
    if (isRoutingLeg) return;
    const pos = m.getLatLng();
    const curIdx = drawMarkers.indexOf(m);
    if (curIdx === -1) return;

    const dragMode = getEffectiveDrawMode();
    let nLat = pos.lat;
    let nLon = pos.lng;
    let nSnapped = null;

    if (dragMode === 'offline') {
      const near = findNearestGraphNode(nLat, nLon, 280);
      if (near) {
        nLat = near.lat;
        nLon = near.lon;
        nSnapped = near.id;
        m.setLatLng([nLat, nLon]);
      }
    }

    drawNodes[curIdx].lat = nLat;
    drawNodes[curIdx].lon = nLon;
    drawNodes[curIdx].snappedNodeId = nSnapped;
    m.setIcon(makePinIcon(String(curIdx + 1), (dragMode === 'brouter' || nSnapped !== null) ? 'pin-draw-snap' : 'pin-draw', 24));

    isRoutingLeg = true;
    if (dragMode === 'brouter') drawHintText.textContent = 'Recalculando tramo...';

    if (curIdx > 0) {
      const rPrev = await computeLegBetween(drawNodes[curIdx - 1], drawNodes[curIdx], dragMode);
      drawNodes[curIdx].modeToHere = dragMode;
      drawNodes[curIdx].legCoords = rPrev.coords;
    }
    if (curIdx < drawNodes.length - 1) {
      const nextNode = drawNodes[curIdx + 1];
      const rNext = await computeLegBetween(drawNodes[curIdx], nextNode, dragMode);
      nextNode.modeToHere = dragMode;
      nextNode.legCoords = rNext.coords;
    }

    isRoutingLeg = false;
    redrawPolylinePreview();
  });

  drawMarkers.push(m);
  redrawPolylinePreview();
}

function startDrawMode(preferMode) {
  if (isSelectingArea) exitAreaSelectionMode();
  isDrawing = true;
  isRoutingLeg = false;
  drawNodes = [];
  drawMarkers = [];
  drawPreviewLine = null;
  drawGroup.clearLayers();
  drawNameInput.value = '';
  closeLayersPopover();
  map.closePopup();

  if (preferMode) {
    drawSnapMode = preferMode;
  } else {
    drawSnapMode = navigator.onLine ? 'brouter' : (osmGraphNodesList.length > 0 ? 'offline' : 'free');
  }

  if (getEffectiveDrawMode() === 'offline' && !osmVisible) setOsmVisible(true);

  btnDraw.classList.add('draw-active');
  bottomSheet.classList.add('hidden');
  drawBar.classList.remove('hidden');
  document.getElementById('map').style.cursor = 'crosshair';
  btnDrawFinish.textContent = '✓ Ver altimetría';
  updateDrawUI();

  const eff = getEffectiveDrawMode();
  showToast(
    eff === 'brouter'
      ? 'BRouter online: toca puntos en calles o senderos'
      : eff === 'offline'
      ? 'Imán offline activo en tus senderos'
      : 'Modo libre: toca puntos en el mapa'
  );
}

function exitDrawMode() {
  isDrawing = false;
  isRoutingLeg = false;
  drawNodes = [];
  drawMarkers = [];
  drawPreviewLine = null;
  drawGroup.clearLayers();

  btnDraw.classList.remove('draw-active');
  drawBar.classList.add('hidden');
  bottomSheet.classList.remove('hidden');
  document.getElementById('map').style.cursor = '';
}

btnDraw.addEventListener('click', () => {
  if (isDrawing) exitDrawMode();
  else startDrawMode();
});

btnDrawSnap.addEventListener('click', () => {
  const order = ['brouter', 'offline', 'free'];
  let nextIdx = (order.indexOf(drawSnapMode) + 1) % order.length;
  let nextMode = order[nextIdx];

  if (nextMode === 'brouter' && !navigator.onLine) {
    nextMode = osmGraphNodesList.length > 0 ? 'offline' : 'free';
    showToast('Sin internet: BRouter requiere señal');
  } else if (nextMode === 'offline' && osmGraphNodesList.length === 0) {
    nextMode = 'free';
    showToast('No hay senderos offline descargados');
  }

  drawSnapMode = nextMode;
  if (drawSnapMode === 'offline' && !osmVisible) setOsmVisible(true);
  updateSnapButtonUI();

  const labels = {
    brouter: 'BRouter online (calles y senderos)',
    offline: 'Imán offline (solo senderos)',
    free: 'Modo trazo libre'
  };
  showToast(labels[getEffectiveDrawMode()]);
});

document.getElementById('btnDrawEmpty').addEventListener('click', () => startDrawMode());
document.getElementById('btnDrawCancel').addEventListener('click', exitDrawMode);

btnDrawUndo.addEventListener('click', () => {
  if (drawNodes.length === 0 || isRoutingLeg) return;
  drawNodes.pop();
  const lastMarker = drawMarkers.pop();
  if (lastMarker) drawGroup.removeLayer(lastMarker);
  redrawPolylinePreview();
});

btnDrawGpsPt.addEventListener('click', () => {
  if (!gpsLastPos || isRoutingLeg) return;
  addDrawPoint({ lat: gpsLastPos.lat, lng: gpsLastPos.lon });
  map.panTo([gpsLastPos.lat, gpsLastPos.lon], { animate: true });
});

map.on('click', (e) => {
  closeLayersPopover();
  if (isSelectingArea) return;
  if (isDrawing) addDrawPoint(e.latlng);
});

function densifyVertices(vertices) {
  if (!vertices || vertices.length === 0) return [];
  let rawDist = 0;
  for (let i = 1; i < vertices.length; i++) {
    rawDist += haversineKm(vertices[i - 1].lat, vertices[i - 1].lon, vertices[i].lat, vertices[i].lon);
  }
  const stepKm = Math.max(0.05, rawDist / 450);

  const points = [{ lat: vertices[0].lat, lon: vertices[0].lon, ele: null, dist: 0 }];
  let cumDist = 0;

  for (let i = 0; i < vertices.length - 1; i++) {
    const a = vertices[i];
    const b = vertices[i + 1];
    const segDist = haversineKm(a.lat, a.lon, b.lat, b.lon);
    if (segDist < 0.0005) continue;

    const steps = Math.max(1, Math.ceil(segDist / stepKm));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const lat = a.lat + (b.lat - a.lat) * t;
      const lon = a.lon + (b.lon - a.lon) * t;
      const prev = points[points.length - 1];
      cumDist += haversineKm(prev.lat, prev.lon, lat, lon);
      points.push({ lat, lon, ele: null, dist: Math.round(cumDist * 10000) / 10000 });
    }
  }
  return points;
}

function latLonToTileExact(lat, lon, z) {
  const n = 2 ** z;
  const xExact = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const yExact = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  const x = Math.floor(xExact);
  const y = Math.floor(yExact);
  return { x, y, fx: (xExact - x) * 256, fy: (yExact - y) * 256 };
}

function buildDemTileUrl(z, x, y) {
  return DEM_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y);
}

async function decodeBlobToImageData(blob) {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(blob);
    ctx.drawImage(bmp, 0, 0, 256, 256);
    bmp.close();
  } else {
    await new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(blob);
      img.onload = () => { ctx.drawImage(img, 0, 0, 256, 256); URL.revokeObjectURL(url); resolve(); };
      img.onerror = (err) => { URL.revokeObjectURL(url); reject(err); };
      img.src = url;
    });
  }
  return ctx.getImageData(0, 0, 256, 256);
}

function readTerrariumPixel(data, px, py) {
  const idx = (py * 256 + px) * 4;
  return (data[idx] * 256 + data[idx + 1] + data[idx + 2] / 256) - 32768;
}

function sampleTerrariumTile(imageData, fx, fy) {
  const x0 = Math.max(0, Math.min(255, Math.floor(fx)));
  const y0 = Math.max(0, Math.min(255, Math.floor(fy)));
  const x1 = Math.min(255, x0 + 1);
  const y1 = Math.min(255, y0 + 1);
  const dx = fx - x0;
  const dy = fy - y0;

  const d = imageData.data;
  const v00 = readTerrariumPixel(d, x0, y0);
  const v10 = readTerrariumPixel(d, x1, y0);
  const v01 = readTerrariumPixel(d, x0, y1);
  const v11 = readTerrariumPixel(d, x1, y1);

  return (v00 * (1 - dx) + v10 * dx) * (1 - dy) + (v01 * (1 - dx) + v11 * dx) * dy;
}

async function fetchOpenMeteoElevations(points) {
  const CHUNK = 90;
  let filled = 0;
  for (let i = 0; i < points.length; i += CHUNK) {
    const slice = points.slice(i, i + CHUNK);
    const lats = slice.map((p) => p.lat.toFixed(5)).join(',');
    const lons = slice.map((p) => p.lon.toFixed(5)).join(',');
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lons}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('Open-Meteo HTTP ' + res.status);
    const json = await res.json();
    if (Array.isArray(json.elevation)) {
      json.elevation.forEach((val, j) => {
        if (typeof val === 'number' && !Number.isNaN(val)) {
          points[i + j].ele = Math.round(val * 10) / 10;
          filled++;
        }
      });
    }
  }
  return filled;
}

async function sampleElevationsForPoints(points) {
  const neededTiles = new Map();
  const coordsInfo = points.map((p) => {
    const c = latLonToTileExact(p.lat, p.lon, DEM_ZOOM);
    const k = `dem/${DEM_ZOOM}/${c.x}/${c.y}`;
    if (!neededTiles.has(k)) neededTiles.set(k, { key: k, x: c.x, y: c.y });
    return { key: k, fx: c.fx, fy: c.fy };
  });

  const decodedTiles = new Map();
  await Promise.all(
    Array.from(neededTiles.values()).map(async (t) => {
      try {
        let record = await idbGet('tiles', t.key);
        if ((!record || !record.blob) && navigator.onLine) {
          const url = buildDemTileUrl(DEM_ZOOM, t.x, t.y);
          const res = await fetch(url, { mode: 'cors' });
          if (res.ok) {
            const blob = await res.blob();
            record = { key: t.key, layerId: 'dem', blob, size: blob.size };
            await idbPut('tiles', record);
          }
        }
        if (record && record.blob) {
          const imgData = await decodeBlobToImageData(record.blob);
          decodedTiles.set(t.key, imgData);
        }
      } catch (err) {
        console.warn('DEM tile error:', t.key, err);
      }
    })
  );

  let validCount = 0;
  for (let i = 0; i < points.length; i++) {
    const info = coordsInfo[i];
    const imgData = decodedTiles.get(info.key);
    if (imgData) {
      const ele = sampleTerrariumTile(imgData, info.fx, info.fy);
      if (!Number.isNaN(ele) && ele > -500 && ele < 9000) {
        points[i].ele = Math.round(ele * 10) / 10;
        validCount++;
      }
    }
  }

  if (validCount < points.length && navigator.onLine) {
    try {
      const missing = points.filter((p) => p.ele === null);
      if (missing.length > 0) validCount += await fetchOpenMeteoElevations(missing);
    } catch (err) {
      console.warn('Open-Meteo fallback error:', err);
    }
  }

  return validCount > 0;
}

btnDrawFinish.addEventListener('click', async () => {
  if (drawNodes.length < 2 || isRoutingLeg) return;

  btnDrawFinish.disabled = true;
  btnDrawUndo.disabled = true;
  btnDrawFinish.textContent = 'Calculando altimetría...';

  try {
    const rawCoords = getDrawPolylineCoords();
    const verts = rawCoords.map((c) => ({ lat: c[0], lon: c[1] }));
    const points = densifyVertices(verts);
    const hasEle = await sampleElevationsForPoints(points);
    const fullMetrics = computeSegmentMetrics(points, 0, points.length - 1);

    const now = new Date();
    const stamp =
      `${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')} ` +
      `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    const usedSnap = drawNodes.some((n) => n.modeToHere !== 'free');
    const customName = drawNameInput.value.trim();

    const route = {
      id: 'draw_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      name: customName || `${usedSnap ? 'Ruta' : 'Trazo'} ${stamp}`,
      createdAt: Date.now(),
      isDrawn: true,
      reversed: false,
      hasEle,
      points,
      waypoints: [],
      totalDist: fullMetrics.dist,
      totalGain: fullMetrics.gain
    };

    await ensurePersistentStorage(true);
    await idbPut('routes', route);

    exitDrawMode();
    autoGpsA = false;
    updateGpsLockBtn();
    loadRouteToView(route, { forceVisible: true });

    if (hasEle) showToast(`${route.name}: ${route.totalDist.toFixed(2)} km · +${route.totalGain} m`);
    else showToast('Sin señal ni DEM offline en esta zona: solo distancia');
  } catch (err) {
    console.error(err);
    showToast('Error al procesar el trazo');
    btnDrawFinish.textContent = '✓ Ver altimetría';
    updateDrawUI();
  }
});

/* =========================================================================
   5. PARSEO GPX, EXPORTACIÓN, RENOMBRAR Y CÁLCULOS DE MONTAÑA
   ========================================================================= */
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function projectPointToRoute(lat, lon, points) {
  const cosLat = Math.cos((lat * Math.PI) / 180);
  let bestIdx = 0;
  let bestSq = Infinity;

  for (let i = 0; i < points.length; i++) {
    const dLat = points[i].lat - lat;
    const dLon = (points[i].lon - lon) * cosLat;
    const sq = dLat * dLat + dLon * dLon;
    if (sq < bestSq) { bestSq = sq; bestIdx = i; }
  }

  const p = points[bestIdx];
  const offRouteM = Math.round(haversineKm(lat, lon, p.lat, p.lon) * 1000);
  return { idx: bestIdx, distKm: p.dist, ele: p.ele, offRouteM };
}

function projectWaypointsToRoute(route) {
  if (!route.waypoints || route.waypoints.length === 0) return;
  route.waypoints.forEach((w) => {
    const proj = projectPointToRoute(w.lat, w.lon, route.points);
    w.nearestIdx = proj.idx;
    w.dist = proj.distKm;
    w.offRouteM = proj.offRouteM;
  });
  route.waypoints.sort((a, b) => a.nearestIdx - b.nearestIdx);
}

function parseGPX(xmlText, fileName) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('El archivo no es un XML/GPX válido.');

  let rawPts = Array.from(doc.getElementsByTagName('trkpt'));
  if (rawPts.length === 0) rawPts = Array.from(doc.getElementsByTagName('rtept'));
  if (rawPts.length < 2) throw new Error('El GPX no contiene suficientes puntos de ruta.');

  const nameNode =
    doc.querySelector('trk > name') ||
    doc.querySelector('metadata > name') ||
    doc.querySelector('rte > name');
  const name = (nameNode && nameNode.textContent.trim()) || fileName.replace(/\.gpx$/i, '');

  const points = [];
  let cumDist = 0;
  let hasEle = false;

  for (let i = 0; i < rawPts.length; i++) {
    const pt = rawPts[i];
    const lat = parseFloat(pt.getAttribute('lat'));
    const lon = parseFloat(pt.getAttribute('lon'));
    if (Number.isNaN(lat) || Number.isNaN(lon)) continue;

    const eleNode = pt.getElementsByTagName('ele')[0];
    const ele = eleNode ? parseFloat(eleNode.textContent) : null;
    if (ele !== null && !Number.isNaN(ele)) hasEle = true;

    if (points.length > 0) {
      const prev = points[points.length - 1];
      cumDist += haversineKm(prev.lat, prev.lon, lat, lon);
    }

    points.push({
      lat,
      lon,
      ele: ele !== null && !Number.isNaN(ele) ? Math.round(ele * 10) / 10 : null,
      dist: Math.round(cumDist * 10000) / 10000
    });
  }

  const wptNodes = Array.from(doc.getElementsByTagName('wpt'));
  const waypoints = wptNodes
    .map((w) => {
      const lat = parseFloat(w.getAttribute('lat'));
      const lon = parseFloat(w.getAttribute('lon'));
      if (Number.isNaN(lat) || Number.isNaN(lon)) return null;
      const wName = w.getElementsByTagName('name')[0]?.textContent?.trim() || 'Waypoint';
      const wDesc =
        w.getElementsByTagName('desc')[0]?.textContent?.trim() ||
        w.getElementsByTagName('cmt')[0]?.textContent?.trim() ||
        '';
      return { lat, lon, name: wName, desc: wDesc };
    })
    .filter(Boolean);

  const fullMetrics = computeSegmentMetrics(points, 0, points.length - 1);
  const route = {
    id: 'route_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
    name,
    createdAt: Date.now(),
    reversed: false,
    hasEle,
    points,
    waypoints,
    totalDist: fullMetrics.dist,
    totalGain: fullMetrics.gain
  };

  projectWaypointsToRoute(route);
  return route;
}

async function renameRouteById(routeId) {
  const route = await idbGet('routes', routeId);
  if (!route) return;
  const next = window.prompt('Nuevo nombre para la ruta:', route.name);
  if (next === null) return;
  const cleaned = next.trim();
  if (!cleaned || cleaned === route.name) return;

  route.name = cleaned;
  await idbPut('routes', route);

  if (currentRoute && currentRoute.id === route.id) {
    currentRoute.name = cleaned;
    document.getElementById('topRouteName').textContent = cleaned;
    document.getElementById('sheetTitle').textContent = cleaned;
  }

  if (document.getElementById('routesModal').classList.contains('open')) {
    await renderRoutesList();
  }
  showToast('Nombre actualizado');
}

document.getElementById('btnRenameActive').addEventListener('click', (e) => {
  e.stopPropagation();
  if (currentRoute) renameRouteById(currentRoute.id);
});

function exportRouteAsGPX(route) {
  const xmlEsc = (s) =>
    String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const wptsXml = (route.waypoints || [])
    .map(
      (w) =>
        `  <wpt lat="${w.lat.toFixed(6)}" lon="${w.lon.toFixed(6)}"><name>${xmlEsc(w.name)}</name>${
          w.desc ? `<desc>${xmlEsc(w.desc)}</desc>` : ''
        }</wpt>`
    )
    .join('\n');

  const ptsXml = route.points
    .map(
      (p) =>
        `      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}">${
          p.ele !== null ? `<ele>${p.ele.toFixed(1)}</ele>` : ''
        }</trkpt>`
    )
    .join('\n');

  const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="TopoGPX Offline" xmlns="http://www.topografix.com/GPX/1/1">
${wptsXml}
  <trk>
    <name>${xmlEsc(route.name)}</name>
    <trkseg>
${ptsXml}
    </trkseg>
  </trk>
</gpx>`;

  const blob = new Blob([gpx], { type: 'application/gpx+xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = (route.name.replace(/[^\w\-\s]/g, '').trim().replace(/\s+/g, '_') || 'ruta') + '.gpx';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('Archivo GPX exportado');
}

function computeSegmentMetrics(points, a, b) {
  const start = Math.max(0, Math.min(a, b));
  const end = Math.min(points.length - 1, Math.max(a, b));
  const dist = Math.max(0, points[end].dist - points[start].dist);

  let gain = 0;
  let loss = 0;
  let minEle = Infinity;
  let maxEle = -Infinity;
  let lastRefEle = null;
  let firstValidEle = null;
  let lastValidEle = null;
  const THRESHOLD_M = 3.0;

  for (let i = start; i <= end; i++) {
    const ele = points[i].ele;
    if (ele === null) continue;

    if (ele < minEle) minEle = ele;
    if (ele > maxEle) maxEle = ele;

    if (firstValidEle === null) firstValidEle = ele;
    lastValidEle = ele;

    if (lastRefEle === null) { lastRefEle = ele; continue; }

    const diff = ele - lastRefEle;
    if (diff >= THRESHOLD_M) { gain += diff; lastRefEle = ele; }
    else if (diff <= -THRESHOLD_M) { loss += Math.abs(diff); lastRefEle = ele; }
  }

  const hasEle = firstValidEle !== null;
  const distMeters = dist * 1000;
  const slope =
    hasEle && distMeters > 5 ? ((lastValidEle - firstValidEle) / distMeters) * 100 : 0;

  return {
    dist,
    gain: Math.round(gain),
    loss: Math.round(loss),
    minEle: hasEle ? Math.round(minEle) : null,
    maxEle: hasEle ? Math.round(maxEle) : null,
    slope
  };
}

function computeTimeHours(distKm, gainM, lossM, paceKey) {
  const p = PACES[paceKey] || PACES.mochila;
  const tHoriz = distKm / p.hSpeed;
  const tVert = gainM / p.climbMH + lossM / p.descMH;
  return Math.max(tHoriz, tVert) + 0.5 * Math.min(tHoriz, tVert);
}

function formatDuration(hours) {
  const totalMin = Math.round(hours * 60);
  if (totalMin < 1) return '< 1 min';
  if (totalMin < 60) return `${totalMin} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${h}h ${String(m).padStart(2, '0')}m`;
}

/* =========================================================================
   6. RENDERIZADO DE RUTA, SELECCIÓN DE DESTINO EN MAPA Y GRÁFICO
   ========================================================================= */
function makePinIcon(label, className, size = 26) {
  return L.divIcon({
    className: '',
    html: `<div class="custom-pin ${className}" style="width:${size}px;height:${size}px;">${label}</div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2]
  });
}

function buildGpsDistanceHtml(targetIdx) {
  if (!gpsProjection || !currentRoute) return '';
  const pts = currentRoute.points;

  if (targetIdx > gpsProjection.idx) {
    const m = computeSegmentMetrics(pts, gpsProjection.idx, targetIdx);
    const t = formatDuration(computeTimeHours(m.dist, m.gain, m.loss, activePace));
    return `<div class="popup-gps-box">📍 Desde tu GPS: ${m.dist.toFixed(2)} km<br>+${m.gain} m / -${m.loss} m · ${t}</div>`;
  }
  if (targetIdx < gpsProjection.idx) {
    const m = computeSegmentMetrics(pts, targetIdx, gpsProjection.idx);
    return `<div class="popup-gps-box">📍 Quedó atrás a ${m.dist.toFixed(2)} km de tu GPS</div>`;
  }
  return `<div class="popup-gps-box">📍 Estás justo en este punto</div>`;
}

function setDestinationPoint(ptIdx, customLabel = '') {
  if (!currentRoute) return;
  const maxIdx = currentRoute.points.length - 1;
  const targetIdx = Math.max(1, Math.min(maxIdx, ptIdx));

  if (gpsProjection && gpsProjection.idx < targetIdx) {
    autoGpsA = true;
    idxA = gpsProjection.idx;
  } else if (targetIdx <= idxA) {
    autoGpsA = false;
    idxA = 0;
  }

  idxB = targetIdx;
  destName = customLabel || `Km ${currentRoute.points[idxB].dist.toFixed(1)}`;
  sliderAEl.value = idxA;
  sliderBEl.value = idxB;
  updateGpsLockBtn();
  updateSegmentSelection();
  map.closePopup();

  const labelToast = gpsProjection && gpsProjection.idx < idxB
    ? `Navegando desde tu GPS hasta ${destName}`
    : `Destino B: ${destName}`;
  showToast(labelToast);
}

window.goToRoutePoint = function (ptIdx) { setDestinationPoint(ptIdx, ''); };

window.setPointFromIndex = function (ptIdx, target) {
  if (!currentRoute) return;
  const maxIdx = currentRoute.points.length - 1;
  if (target === 'A') {
    autoGpsA = false;
    idxA = Math.max(0, Math.min(maxIdx - 1, ptIdx));
    if (idxA >= idxB) { idxB = maxIdx; destName = ''; }
    sliderAEl.value = idxA;
    sliderBEl.value = idxB;
    updateGpsLockBtn();
    updateSegmentSelection();
    map.closePopup();
    showToast(`Punto A: Km ${currentRoute.points[idxA].dist.toFixed(1)}`);
  } else {
    setDestinationPoint(ptIdx, '');
  }
};

window.setPointFromWpt = function (wptIdx, target) {
  if (!currentRoute || !currentRoute.waypoints[wptIdx]) return;
  const w = currentRoute.waypoints[wptIdx];
  if (target === 'B') {
    setDestinationPoint(w.nearestIdx, w.name);
  } else {
    autoGpsA = false;
    const maxIdx = currentRoute.points.length - 1;
    idxA = Math.max(0, Math.min(maxIdx - 1, w.nearestIdx));
    if (idxA >= idxB) { idxB = maxIdx; destName = ''; }
    sliderAEl.value = idxA;
    sliderBEl.value = idxB;
    updateGpsLockBtn();
    updateSegmentSelection();
    map.closePopup();
    showToast(`Punto A: ${w.name}`);
  }
};

function handleTrackTap(e) {
  if (isSelectingArea) return;
  if (isDrawing) {
    L.DomEvent.stopPropagation(e);
    addDrawPoint(e.latlng);
    return;
  }
  if (!currentRoute || routeOpacityPct === 0) return;
  L.DomEvent.stopPropagation(e);
  closeLayersPopover();
  const proj = projectPointToRoute(e.latlng.lat, e.latlng.lng, currentRoute.points);
  const p = currentRoute.points[proj.idx];
  const eleTxt = p.ele !== null ? ` · ${Math.round(p.ele)} m` : '';
  const gpsHtml = buildGpsDistanceHtml(proj.idx);

  const html = `
    <strong>Punto de ruta</strong>
    <div style="font-size:11px;color:#64748b;">Km ${p.dist.toFixed(2)}${eleTxt}</div>
    ${gpsHtml}
    <div class="popup-ab-row">
      <button class="popup-ab-btn" style="background:#ef4444;" onclick="window.goToRoutePoint(${proj.idx})">Ir aquí (Destino B)</button>
      <button class="popup-ab-btn" style="background:#10b981;" onclick="window.setPointFromIndex(${proj.idx}, 'A')">Fijar A</button>
    </div>
  `;

  L.popup({ closeButton: true, offset: [0, -4] })
    .setLatLng([p.lat, p.lon])
    .setContent(html)
    .openOn(map);
}

function renderWaypointChips(route) {
  const wrap = document.getElementById('wptStripWrap');
  const container = document.getElementById('wptChips');

  if (!route.waypoints || route.waypoints.length === 0) {
    wrap.classList.add('hidden');
    container.innerHTML = '';
    return;
  }

  wrap.classList.remove('hidden');
  container.innerHTML = '';

  route.waypoints.forEach((w, i) => {
    const btn = document.createElement('button');
    btn.className = 'wpt-chip';
    btn.innerHTML = `<span>${escapeHtml(w.name)}</span><span class="wpt-chip-km">${w.dist.toFixed(1)}k</span>`;
    btn.addEventListener('click', () => {
      window.setPointFromWpt(i, wptTargetMode);
      map.panTo([w.lat, w.lon], { animate: true });
    });
    container.appendChild(btn);
  });
}

function loadRouteToView(route, opts = {}) {
  if (route.waypoints && route.waypoints.length > 0 && route.waypoints[0].nearestIdx === undefined) {
    projectWaypointsToRoute(route);
  }

  currentRoute = route;
  destName = opts.keepDest ? destName : '';
  localStorage.setItem('topogpx_last_route', route.id);

  document.getElementById('topRouteName').textContent = route.name;
  document.getElementById('sheetTitle').textContent = route.name;
  document.getElementById('btnRenameActive').classList.remove('hidden');
  document.getElementById('emptyState').classList.add('hidden');
  document.getElementById('analysisPanel').classList.remove('hidden');
  document.getElementById('btnFitRoute').classList.remove('hidden');
  btnRouteVis.classList.remove('hidden');

  document.getElementById('mDirection').textContent = route.reversed ? 'Invertida' : 'Original';
  document.getElementById('mWptCount').textContent = route.isOsm
    ? 'Sendero OSM'
    : route.isDrawn
    ? 'Trazo manual'
    : `${route.waypoints.length} wpts`;

  routeGroup.clearLayers();
  segmentGroup.clearLayers();
  routeMarkers = [];

  const latLngs = route.points.map((p) => [p.lat, p.lon]);

  L.polyline(latLngs, { color: '#000000', weight: 22, opacity: 0 })
    .on('click', handleTrackTap).addTo(routeGroup);

  baseLine = L.polyline(latLngs, { color: '#2563eb', weight: 4, opacity: 0.6 })
    .on('click', handleTrackTap).addTo(routeGroup);

  const pStart = route.points[0];
  const pEnd = route.points[route.points.length - 1];
  const mStart = L.marker([pStart.lat, pStart.lon], { icon: makePinIcon('I', 'pin-start', 24) })
    .bindPopup(() => `<strong>Inicio</strong><br>${pStart.ele !== null ? Math.round(pStart.ele) + ' m' : ''}${buildGpsDistanceHtml(0)}`)
    .addTo(routeGroup);
  routeMarkers.push(mStart);

  const lastIdx = route.points.length - 1;
  const mEnd = L.marker([pEnd.lat, pEnd.lon], { icon: makePinIcon('F', 'pin-end', 24) })
    .bindPopup(() => `
      <strong>Fin de ruta</strong>
      <div style="font-size:11px;color:#64748b;">Km ${route.totalDist.toFixed(2)}</div>
      ${buildGpsDistanceHtml(lastIdx)}
      <div class="popup-ab-row">
        <button class="popup-ab-btn" style="background:#ef4444;" onclick="window.goToRoutePoint(${lastIdx})">Ir hasta el Fin</button>
      </div>
    `)
    .addTo(routeGroup);
  routeMarkers.push(mEnd);

  route.waypoints.forEach((w, i) => {
    const mw = L.marker([w.lat, w.lon], { icon: makePinIcon('W', 'pin-wpt', 20) })
      .bindPopup(() => `
        <strong>${escapeHtml(w.name)}</strong>
        <div style="font-size:11px;color:#64748b;">Km ${w.dist.toFixed(2)}${w.desc ? ' · ' + escapeHtml(w.desc) : ''}</div>
        ${buildGpsDistanceHtml(w.nearestIdx)}
        <div class="popup-ab-row">
          <button class="popup-ab-btn" style="background:#ef4444;" onclick="window.setPointFromWpt(${i}, 'B')">Ir aquí (B)</button>
          <button class="popup-ab-btn" style="background:#10b981;" onclick="window.setPointFromWpt(${i}, 'A')">Fijar A</button>
        </div>
      `)
      .addTo(routeGroup);
    routeMarkers.push(mw);
  });

  renderWaypointChips(route);

  const maxIdx = route.points.length - 1;
  idxA = opts.initA !== undefined ? Math.max(0, Math.min(maxIdx - 1, opts.initA)) : 0;
  idxB = opts.initB !== undefined ? Math.max(idxA + 1, Math.min(maxIdx, opts.initB)) : maxIdx;

  sliderAEl.min = 0;
  sliderAEl.max = maxIdx;
  sliderAEl.value = idxA;
  sliderBEl.min = 0;
  sliderBEl.max = maxIdx;
  sliderBEl.value = idxB;

  segmentLine = L.polyline(latLngs, { color: '#f97316', weight: 6, opacity: 0.95 })
    .on('click', handleTrackTap).addTo(segmentGroup);

  markerA = L.marker([route.points[idxA].lat, route.points[idxA].lon], {
    icon: makePinIcon('A', 'pin-a', 28),
    zIndexOffset: 500
  }).addTo(segmentGroup);

  markerB = L.marker([route.points[idxB].lat, route.points[idxB].lon], {
    icon: makePinIcon('B', 'pin-b', 28),
    zIndexOffset: 500
  }).addTo(segmentGroup);

  if (opts.forceVisible && routeOpacityPct === 0) applyRouteVisibility(100);
  else applyRouteVisibility(routeOpacityPct, false);

  if (!opts.keepBounds) {
    setSheetMinimized(false);
    map.fitBounds(L.latLngBounds(latLngs), getMapFitPadding());
  }

  initElevationChart(route);
  updateSegmentSelection();
  updateGpsOnRoute();
}

function downsamplePoints(points, startIdx, endIdx, maxSamples = 320) {
  const len = endIdx - startIdx + 1;
  if (len <= maxSamples) {
    const out = [];
    for (let i = startIdx; i <= endIdx; i++) {
      if (points[i].ele !== null) out.push({ x: points[i].dist, y: points[i].ele });
    }
    return out;
  }
  const step = (len - 1) / (maxSamples - 1);
  const out = [];
  for (let s = 0; s < maxSamples; s++) {
    const idx = Math.round(startIdx + s * step);
    const p = points[idx];
    if (p && p.ele !== null) out.push({ x: p.dist, y: p.ele });
  }
  return out;
}

const overlaysPlugin = {
  id: 'routeOverlays',
  afterDatasetsDraw(chart) {
    if (!currentRoute) return;
    const { ctx, chartArea, scales } = chart;
    if (!chartArea || !scales.x || !scales.y) return;

    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    ctx.save();

    const distA = currentRoute.points[idxA]?.dist ?? 0;
    const distB = currentRoute.points[idxB]?.dist ?? 0;
    const xA = scales.x.getPixelForValue(distA);
    const xB = scales.x.getPixelForValue(distB);

    ctx.fillStyle = 'rgba(249, 115, 22, 0.12)';
    ctx.fillRect(xA, chartArea.top, Math.max(0, xB - xA), chartArea.bottom - chartArea.top);

    if (currentRoute.waypoints && currentRoute.waypoints.length > 0) {
      let lastLabelX = -100;
      ctx.font = '600 9px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textAlign = 'center';

      currentRoute.waypoints.forEach((w) => {
        if (w.dist === undefined) return;
        const xW = scales.x.getPixelForValue(w.dist);
        if (xW < chartArea.left || xW > chartArea.right) return;

        ctx.strokeStyle = isDark ? 'rgba(96, 165, 250, 0.55)' : 'rgba(59, 130, 246, 0.55)';
        ctx.lineWidth = 1.2;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(xW, chartArea.top + 12);
        ctx.lineTo(xW, chartArea.bottom);
        ctx.stroke();
        ctx.setLineDash([]);

        if (xW - lastLabelX > 46) {
          const shortName = w.name.length > 9 ? w.name.slice(0, 8) + '…' : w.name;
          const tw = ctx.measureText(shortName).width + 6;
          const clampedX = Math.max(chartArea.left + tw / 2, Math.min(chartArea.right - tw / 2, xW));
          ctx.fillStyle = isDark ? 'rgba(30, 64, 175, 0.85)' : 'rgba(59, 130, 246, 0.9)';
          ctx.fillRect(clampedX - tw / 2, chartArea.top, tw, 12);
          ctx.fillStyle = '#ffffff';
          ctx.fillText(shortName, clampedX, chartArea.top + 9);
          lastLabelX = clampedX;
        }
      });
    }

    ctx.strokeStyle = '#10b981';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(xA, chartArea.top);
    ctx.lineTo(xA, chartArea.bottom);
    ctx.stroke();

    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(xB, chartArea.top);
    ctx.lineTo(xB, chartArea.bottom);
    ctx.stroke();

    if (gpsProjection) {
      const xG = scales.x.getPixelForValue(gpsProjection.distKm);
      if (xG >= chartArea.left && xG <= chartArea.right) {
        ctx.strokeStyle = '#2563eb';
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.moveTo(xG, chartArea.top);
        ctx.lineTo(xG, chartArea.bottom);
        ctx.stroke();

        if (gpsProjection.ele !== null) {
          const yG = scales.y.getPixelForValue(gpsProjection.ele);
          ctx.fillStyle = '#2563eb';
          ctx.beginPath();
          ctx.arc(xG, yG, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2;
          ctx.stroke();
        }
      }
    }

    ctx.restore();
  }
};

function initElevationChart(route) {
  const ctx = document.getElementById('elevChart').getContext('2d');
  if (elevChart) elevChart.destroy();

  const fullData = downsamplePoints(route.points, 0, route.points.length - 1, 350);
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const gridColor = isDark ? 'rgba(148, 163, 184, 0.14)' : 'rgba(15, 23, 42, 0.08)';
  const tickColor = isDark ? '#94a3b8' : '#64748b';

  elevChart = new Chart(ctx, {
    type: 'line',
    data: {
      datasets: [
        {
          label: 'Ruta',
          data: fullData,
          borderColor: isDark ? '#475569' : '#94a3b8',
          backgroundColor: isDark ? 'rgba(71, 85, 105, 0.2)' : 'rgba(148, 163, 184, 0.18)',
          borderWidth: 1.5,
          fill: true,
          pointRadius: 0,
          tension: 0.15
        },
        {
          label: 'Tramo A-B',
          data: fullData,
          borderColor: '#f97316',
          backgroundColor: 'rgba(249, 115, 22, 0.28)',
          borderWidth: 2.5,
          fill: true,
          pointRadius: 0,
          tension: 0.15
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'nearest', intersect: false },
      layout: { padding: { top: 4 } },
      plugins: {
        legend: { display: false },
        tooltip: {
          enabled: true,
          displayColors: false,
          callbacks: {
            title: (items) => `${Number(items[0].parsed.x).toFixed(2)} km`,
            label: (item) => `${Math.round(item.parsed.y)} m s.n.m.`
          }
        }
      },
      scales: {
        x: {
          type: 'linear',
          min: 0,
          max: Math.max(0.01, route.totalDist),
          grid: { color: gridColor },
          ticks: { color: tickColor, maxTicksLimit: 6, font: { size: 10 }, callback: (v) => `${Number(v).toFixed(1)}k` }
        },
        y: {
          grid: { color: gridColor },
          ticks: { color: tickColor, maxTicksLimit: 4, font: { size: 10 }, callback: (v) => `${Math.round(v)}m` }
        }
      }
    },
    plugins: [overlaysPlugin]
  });
}

let rafPending = false;
function scheduleSegmentUpdate() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    updateSegmentSelection();
  });
}

function updateSegmentSelection(skipGpsRefresh = false) {
  if (!currentRoute) return;
  const pts = currentRoute.points;
  const maxIdx = pts.length - 1;

  const pctA = maxIdx > 0 ? (idxA / maxIdx) * 100 : 0;
  const pctB = maxIdx > 0 ? (idxB / maxIdx) * 100 : 100;
  const rangeFill = document.getElementById('rangeFill');
  rangeFill.style.left = pctA + '%';
  rangeFill.style.width = Math.max(0, pctB - pctA) + '%';

  const pA = pts[idxA];
  const pB = pts[idxB];
  document.getElementById('lblA').textContent =
    `${autoGpsA ? 'GPS · ' : ''}${pA.dist.toFixed(2)} km${pA.ele !== null ? ' · ' + Math.round(pA.ele) + 'm' : ''}`;
  document.getElementById('lblB').textContent =
    `${pB.dist.toFixed(2)} km${pB.ele !== null ? ' · ' + Math.round(pB.ele) + 'm' : ''}`;

  const m = computeSegmentMetrics(pts, idxA, idxB);
  const isFull = idxA === 0 && idxB === maxIdx;
  const estHours = computeTimeHours(m.dist, m.gain, m.loss, activePace);

  document.getElementById('mDist').textContent = `${m.dist.toFixed(2)} km`;
  let rangeSub = isFull ? 'Ruta total' : 'Tramo A–B';
  if (autoGpsA) rangeSub = destName ? `GPS → ${destName}` : 'GPS → B';
  document.getElementById('mRangeSub').textContent = rangeSub;

  document.getElementById('mGain').textContent = `+${m.gain} m`;
  document.getElementById('mLoss').textContent = `-${m.loss} m`;
  document.getElementById('mTime').textContent = formatDuration(estHours);
  document.getElementById('mPaceLabel').textContent = `${PACES[activePace].label} ↻`;
  document.getElementById('mMax').textContent = m.maxEle !== null ? `${m.maxEle} m` : '-- m';
  document.getElementById('mMin').textContent = m.minEle !== null ? `Min ${m.minEle} m` : 'Sin elev.';
  const sign = m.slope > 0.05 ? '+' : '';
  document.getElementById('mSlope').textContent = `${sign}${m.slope.toFixed(1)}%`;

  const segLatLngs = [];
  for (let i = idxA; i <= idxB; i++) segLatLngs.push([pts[i].lat, pts[i].lon]);
  segmentLine.setLatLngs(segLatLngs);
  markerA.setLatLng([pA.lat, pA.lon]);
  markerB.setLatLng([pB.lat, pB.lon]);

  if (elevChart) {
    elevChart.data.datasets[1].data = downsamplePoints(pts, idxA, idxB, 250);
    elevChart.update('none');
  }

  if (!skipGpsRefresh && gpsLastPos) updateGpsOnRoute(true);
}

document.getElementById('cardPace').addEventListener('click', () => {
  const nextIdx = (PACE_ORDER.indexOf(activePace) + 1) % PACE_ORDER.length;
  activePace = PACE_ORDER[nextIdx];
  localStorage.setItem('topogpx_pace', activePace);
  updateSegmentSelection();
  showToast(`Ritmo: ${PACES[activePace].label}`);
});

const wptTargetToggle = document.getElementById('wptTargetToggle');
wptTargetToggle.addEventListener('click', () => {
  wptTargetMode = wptTargetMode === 'B' ? 'A' : 'B';
  wptTargetToggle.textContent = wptTargetMode === 'B' ? 'Destino B' : 'Inicio A';
  wptTargetToggle.classList.toggle('mode-a', wptTargetMode === 'A');
  wptTargetToggle.classList.toggle('mode-b', wptTargetMode === 'B');
});

const sliderAEl = document.getElementById('sliderA');
const sliderBEl = document.getElementById('sliderB');

sliderAEl.addEventListener('input', () => {
  autoGpsA = false;
  updateGpsLockBtn();
  let val = parseInt(sliderAEl.value, 10);
  if (val >= idxB) { val = Math.max(0, idxB - 1); sliderAEl.value = val; }
  idxA = val;
  scheduleSegmentUpdate();
});

sliderBEl.addEventListener('input', () => {
  let val = parseInt(sliderBEl.value, 10);
  if (val <= idxA) { val = Math.min(currentRoute.points.length - 1, idxA + 1); sliderBEl.value = val; }
  idxB = val;
  destName = '';
  scheduleSegmentUpdate();
});

document.getElementById('btnResetSelection').addEventListener('click', () => {
  if (!currentRoute) return;
  autoGpsA = false;
  destName = '';
  idxA = 0;
  idxB = currentRoute.points.length - 1;
  sliderAEl.value = idxA;
  sliderBEl.value = idxB;
  updateGpsLockBtn();
  updateSegmentSelection();
  fitCurrentRoute();
});

document.getElementById('btnZoomSegment').addEventListener('click', () => {
  if (!segmentLine) return;
  map.fitBounds(segmentLine.getBounds(), getMapFitPadding());
});

document.getElementById('btnReverseRoute').addEventListener('click', async () => {
  if (!currentRoute) return;
  autoGpsA = false;
  destName = '';
  updateGpsLockBtn();

  const oldPts = currentRoute.points;
  const maxIdx = oldPts.length - 1;
  const revPts = [];
  let cumDist = 0;

  for (let i = maxIdx; i >= 0; i--) {
    const p = oldPts[i];
    if (revPts.length > 0) {
      const prev = revPts[revPts.length - 1];
      cumDist += haversineKm(prev.lat, prev.lon, p.lat, p.lon);
    }
    revPts.push({ lat: p.lat, lon: p.lon, ele: p.ele, dist: Math.round(cumDist * 10000) / 10000 });
  }

  const nextA = maxIdx - idxB;
  const nextB = maxIdx - idxA;

  currentRoute.points = revPts;
  currentRoute.reversed = !currentRoute.reversed;
  const full = computeSegmentMetrics(revPts, 0, maxIdx);
  currentRoute.totalDist = full.dist;
  currentRoute.totalGain = full.gain;
  projectWaypointsToRoute(currentRoute);

  await idbPut('routes', currentRoute);
  loadRouteToView(currentRoute, { keepBounds: true, initA: nextA, initB: nextB });
  showToast(`Sentido invertido (${currentRoute.reversed ? 'inverso' : 'original'})`);
});

function fitCurrentRoute() {
  if (!currentRoute) return;
  const latLngs = currentRoute.points.map((p) => [p.lat, p.lon]);
  map.fitBounds(L.latLngBounds(latLngs), getMapFitPadding());
}

/* =========================================================================
   7. DESCARGA HÍBRIDA (BACKGROUND FETCH + COLA REANUDABLE + VECTORES OPCIONALES)
   ========================================================================= */
const layerCheckboxes = {
  topo: document.getElementById('chkLayerTopo'),
  sat: document.getElementById('chkLayerSat'),
  osm: document.getElementById('chkLayerOsm')
};

const layerZoomSelects = {
  topo: document.getElementById('zoomLayerTopo'),
  sat: document.getElementById('zoomLayerSat'),
  osm: document.getElementById('zoomLayerOsm')
};

const layerCards = {
  topo: document.getElementById('cardDlTopo'),
  sat: document.getElementById('cardDlSat'),
  osm: document.getElementById('cardDlOsm')
};

const layerBadges = {
  topo: document.getElementById('badgeLayerTopo'),
  sat: document.getElementById('badgeLayerSat'),
  osm: document.getElementById('badgeLayerOsm')
};

const chkDlTrails = document.getElementById('chkDlTrails');
const chkDlWaterPois = document.getElementById('chkDlWaterPois');
const chkBgFetch = document.getElementById('chkBgFetch');
const bgFetchHint = document.getElementById('bgFetchHint');
const offlineJobDot = document.getElementById('offlineJobDot');
const activeJobBox = document.getElementById('activeJobBox');
const activeJobTitle = document.getElementById('activeJobTitle');
const activeJobSub = document.getElementById('activeJobSub');
const activeJobProgressWrap = document.getElementById('activeJobProgressWrap');
const activeJobProgressFill = document.getElementById('activeJobProgressFill');
const btnResumeJob = document.getElementById('btnResumeJob');
const btnDiscardJob = document.getElementById('btnDiscardJob');

function isBgFetchSupported() {
  return 'serviceWorker' in navigator && 'BackgroundFetchManager' in self;
}

if (!isBgFetchSupported()) {
  chkBgFetch.checked = false;
  chkBgFetch.disabled = true;
  bgFetchHint.textContent = 'No disponible en este navegador (usa pantalla activa + cola reanudable)';
}

['topo', 'sat', 'osm'].forEach((id) => {
  layerCheckboxes[id].checked = id === activeLayerId;
});

function getLayerZoom(id) {
  return parseInt(layerZoomSelects[id].value, 10) || 14;
}

function latLonToTile(lat, lon, z) {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n
  );
  return { x, y };
}

function computeCorridorTiles(route, minZoom = 11, maxZoom = 15) {
  const tilesMap = new Map();
  const pts = route.points;

  for (let z = minZoom; z <= maxZoom; z++) {
    const margin = 1;
    const maxTile = 2 ** z - 1;
    let lastDist = -1;

    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (i !== 0 && i !== pts.length - 1 && p.dist - lastDist < 0.3) continue;
      lastDist = p.dist;

      const center = latLonToTile(p.lat, p.lon, z);
      for (let dx = -margin; dx <= margin; dx++) {
        for (let dy = -margin; dy <= margin; dy++) {
          const x = center.x + dx;
          const y = center.y + dy;
          if (x >= 0 && x <= maxTile && y >= 0 && y <= maxTile) {
            const k = `${z}/${x}/${y}`;
            if (!tilesMap.has(k)) tilesMap.set(k, { z, x, y });
          }
        }
      }
    }
  }
  return Array.from(tilesMap.values());
}

function computeBboxTiles(b, minZoom = 11, maxZoom = 15) {
  const tiles = [];
  for (let z = minZoom; z <= maxZoom; z++) {
    const maxTile = 2 ** z - 1;
    const nw = latLonToTile(b.north, b.west, z);
    const se = latLonToTile(b.south, b.east, z);
    const xMin = Math.max(0, Math.min(nw.x, se.x));
    const xMax = Math.min(maxTile, Math.max(nw.x, se.x));
    const yMin = Math.max(0, Math.min(nw.y, se.y));
    const yMax = Math.min(maxTile, Math.max(nw.y, se.y));
    for (let x = xMin; x <= xMax; x++) {
      for (let y = yMin; y <= yMax; y++) {
        tiles.push({ z, x, y });
      }
    }
  }
  return tiles;
}

function getDownloadTargetArea() {
  if (customDownloadArea) {
    const a = customDownloadArea;
    return {
      ok: true,
      isCustom: true,
      label: `Área seleccionada (${a.kmW.toFixed(1)} × ${a.kmH.toFixed(1)} km)`,
      defaultName: a.name || `Zona ${a.kmW.toFixed(0)}x${a.kmH.toFixed(0)}km`,
      getTiles: (minZ, maxZ) => computeBboxTiles(a, minZ, maxZ),
      bbox: { south: a.south, west: a.west, north: a.north, east: a.east },
      corridorPoints: null
    };
  }

  if (currentRoute) {
    let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
    for (let i = 0; i < currentRoute.points.length; i++) {
      const p = currentRoute.points[i];
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }
    return {
      ok: true,
      isCustom: false,
      label: `Corredor de ruta: ${currentRoute.name} (${currentRoute.totalDist.toFixed(0)} km)`,
      defaultName: currentRoute.name,
      getTiles: (minZ, maxZ) => computeCorridorTiles(currentRoute, minZ, maxZ),
      bbox: { south: minLat - 0.03, west: minLon - 0.03, north: maxLat + 0.03, east: maxLon + 0.03 },
      corridorPoints: currentRoute.points
    };
  }

  const mb = map.getBounds();
  const b = { south: mb.getSouth(), west: mb.getWest(), north: mb.getNorth(), east: mb.getEast() };
  if (b.north - b.south > 2.0 || b.east - b.west > 2.0) {
    return { ok: false, isCustom: false, label: 'Usa "Elegir área en el mapa" o acerca el zoom' };
  }
  return {
    ok: true,
    isCustom: false,
    label: 'Vista actual en pantalla',
    defaultName: 'Zona visible',
    getTiles: (minZ, maxZ) => computeBboxTiles(b, minZ, maxZ),
    bbox: b,
    corridorPoints: null
  };
}

function getSelectedDownloadLayers() {
  return ['topo', 'sat', 'osm'].filter((id) => layerCheckboxes[id].checked);
}

function buildTileUrl(layerId, z, x, y) {
  const cfg = TILE_LAYERS_CONFIG[layerId];
  let url = cfg.url.replace('{z}', z).replace('{x}', x).replace('{y}', y);
  if (cfg.subdomains.length > 0) {
    const s = cfg.subdomains[(x + y) % cfg.subdomains.length];
    url = url.replace('{s}', s);
  }
  return url;
}

async function fetchTileWithRetry(url, signal, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, { mode: 'cors', signal });
    if (res.ok) return await res.blob();
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
      continue;
    }
    throw new Error('HTTP ' + res.status);
  }
}

function setOfflineModalTab(tab) {
  document.querySelectorAll('[data-off-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.offTab === tab);
  });
  document.getElementById('offTabDownload').classList.toggle('hidden', tab !== 'download');
  document.getElementById('offTabZones').classList.toggle('hidden', tab !== 'zones');
  if (tab === 'zones') renderZonesList();
}

document.querySelectorAll('[data-off-tab]').forEach((btn) => {
  btn.addEventListener('click', () => setOfflineModalTab(btn.dataset.offTab));
});

document.getElementById('btnToggleZonesModal').addEventListener('click', () => {
  if (savedZones.length === 0) {
    showToast('Aún no tienes zonas guardadas');
    return;
  }
  setZonesVisible(!zonesVisible);
  showToast(zonesVisible ? 'Zonas visibles en el mapa' : 'Zonas ocultas');
});

['topo', 'sat', 'osm'].forEach((id) => {
  layerCheckboxes[id].addEventListener('change', () => {
    if (!downloadController) refreshOfflineModalInfo();
  });
  layerZoomSelects[id].addEventListener('change', () => {
    if (!downloadController) refreshOfflineModalInfo();
  });
});

chkDlTrails.addEventListener('change', () => { if (!downloadController) refreshOfflineModalInfo(); });
chkDlWaterPois.addEventListener('change', () => { if (!downloadController) refreshOfflineModalInfo(); });

function attachBgFetchProgress(bgReg, jobName) {
  activeBgFetchReg = bgReg;
  const update = () => {
    const dl = bgReg.downloaded || 0;
    const tot = bgReg.downloadTotal || 0;
    const pct = tot > 0 ? Math.min(99, Math.round((dl / tot) * 100)) : 0;
    const dlMB = (dl / (1024 * 1024)).toFixed(1);
    const totMB = (tot / (1024 * 1024)).toFixed(1);

    activeJobBox.classList.remove('hidden');
    activeJobBox.classList.add('running');
    activeJobTitle.textContent = `2º plano: ${jobName}`;
    activeJobSub.textContent = tot > 0 ? `${dlMB} / ${totMB} MB (${pct}%)` : `${dlMB} MB`;
    activeJobProgressWrap.classList.add('visible');
    activeJobProgressFill.style.width = `${pct}%`;
    btnResumeJob.classList.add('hidden');
    btnDiscardJob.textContent = 'Cancelar 2º plano';
    offlineJobDot.classList.remove('hidden');
  };

  bgReg.onprogress = update;
  update();
}

async function syncActiveJobsUI() {
  const jobs = (await idbGetAll('download_jobs')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  activeBgFetchReg = null;
  currentPendingJob = null;

  if (isBgFetchSupported()) {
    try {
      const swReg = await navigator.serviceWorker.ready;
      const bgIds = await swReg.backgroundFetch.getIds();
      if (bgIds.length > 0) {
        const bgReg = await swReg.backgroundFetch.get(bgIds[0]);
        if (bgReg && bgReg.result === '') {
          const matchingJob = jobs.find((j) => j.id === bgReg.id);
          currentPendingJob = matchingJob || { id: bgReg.id, name: 'Mapa offline' };
          attachBgFetchProgress(bgReg, currentPendingJob.name);
          return;
        }
      }
    } catch (err) {
      console.warn('No se pudo consultar BackgroundFetch:', err);
    }
  }

  if (jobs.length > 0 && !downloadController) {
    const job = jobs[0];
    currentPendingJob = job;
    const rem = (job.tasks || []).length;
    if (rem === 0) {
      await idbDelete('download_jobs', job.id);
      currentPendingJob = null;
    } else {
      activeJobBox.classList.remove('hidden');
      activeJobBox.classList.remove('running');
      activeJobTitle.textContent =
        job.status === 'incomplete' ? `Incompleto: ${job.name}` : `Pausado: ${job.name}`;
      activeJobSub.textContent = `Faltan ${rem} tiles`;
      activeJobProgressWrap.classList.remove('visible');
      btnResumeJob.classList.remove('hidden');
      btnResumeJob.textContent = `▶ Completar (${rem} tiles)`;
      btnDiscardJob.textContent = 'Descartar';
      offlineJobDot.classList.remove('hidden');
      return;
    }
  }

  activeJobBox.classList.add('hidden');
  offlineJobDot.classList.toggle('hidden', !downloadController);
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', async (event) => {
    const data = event.data || {};
    if (data.type === 'BG_FETCH_FINISHED') {
      activeBgFetchReg = null;
      await loadAllVectorsFromIDB();
      await syncActiveJobsUI();
      await refreshOfflineModalInfo();
      leafletLayers[activeLayerId].redraw();
      if (data.missingCount === 0) {
        showToast(`"${data.name}" listo 100% offline`);
      } else {
        showToast(`"${data.name}": faltan ${data.missingCount} tiles (toca Completar)`);
      }
    } else if (data.type === 'BG_FETCH_ABORTED') {
      activeBgFetchReg = null;
      await syncActiveJobsUI();
      await refreshOfflineModalInfo();
      showToast('Descarga en 2º plano cancelada');
    }
  });
}

async function refreshOfflineModalInfo() {
  await syncActiveJobsUI();

  const area = getDownloadTargetArea();
  const selectedLayers = getSelectedDownloadLayers();
  const wantTrails = chkDlTrails.checked;
  const wantWaterPois = chkDlWaterPois.checked;
  const stats = await getTilesCacheStats();

  document.getElementById('offAreaLabel').textContent = area.label;
  document.getElementById('btnUseRouteArea').classList.toggle('hidden', !(area.isCustom && currentRoute));

  const nameInput = document.getElementById('offZoneNameInput');
  if (!nameInput.value.trim() && area.ok && area.defaultName) {
    nameInput.placeholder = `Nombre (ej: ${area.defaultName})`;
  }

  ['topo', 'sat', 'osm'].forEach((id) => {
    layerCards[id].classList.toggle('checked', layerCheckboxes[id].checked);
    const st = stats.byLayer[id];
    const badge = layerBadges[id];
    if (st.count > 0) {
      const mb = (st.bytes / (1024 * 1024)).toFixed(1);
      badge.textContent = `✓ ${mb} MB`;
      badge.classList.add('saved');
    } else {
      badge.textContent = '0 MB';
      badge.classList.remove('saved');
    }
  });

  document.getElementById('offExtrasStatus').innerHTML =
    `Guardado: <strong>DEM</strong> (${stats.byLayer.dem.count}) · <strong>Senderos</strong> (${osmTrails.length}) · <strong>Ríos</strong> (${osmWater.length}) · <strong>Campings</strong> (${osmPois.length})`;

  const totalMB = (stats.bytes / (1024 * 1024)).toFixed(1);
  const btnPersist = document.getElementById('btnRequestPersist');
  let persistTxt = '';
  if (navigator.storage && navigator.storage.persisted) {
    const persisted = await navigator.storage.persisted();
    persistTxt = persisted ? ' · Protegido ✓' : ' · Temporal';
    btnPersist.classList.toggle('hidden', persisted);
  } else {
    btnPersist.classList.add('hidden');
  }

  const btnStart = document.getElementById('btnStartDownload');
  let sizeWarning = '';

  if (activeBgFetchReg) {
    btnStart.disabled = true;
    btnStart.textContent = 'Espera a que termine el 2º plano';
  } else if (!area.ok) {
    btnStart.disabled = true;
    btnStart.textContent = 'Elige un área en el mapa arriba';
  } else if (selectedLayers.length === 0 && !wantTrails && !wantWaterPois) {
    btnStart.disabled = true;
    btnStart.textContent = 'Marca al menos un mapa o capa';
  } else if (selectedLayers.length === 0) {
    const parts = [];
    if (wantTrails) parts.push('Senderos');
    if (wantWaterPois) parts.push('Ríos/Campings');
    btnStart.disabled = false;
    btnStart.textContent = `Descargar solo ${parts.join(' + ')} (~0.5 MB)`;
  } else {
    const demTiles = area.getTiles(DEM_ZOOM, DEM_ZOOM);
    let estKB = demTiles.length * 35 + (wantTrails ? 300 : 0) + (wantWaterPois ? 200 : 0);
    const summaryParts = [];

    selectedLayers.forEach((id) => {
      const zMax = getLayerZoom(id);
      const count = area.getTiles(11, zMax).length;
      estKB += count * TILE_LAYERS_CONFIG[id].avgKB;
      summaryParts.push(`${TILE_LAYERS_CONFIG[id].shortName} z${zMax}`);
    });

    const estMBNum = estKB / 1024;
    const estMB = estMBNum.toFixed(1);
    btnStart.disabled = false;
    btnStart.textContent = `Descargar ${summaryParts.join(' + ')} (~${estMB} MB)`;
    if (estMBNum > 150) sizeWarning = ' · Descarga grande: usa Wi-Fi';
  }

  document.getElementById('offStorageLine').textContent =
    `Total en celular: ${totalMB} MB (${stats.count} tiles)${persistTxt}${sizeWarning}`;

  updateVectorControlsUI();
}

async function renderZonesList() {
  const container = document.getElementById('zonesList');
  savedZones = (await idbGetAll('offline_zones')).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  updateVectorControlsUI();

  if (savedZones.length === 0) {
    container.innerHTML =
      '<p style="text-align:center;color:var(--text-muted);font-size:13px;margin:14px 0;">Aún no tienes zonas guardadas. Usa "Nueva descarga" para crear tu primera zona offline.</p>';
    return;
  }

  container.innerHTML = '';
  savedZones.forEach((z) => {
    const item = document.createElement('div');
    item.className = 'route-item';
    const layersTxt = (z.layers || [])
      .map((id) => {
        const name = TILE_LAYERS_CONFIG[id]?.shortName || id;
        const zVal = z.layerZooms ? z.layerZooms[id] : z.maxZoom;
        return zVal ? `${name} z${zVal}` : name;
      })
      .join(' + ');
    const mb = ((z.bytes || 0) / (1024 * 1024)).toFixed(1);
    const dt = new Date(z.createdAt || Date.now());
    const dateTxt = `${String(dt.getDate()).padStart(2, '0')}/${String(dt.getMonth() + 1).padStart(2, '0')}`;
    const incTxt = z.incompleteCount > 0 ? ` · ⚠ Faltan ${z.incompleteCount}` : '';

    item.innerHTML = `
      <div class="route-item-info">
        <div class="route-item-name">${escapeHtml(z.name)}</div>
        <div class="route-item-meta">${escapeHtml(layersTxt)} · ${mb} MB · ${dateTxt}${incTxt}</div>
      </div>
      <div class="route-item-btns">
        <button class="btn-small-act primary" title="Ver zona en el mapa">🔍</button>
        <button class="btn-small-act" title="Renombrar zona">✎</button>
        <button class="btn-del" title="Eliminar zona y sus tiles">✕</button>
      </div>
    `;

    const focusZone = () => {
      if (z.bbox) {
        setZonesVisible(true);
        closeModal('offlineModal');
        map.fitBounds([[z.bbox.south, z.bbox.west], [z.bbox.north, z.bbox.east]], { padding: [32, 32] });
      }
    };

    item.querySelector('.route-item-info').addEventListener('click', focusZone);
    item.querySelectorAll('.btn-small-act')[0].addEventListener('click', (ev) => {
      ev.stopPropagation();
      focusZone();
    });

    item.querySelectorAll('.btn-small-act')[1].addEventListener('click', async (ev) => {
      ev.stopPropagation();
      const next = window.prompt('Nuevo nombre para la zona:', z.name);
      if (next === null || !next.trim()) return;
      z.name = next.trim();
      await idbPut('offline_zones', z);
      await loadAllVectorsFromIDB();
      await renderZonesList();
      showToast('Zona renombrada');
    });

    item.querySelector('.btn-del').addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (!confirm(`¿Eliminar la zona "${z.name}" y liberar sus mapas exclusivos?`)) return;

      const otherZones = savedZones.filter((o) => o.id !== z.id);
      const protectedKeys = new Set();
      otherZones.forEach((o) => {
        (o.tileKeys || []).forEach((k) => protectedKeys.add(k));
      });

      const keysToDelete = (z.tileKeys || []).filter((k) => !protectedKeys.has(k));
      await idbDeleteBatch('tiles', keysToDelete);
      await idbDelete('offline_zones', z.id);
      await loadAllVectorsFromIDB();
      await renderZonesList();
      await refreshOfflineModalInfo();
      showToast(`Zona eliminada (${keysToDelete.length} tiles liberados)`);
    });

    container.appendChild(item);
  });
}

async function runForegroundJob(job) {
  const tasks = job.tasks || [];
  const total = tasks.length;
  if (total === 0) {
    await idbDelete('download_jobs', job.id);
    await refreshOfflineModalInfo();
    return;
  }

  const btnStart = document.getElementById('btnStartDownload');
  const btnCancel = document.getElementById('btnCancelDownload');
  const barWrap = document.getElementById('dlProgressWrap');
  const barFill = document.getElementById('dlProgressFill');
  const statusTxt = document.getElementById('dlStatusText');

  activeJobBox.classList.add('hidden');
  btnStart.classList.add('hidden');
  btnCancel.classList.remove('hidden');
  barWrap.classList.add('visible');
  statusTxt.classList.remove('hidden');
  barFill.style.width = '0%';
  offlineJobDot.classList.remove('hidden');

  await acquireWakeLock();
  downloadController = new AbortController();

  let doneCount = 0;
  let downloadedBytes = 0;
  const completedKeys = new Set();

  const CONCURRENCY = 3;
  let pointer = 0;

  async function saveCheckpoint() {
    const remaining = tasks.filter((t) => !completedKeys.has(t.key));
    job.tasks = remaining;
    job.savedBytes = (job.savedBytes || 0) + downloadedBytes;
    job.updatedAt = Date.now();
    await idbPut('download_jobs', job);
  }

  async function worker() {
    while (pointer < total && !downloadController.signal.aborted) {
      const item = tasks[pointer++];
      try {
        const existing = await idbGet('tiles', item.key);
        if (existing) {
          completedKeys.add(item.key);
        } else {
          const blob = await fetchTileWithRetry(item.url, downloadController.signal, 2);
          downloadedBytes += blob.size;
          await idbPut('tiles', { key: item.key, layerId: item.layerId, blob, size: blob.size });
          completedKeys.add(item.key);
          await new Promise((r) => setTimeout(r, 65));
        }
      } catch (err) {
        if (downloadController.signal.aborted) break;
      }

      doneCount++;
      const pct = Math.round((doneCount / total) * 100);
      barFill.style.width = pct + '%';
      const dlMB = (downloadedBytes / (1024 * 1024)).toFixed(2);
      statusTxt.textContent = `${item.label}: ${doneCount}/${total} (${pct}%) · +${dlMB} MB`;

      if (doneCount % 30 === 0) saveCheckpoint().catch(() => {});
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  const aborted = downloadController.signal.aborted;
  downloadController = null;
  await releaseWakeLock();

  const remainingTasks = tasks.filter((t) => !completedKeys.has(t.key));

  if (job.zoneRecord) {
    const curZone = (await idbGet('offline_zones', job.zoneRecord.id)) || job.zoneRecord;
    curZone.bytes = (curZone.bytes || job.existingBytes || 0) + downloadedBytes;
    curZone.incompleteCount = remainingTasks.length;
    curZone.updatedAt = Date.now();
    await idbPut('offline_zones', curZone);
  }

  if (remainingTasks.length === 0) {
    await idbDelete('download_jobs', job.id);
    statusTxt.textContent = `"${job.name}" listo 100% offline.`;
    showToast(`"${job.name}" listo offline`);
  } else {
    job.tasks = remainingTasks;
    job.status = aborted ? 'paused' : 'incomplete';
    job.updatedAt = Date.now();
    await idbPut('download_jobs', job);
    statusTxt.textContent = aborted
      ? `Pausado. Faltan ${remainingTasks.length} tiles (puedes reanudar luego).`
      : `Completado parcialmente: faltan ${remainingTasks.length} tiles por límite de red.`;
    showToast(aborted ? 'Descarga pausada' : `Faltan ${remainingTasks.length} tiles`);
  }

  btnStart.classList.remove('hidden');
  btnCancel.classList.add('hidden');
  await loadAllVectorsFromIDB();
  await refreshOfflineModalInfo();
  leafletLayers[activeLayerId].redraw();
}

async function launchBackgroundFetchJob(job) {
  const swReg = await navigator.serviceWorker.ready;
  const urls = job.tasks.map((t) => t.url);
  const estBytes = job.tasks.reduce((acc, t) => {
    const kb = t.layerId === 'dem' ? 35 : (TILE_LAYERS_CONFIG[t.layerId]?.avgKB || 28);
    return acc + kb * 1024;
  }, 0);

  const bgReg = await swReg.backgroundFetch.fetch(job.id, urls, {
    title: `TopoGPX: ${job.name} (${urls.length} tiles)`,
    icons: [{ src: './icon.svg', sizes: '192x192', type: 'image/svg+xml' }],
    downloadTotal: estBytes
  });

  attachBgFetchProgress(bgReg, job.name);
  showToast('Descargando en 2º plano · Puedes bloquear el celular');
}

document.getElementById('btnRequestPersist').addEventListener('click', async () => {
  await ensurePersistentStorage(false);
  await refreshOfflineModalInfo();
});

document.getElementById('btnStartDownload').addEventListener('click', async () => {
  const area = getDownloadTargetArea();
  const selectedLayers = getSelectedDownloadLayers();
  const wantTrails = chkDlTrails.checked;
  const wantWaterPois = chkDlWaterPois.checked;

  if (!area.ok || (selectedLayers.length === 0 && !wantTrails && !wantWaterPois)) return;

  if (!navigator.onLine) {
    showToast('Necesitas conexión para descargar.');
    return;
  }

  await ensurePersistentStorage(true);

  const btnStart = document.getElementById('btnStartDownload');
  const statusTxt = document.getElementById('dlStatusText');
  btnStart.disabled = true;
  statusTxt.classList.remove('hidden');

  let vecNotes = [];

  // 1. Descargar vectores opcionales (livianos, sin calles urbanas, por corredor si hay GPX)
  if (wantTrails) {
    statusTxt.textContent = area.corridorPoints
      ? 'Descargando senderos del corredor...'
      : 'Descargando senderos de montaña...';
    try {
      const cnt = await fetchTrailsForTarget(area, null, (c, t) => {
        statusTxt.textContent = `Descargando senderos (bloque ${c}/${t})...`;
      });
      vecNotes.push(`${cnt} senderos`);
    } catch (err) {
      vecNotes.push(err.message === 'RATE_LIMIT' ? 'senderos (límite 429)' : 'senderos omitidos');
    }
  }

  if (wantWaterPois) {
    statusTxt.textContent = 'Descargando ríos, quebradas y campings...';
    try {
      const res = await fetchWaterPoisForTarget(area, null, (c, t) => {
        statusTxt.textContent = `Descargando ríos/campings (bloque ${c}/${t})...`;
      });
      vecNotes.push(`${res.water} ríos, ${res.pois} campings`);
    } catch (err) {
      vecNotes.push(err.message === 'RATE_LIMIT' ? 'ríos/camp. (límite 429)' : 'ríos/camp. omitidos');
    }
  }

  // Si el usuario solo quería vectores (sin mapas base), terminar aquí
  if (selectedLayers.length === 0) {
    await refreshOfflineModalInfo();
    statusTxt.textContent = `Vectores actualizados: ${vecNotes.join(' · ')}.`;
    showToast('Capas vectoriales actualizadas');
    return;
  }

  // 2. Armar lista única de tiles por capa + DEM z12
  statusTxt.textContent = 'Preparando cuadrantes de mapa...';
  const taskMap = new Map();
  const layerZooms = {};

  selectedLayers.forEach((layerId) => {
    const zMax = getLayerZoom(layerId);
    layerZooms[layerId] = zMax;
    const label = TILE_LAYERS_CONFIG[layerId].shortName;
    const coords = area.getTiles(11, zMax);
    for (let i = 0; i < coords.length; i++) {
      const t = coords[i];
      const key = `${layerId}/${t.z}/${t.x}/${t.y}`;
      if (!taskMap.has(key)) {
        taskMap.set(key, { layerId, label, key, url: buildTileUrl(layerId, t.z, t.x, t.y) });
      }
    }
  });

  const demCoords = area.getTiles(DEM_ZOOM, DEM_ZOOM);
  for (let i = 0; i < demCoords.length; i++) {
    const t = demCoords[i];
    const key = `dem/${t.z}/${t.x}/${t.y}`;
    if (!taskMap.has(key)) {
      taskMap.set(key, { layerId: 'dem', label: 'Altimetría DEM', key, url: buildDemTileUrl(t.z, t.x, t.y) });
    }
  }

  const allTasks = Array.from(taskMap.values());
  const allKeys = allTasks.map((t) => t.key);

  const { existingKeys, existingBytes } = await getExistingTileInfo(allKeys);
  const pendingTasks = allTasks.filter((t) => !existingKeys.has(t.key));

  const typedName = document.getElementById('offZoneNameInput').value.trim();
  const zoneName = typedName || area.defaultName || 'Zona offline';
  const maxZoomAny = Math.max(...Object.values(layerZooms));

  const zoneRecord = {
    id: 'zone_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
    name: zoneName,
    bbox: area.bbox,
    layers: selectedLayers,
    layerZooms,
    maxZoom: maxZoomAny,
    tileKeys: allKeys,
    tileCount: allKeys.length,
    bytes: existingBytes,
    incompleteCount: pendingTasks.length,
    createdAt: Date.now()
  };

  await idbPut('offline_zones', zoneRecord);
  document.getElementById('offZoneNameInput').value = '';
  customDownloadArea = null;

  if (pendingTasks.length === 0) {
    await loadAllVectorsFromIDB();
    await refreshOfflineModalInfo();
    statusTxt.textContent = 'Todos los cuadrantes de esta zona ya estaban guardados.';
    showToast('Zona guardada (ya en caché)');
    return;
  }

  const job = {
    id: 'job_' + Date.now(),
    name: zoneName,
    tasks: pendingTasks,
    zoneRecord,
    existingBytes,
    savedBytes: 0,
    status: 'running',
    createdAt: Date.now(),
    updatedAt: Date.now()
  };

  await idbPut('download_jobs', job);

  // 3. Modo híbrido: intentar Background Fetch si está activado y soportado
  if (chkBgFetch.checked && isBgFetchSupported()) {
    try {
      await launchBackgroundFetchJob(job);
      const extra = vecNotes.length ? ` (${vecNotes.join(', ')})` : '';
      statusTxt.textContent = `Mapas en 2º plano${extra}. Revisa la notificación de Android.`;
      await loadAllVectorsFromIDB();
      await refreshOfflineModalInfo();
      return;
    } catch (err) {
      console.warn('BackgroundFetch no disponible, pasando a primer plano:', err);
      showToast('Usando descarga en pantalla activa (Wake Lock)');
    }
  }

  await runForegroundJob(job);
});

btnResumeJob.addEventListener('click', async () => {
  if (!currentPendingJob || downloadController || activeBgFetchReg) return;
  if (!navigator.onLine) {
    showToast('Necesitas conexión para completar los tiles faltantes.');
    return;
  }

  const job = await idbGet('download_jobs', currentPendingJob.id);
  if (!job || !job.tasks || job.tasks.length === 0) {
    await syncActiveJobsUI();
    return;
  }

  showToast(`Completando ${job.tasks.length} tiles (pantalla activa)...`);
  await runForegroundJob(job);
});

btnDiscardJob.addEventListener('click', async () => {
  if (activeBgFetchReg) {
    try { await activeBgFetchReg.abort(); } catch {}
    activeBgFetchReg = null;
  }
  if (currentPendingJob) {
    await idbDelete('download_jobs', currentPendingJob.id);
    currentPendingJob = null;
  }
  await syncActiveJobsUI();
  await refreshOfflineModalInfo();
  showToast('Cola de descarga descartada');
});

document.getElementById('btnCancelDownload').addEventListener('click', () => {
  if (downloadController) downloadController.abort();
});

document.getElementById('btnClearAllOffline').addEventListener('click', async () => {
  if (!confirm('¿Borrar TODOS los mapas, zonas, altimetría, senderos, ríos y campings descargados? Tus rutas GPX NO se borrarán.')) return;

  if (activeBgFetchReg) {
    try { await activeBgFetchReg.abort(); } catch {}
    activeBgFetchReg = null;
  }
  if (downloadController) downloadController.abort();

  await Promise.all([
    idbClear('tiles'),
    idbClear('osm_trails'),
    idbClear('osm_water'),
    idbClear('osm_pois'),
    idbClear('offline_zones'),
    idbClear('download_jobs')
  ]);
  await loadAllVectorsFromIDB();
  document.getElementById('dlProgressFill').style.width = '0%';
  document.getElementById('dlStatusText').classList.add('hidden');
  await renderZonesList();
  await refreshOfflineModalInfo();
  showToast('Caché offline borrada por completo');
});

/* =========================================================================
   8. GPS EN TIEMPO REAL + DISTANCIA DESDE DONDE ESTÁS HASTA TU DESTINO
   ========================================================================= */
const btnGps = document.getElementById('btnGps');
const gpsTrackBar = document.getElementById('gpsTrackBar');
const gpsTrackText = document.getElementById('gpsTrackText');
const btnGpsLockA = document.getElementById('btnGpsLockA');

function updateGpsLockBtn() {
  btnGpsLockA.classList.toggle('locked', autoGpsA);
  btnGpsLockA.textContent = autoGpsA ? '🔒 A = GPS' : 'Seguir GPS';
}

function updateGpsOnRoute(fromSegmentUpdate = false) {
  if (isDrawing) updateDrawUI();

  if (!gpsLastPos || !currentRoute) {
    gpsProjection = null;
    autoGpsA = false;
    updateGpsLockBtn();
    gpsTrackBar.classList.add('hidden');
    if (elevChart) elevChart.update('none');
    return;
  }

  gpsProjection = projectPointToRoute(gpsLastPos.lat, gpsLastPos.lon, currentRoute.points);
  const maxIdx = currentRoute.points.length - 1;

  if (autoGpsA && !fromSegmentUpdate) {
    const clampedGps = Math.min(idxB - 1, Math.max(0, gpsProjection.idx));
    if (clampedGps !== idxA && gpsProjection.idx < idxB) {
      idxA = clampedGps;
      sliderAEl.value = idxA;
      updateSegmentSelection(true);
    }
  }

  const isOff = gpsProjection.offRouteM > 50;
  gpsTrackBar.classList.remove('hidden');
  gpsTrackBar.classList.toggle('off-route', isOff);

  const offTxt = isOff
    ? `<span class="gps-off-badge">⚠ Desvío ${gpsProjection.offRouteM} m</span>`
    : `<span style="color:var(--text-muted);font-weight:600;"> · ±${gpsProjection.offRouteM} m</span>`;

  const targetLabel = idxB === maxIdx
    ? 'Fin'
    : (destName || `Km ${currentRoute.points[idxB].dist.toFixed(1)}`);

  let line2 = '';
  if (gpsProjection.idx < idxB) {
    const rem = computeSegmentMetrics(currentRoute.points, gpsProjection.idx, idxB);
    const remTime = formatDuration(computeTimeHours(rem.dist, rem.gain, rem.loss, activePace));
    line2 = `A <strong>${escapeHtml(targetLabel)}</strong>: ${rem.dist.toFixed(2)} km · +${rem.gain}m / -${rem.loss}m · ${remTime}`;
  } else {
    const remFin = computeSegmentMetrics(currentRoute.points, gpsProjection.idx, maxIdx);
    const remFinTime = formatDuration(computeTimeHours(remFin.dist, remFin.gain, remFin.loss, activePace));
    line2 = idxB === maxIdx
      ? `¡Llegaste al final de la ruta!`
      : `Pasaste ${escapeHtml(targetLabel)} · Al Fin: ${remFin.dist.toFixed(2)} km (${remFinTime})`;
  }

  gpsTrackText.innerHTML =
    `<div>📍 Estás en <strong>Km ${gpsProjection.distKm.toFixed(1)}</strong>${offTxt}</div>` +
    `<div style="font-size:11px;color:var(--text-muted);">${line2}</div>`;

  if (elevChart) elevChart.update('none');
}

btnGpsLockA.addEventListener('click', () => {
  if (!gpsProjection || !currentRoute) return;
  autoGpsA = !autoGpsA;
  if (autoGpsA) {
    const maxIdx = currentRoute.points.length - 1;
    if (gpsProjection.idx >= idxB) { idxB = maxIdx; destName = ''; }
    idxA = Math.min(idxB - 1, Math.max(0, gpsProjection.idx));
    sliderAEl.value = idxA;
    sliderBEl.value = idxB;
    showToast('A anclado en vivo a tu GPS · Toca un destino B');
  } else {
    showToast('Seguimiento automático desactivado');
  }
  updateGpsLockBtn();
  updateSegmentSelection();
});

btnGps.addEventListener('click', () => {
  if (!('geolocation' in navigator)) {
    showToast('Tu dispositivo no soporta GPS.');
    return;
  }

  if (gpsWatchId !== null) {
    navigator.geolocation.clearWatch(gpsWatchId);
    gpsWatchId = null;
    gpsLastPos = null;
    gpsProjection = null;
    autoGpsA = false;
    gpsGroup.clearLayers();
    gpsMarker = null;
    gpsCircle = null;
    btnGps.classList.remove('active');
    updateGpsOnRoute();
    updateSegmentSelection(true);
    showToast('GPS desactivado');
    return;
  }

  btnGps.classList.add('active');
  showToast('Buscando señal GPS...');
  let centeredOnce = false;

  gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude, longitude, accuracy } = pos.coords;
      const ll = [latitude, longitude];
      gpsLastPos = { lat: latitude, lon: longitude };

      if (!gpsMarker) {
        gpsCircle = L.circle(ll, {
          radius: accuracy, color: '#2563eb', fillColor: '#3b82f6', fillOpacity: 0.15, weight: 1
        }).addTo(gpsGroup);

        gpsMarker = L.marker(ll, {
          icon: L.divIcon({
            className: '',
            html: '<div class="gps-dot"></div>',
            iconSize: [16, 16],
            iconAnchor: [8, 8]
          }),
          zIndexOffset: 900
        }).addTo(gpsGroup);
      } else {
        gpsMarker.setLatLng(ll);
        gpsCircle.setLatLng(ll).setRadius(accuracy);
      }

      updateGpsOnRoute();

      if (!centeredOnce) {
        centeredOnce = true;
        map.setView(ll, Math.max(map.getZoom(), 14));
      }
    },
    (err) => {
      showToast('No se pudo obtener ubicación GPS.');
      console.warn('GPS error:', err);
      btnGps.classList.remove('active');
      if (gpsWatchId !== null) {
        navigator.geolocation.clearWatch(gpsWatchId);
        gpsWatchId = null;
      }
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 3000 }
  );
});

/* =========================================================================
   9. CARGA DE ARCHIVOS GPX Y GESTOR DE RUTAS GUARDADAS
   ========================================================================= */
const gpxInput = document.getElementById('gpxInput');

function triggerGpxPicker() {
  gpxInput.value = '';
  gpxInput.click();
}

document.getElementById('btnLoadGpxMain').addEventListener('click', triggerGpxPicker);
document.getElementById('btnLoadGpxModal').addEventListener('click', triggerGpxPicker);

gpxInput.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;

  try {
    const text = await file.text();
    const route = parseGPX(text, file.name);
    await ensurePersistentStorage(true);
    await idbPut('routes', route);
    if (isDrawing) exitDrawMode();
    if (isSelectingArea) exitAreaSelectionMode();
    autoGpsA = false;
    updateGpsLockBtn();
    loadRouteToView(route, { forceVisible: true });
    closeModal('routesModal');
    showToast(`Ruta guardada (${route.totalDist.toFixed(1)} km)`);
  } catch (err) {
    showToast(err.message || 'Error al leer el archivo GPX');
  }
});

async function renderRoutesList() {
  const container = document.getElementById('routesList');
  const routes = await idbGetAll('routes');
  routes.sort((a, b) => b.createdAt - a.createdAt);

  if (routes.length === 0) {
    container.innerHTML =
      '<p style="text-align:center;color:var(--text-muted);font-size:13px;margin:12px 0;">Aún no tienes rutas guardadas offline.</p>';
    return;
  }

  container.innerHTML = '';
  routes.forEach((r) => {
    const item = document.createElement('div');
    item.className = 'route-item' + (currentRoute && currentRoute.id === r.id ? ' selected' : '');
    const tag = r.isOsm ? 'OSM' : r.isDrawn ? 'Trazo' : `${r.waypoints.length} wpts`;
    item.innerHTML = `
      <div class="route-item-info">
        <div class="route-item-name">${escapeHtml(r.name)}</div>
        <div class="route-item-meta">${r.totalDist.toFixed(2)} km · +${r.totalGain} m · ${tag}${r.reversed ? ' · Invertida' : ''}</div>
      </div>
      <div class="route-item-btns">
        <button class="btn-small-act" title="Renombrar" aria-label="Renombrar">✎</button>
        <button class="btn-small-act primary" title="Exportar como .GPX" aria-label="Exportar GPX">⬇</button>
        <button class="btn-del" title="Eliminar ruta" aria-label="Eliminar">✕</button>
      </div>
    `;

    item.querySelector('.route-item-info').addEventListener('click', () => {
      if (isDrawing) exitDrawMode();
      if (isSelectingArea) exitAreaSelectionMode();
      autoGpsA = false;
      updateGpsLockBtn();
      loadRouteToView(r, { forceVisible: true });
      closeModal('routesModal');
    });

    const actBtns = item.querySelectorAll('.btn-small-act');
    actBtns[0].addEventListener('click', (ev) => {
      ev.stopPropagation();
      renameRouteById(r.id);
    });

    actBtns[1].addEventListener('click', (ev) => {
      ev.stopPropagation();
      exportRouteAsGPX(r);
    });

    item.querySelector('.btn-del').addEventListener('click', async (ev) => {
      ev.stopPropagation();
      await idbDelete('routes', r.id);
      if (currentRoute && currentRoute.id === r.id) {
        currentRoute = null;
        autoGpsA = false;
        routeGroup.clearLayers();
        segmentGroup.clearLayers();
        routeMarkers = [];
        baseLine = null;
        document.getElementById('topRouteName').textContent = 'Cargar o elegir GPX';
        document.getElementById('sheetTitle').textContent = 'TopoGPX Offline';
        document.getElementById('btnRenameActive').classList.add('hidden');
        document.getElementById('emptyState').classList.remove('hidden');
        document.getElementById('analysisPanel').classList.add('hidden');
        document.getElementById('btnFitRoute').classList.add('hidden');
        btnRouteVis.classList.add('hidden');
        localStorage.removeItem('topogpx_last_route');
      }
      renderRoutesList();
      showToast('Ruta eliminada');
    });

    container.appendChild(item);
  });
}

/* =========================================================================
   10. UI: BOTTOM SHEET, TEMA OSCURO Y MODALES
   ========================================================================= */
document.getElementById('btnFitRoute').addEventListener('click', fitCurrentRoute);

const bottomSheet = document.getElementById('bottomSheet');
const btnToggleSheet = document.getElementById('btnToggleSheet');

function setSheetMinimized(min) {
  sheetMinimized = min;
  bottomSheet.classList.toggle('minimized', min);
  btnToggleSheet.textContent = min ? 'Expandir' : 'Minimizar';
}

btnToggleSheet.addEventListener('click', (e) => {
  e.stopPropagation();
  setSheetMinimized(!sheetMinimized);
});

const sheetHandle = document.getElementById('sheetHandle');
let touchStartY = 0;

sheetHandle.addEventListener('touchstart', (e) => {
  touchStartY = e.touches[0].clientY;
}, { passive: true });

sheetHandle.addEventListener('touchend', (e) => {
  const dy = e.changedTouches[0].clientY - touchStartY;
  if (dy > 30) setSheetMinimized(true);
  else if (dy < -30) setSheetMinimized(false);
}, { passive: true });

sheetHandle.addEventListener('click', (e) => {
  if (e.target === btnToggleSheet || e.target.id === 'btnRenameActive') return;
  setSheetMinimized(!sheetMinimized);
});

function openModal(id) {
  closeLayersPopover();
  document.getElementById(id).classList.add('open');
}

function closeModal(id) {
  document.getElementById(id).classList.remove('open');
}

document.getElementById('btnOpenRoutes').addEventListener('click', async () => {
  await renderRoutesList();
  openModal('routesModal');
});

document.getElementById('btnOfflineModal').addEventListener('click', async () => {
  setOfflineModalTab('download');
  await refreshOfflineModalInfo();
  openModal('offlineModal');
});

document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => closeModal(btn.dataset.close));
});

document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) backdrop.classList.remove('open');
  });
});

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('topogpx_theme', theme);
  if (currentRoute) {
    initElevationChart(currentRoute);
    updateSegmentSelection();
  }
  if (waterVisible) renderWaterLayer();
}

const savedTheme =
  localStorage.getItem('topogpx_theme') ||
  (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
applyTheme(savedTheme);

document.getElementById('btnTheme').addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme');
  applyTheme(current === 'dark' ? 'light' : 'dark');
});

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

(async function boot() {
  await loadAllVectorsFromIDB();
  await syncActiveJobsUI();
  const lastId = localStorage.getItem('topogpx_last_route');
  if (lastId) {
    const saved = await idbGet('routes', lastId);
    if (saved) loadRouteToView(saved);
  }
})();
