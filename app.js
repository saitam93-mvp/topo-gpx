/* =========================================================================
   TopoGPX Offline — v16
   PWA instalable 100% offline para Android (Leaflet 1.9.4 + Chart.js 4.4.1)
   ========================================================================= */

(() => {
  'use strict';

  /* -----------------------------------------------------------------------
     1. CONSTANTES Y CONFIGURACIÓN
     ----------------------------------------------------------------------- */
  const DB_NAME = 'TopoGPX_DB';
  const DB_VERSION = 4;

  const TILE_LAYERS = {
    etopo: {
      id: 'etopo',
      name: 'Topo Rápido (Esri)',
      short: 'ETOPO',
      minZoom: 11,
      maxNativeZoom: 17,
      maxZoom: 18,
      avgBytes: 24000,
      fastCdn: true,
      concurrency: 8,
      delayMs: 0,
      attribution: '© Esri World Topo Map',
      // Nota: ArcGIS World Topo usa {z}/{y}/{x}
      url: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/${z}/${y}/${x}`
    },
    topo: {
      id: 'topo',
      name: 'OpenTopoMap',
      short: 'TOPO',
      minZoom: 11,
      maxNativeZoom: 15,
      maxZoom: 17,
      avgBytes: 36000,
      fastCdn: false,
      concurrency: 2,
      delayMs: 140,
      attribution: '© OpenTopoMap (CC-BY-SA) · © OpenStreetMap',
      url: (z, x, y) => `https://${['a', 'b', 'c'][(x + y) % 3]}.tile.opentopomap.org/${z}/${x}/${y}.png`
    },
    sat: {
      id: 'sat',
      name: 'Imagen Satelital',
      short: 'SAT',
      minZoom: 11,
      maxNativeZoom: 17,
      maxZoom: 18,
      avgBytes: 26000,
      fastCdn: true,
      concurrency: 8,
      delayMs: 0,
      attribution: '© Esri World Imagery',
      // Nota: ArcGIS World Imagery usa {z}/{y}/{x}
      url: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`
    },
    osm: {
      id: 'osm',
      name: 'Estándar (OSM)',
      short: 'OSM',
      minZoom: 11,
      maxNativeZoom: 18,
      maxZoom: 19,
      avgBytes: 22000,
      fastCdn: false,
      concurrency: 2,
      delayMs: 120,
      attribution: '© OpenStreetMap contributors',
      url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`
    }
  };

  const DEM_ZOOM = 12;
  const DEM_AVG_BYTES = 45000;
  const getDemUrl = (z, x, y) =>
    `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;

  const MOUNTAIN_HIGHWAYS = new Set(['path', 'footway', 'track', 'bridleway', 'steps']);
  const URBAN_HIGHWAYS = new Set([
    'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
    'secondary', 'secondary_link', 'tertiary', 'tertiary_link',
    'residential', 'living_street', 'service', 'unclassified', 'road'
  ]);

  const OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
  ];

  // Ritmos SAC / DIN 33466: T = max(Th, Tv) + 0.5 * min(Th, Tv)
  const PACES = [
    { id: 'backpack', label: 'Mochila ↻', hSpeed: 3.5, vUp: 300, vDown: 500 },
    { id: 'light',    label: 'Ligero ↻',  hSpeed: 4.5, vUp: 450, vDown: 700 },
    { id: 'trail',    label: 'Trail ↻',   hSpeed: 7.5, vUp: 700, vDown: 1100 }
  ];

  function parseSavedPaceIdx(raw) {
    if (raw === null || raw === undefined || raw === '') return 0;
    const num = Number(raw);
    if (Number.isInteger(num) && num >= 0 && num < PACES.length) return num;
    const s = String(raw).trim().toLowerCase();
    if (s === 'backpack' || s === 'mochila' || s === 'pesado') return 0;
    if (s === 'light' || s === 'ligero' || s === 'normal' || s === 'medio') return 1;
    if (s === 'trail' || s === 'rapido' || s === 'rápido' || s === 'fast') return 2;
    return 0;
  }

  function getActivePace() {
    if (!Number.isInteger(state.paceIdx) || state.paceIdx < 0 || state.paceIdx >= PACES.length) {
      state.paceIdx = 0;
      localStorage.setItem('topogpx_pace', '0');
    }
    return PACES[state.paceIdx];
  }

  const HYSTERESIS_M = 3.0;
  const OFF_ROUTE_M = 50;
  const MAX_AREA_KM = 210;
  const CHECKPOINT_TILES = 30;
  const TILE_TIMEOUT_MS = 8000;
  const OVERPASS_TIMEOUT_MS = 38000;

  /* -----------------------------------------------------------------------
     2. ESTADO GLOBAL
     ----------------------------------------------------------------------- */
  const state = {
    db: null,
    swReg: null,
    map: null,
    baseTileLayers: {},
    activeLayerId: localStorage.getItem('topogpx_layer') || 'etopo',
    theme: localStorage.getItem('topogpx_theme') || 'light',

    // Rutas y análisis
    routes: [],
    activeRoute: null,
    idxA: 0,
    idxB: 0,
    paceIdx: parseSavedPaceIdx(localStorage.getItem('topogpx_pace')),
    wptTargetMode: 'b', // 'b' | 'a'
    routeOpacity: 100,
    sheetMinimized: false,
    chart: null,

    // Capas Leaflet de ruta
    routeBaseLine: null,
    routeSegLine: null,
    routeMarkersGroup: null,
    pinA: null,
    pinB: null,

    // GPS
    gpsWatchId: null,
    gpsPos: null,        // { lat, lon, accuracy, alt }
    gpsMarker: null,
    gpsCircle: null,
    gpsProj: null,       // { idx, distKm, offM }
    gpsLockA: false,

    // Capas vectoriales offline
    trailsData: [],
    waterData: [],
    poisData: [],
    zonesData: [],
    showTrails: false,
    showWater: false,
    showPois: false,
    showZones: false,
    trailsLayer: null,
    waterLayer: null,
    poisLayer: null,
    zonesLayer: null,
    trailGraphCache: null,

    // Modo trazado y edición híbrida (nueva ruta / editar completa / editar tramo A-B)
    drawMode: false,
    drawSnapMode: 'brouter', // 'brouter' | 'offline' | 'free'
    drawVertices: [],        // [{ lat, lon, marker, locked }]
    drawSegments: [],        // [ [[lat, lon, ele?], ...], ... ]
    drawHistory: [],         // pila de deshacer (máx 25)
    drawEditCtx: null,       // null | { mode: 'full'|'segment', routeId, origRoute, prefixPts, suffixPts, saveAsCopy }
    drawRefLayerGroup: null, // muestra tramos intactos (prefijo/sufijo) en edición A-B
    drawLayerGroup: null,
    drawBusy: false,

    // Descarga offline y áreas (híbrido: corredor GPX / rectángulo arrastrable / polígono)
    areaPicking: false,
    areaPickShape: 'rect',   // 'rect' | 'poly'
    areaLayerGroup: null,
    areaRectLayer: null,
    areaRectHandles: null,   // { nw, ne, se, sw, center }
    areaDraftBbox: null,     // { south, west, north, east }
    areaPolyVertices: [],    // [{ lat, lon, marker }]
    areaPolyShape: null,
    customAreaBbox: null,    // { south, west, north, east }
    customAreaPolygon: null, // [[lat, lon], ...] o null
    areaMode: 'bbox',        // 'route' | 'bbox' | 'poly'
    tileSizeMap: new Map(),  // key -> bytes (para cálculo instantáneo de MB)
    isDownloadingFg: false,
    downloadAborted: false,
    wakeLock: null,
    activeJob: null,
    bgFetchReg: null,
    overpassBusy: false
  };

  /* -----------------------------------------------------------------------
     3. REFERENCIAS DOM
     ----------------------------------------------------------------------- */
  const $ = (id) => document.getElementById(id);

  const dom = {
    map: $('map'),
    gpxInput: $('gpxInput'),

    btnOpenRoutes: $('btnOpenRoutes'),
    topRouteName: $('topRouteName'),
    btnOfflineModal: $('btnOfflineModal'),
    offlineJobDot: $('offlineJobDot'),
    btnTheme: $('btnTheme'),
    offlineBadge: $('offlineBadge'),

    btnLayerToggle: $('btnLayerToggle'),
    layerLabel: $('layerLabel'),
    btnDraw: $('btnDraw'),
    btnRouteVis: $('btnRouteVis'),
    visFabIcon: $('visFabIcon'),
    visFabLabel: $('visFabLabel'),
    btnGps: $('btnGps'),
    btnFitRoute: $('btnFitRoute'),

    areaBar: $('areaBar'),
    btnAreaModeRect: $('btnAreaModeRect'),
    btnAreaModePoly: $('btnAreaModePoly'),
    btnAreaClearPoly: $('btnAreaClearPoly'),
    areaDimsText: $('areaDimsText'),
    areaHintText: $('areaHintText'),
    areaNameInput: $('areaNameInput'),
    btnAreaCancel: $('btnAreaCancel'),
    btnAreaAux: $('btnAreaAux'),
    btnAreaConfirm: $('btnAreaConfirm'),

    drawBar: $('drawBar'),
    drawStatsText: $('drawStatsText'),
    drawHintText: $('drawHintText'),
    btnDrawSnap: $('btnDrawSnap'),
    btnDrawClearMid: $('btnDrawClearMid'),
    btnDrawSaveMode: $('btnDrawSaveMode'),
    btnDrawGpsPt: $('btnDrawGpsPt'),
    drawNameInput: $('drawNameInput'),
    btnDrawCancel: $('btnDrawCancel'),
    btnDrawUndo: $('btnDrawUndo'),
    btnDrawFinish: $('btnDrawFinish'),

    layersPopover: $('layersPopover'),
    btnCloseLayersPop: $('btnCloseLayersPop'),
    btnToggleOsmTrails: $('btnToggleOsmTrails'),
    cntOsmTrails: $('cntOsmTrails'),
    btnToggleWater: $('btnToggleWater'),
    cntOsmWater: $('cntOsmWater'),
    btnTogglePois: $('btnTogglePois'),
    cntOsmPois: $('cntOsmPois'),
    btnToggleZones: $('btnToggleZones'),
    cntZones: $('cntZones'),
    btnDownloadTrailsView: $('btnDownloadTrailsView'),
    btnDownloadWaterPoisView: $('btnDownloadWaterPoisView'),
    popVisPct: $('popVisPct'),
    routeOpacitySlider: $('routeOpacitySlider'),

    bottomSheet: $('bottomSheet'),
    sheetHandle: $('sheetHandle'),
    sheetTitle: $('sheetTitle'),
    btnRenameActive: $('btnRenameActive'),
    btnToggleSheet: $('btnToggleSheet'),
    emptyState: $('emptyState'),
    btnLoadGpxMain: $('btnLoadGpxMain'),
    btnDrawEmpty: $('btnDrawEmpty'),
    analysisPanel: $('analysisPanel'),
    gpsTrackBar: $('gpsTrackBar'),
    gpsTrackText: $('gpsTrackText'),
    btnGpsLockA: $('btnGpsLockA'),
    mDist: $('mDist'),
    mRangeSub: $('mRangeSub'),
    mGain: $('mGain'),
    mLoss: $('mLoss'),
    cardPace: $('cardPace'),
    mTime: $('mTime'),
    mPaceLabel: $('mPaceLabel'),
    mMax: $('mMax'),
    mMin: $('mMin'),
    mSlope: $('mSlope'),
    mDirection: $('mDirection'),
    mWptCount: $('mWptCount'),
    elevChart: $('elevChart'),
    wptStripWrap: $('wptStripWrap'),
    wptTargetToggle: $('wptTargetToggle'),
    wptChips: $('wptChips'),
    lblA: $('lblA'),
    lblB: $('lblB'),
    rangeFill: $('rangeFill'),
    sliderA: $('sliderA'),
    sliderB: $('sliderB'),
    btnResetSelection: $('btnResetSelection'),
    btnZoomSegment: $('btnZoomSegment'),
    btnReverseRoute: $('btnReverseRoute'),
    btnEditRoute: $('btnEditRoute'),

    routesModal: $('routesModal'),
    btnLoadGpxModal: $('btnLoadGpxModal'),
    routesList: $('routesList'),

    offlineModal: $('offlineModal'),
    tabZonesCount: $('tabZonesCount'),
    offTabDownload: $('offTabDownload'),
    offTabZones: $('offTabZones'),
    activeJobBox: $('activeJobBox'),
    activeJobTitle: $('activeJobTitle'),
    activeJobSub: $('activeJobSub'),
    activeJobProgressWrap: $('activeJobProgressWrap'),
    activeJobProgressFill: $('activeJobProgressFill'),
    btnResumeJob: $('btnResumeJob'),
    btnDiscardJob: $('btnDiscardJob'),
    offAreaLabel: $('offAreaLabel'),
    btnPickAreaMap: $('btnPickAreaMap'),
    btnUseRouteArea: $('btnUseRouteArea'),
    offZoneNameInput: $('offZoneNameInput'),
    cardDlEtopo: $('cardDlEtopo'),
    chkLayerEtopo: $('chkLayerEtopo'),
    zoomLayerEtopo: $('zoomLayerEtopo'),
    badgeLayerEtopo: $('badgeLayerEtopo'),
    cardDlTopo: $('cardDlTopo'),
    chkLayerTopo: $('chkLayerTopo'),
    zoomLayerTopo: $('zoomLayerTopo'),
    badgeLayerTopo: $('badgeLayerTopo'),
    cardDlSat: $('cardDlSat'),
    chkLayerSat: $('chkLayerSat'),
    zoomLayerSat: $('zoomLayerSat'),
    badgeLayerSat: $('badgeLayerSat'),
    cardDlOsm: $('cardDlOsm'),
    chkLayerOsm: $('chkLayerOsm'),
    zoomLayerOsm: $('zoomLayerOsm'),
    badgeLayerOsm: $('badgeLayerOsm'),
    chkFastZooms: $('chkFastZooms'),
    chkDlTrails: $('chkDlTrails'),
    chkDlWaterPois: $('chkDlWaterPois'),
    bgFetchRow: $('bgFetchRow'),
    chkBgFetch: $('chkBgFetch'),
    bgFetchHint: $('bgFetchHint'),
    offExtrasStatus: $('offExtrasStatus'),
    offStorageLine: $('offStorageLine'),
    btnRequestPersist: $('btnRequestPersist'),
    dlProgressWrap: $('dlProgressWrap'),
    dlProgressFill: $('dlProgressFill'),
    dlStatusText: $('dlStatusText'),
    btnStartDownload: $('btnStartDownload'),
    btnCancelDownload: $('btnCancelDownload'),
    btnToggleZonesModal: $('btnToggleZonesModal'),
    zonesList: $('zonesList'),
    btnClearAllOffline: $('btnClearAllOffline'),

    toast: $('toast')
  };

  /* -----------------------------------------------------------------------
     4. TOAST Y UTILIDADES GENERALES
     ----------------------------------------------------------------------- */
  let toastTimer = null;
  function showToast(msg, ms = 2800) {
    dom.toast.textContent = msg;
    dom.toast.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => dom.toast.classList.remove('show'), ms);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escapeXml(str) {
    return escapeHtml(str);
  }

  function uid(prefix = 'id') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 MB';
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatDuration(hours) {
    if (!Number.isFinite(hours) || hours < 0) return '--';
    const totalMin = Math.round(hours * 60);
    if (totalMin < 60) return `${totalMin} min`;
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return m === 0 ? `${h}h` : `${h}h ${String(m).padStart(2, '0')}m`;
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /* -----------------------------------------------------------------------
     5. INDEXEDDB (TopoGPX_DB v4 — 7 OBJECT STORES)
     ----------------------------------------------------------------------- */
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

  function idbGet(store, key) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idbPut(store, val) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(store, 'readwrite');
      tx.objectStore(store).put(val);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function idbPutBatch(store, values) {
    if (!values || values.length === 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(store, 'readwrite');
      const os = tx.objectStore(store);
      for (let i = 0; i < values.length; i++) os.put(values[i]);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function idbDelete(store, key) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function idbDeleteBatch(store, keys) {
    if (!keys || keys.length === 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(store, 'readwrite');
      const os = tx.objectStore(store);
      for (let i = 0; i < keys.length; i++) os.delete(keys[i]);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function idbGetAll(store) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(store, 'readonly');
      const req = tx.objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  function idbClear(store) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(store, 'readwrite');
      tx.objectStore(store).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // Indexar tamaños de tiles sin cargar blobs en RAM usando cursor
  function buildTileSizeIndex() {
    return new Promise((resolve, reject) => {
      const map = new Map();
      const tx = state.db.transaction('tiles', 'readonly');
      const req = tx.objectStore('tiles').openCursor();
      req.onsuccess = (e) => {
        const cur = e.target.result;
        if (cur) {
          const v = cur.value;
          const sz = (v && typeof v.size === 'number') ? v.size : (v && v.blob ? v.blob.size : 0);
          map.set(cur.key, sz);
          cur.continue();
        } else {
          state.tileSizeMap = map;
          resolve(map);
        }
      };
      req.onerror = () => reject(req.error);
    });
  }

  // REGLA 3: Limpieza automática de vías urbanas heredadas en osm_trails al arrancar
  async function cleanLegacyUrbanTrails() {
    const all = await idbGetAll('osm_trails');
    const toDelete = [];
    for (let i = 0; i < all.length; i++) {
      const t = all[i];
      const hw = t.highway || '';
      const isValidTrail = MOUNTAIN_HIGHWAYS.has(hw) || (t.isHikingRoute && !URBAN_HIGHWAYS.has(hw));
      if (!isValidTrail || !Array.isArray(t.coords) || t.coords.length < 2) {
        toDelete.push(t.id);
      }
    }
    if (toDelete.length > 0) {
      await idbDeleteBatch('osm_trails', toDelete);
      console.info(`Limpiadas ${toDelete.length} vías no-sendero de osm_trails`);
    }
  }

  /* -----------------------------------------------------------------------
     6. GEOMETRÍA, DISTANCIAS, ALTIMETRÍA Y CÁLCULOS SAC
     ----------------------------------------------------------------------- */
  function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLon = (lon2 - lon1) * toRad;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  // REGLA 1: Preservar SIEMPRE todos los vértices originales e interpolar solo en tramos largos
  function densifyVertices(coords, maxStepM = 35) {
    if (!coords || coords.length <= 1) return coords ? coords.slice() : [];
    const out = [coords[0]];
    for (let i = 1; i < coords.length; i++) {
      const prev = coords[i - 1];
      const curr = coords[i];
      const d = haversineMeters(prev[0], prev[1], curr[0], curr[1]);
      if (d > maxStepM) {
        const steps = Math.ceil(d / maxStepM);
        const hasPrevEle = prev.length >= 3 && Number.isFinite(prev[2]);
        const hasCurrEle = curr.length >= 3 && Number.isFinite(curr[2]);
        for (let s = 1; s < steps; s++) {
          const frac = s / steps;
          const lat = prev[0] + (curr[0] - prev[0]) * frac;
          const lon = prev[1] + (curr[1] - prev[1]) * frac;
          if (hasPrevEle && hasCurrEle) {
            const ele = Math.round((prev[2] + (curr[2] - prev[2]) * frac) * 10) / 10;
            out.push([lat, lon, ele]);
          } else {
            out.push([lat, lon]);
          }
        }
      }
      // Siempre conservar el vértice original exacto (nunca descartar vértices cercanos)
      out.push(curr);
    }
    return out;
  }

  function computeCumulativeDistances(points) {
    let accKm = 0;
    for (let i = 0; i < points.length; i++) {
      if (i > 0) {
        accKm += haversineMeters(
          points[i - 1].lat, points[i - 1].lon,
          points[i].lat, points[i].lon
        ) / 1000;
      }
      points[i].dist = accKm;
    }
    return points;
  }

  function computeCoordsBbox(coords) {
    let south = Infinity, west = Infinity, north = -Infinity, east = -Infinity;
    for (let i = 0; i < coords.length; i++) {
      const lat = Array.isArray(coords[i]) ? coords[i][0] : coords[i].lat;
      const lon = Array.isArray(coords[i]) ? coords[i][1] : coords[i].lon;
      if (lat < south) south = lat;
      if (lat > north) north = lat;
      if (lon < west) west = lon;
      if (lon > east) east = lon;
    }
    return { south, west, north, east };
  }

  function bboxDimensionsKm(bbox) {
    const midLat = (bbox.south + bbox.north) / 2;
    const hKm = haversineMeters(bbox.south, bbox.west, bbox.north, bbox.west) / 1000;
    const wKm = haversineMeters(midLat, bbox.west, midLat, bbox.east) / 1000;
    return { wKm, hKm };
  }

  function calcElevationStats(points, idxA, idxB, hysteresisM = HYSTERESIS_M) {
    const start = Math.max(0, Math.min(idxA, idxB));
    const end = Math.min(points.length - 1, Math.max(idxA, idxB));
    const distKm = Math.max(0, (points[end]?.dist || 0) - (points[start]?.dist || 0));

    let gainM = 0;
    let lossM = 0;
    let minEle = Infinity;
    let maxEle = -Infinity;
    let anchor = null;

    for (let i = start; i <= end; i++) {
      const e = points[i].ele;
      if (e === null || e === undefined || !Number.isFinite(e)) continue;
      if (e < minEle) minEle = e;
      if (e > maxEle) maxEle = e;
      if (anchor === null) {
        anchor = e;
      } else {
        const diff = e - anchor;
        if (diff >= hysteresisM) {
          gainM += diff;
          anchor = e;
        } else if (diff <= -hysteresisM) {
          lossM += -diff;
          anchor = e;
        }
      }
    }

    const hasEle = minEle !== Infinity;
    const avgSlopePct = distKm > 0.005 && hasEle ? ((gainM + lossM) / (distKm * 1000)) * 100 : 0;

    return {
      distKm,
      gainM: Math.round(gainM),
      lossM: Math.round(lossM),
      minEle: hasEle ? Math.round(minEle) : null,
      maxEle: hasEle ? Math.round(maxEle) : null,
      avgSlopePct,
      hasEle
    };
  }

  // Fórmula SAC / DIN 33466
  function calcSacTimeHours(distKm, gainM, lossM, pace) {
    const th = distKm / pace.hSpeed;
    const tv = (gainM / pace.vUp) + (lossM / pace.vDown);
    return Math.max(th, tv) + 0.5 * Math.min(th, tv);
  }

  function latLonToTileFrac(lat, lon, z) {
    const n = Math.pow(2, z);
    const x = ((lon + 180) / 360) * n;
    const latRad = (lat * Math.PI) / 180;
    const y = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
    return { x, y };
  }

  function latLonToTile(lat, lon, z) {
    const f = latLonToTileFrac(lat, lon, z);
    const maxIdx = Math.pow(2, z) - 1;
    return {
      x: Math.max(0, Math.min(maxIdx, Math.floor(f.x))),
      y: Math.max(0, Math.min(maxIdx, Math.floor(f.y)))
    };
  }

  function tileToLon(x, z) {
    return (x / Math.pow(2, z)) * 360 - 180;
  }

  function tileToLat(y, z) {
    const n = Math.PI - (2 * Math.PI * y) / Math.pow(2, z);
    return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  }

  function tileToBbox(z, x, y) {
    return {
      north: tileToLat(y, z),
      south: tileToLat(y + 1, z),
      west: tileToLon(x, z),
      east: tileToLon(x + 1, z)
    };
  }

  function pointInPolygon(lat, lon, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const yi = poly[i][0], xi = poly[i][1];
      const yj = poly[j][0], xj = poly[j][1];
      const intersect =
        ((yi > lat) !== (yj > lat)) &&
        (lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-15) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
    const ccw = (p1x, p1y, p2x, p2y, p3x, p3y) =>
      (p3y - p1y) * (p2x - p1x) > (p2y - p1y) * (p3x - p1x);
    return (
      ccw(ax, ay, cx, cy, dx, dy) !== ccw(bx, by, cx, cy, dx, dy) &&
      ccw(ax, ay, bx, by, cx, cy) !== ccw(ax, ay, bx, by, dx, dy)
    );
  }

  // Prueba exacta de intersección entre un rectángulo (tile o bloque Overpass) y un polígono
  function rectIntersectsPolygon(rect, poly) {
    if (!poly || poly.length < 3) return true;
    const { south, west, north, east } = rect;

    // 1) ¿Algún vértice del polígono cae dentro del rectángulo?
    for (let i = 0; i < poly.length; i++) {
      const lat = poly[i][0];
      const lon = poly[i][1];
      if (lat >= south && lat <= north && lon >= west && lon <= east) return true;
    }

    // 2) ¿Alguna esquina o el centro del rectángulo cae dentro del polígono?
    const testPts = [
      [south, west], [south, east], [north, east], [north, west],
      [(south + north) / 2, (west + east) / 2]
    ];
    for (let i = 0; i < testPts.length; i++) {
      if (pointInPolygon(testPts[i][0], testPts[i][1], poly)) return true;
    }

    // 3) ¿Alguna arista del polígono cruza alguno de los 4 bordes del rectángulo?
    const rEdges = [
      [west, south, east, south],
      [east, south, east, north],
      [east, north, west, north],
      [west, north, west, south]
    ];
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const ax = poly[j][1], ay = poly[j][0];
      const bx = poly[i][1], by = poly[i][0];
      for (let e = 0; e < 4; e++) {
        const re = rEdges[e];
        if (segmentsIntersect(ax, ay, bx, by, re[0], re[1], re[2], re[3])) return true;
      }
    }
    return false;
  }

  function calcPolygonAreaKm2(poly) {
    if (!poly || poly.length < 3) return 0;
    let sumLat = 0;
    for (let i = 0; i < poly.length; i++) sumLat += poly[i][0];
    const meanLatRad = (sumLat / poly.length) * (Math.PI / 180);
    const kmPerDegLat = 111.32;
    const kmPerDegLon = 111.32 * Math.cos(meanLatRad);

    let area = 0;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const x1 = poly[j][1] * kmPerDegLon;
      const y1 = poly[j][0] * kmPerDegLat;
      const x2 = poly[i][1] * kmPerDegLon;
      const y2 = poly[i][0] * kmPerDegLat;
      area += x1 * y2 - x2 * y1;
    }
    return Math.abs(area) / 2;
  }

  function findNearestPointIdx(points, lat, lon) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < points.length; i++) {
      const d = haversineMeters(lat, lon, points[i].lat, points[i].lon);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return { idx: bestIdx, distM: bestDist };
  }

  function projectWaypointsOnRoute(points, waypoints) {
    if (!waypoints || !waypoints.length || !points || !points.length) return [];
    const mapped = waypoints.map((w) => {
      const res = findNearestPointIdx(points, w.lat, w.lon);
      return {
        ...w,
        projIdx: res.idx,
        projDistKm: points[res.idx].dist,
        projOffM: Math.round(res.distM)
      };
    });
    mapped.sort((a, b) => a.projIdx - b.projIdx);
    return mapped;
  }

  /* -----------------------------------------------------------------------
     7. ALTIMETRÍA LOCAL (TERRARIUM DEM z12 BILINEAL + FALLBACK OPEN-METEO)
     ----------------------------------------------------------------------- */
  async function decodeDemBlob(blob) {
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  }

  function terrariumPixelEle(data, w, px, py) {
    const cx = Math.max(0, Math.min(w - 1, px));
    const cy = Math.max(0, Math.min(w - 1, py));
    const i = (cy * w + cx) * 4;
    return data[i] * 256 + data[i + 1] + data[i + 2] / 256 - 32768;
  }

  function sampleTerrariumBilinear(imgData, fracX, fracY) {
    const w = imgData.width;
    const h = imgData.height;
    const px = fracX * w - 0.5;
    const py = fracY * h - 0.5;
    const x0 = Math.floor(px);
    const y0 = Math.floor(py);
    const x1 = x0 + 1;
    const y1 = y0 + 1;
    const dx = Math.max(0, Math.min(1, px - x0));
    const dy = Math.max(0, Math.min(1, py - y0));

    const v00 = terrariumPixelEle(imgData.data, w, x0, y0);
    const v10 = terrariumPixelEle(imgData.data, w, x1, y0);
    const v01 = terrariumPixelEle(imgData.data, w, x0, y1);
    const v11 = terrariumPixelEle(imgData.data, w, x1, y1);

    const top = v00 * (1 - dx) + v10 * dx;
    const bot = v01 * (1 - dx) + v11 * dx;
    return top * (1 - dy) + bot * dy;
  }

  async function enrichElevations(coords) {
    const elevations = new Array(coords.length).fill(null);
    const tileBuckets = new Map();

    for (let i = 0; i < coords.length; i++) {
      const c = coords[i];
      // Conservar altitud existente si el punto proviene de un tramo GPX sin modificar
      if (c.length >= 3 && c[2] !== null && c[2] !== undefined && Number.isFinite(c[2])) {
        elevations[i] = Math.round(c[2] * 10) / 10;
        continue;
      }
      const [lat, lon] = c;
      const frac = latLonToTileFrac(lat, lon, DEM_ZOOM);
      const tx = Math.floor(frac.x);
      const ty = Math.floor(frac.y);
      const key = `dem/${DEM_ZOOM}/${tx}/${ty}`;
      if (!tileBuckets.has(key)) tileBuckets.set(key, { tx, ty, items: [] });
      tileBuckets.get(key).items.push({ i, fx: frac.x - tx, fy: frac.y - ty });
    }

    // 1) Intentar DEM local / descargar y cachear Terrarium z12
    for (const [key, bucket] of tileBuckets.entries()) {
      let rec = await idbGet('tiles', key);
      if (!rec && navigator.onLine) {
        try {
          const res = await fetch(getDemUrl(DEM_ZOOM, bucket.tx, bucket.ty));
          if (res.ok) {
            const blob = await res.blob();
            if (blob && blob.size > 0) {
              rec = { key, layerId: 'dem', blob, size: blob.size };
              await idbPut('tiles', rec);
              state.tileSizeMap.set(key, blob.size);
            }
          }
        } catch {}
      }
      if (rec && rec.blob) {
        try {
          const imgData = await decodeDemBlob(rec.blob);
          for (let j = 0; j < bucket.items.length; j++) {
            const it = bucket.items[j];
            const ele = sampleTerrariumBilinear(imgData, it.fx, it.fy);
            if (Number.isFinite(ele) && ele > -500 && ele < 9000) {
              elevations[it.i] = Math.round(ele * 10) / 10;
            }
          }
        } catch {}
      }
    }

    // 2) Fallback online con Open-Meteo para puntos sin DEM
    const missingIdxs = [];
    for (let i = 0; i < elevations.length; i++) {
      if (elevations[i] === null) missingIdxs.push(i);
    }

    if (missingIdxs.length > 0 && navigator.onLine) {
      const CHUNK = 90;
      for (let i = 0; i < missingIdxs.length; i += CHUNK) {
        const sub = missingIdxs.slice(i, i + CHUNK);
        const lats = sub.map((idx) => coords[idx][0].toFixed(5)).join(',');
        const lons = sub.map((idx) => coords[idx][1].toFixed(5)).join(',');
        try {
          const res = await fetch(
            `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lons}`
          );
          if (res.ok) {
            const data = await res.json();
            if (Array.isArray(data.elevation)) {
              for (let j = 0; j < sub.length; j++) {
                const v = data.elevation[j];
                if (Number.isFinite(v)) elevations[sub[j]] = Math.round(v * 10) / 10;
              }
            }
          }
        } catch {}
      }
    }

    return elevations;
  }

  /* -----------------------------------------------------------------------
     8. PARSEO Y EXPORTACIÓN GPX
     ----------------------------------------------------------------------- */
  function parseGPX(xmlText, fallbackName = 'Ruta GPX') {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'application/xml');
    if (doc.querySelector('parsererror')) {
      throw new Error('Archivo GPX inválido o corrupto');
    }

    const nameNode =
      doc.querySelector('trk > name') ||
      doc.querySelector('metadata > name') ||
      doc.querySelector('rte > name');
    const name = (nameNode?.textContent || '').trim() || fallbackName.replace(/\.gpx$/i, '');

    let ptNodes = Array.from(doc.querySelectorAll('trkpt'));
    if (ptNodes.length === 0) ptNodes = Array.from(doc.querySelectorAll('rtept'));
    if (ptNodes.length < 2) {
      throw new Error('El archivo GPX no contiene suficientes puntos de ruta');
    }

    const points = [];
    for (let i = 0; i < ptNodes.length; i++) {
      const n = ptNodes[i];
      const lat = parseFloat(n.getAttribute('lat'));
      const lon = parseFloat(n.getAttribute('lon'));
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const eleEl = n.querySelector('ele');
      const eleVal = eleEl ? parseFloat(eleEl.textContent) : null;
      points.push({
        lat,
        lon,
        ele: Number.isFinite(eleVal) ? Math.round(eleVal * 10) / 10 : null,
        dist: 0
      });
    }

    computeCumulativeDistances(points);

    const wptNodes = Array.from(doc.querySelectorAll('wpt'));
    const rawWpts = [];
    for (let i = 0; i < wptNodes.length; i++) {
      const w = wptNodes[i];
      const lat = parseFloat(w.getAttribute('lat'));
      const lon = parseFloat(w.getAttribute('lon'));
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const wName = (w.querySelector('name')?.textContent || '').trim() || `WPT ${i + 1}`;
      const wDesc = (w.querySelector('desc')?.textContent || '').trim();
      const eleEl = w.querySelector('ele');
      const eleVal = eleEl ? parseFloat(eleEl.textContent) : null;
      rawWpts.push({
        name: wName,
        desc: wDesc,
        lat,
        lon,
        ele: Number.isFinite(eleVal) ? Math.round(eleVal) : null
      });
    }

    const waypoints = projectWaypointsOnRoute(points, rawWpts);
    const stats = calcElevationStats(points, 0, points.length - 1);

    return {
      id: uid('route'),
      name,
      points,
      waypoints,
      totalDistKm: stats.distKm,
      totalGainM: stats.gainM,
      totalLossM: stats.lossM,
      reversed: false,
      source: 'gpx',
      createdAt: Date.now()
    };
  }

  function exportRouteToGPX(route) {
    if (!route || !route.points || route.points.length < 2) return;
    const lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<gpx version="1.1" creator="TopoGPX Offline" xmlns="http://www.topografix.com/GPX/1/1">',
      '  <metadata>',
      `    <name>${escapeXml(route.name)}</name>`,
      `    <time>${new Date().toISOString()}</time>`,
      '  </metadata>'
    ];

    if (route.waypoints && route.waypoints.length) {
      for (const w of route.waypoints) {
        lines.push(`  <wpt lat="${w.lat.toFixed(6)}" lon="${w.lon.toFixed(6)}">`);
        if (w.ele !== null && w.ele !== undefined) lines.push(`    <ele>${w.ele}</ele>`);
        lines.push(`    <name>${escapeXml(w.name)}</name>`);
        if (w.desc) lines.push(`    <desc>${escapeXml(w.desc)}</desc>`);
        lines.push('  </wpt>');
      }
    }

    lines.push('  <trk>');
    lines.push(`    <name>${escapeXml(route.name)}</name>`);
    lines.push('    <trkseg>');
    for (const p of route.points) {
      if (p.ele !== null && p.ele !== undefined) {
        lines.push(`      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}"><ele>${p.ele}</ele></trkpt>`);
      } else {
        lines.push(`      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}" />`);
      }
    }
    lines.push('    </trkseg>');
    lines.push('  </trk>');
    lines.push('</gpx>');

    const blob = new Blob([lines.join('\n')], { type: 'application/gpx+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeName = route.name.replace(/[^\w\-áéíóúñÁÉÍÓÚÑ ]+/g, '').trim().replace(/\s+/g, '_') || 'ruta';
    a.href = url;
    a.download = `${safeName}.gpx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    showToast(`Exportado ${safeName}.gpx`);
  }

  /* -----------------------------------------------------------------------
     9. CAPA DE TILES OFFLINE PARA LEAFLET (CON OVERZOOM DESDE TILE PADRE)
     ----------------------------------------------------------------------- */
  const TRANSPARENT_PX =
    'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

  // Busca un tile padre guardado en IndexedDB (hasta 4 niveles arriba) y lo recorta/escala
  async function renderParentFallbackTile(layerId, z, x, y) {
    if (!state.db) return null;
    for (let dz = 1; dz <= 4; dz++) {
      const pz = z - dz;
      if (pz < 9) break;
      const scale = 1 << dz;
      const px = Math.floor(x / scale);
      const py = Math.floor(y / scale);
      const pKey = `${layerId}/${pz}/${px}/${py}`;
      if (state.tileSizeMap.size > 0 && !state.tileSizeMap.has(pKey)) continue;
      try {
        const rec = await idbGet('tiles', pKey);
        if (!rec || !rec.blob) continue;
        const bmp = await createImageBitmap(rec.blob);
        const canvas = document.createElement('canvas');
        canvas.width = 256;
        canvas.height = 256;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        const sw = bmp.width / scale;
        const sh = bmp.height / scale;
        const sx = (x - px * scale) * sw;
        const sy = (y - py * scale) * sh;
        ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, 256, 256);
        bmp.close();

        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        if (blob) return URL.createObjectURL(blob);
        return canvas.toDataURL('image/png');
      } catch {}
    }
    return null;
  }

  const OfflineTileLayer = L.TileLayer.extend({
    initialize(layerCfg, options) {
      this.layerCfg = layerCfg;
      L.setOptions(this, {
        maxZoom: layerCfg.maxZoom,
        maxNativeZoom: layerCfg.maxNativeZoom,
        attribution: layerCfg.attribution,
        ...options
      });
    },

    createTile(coords, done) {
      const tile = document.createElement('img');
      tile.alt = '';
      tile.setAttribute('role', 'presentation');

      const z = this._getZoomForUrl();
      const x = coords.x;
      const y = coords.y;
      const layerId = this.layerCfg.id;
      const key = `${layerId}/${z}/${x}/${y}`;

      const showFallbackOrBlank = () => {
        renderParentFallbackTile(layerId, z, x, y)
          .then((fallbackUrl) => {
            if (!fallbackUrl) {
              tile.src = TRANSPARENT_PX;
              done(null, tile);
              return;
            }
            const isObjUrl = fallbackUrl.startsWith('blob:');
            tile.onload = () => {
              if (isObjUrl) URL.revokeObjectURL(fallbackUrl);
              done(null, tile);
            };
            tile.onerror = () => {
              if (isObjUrl) URL.revokeObjectURL(fallbackUrl);
              tile.src = TRANSPARENT_PX;
              done(null, tile);
            };
            tile.src = fallbackUrl;
          })
          .catch(() => {
            tile.src = TRANSPARENT_PX;
            done(null, tile);
          });
      };

      const loadOnline = () => {
        if (!navigator.onLine) {
          showFallbackOrBlank();
          return;
        }
        tile.onload = () => done(null, tile);
        tile.onerror = () => showFallbackOrBlank();
        tile.src = this.layerCfg.url(z, x, y);
      };

      if (!state.db) {
        loadOnline();
        return tile;
      }

      idbGet('tiles', key)
        .then((rec) => {
          if (rec && rec.blob) {
            const objUrl = URL.createObjectURL(rec.blob);
            tile.onload = () => {
              URL.revokeObjectURL(objUrl);
              done(null, tile);
            };
            tile.onerror = () => {
              URL.revokeObjectURL(objUrl);
              loadOnline();
            };
            tile.src = objUrl;
          } else {
            loadOnline();
          }
        })
        .catch(() => loadOnline());

      return tile;
    }
  });

  /* -----------------------------------------------------------------------
     10. INICIALIZACIÓN DEL MAPA Y CAPAS BASE
     ----------------------------------------------------------------------- */
  function initMap() {
    state.map = L.map('map', {
      center: [-33.45, -70.65],
      zoom: 11,
      zoomControl: false,
      preferCanvas: true,
      tapTolerance: 18
    });

    for (const id of Object.keys(TILE_LAYERS)) {
      state.baseTileLayers[id] = new OfflineTileLayer(TILE_LAYERS[id]);
    }

    if (!state.baseTileLayers[state.activeLayerId]) {
      state.activeLayerId = 'etopo';
    }
    state.baseTileLayers[state.activeLayerId].addTo(state.map);

    state.zonesLayer = L.layerGroup();
    state.waterLayer = L.layerGroup();
    state.trailsLayer = L.layerGroup();
    state.poisLayer = L.layerGroup();
    state.routeMarkersGroup = L.layerGroup().addTo(state.map);
    state.drawRefLayerGroup = L.layerGroup().addTo(state.map);
    state.drawLayerGroup = L.layerGroup().addTo(state.map);
    state.areaLayerGroup = L.layerGroup().addTo(state.map);

    state.map.on('click', onMapClick);

    updateLayerUI();
  }

  function setBaseLayer(layerId) {
    if (!TILE_LAYERS[layerId] || layerId === state.activeLayerId) return;
    if (state.baseTileLayers[state.activeLayerId]) {
      state.map.removeLayer(state.baseTileLayers[state.activeLayerId]);
    }
    state.activeLayerId = layerId;
    state.baseTileLayers[layerId].addTo(state.map);
    localStorage.setItem('topogpx_layer', layerId);
    updateLayerUI();
  }

  function updateLayerUI() {
    dom.layerLabel.textContent = TILE_LAYERS[state.activeLayerId].short;
    document.querySelectorAll('[data-layer-pick]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.layerPick === state.activeLayerId);
    });
  }

  /* -----------------------------------------------------------------------
     11. TEMA OSCURO, ESTADO DE RED Y PERSISTENCIA DE ALMACENAMIENTO
     ----------------------------------------------------------------------- */
  function applyTheme(theme) {
    state.theme = theme;
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('topogpx_theme', theme);
    if (state.chart) renderElevationChart();
  }

  function updateOnlineStatus() {
    dom.offlineBadge.classList.toggle('visible', !navigator.onLine);
    if (!navigator.onLine && state.drawMode && state.drawSnapMode === 'brouter') {
      setDrawSnapMode('offline', true);
    }
  }

  async function ensurePersistentStorage(explicit = false) {
    if (!navigator.storage) {
      dom.offStorageLine.textContent = 'Almacenamiento local disponible.';
      return;
    }
    try {
      let persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
      if (!persisted && navigator.storage.persist) {
        persisted = await navigator.storage.persist();
      }
      const est = navigator.storage.estimate ? await navigator.storage.estimate() : null;
      const usedStr = est && est.usage ? formatBytes(est.usage) : '0 MB';
      const quotaStr = est && est.quota ? formatBytes(est.quota) : '--';
      dom.offStorageLine.innerHTML =
        `Uso total: <strong>${usedStr}</strong> de ${quotaStr} · ` +
        (persisted ? '<strong>Protegido ✓</strong>' : 'Sin protección persistente');
      dom.btnRequestPersist.classList.toggle('hidden', persisted);
      if (explicit) {
        showToast(
          persisted
            ? 'Almacenamiento protegido contra limpieza de Android'
            : 'Android no otorgó persistencia aún (instala la PWA en inicio)'
        );
      }
    } catch {
      dom.offStorageLine.textContent = 'Almacenamiento local activo.';
    }
  }

  /* -----------------------------------------------------------------------
     12. RENDERIZADO DE RUTA ACTIVA, ANÁLISIS ALTIMÉTRICO Y CHART.JS
     ----------------------------------------------------------------------- */
  function createPinIcon(cls, html, size = 26) {
    return L.divIcon({
      className: '',
      html: `<div class="custom-pin ${cls}" style="width:${size}px;height:${size}px;">${html}</div>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2]
    });
  }

  function clearRouteFromMap() {
    if (state.routeBaseLine) {
      state.map.removeLayer(state.routeBaseLine);
      state.routeBaseLine = null;
    }
    if (state.routeSegLine) {
      state.map.removeLayer(state.routeSegLine);
      state.routeSegLine = null;
    }
    state.routeMarkersGroup.clearLayers();
    state.pinA = null;
    state.pinB = null;
  }

  function buildPointPopupHtml(title, idx, extraDesc = '') {
    const route = state.activeRoute;
    const p = route.points[idx];
    const eleTxt = p.ele !== null && p.ele !== undefined ? `${Math.round(p.ele)} m` : '--';

    let gpsHtml = '';
    if (state.gpsProj) {
      const gIdx = state.gpsProj.idx;
      const fromIdx = Math.min(gIdx, idx);
      const toIdx = Math.max(gIdx, idx);
      const delta = calcElevationStats(route.points, fromIdx, toIdx);
      const pace = getActivePace();
      const hrs = calcSacTimeHours(delta.distKm, delta.gainM, delta.lossM, pace);
      const dirWord = idx >= gIdx ? 'adelante' : 'atrás';
      gpsHtml =
        `<div class="popup-gps-box">` +
        `Desde tu GPS (${dirWord}): <strong>${delta.distKm.toFixed(2)} km</strong><br>` +
        `+${delta.gainM} m / -${delta.lossM} m · ⏱ ${formatDuration(hrs)}` +
        `</div>`;
    }

    return (
      `<div style="min-width:175px;">` +
      `<div style="font-weight:800;font-size:13px;">${escapeHtml(title)}</div>` +
      `<div style="font-size:11.5px;color:#475569;margin-top:2px;">` +
      `Km ${p.dist.toFixed(2)} · Altitud ${eleTxt}` +
      `</div>` +
      (extraDesc ? `<div style="font-size:11px;color:#64748b;margin-top:3px;">${escapeHtml(extraDesc)}</div>` : '') +
      gpsHtml +
      `<div class="popup-ab-row">` +
      `<button class="popup-ab-btn" style="background:#10b981;" data-pop-set-a="${idx}">Inicio A</button>` +
      `<button class="popup-ab-btn" style="background:#ef4444;" data-pop-set-b="${idx}">Ir aquí (Destino B)</button>` +
      `</div>` +
      `</div>`
    );
  }

  function wirePopupABButtons(popupEl) {
    if (!popupEl) return;
    const btnA = popupEl.querySelector('[data-pop-set-a]');
    const btnB = popupEl.querySelector('[data-pop-set-b]');
    if (btnA) {
      btnA.onclick = () => {
        const idx = Number(btnA.dataset.popSetA);
        setPointAFromTarget(idx);
        state.map.closePopup();
      };
    }
    if (btnB) {
      btnB.onclick = () => {
        const idx = Number(btnB.dataset.popSetB);
        setPointBFromTarget(idx);
        state.map.closePopup();
      };
    }
  }

  function setPointAFromTarget(idx) {
    if (!state.activeRoute) return;
    const maxIdx = state.activeRoute.points.length - 1;
    let a = Math.max(0, Math.min(maxIdx - 1, idx));
    let b = state.idxB;
    if (a >= b) b = maxIdx;
    state.gpsLockA = false;
    updateGpsLockBtn();
    updateSelection(a, b);
    showToast(`Inicio A fijado en km ${state.activeRoute.points[a].dist.toFixed(2)}`);
  }

  function setPointBFromTarget(idx) {
    if (!state.activeRoute) return;
    const maxIdx = state.activeRoute.points.length - 1;
    let b = Math.max(1, Math.min(maxIdx, idx));
    let a = state.gpsLockA && state.gpsProj ? state.gpsProj.idx : state.idxA;
    if (state.gpsProj && !state.gpsLockA && state.idxA === 0 && b > state.gpsProj.idx) {
      // Si el usuario tiene GPS activo y toca "Ir aquí", ofrecer tramo desde GPS si A estaba en inicio
      a = state.gpsProj.idx;
    }
    if (b <= a) a = 0;
    updateSelection(a, b);
    showToast(`Destino B fijado en km ${state.activeRoute.points[b].dist.toFixed(2)}`);
  }

  function normalizeRoute(route) {
    if (!route || !Array.isArray(route.points) || route.points.length < 2) return route;
    let needsDistRecalc = false;
    const normPts = [];
    for (let i = 0; i < route.points.length; i++) {
      const p = route.points[i];
      if (!p) continue;
      const lat = Number(Array.isArray(p) ? p[0] : p.lat);
      const lon = Number(Array.isArray(p) ? p[1] : (p.lon ?? p.lng));
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const rawEle = Array.isArray(p) ? p[2] : (p.ele ?? p.alt ?? p.elevation);
      const eleNum = (rawEle === null || rawEle === undefined || rawEle === '') ? null : Number(rawEle);
      const ele = Number.isFinite(eleNum) ? eleNum : null;
      const rawDist = Array.isArray(p) ? null : (p.dist ?? p.distKm);
      const distNum = (rawDist === null || rawDist === undefined || rawDist === '') ? NaN : Number(rawDist);
      if (!Number.isFinite(distNum)) needsDistRecalc = true;
      normPts.push({ lat, lon, ele, dist: Number.isFinite(distNum) ? distNum : 0 });
    }
    if (normPts.length >= 2) {
      if (needsDistRecalc || (normPts[normPts.length - 1].dist === 0)) {
        computeCumulativeDistances(normPts);
      }
      route.points = normPts;
    }

    if (Array.isArray(route.waypoints) && route.waypoints.length > 0) {
      const needWptProj = route.waypoints.some(
        (w) => !Number.isInteger(w.projIdx) || w.projIdx < 0 || w.projIdx >= route.points.length || !Number.isFinite(w.projDistKm)
      );
      if (needWptProj) {
        const cleanWpts = route.waypoints
          .map((w, idx) => ({
            name: w.name || `WPT ${idx + 1}`,
            desc: w.desc || '',
            lat: Number(w.lat),
            lon: Number(w.lon ?? w.lng),
            ele: Number.isFinite(Number(w.ele)) ? Math.round(Number(w.ele)) : null
          }))
          .filter((w) => Number.isFinite(w.lat) && Number.isFinite(w.lon));
        route.waypoints = projectWaypointsOnRoute(route.points, cleanWpts);
      }
    } else {
      route.waypoints = [];
    }
    return route;
  }

  async function tryAutoEnrichRouteElevation(route) {
    if (!route || !route.points || route.points.length < 2) return;
    const hasAnyEle = route.points.some((p) => p.ele !== null && p.ele !== undefined && Number.isFinite(p.ele));
    if (hasAnyEle) return;

    try {
      showToast('Completando altimetría desde DEM...', 3000);
      const coords = route.points.map((p) => [p.lat, p.lon]);
      const eles = await enrichElevations(coords);
      let found = 0;
      for (let i = 0; i < route.points.length; i++) {
        if (eles[i] !== null && Number.isFinite(eles[i])) {
          route.points[i].ele = eles[i];
          found++;
        }
      }
      if (found > 0) {
        const stats = calcElevationStats(route.points, 0, route.points.length - 1);
        route.totalGainM = stats.gainM;
        route.totalLossM = stats.lossM;
        await idbPut('routes', route);
        if (state.activeRoute && state.activeRoute.id === route.id) {
          updateSelection(state.idxA, state.idxB, { rebuildChart: true });
        }
        showToast(`Altimetría completada (+${stats.gainM} m / -${stats.lossM} m)`);
      }
    } catch {}
  }

  function loadRoute(route, opts = { fit: true, expandSheet: true }) {
    if (!route || !route.points || route.points.length < 2) return;
    normalizeRoute(route);
    if (route.points.length < 2) return;
    state.activeRoute = route;
    state.gpsLockA = false;
    updateGpsLockBtn();

    clearRouteFromMap();

    const latlngs = route.points.map((p) => [p.lat, p.lon]);

    state.routeBaseLine = L.polyline(latlngs, {
      color: '#0f766e',
      weight: 4.5,
      opacity: 0.45
    }).addTo(state.map);

    state.routeSegLine = L.polyline(latlngs, {
      color: '#f97316',
      weight: 5.5,
      opacity: 0.95
    }).addTo(state.map);

    const onTrackClick = (e) => {
      if (state.drawMode || state.areaPicking) return;
      L.DomEvent.stopPropagation(e);
      const nearest = findNearestPointIdx(route.points, e.latlng.lat, e.latlng.lng);
      const pt = route.points[nearest.idx];
      const popup = L.popup({ maxWidth: 260 })
        .setLatLng([pt.lat, pt.lon])
        .setContent(buildPointPopupHtml('Punto de la ruta', nearest.idx))
        .openOn(state.map);
      setTimeout(() => wirePopupABButtons(popup.getElement()), 0);
    };

    state.routeBaseLine.on('click', onTrackClick);
    state.routeSegLine.on('click', onTrackClick);

    // Marcadores Inicio / Fin
    const first = route.points[0];
    const last = route.points[route.points.length - 1];
    L.marker([first.lat, first.lon], {
      icon: createPinIcon('pin-start', 'I', 22),
      interactive: false
    }).addTo(state.routeMarkersGroup);

    L.marker([last.lat, last.lon], {
      icon: createPinIcon('pin-end', 'F', 22),
      interactive: false
    }).addTo(state.routeMarkersGroup);

    // Waypoints en el mapa
    if (route.waypoints && route.waypoints.length > 0) {
      route.waypoints.forEach((w) => {
        const m = L.marker([w.lat, w.lon], {
          icon: createPinIcon('pin-wpt', 'W', 22)
        }).addTo(state.routeMarkersGroup);
        m.on('click', () => {
          if (state.drawMode || state.areaPicking) return;
          const popup = L.popup({ maxWidth: 260 })
            .setLatLng([w.lat, w.lon])
            .setContent(buildPointPopupHtml(w.name, w.projIdx, w.desc || ''))
            .openOn(state.map);
          setTimeout(() => wirePopupABButtons(popup.getElement()), 0);
        });
      });
    }

    // Pines A y B
    state.pinA = L.marker([first.lat, first.lon], {
      icon: createPinIcon('pin-a', 'A', 28),
      zIndexOffset: 500,
      interactive: false
    }).addTo(state.routeMarkersGroup);

    state.pinB = L.marker([last.lat, last.lon], {
      icon: createPinIcon('pin-b', 'B', 28),
      zIndexOffset: 510,
      interactive: false
    }).addTo(state.routeMarkersGroup);

    // UI Header y Bottom Sheet
    dom.topRouteName.textContent = route.name;
    dom.sheetTitle.textContent = route.name;
    dom.btnRenameActive.classList.remove('hidden');
    dom.emptyState.classList.add('hidden');
    dom.analysisPanel.classList.remove('hidden');
    dom.btnFitRoute.classList.remove('hidden');
    dom.btnRouteVis.classList.remove('hidden');

    const maxIdx = route.points.length - 1;
    dom.sliderA.min = '0';
    dom.sliderA.max = String(maxIdx);
    dom.sliderB.min = '0';
    dom.sliderB.max = String(maxIdx);

    renderWaypointStrip();
    updateSelection(0, maxIdx, { rebuildChart: true });
    applyRouteOpacity(state.routeOpacity);

    if (state.gpsPos) updateGpsOnRoute();
    if (opts.expandSheet) setSheetMinimized(false);
    if (opts.fit) fitActiveRoute();

    localStorage.setItem('topogpx_last_route', route.id);
    updateOfflineModalAreaDefault();
    tryAutoEnrichRouteElevation(route);
  }

  function fitActiveRoute() {
    if (!state.activeRoute || !state.routeBaseLine) return;
    const padBottom = state.sheetMinimized || isLandscapeCompact() ? 40 : 240;
    state.map.fitBounds(state.routeBaseLine.getBounds(), {
      paddingTopLeft: [30, 70],
      paddingBottomRight: [60, padBottom]
    });
  }

  function isLandscapeCompact() {
    return window.innerWidth > window.innerHeight && window.innerHeight <= 600;
  }

  function renderWaypointStrip() {
    const wpts = state.activeRoute?.waypoints || [];
    if (wpts.length === 0) {
      dom.wptStripWrap.classList.add('hidden');
      dom.wptChips.innerHTML = '';
      return;
    }
    dom.wptStripWrap.classList.remove('hidden');
    dom.wptChips.innerHTML = '';
    wpts.forEach((w) => {
      const btn = document.createElement('button');
      btn.className = 'wpt-chip';
      btn.innerHTML =
        `<span>${escapeHtml(w.name)}</span>` +
        `<span class="wpt-chip-km">${w.projDistKm.toFixed(1)}k</span>`;
      btn.onclick = () => {
        if (state.wptTargetMode === 'a') {
          setPointAFromTarget(w.projIdx);
        } else {
          setPointBFromTarget(w.projIdx);
        }
        state.map.panTo([w.lat, w.lon], { animate: true });
      };
      dom.wptChips.appendChild(btn);
    });
  }

  function updateSelection(idxA, idxB, opts = {}) {
    const route = state.activeRoute;
    if (!route) return;
    const maxIdx = route.points.length - 1;
    idxA = Math.max(0, Math.min(maxIdx - 1, Math.round(idxA)));
    idxB = Math.max(idxA + 1, Math.min(maxIdx, Math.round(idxB)));

    state.idxA = idxA;
    state.idxB = idxB;

    dom.sliderA.value = String(idxA);
    dom.sliderB.value = String(idxB);

    const pctA = (idxA / maxIdx) * 100;
    const pctB = (idxB / maxIdx) * 100;
    dom.rangeFill.style.left = `${pctA}%`;
    dom.rangeFill.style.width = `${Math.max(0, pctB - pctA)}%`;

    const pA = route.points[idxA];
    const pB = route.points[idxB];
    dom.lblA.textContent = `${pA.dist.toFixed(2)} km`;
    dom.lblB.textContent = `${pB.dist.toFixed(2)} km`;

    // Actualizar segmento y pines en mapa
    const segCoords = [];
    for (let i = idxA; i <= idxB; i++) {
      segCoords.push([route.points[i].lat, route.points[i].lon]);
    }
    if (state.routeSegLine) state.routeSegLine.setLatLngs(segCoords);
    if (state.pinA) state.pinA.setLatLng([pA.lat, pA.lon]);
    if (state.pinB) state.pinB.setLatLng([pB.lat, pB.lon]);

    // Métricas
    const stats = calcElevationStats(route.points, idxA, idxB);
    const pace = getActivePace();
    const hrs = calcSacTimeHours(stats.distKm, stats.gainM, stats.lossM, pace);
    const isFull = idxA === 0 && idxB === maxIdx;

    dom.mDist.textContent = `${stats.distKm.toFixed(2)} km`;
    dom.mRangeSub.textContent = isFull ? 'Ruta total' : `Tramo A–B`;
    dom.mGain.textContent = stats.hasEle ? `+${stats.gainM} m` : '--';
    dom.mLoss.textContent = stats.hasEle ? `-${stats.lossM} m` : '--';
    dom.mTime.textContent = formatDuration(hrs);
    dom.mPaceLabel.textContent = pace.label;
    dom.mMax.textContent = stats.hasEle ? `${stats.maxEle} m` : '-- m';
    dom.mMin.textContent = stats.hasEle ? `Min ${stats.minEle} m` : 'Sin altimetría';
    dom.mSlope.textContent = `${stats.avgSlopePct.toFixed(1)}%`;
    dom.mDirection.textContent = route.reversed ? 'Invertida' : 'Original';
    dom.mWptCount.textContent = `${(route.waypoints || []).length} wpts`;
    dom.btnEditRoute.textContent = isFull ? '✏ Editar' : '✏ Tramo A–B';

    try {
      if (opts.rebuildChart || !state.chart) {
        renderElevationChart();
      } else {
        state.chart.update('none');
      }
    } catch (err) {
      console.warn('Error actualizando gráfico altimétrico:', err);
    }

    if (state.gpsPos) updateGpsTrackBarText();
  }

  // Plugin de Chart.js para dibujar banda A–B, pines A/B, waypoints y GPS en vivo
  const topoChartOverlayPlugin = {
    id: 'topoOverlay',
    afterDatasetsDraw(chart) {
      const route = state.activeRoute;
      if (!route || !chart.scales.x || !chart.scales.y) return;
      const { ctx, chartArea, scales: { x, y } } = chart;
      if (!chartArea) return;

      const pts = route.points;
      const distA = pts[state.idxA]?.dist ?? 0;
      const distB = pts[state.idxB]?.dist ?? 0;
      const xA = x.getPixelForValue(distA);
      const xB = x.getPixelForValue(distB);

      ctx.save();
      ctx.beginPath();
      ctx.rect(chartArea.left, chartArea.top, chartArea.width, chartArea.height);
      ctx.clip();

      // Sombra fuera del rango A-B
      ctx.fillStyle = state.theme === 'dark' ? 'rgba(15, 23, 42, 0.48)' : 'rgba(226, 232, 240, 0.55)';
      if (xA > chartArea.left) {
        ctx.fillRect(chartArea.left, chartArea.top, xA - chartArea.left, chartArea.height);
      }
      if (xB < chartArea.right) {
        ctx.fillRect(xB, chartArea.top, chartArea.right - xB, chartArea.height);
      }

      // Waypoints proyectados
      if (route.waypoints && route.waypoints.length) {
        ctx.fillStyle = '#3b82f6';
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        for (const w of route.waypoints) {
          const wp = pts[w.projIdx];
          if (!wp) continue;
          const wx = x.getPixelForValue(wp.dist);
          const wy = wp.ele !== null && wp.ele !== undefined ? y.getPixelForValue(wp.ele) : chartArea.top + 14;
          ctx.beginPath();
          ctx.moveTo(wx, wy - 5);
          ctx.lineTo(wx + 5, wy);
          ctx.lineTo(wx, wy + 5);
          ctx.lineTo(wx - 5, wy);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        }
      }

      // Líneas verticales A y B
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#10b981';
      ctx.beginPath();
      ctx.moveTo(xA, chartArea.top);
      ctx.lineTo(xA, chartArea.bottom);
      ctx.stroke();

      ctx.strokeStyle = '#ef4444';
      ctx.beginPath();
      ctx.moveTo(xB, chartArea.top);
      ctx.lineTo(xB, chartArea.bottom);
      ctx.stroke();

      // Posición GPS en el perfil
      if (state.gpsProj) {
        const gp = pts[state.gpsProj.idx];
        if (gp) {
          const gx = x.getPixelForValue(gp.dist);
          const gy = gp.ele !== null && gp.ele !== undefined ? y.getPixelForValue(gp.ele) : chartArea.bottom - 12;
          ctx.setLineDash([4, 3]);
          ctx.strokeStyle = '#2563eb';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(gx, chartArea.top);
          ctx.lineTo(gx, chartArea.bottom);
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.fillStyle = '#2563eb';
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(gx, gy, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }

      ctx.restore();
    }
  };

  function renderElevationChart() {
    const route = state.activeRoute;
    if (!route || typeof Chart === 'undefined') return;
    if (state.chart) {
      state.chart.destroy();
      state.chart = null;
    }

    const pts = route.points;
    const maxSamples = 320;
    const step = Math.max(1, Math.floor(pts.length / maxSamples));
    const dataPts = [];
    for (let i = 0; i < pts.length; i += step) {
      const e = pts[i].ele;
      dataPts.push({ x: pts[i].dist, y: Number.isFinite(e) ? e : null });
    }
    if ((pts.length - 1) % step !== 0) {
      const last = pts[pts.length - 1];
      const e = last.ele;
      dataPts.push({ x: last.dist, y: Number.isFinite(e) ? e : null });
    }

    const isDark = state.theme === 'dark';
    const gridColor = isDark ? 'rgba(148, 163, 184, 0.14)' : 'rgba(15, 23, 42, 0.08)';
    const textColor = isDark ? '#94a3b8' : '#64748b';

    state.chart = new Chart(dom.elevChart.getContext('2d'), {
      type: 'line',
      data: {
        datasets: [
          {
            data: dataPts,
            borderColor: '#f97316',
            backgroundColor: 'rgba(249, 115, 22, 0.18)',
            borderWidth: 2,
            fill: true,
            spanGaps: true,
            pointRadius: 0,
            tension: 0.15
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'nearest', axis: 'x', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              title: (items) => `Km ${Number(items[0].parsed.x).toFixed(2)}`,
              label: (item) => `Altitud: ${Math.round(item.parsed.y)} m`
            }
          }
        },
        scales: {
          x: {
            type: 'linear',
            min: 0,
            max: pts[pts.length - 1].dist || 1,
            grid: { color: gridColor },
            ticks: {
              color: textColor,
              font: { size: 10 },
              maxTicksLimit: 6,
              callback: (v) => `${Number(v).toFixed(1)}k`
            }
          },
          y: {
            grid: { color: gridColor },
            ticks: {
              color: textColor,
              font: { size: 10 },
              maxTicksLimit: 4,
              callback: (v) => `${Math.round(v)}m`
            }
          }
        }
      },
      plugins: [topoChartOverlayPlugin]
    });
  }

  async function reverseActiveRoute() {
    const route = state.activeRoute;
    if (!route) return;
    const pts = route.points.slice().reverse().map((p) => ({
      lat: p.lat,
      lon: p.lon,
      ele: p.ele,
      dist: 0
    }));
    computeCumulativeDistances(pts);

    const oldMax = pts.length - 1;
    if (Array.isArray(route.anchorIndices) && route.anchorIndices.length >= 2) {
      route.anchorIndices = route.anchorIndices
        .map((i) => Math.max(0, Math.min(oldMax, oldMax - i)))
        .reverse();
    }
    route.points = pts;
    route.waypoints = projectWaypointsOnRoute(pts, route.waypoints || []);
    route.reversed = !route.reversed;

    const stats = calcElevationStats(pts, 0, pts.length - 1);
    route.totalGainM = stats.gainM;
    route.totalLossM = stats.lossM;

    await idbPut('routes', route);
    loadRoute(route, { fit: false, expandSheet: false });
    showToast(route.reversed ? 'Sentido invertido' : 'Sentido original restaurado');
  }

  /* -----------------------------------------------------------------------
     13. OPACIDAD DE LA RUTA Y BOTÓN RÁPIDO DE OJO
     ----------------------------------------------------------------------- */
  function applyRouteOpacity(pct) {
    state.routeOpacity = Math.max(0, Math.min(100, Number(pct)));
    const alpha = state.routeOpacity / 100;

    if (state.routeBaseLine) state.routeBaseLine.setStyle({ opacity: alpha * 0.45 });
    if (state.routeSegLine) state.routeSegLine.setStyle({ opacity: alpha * 0.95 });
    if (state.routeMarkersGroup) {
      state.routeMarkersGroup.eachLayer((l) => {
        if (l.setOpacity) l.setOpacity(alpha);
      });
    }

    dom.routeOpacitySlider.value = String(state.routeOpacity);
    dom.popVisPct.textContent = state.routeOpacity === 0 ? 'Oculta' : `${state.routeOpacity}%`;
    dom.visFabLabel.textContent = state.routeOpacity === 0 ? 'OFF' : `${state.routeOpacity}%`;
    dom.btnRouteVis.classList.toggle('muted', state.routeOpacity === 0);

    // Icono ojo abierto vs tachado
    dom.visFabIcon.innerHTML =
      state.routeOpacity === 0
        ? '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/>'
        : '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>';

    document.querySelectorAll('[data-vis-preset]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.visPreset) === state.routeOpacity);
    });
  }

  function cycleRouteVisibility() {
    if (state.routeOpacity > 50) applyRouteOpacity(30);
    else if (state.routeOpacity > 0) applyRouteOpacity(0);
    else applyRouteOpacity(100);
  }

  /* -----------------------------------------------------------------------
     14. GPS EN VIVO Y ANCLAJE A = GPS
     ----------------------------------------------------------------------- */
  function toggleGps() {
    if (!('geolocation' in navigator)) {
      showToast('GPS no soportado en este navegador');
      return;
    }
    if (state.gpsWatchId !== null) {
      navigator.geolocation.clearWatch(state.gpsWatchId);
      state.gpsWatchId = null;
      state.gpsPos = null;
      state.gpsProj = null;
      state.gpsLockA = false;
      updateGpsLockBtn();
      if (state.gpsMarker) { state.map.removeLayer(state.gpsMarker); state.gpsMarker = null; }
      if (state.gpsCircle) { state.map.removeLayer(state.gpsCircle); state.gpsCircle = null; }
      dom.btnGps.classList.remove('active');
      dom.gpsTrackBar.classList.add('hidden');
      dom.btnDrawGpsPt.classList.add('hidden');
      if (state.chart) state.chart.update('none');
      showToast('GPS desactivado');
      return;
    }

    dom.btnGps.classList.add('active');
    showToast('Buscando señal GPS...');
    let firstFix = true;

    state.gpsWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        const accuracy = pos.coords.accuracy || 20;
        state.gpsPos = { lat, lon, accuracy, alt: pos.coords.altitude };

        if (!state.gpsMarker) {
          state.gpsCircle = L.circle([lat, lon], {
            radius: Math.min(accuracy, 150),
            color: '#2563eb',
            fillColor: '#2563eb',
            fillOpacity: 0.14,
            weight: 1.5,
            interactive: false
          }).addTo(state.map);

          state.gpsMarker = L.marker([lat, lon], {
            icon: L.divIcon({
              className: '',
              html: '<div class="gps-dot"></div>',
              iconSize: [16, 16],
              iconAnchor: [8, 8]
            }),
            zIndexOffset: 900,
            interactive: false
          }).addTo(state.map);
        } else {
          state.gpsMarker.setLatLng([lat, lon]);
          state.gpsCircle.setLatLng([lat, lon]).setRadius(Math.min(accuracy, 150));
        }

        if (firstFix) {
          firstFix = false;
          state.map.setView([lat, lon], Math.max(state.map.getZoom(), 14));
        }

        if (state.drawMode) dom.btnDrawGpsPt.classList.remove('hidden');
        updateGpsOnRoute();
      },
      (err) => {
        showToast(`Error GPS: ${err.message || 'sin señal'}`);
      },
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 15000 }
    );
  }

  function updateGpsOnRoute() {
    if (!state.gpsPos || !state.activeRoute) {
      dom.gpsTrackBar.classList.add('hidden');
      return;
    }
    const nearest = findNearestPointIdx(state.activeRoute.points, state.gpsPos.lat, state.gpsPos.lon);
    state.gpsProj = {
      idx: nearest.idx,
      distKm: state.activeRoute.points[nearest.idx].dist,
      offM: Math.round(nearest.distM)
    };

    dom.gpsTrackBar.classList.remove('hidden');

    if (state.gpsLockA) {
      const maxIdx = state.activeRoute.points.length - 1;
      const newA = Math.min(maxIdx - 1, state.gpsProj.idx);
      const newB = newA >= state.idxB ? maxIdx : state.idxB;
      updateSelection(newA, newB);
    } else {
      updateGpsTrackBarText();
      if (state.chart) state.chart.update('none');
    }
  }

  function updateGpsTrackBarText() {
    if (!state.gpsProj || !state.activeRoute) return;
    const isOff = state.gpsProj.offM > OFF_ROUTE_M;
    dom.gpsTrackBar.classList.toggle('off-route', isOff);

    const pts = state.activeRoute.points;
    const targetB = state.idxB;
    const rem = calcElevationStats(pts, Math.min(state.gpsProj.idx, targetB), Math.max(state.gpsProj.idx, targetB));
    const hrs = calcSacTimeHours(rem.distKm, rem.gainM, rem.lossM, getActivePace());

    const offBadge = isOff ? `<span class="gps-off-badge">⚠ Desvío ${state.gpsProj.offM} m</span>` : '';
    dom.gpsTrackText.innerHTML =
      `GPS Km <strong>${state.gpsProj.distKm.toFixed(2)}</strong> · Falta a B: ` +
      `<strong>${rem.distKm.toFixed(2)} km</strong> (+${rem.gainM}m · ${formatDuration(hrs)})${offBadge}`;
  }

  function updateGpsLockBtn() {
    dom.btnGpsLockA.classList.toggle('locked', state.gpsLockA);
    dom.btnGpsLockA.textContent = state.gpsLockA ? '🔒 A = GPS' : 'Seguir GPS';
  }

  /* -----------------------------------------------------------------------
     15. GESTIÓN DE RUTAS GUARDADAS (LISTA, RENOMBRAR, EXPORTAR, BORRAR)
     ----------------------------------------------------------------------- */
  async function refreshRoutesList() {
    state.routes = await idbGetAll('routes');
    state.routes.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    dom.routesList.innerHTML = '';
    if (state.routes.length === 0) {
      dom.routesList.innerHTML =
        '<div style="text-align:center;color:var(--text-muted);font-size:13px;padding:18px 8px;">' +
        'Aún no tienes rutas guardadas. Importa un archivo .GPX o traza una en el mapa.' +
        '</div>';
      return;
    }

    state.routes.forEach((r) => {
      const item = document.createElement('div');
      item.className = 'route-item' + (state.activeRoute?.id === r.id ? ' selected' : '');
      const distStr = (r.totalDistKm || 0).toFixed(1);
      const gainStr = r.totalGainM ? ` · +${r.totalGainM} m` : '';
      const srcTag = r.source === 'draw' ? ' · Trazo' : r.source === 'osm' ? ' · OSM' : '';

      item.innerHTML =
        `<div class="route-item-info">` +
        `<div class="route-item-name">${escapeHtml(r.name)}</div>` +
        `<div class="route-item-meta">${distStr} km${gainStr}${srcTag}</div>` +
        `</div>` +
        `<div class="route-item-btns">` +
        `<button class="btn-small-act" title="Editar trazado" data-act="edit">✏</button>` +
        `<button class="btn-small-act" title="Renombrar" data-act="rename">✎</button>` +
        `<button class="btn-small-act primary" title="Exportar GPX" data-act="export">⬇</button>` +
        `<button class="btn-del" title="Eliminar" data-act="delete">🗑</button>` +
        `</div>`;

      item.addEventListener('click', (e) => {
        const actBtn = e.target.closest('[data-act]');
        if (!actBtn) {
          closeModal('routesModal');
          loadRoute(r, { fit: true, expandSheet: true });
          return;
        }
        e.stopPropagation();
        const act = actBtn.dataset.act;
        if (act === 'edit') {
          closeModal('routesModal');
          loadRoute(r, { fit: true, expandSheet: false });
          startEditActiveRoute(true);
        } else if (act === 'rename') renameRoute(r);
        else if (act === 'export') exportRouteToGPX(r);
        else if (act === 'delete') deleteRoute(r);
      });

      dom.routesList.appendChild(item);
    });
  }

  async function renameRoute(route) {
    if (!route) return;
    const next = prompt('Nuevo nombre para la ruta:', route.name);
    if (!next || !next.trim()) return;
    route.name = next.trim().slice(0, 80);
    await idbPut('routes', route);
    if (state.activeRoute && state.activeRoute.id === route.id) {
      state.activeRoute.name = route.name;
      dom.topRouteName.textContent = route.name;
      dom.sheetTitle.textContent = route.name;
    }
    await refreshRoutesList();
    showToast('Nombre actualizado');
  }

  async function deleteRoute(route) {
    if (!confirm(`¿Eliminar "${route.name}"?`)) return;
    await idbDelete('routes', route.id);
    if (state.activeRoute && state.activeRoute.id === route.id) {
      state.activeRoute = null;
      clearRouteFromMap();
      dom.topRouteName.textContent = 'Cargar o elegir GPX';
      dom.sheetTitle.textContent = 'TopoGPX Offline';
      dom.btnRenameActive.classList.add('hidden');
      dom.analysisPanel.classList.add('hidden');
      dom.emptyState.classList.remove('hidden');
      dom.btnFitRoute.classList.add('hidden');
      dom.btnRouteVis.classList.add('hidden');
      dom.gpsTrackBar.classList.add('hidden');
      if (state.chart) { state.chart.destroy(); state.chart = null; }
      localStorage.removeItem('topogpx_last_route');
    }
    await refreshRoutesList();
    showToast('Ruta eliminada');
  }

  async function handleGpxFileSelected(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const route = parseGPX(text, file.name);
      await idbPut('routes', route);
      await refreshRoutesList();
      closeModal('routesModal');
      loadRoute(route, { fit: true, expandSheet: true });
      showToast(`Cargado: ${route.name} (${route.totalDistKm.toFixed(1)} km)`);
    } catch (err) {
      showToast(err.message || 'No se pudo leer el archivo GPX', 3800);
    }
  }

  /* -----------------------------------------------------------------------
     16. CAPAS VECTORIALES OFFLINE (SENDEROS, RÍOS, CAMPINGS/AGUA, ZONAS)
     ----------------------------------------------------------------------- */
  async function loadAllVectorCaches() {
    const [trails, water, pois, zones] = await Promise.all([
      idbGetAll('osm_trails'),
      idbGetAll('osm_water'),
      idbGetAll('osm_pois'),
      idbGetAll('offline_zones')
    ]);
    state.trailsData = trails;
    state.waterData = water;
    state.poisData = pois;
    state.zonesData = zones;
    state.trailGraphCache = null;

    dom.cntOsmTrails.textContent = String(trails.length);
    dom.cntOsmWater.textContent = String(water.length);
    dom.cntOsmPois.textContent = String(pois.length);
    dom.cntZones.textContent = String(zones.length);
    dom.tabZonesCount.textContent = String(zones.length);

    if (state.showTrails) renderTrailsOverlay();
    if (state.showWater) renderWaterOverlay();
    if (state.showPois) renderPoisOverlay();
    if (state.showZones) renderZonesOverlay();
    renderZonesList();
  }

  function chainConnectedTrails(seedTrail) {
    const all = state.trailsData;
    const used = new Set([seedTrail.id]);
    let chain = seedTrail.coords.slice();
    const targetName = (seedTrail.name || '').trim().toLowerCase();
    const MAX_JOIN_M = 35;
    const MAX_SEGS = 45;

    const tryExtend = (atEnd) => {
      const tip = atEnd ? chain[chain.length - 1] : chain[0];
      let best = null;
      let bestDist = MAX_JOIN_M;
      let bestReverse = false;

      for (let i = 0; i < all.length; i++) {
        const cand = all[i];
        if (used.has(cand.id) || !cand.coords || cand.coords.length < 2) continue;
        const cName = (cand.name || '').trim().toLowerCase();
        // Si el sendero tiene nombre, encadenar solo segmentos con el mismo nombre
        if (targetName && cName !== targetName) continue;
        // Si no tiene nombre, solo encadenar si otro segmento sin nombre toca casi exacto (<20m)
        const lim = targetName ? MAX_JOIN_M : 20;

        const cStart = cand.coords[0];
        const cEnd = cand.coords[cand.coords.length - 1];
        const dStart = haversineMeters(tip[0], tip[1], cStart[0], cStart[1]);
        const dEnd = haversineMeters(tip[0], tip[1], cEnd[0], cEnd[1]);

        if (dStart < Math.min(bestDist, lim)) {
          bestDist = dStart;
          best = cand;
          bestReverse = !atEnd;
        }
        if (dEnd < Math.min(bestDist, lim)) {
          bestDist = dEnd;
          best = cand;
          bestReverse = atEnd;
        }
      }

      if (!best) return false;
      used.add(best.id);
      const seg = bestReverse ? best.coords.slice().reverse() : best.coords.slice();
      if (atEnd) {
        chain = chain.concat(seg.slice(1));
      } else {
        chain = seg.slice(0, -1).concat(chain);
      }
      return true;
    };

    let added = 0;
    while (added < MAX_SEGS && tryExtend(true)) added++;
    while (added < MAX_SEGS && tryExtend(false)) added++;
    return { coords: chain, count: used.size };
  }

  function renderTrailsOverlay() {
    state.trailsLayer.clearLayers();
    if (!state.showTrails) {
      state.map.removeLayer(state.trailsLayer);
      return;
    }

    for (let i = 0; i < state.trailsData.length; i++) {
      const t = state.trailsData[i];
      if (!t.coords || t.coords.length < 2) continue;
      const line = L.polyline(t.coords, {
        color: state.theme === 'dark' ? '#a855f7' : '#9333ea',
        weight: 3.2,
        opacity: 0.82
      });

      line.on('click', (e) => {
        if (state.drawMode || state.areaPicking) return;
        L.DomEvent.stopPropagation(e);
        const chained = chainConnectedTrails(t);
        let lenKm = 0;
        for (let k = 1; k < chained.coords.length; k++) {
          lenKm += haversineMeters(
            chained.coords[k - 1][0], chained.coords[k - 1][1],
            chained.coords[k][0], chained.coords[k][1]
          ) / 1000;
        }
        const label = t.name || `Sendero (${t.highway || 'path'})`;
        const segNote = chained.count > 1 ? ` · ${chained.count} tramos unidos` : '';
        const popup = L.popup({ maxWidth: 240 })
          .setLatLng(e.latlng)
          .setContent(
            `<div style="min-width:165px;">` +
            `<div style="font-weight:800;font-size:13px;">🥾 ${escapeHtml(label)}</div>` +
            `<div style="font-size:11.5px;color:#475569;margin-top:2px;">` +
            `${lenKm.toFixed(2)} km · ${escapeHtml(t.highway || 'sendero')}${segNote}` +
            `</div>` +
            `<div class="popup-ab-row">` +
            `<button class="popup-ab-btn" style="background:#9333ea;" id="btnAnalyzeOsmTrail">📈 Analizar altimetría</button>` +
            `</div>` +
            `</div>`
          )
          .openOn(state.map);

        setTimeout(() => {
          const btn = popup.getElement()?.querySelector('#btnAnalyzeOsmTrail');
          if (btn) {
            btn.onclick = async () => {
              state.map.closePopup();
              await analyzeCoordsAsRoute(chained.coords, label, 'osm');
            };
          }
        }, 0);
      });

      line.addTo(state.trailsLayer);
    }

    if (!state.map.hasLayer(state.trailsLayer)) state.trailsLayer.addTo(state.map);
  }

  function renderWaterOverlay() {
    state.waterLayer.clearLayers();
    if (!state.showWater) {
      state.map.removeLayer(state.waterLayer);
      return;
    }

    for (let i = 0; i < state.waterData.length; i++) {
      const w = state.waterData[i];
      if (!w.coords || w.coords.length < 2) continue;
      const isRiver = w.waterway === 'river';
      const line = L.polyline(w.coords, {
        color: state.theme === 'dark' ? '#38bdf8' : '#0284c7',
        weight: isRiver ? 3.5 : 2.2,
        opacity: 0.85,
        dashArray: isRiver ? null : '5, 4'
      });
      line.bindPopup(
        `<strong>💧 ${escapeHtml(w.name || 'Curso de agua')}</strong><br>` +
        `<span style="font-size:11px;color:#475569;">Tipo: ${escapeHtml(w.waterway || 'stream')}</span>`
      );
      line.addTo(state.waterLayer);
    }

    if (!state.map.hasLayer(state.waterLayer)) state.waterLayer.addTo(state.map);
  }

  function renderPoisOverlay() {
    state.poisLayer.clearLayers();
    if (!state.showPois) {
      state.map.removeLayer(state.poisLayer);
      return;
    }

    for (let i = 0; i < state.poisData.length; i++) {
      const p = state.poisData[i];
      const isWater = p.category === 'water';
      const icon = createPinIcon(isWater ? 'pin-water' : 'pin-camp', isWater ? '💧' : '⛺', 24);
      const m = L.marker([p.lat, p.lon], { icon });
      m.bindPopup(
        `<strong>${isWater ? '💧' : '⛺'} ${escapeHtml(p.name || p.kind)}</strong><br>` +
        `<span style="font-size:11px;color:#475569;">${escapeHtml(p.kind)}</span>`
      );
      m.addTo(state.poisLayer);
    }

    if (!state.map.hasLayer(state.poisLayer)) state.poisLayer.addTo(state.map);
  }

  function renderZonesOverlay() {
    state.zonesLayer.clearLayers();
    if (!state.showZones) {
      state.map.removeLayer(state.zonesLayer);
      return;
    }

    for (let i = 0; i < state.zonesData.length; i++) {
      const z = state.zonesData[i];
      if (!z.bbox && (!z.polygon || z.polygon.length < 3)) continue;
      const style = {
        color: '#14b8a6',
        weight: 2.2,
        dashArray: '6, 5',
        fillColor: '#14b8a6',
        fillOpacity: 0.1,
        interactive: true
      };
      const shape = (Array.isArray(z.polygon) && z.polygon.length >= 3)
        ? L.polygon(z.polygon, style)
        : L.rectangle([[z.bbox.south, z.bbox.west], [z.bbox.north, z.bbox.east]], style);
      shape.bindTooltip(z.name, { permanent: true, direction: 'center', className: 'zone-label' });
      shape.addTo(state.zonesLayer);
    }

    if (!state.map.hasLayer(state.zonesLayer)) state.zonesLayer.addTo(state.map);
  }

  function toggleOverlay(kind) {
    if (kind === 'trails') {
      if (!state.showTrails && state.trailsData.length === 0) {
        showToast('Sin senderos guardados aún. Usa "⬇ Senderos aquí".');
        return;
      }
      state.showTrails = !state.showTrails;
      dom.btnToggleOsmTrails.classList.toggle('active', state.showTrails);
      renderTrailsOverlay();
    } else if (kind === 'water') {
      if (!state.showWater && state.waterData.length === 0) {
        showToast('Sin ríos guardados aún. Usa "⬇ Ríos y camp.".');
        return;
      }
      state.showWater = !state.showWater;
      dom.btnToggleWater.classList.toggle('active', state.showWater);
      renderWaterOverlay();
    } else if (kind === 'pois') {
      if (!state.showPois && state.poisData.length === 0) {
        showToast('Sin campings ni agua guardados aún. Usa "⬇ Ríos y camp.".');
        return;
      }
      state.showPois = !state.showPois;
      dom.btnTogglePois.classList.toggle('active', state.showPois);
      renderPoisOverlay();
    } else if (kind === 'zones') {
      if (!state.showZones && state.zonesData.length === 0) {
        showToast('Aún no tienes zonas offline guardadas.');
        return;
      }
      state.showZones = !state.showZones;
      dom.btnToggleZones.classList.toggle('active', state.showZones);
      dom.btnToggleZonesModal.textContent = state.showZones
        ? 'Ocultar zonas descargadas en el mapa'
        : 'Mostrar zonas descargadas en el mapa';
      renderZonesOverlay();
    }
  }

  async function analyzeCoordsAsRoute(rawCoords, name, source = 'draw') {
    if (!rawCoords || rawCoords.length < 2) return;
    showToast('Calculando altimetría (DEM local)...', 4500);
    const dense = densifyVertices(rawCoords, 35);
    const eles = await enrichElevations(dense);

    const points = dense.map((c, idx) => ({
      lat: c[0],
      lon: c[1],
      ele: eles[idx],
      dist: 0
    }));
    computeCumulativeDistances(points);
    const stats = calcElevationStats(points, 0, points.length - 1);

    const route = {
      id: uid('route'),
      name: name || `Ruta ${new Date().toLocaleDateString('es-CL')}`,
      points,
      waypoints: [],
      totalDistKm: stats.distKm,
      totalGainM: stats.gainM,
      totalLossM: stats.lossM,
      reversed: false,
      source,
      createdAt: Date.now()
    };

    await idbPut('routes', route);
    await refreshRoutesList();
    loadRoute(route, { fit: true, expandSheet: true });
    showToast(
      stats.hasEle
        ? `Listo: ${stats.distKm.toFixed(2)} km · +${stats.gainM} m`
        : `Listo: ${stats.distKm.toFixed(2)} km (sin DEM offline en esta zona)`
    );
  }

  /* -----------------------------------------------------------------------
     17. DESCARGA VECTORIAL OVERPASS (SOLO SENDEROS + RÍOS/CAMPINGS, ANTI-429)
     ----------------------------------------------------------------------- */
  async function fetchOverpassWithRetry(ql, onStatus) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const endpoint = OVERPASS_ENDPOINTS[attempt % OVERPASS_ENDPOINTS.length];
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), OVERPASS_TIMEOUT_MS);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: 'data=' + encodeURIComponent(ql),
          signal: ctrl.signal
        });
        clearTimeout(timer);
        if (res.status === 429 || res.status === 504 || res.status === 503) {
          const waitMs = 2500 * (attempt + 1);
          if (onStatus) onStatus(`Overpass ocupado (${res.status}), cambiando espejo en ${Math.round(waitMs / 1000)}s...`);
          await sleep(waitMs);
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
        if (onStatus && attempt < 2) onStatus('Espejo Overpass lento, probando servidor alterno...');
        await sleep(1400 * (attempt + 1));
      }
    }
    throw lastErr || new Error('Overpass no respondió (429/timeout)');
  }

  function splitBboxIntoBlocks(bbox, maxSpanDeg = 0.36) {
    const latSteps = Math.max(1, Math.ceil((bbox.north - bbox.south) / maxSpanDeg));
    const lonSteps = Math.max(1, Math.ceil((bbox.east - bbox.west) / maxSpanDeg));
    const blocks = [];
    const dLat = (bbox.north - bbox.south) / latSteps;
    const dLon = (bbox.east - bbox.west) / lonSteps;
    for (let i = 0; i < latSteps; i++) {
      for (let j = 0; j < lonSteps; j++) {
        blocks.push({
          south: bbox.south + i * dLat,
          north: bbox.south + (i + 1) * dLat,
          west: bbox.west + j * dLon,
          east: bbox.west + (j + 1) * dLon
        });
      }
    }
    return blocks;
  }

  function sampleRouteAroundChunks(points, stepKm = 1.6, maxPtsPerChunk = 55) {
    if (!points || points.length === 0) return [];
    const sampled = [points[0]];
    let lastDist = points[0].dist || 0;
    for (let i = 1; i < points.length - 1; i++) {
      if ((points[i].dist || 0) - lastDist >= stepKm) {
        sampled.push(points[i]);
        lastDist = points[i].dist || 0;
      }
    }
    sampled.push(points[points.length - 1]);

    const chunks = [];
    for (let i = 0; i < sampled.length; i += maxPtsPerChunk - 1) {
      const slice = sampled.slice(i, i + maxPtsPerChunk);
      if (slice.length >= 2 || chunks.length === 0) {
        chunks.push(slice.map((p) => `${p.lat.toFixed(4)},${p.lon.toFixed(4)}`).join(','));
      }
    }
    return chunks;
  }

  // REGLA 2: Overpass solo descarga senderos de montaña (NUNCA calles urbanas)
  async function downloadOsmTrailsForArea(areaSpec, onStatus) {
    if (!navigator.onLine) throw new Error('Necesitas internet para descargar senderos');
    const queries = [];

    if (areaSpec.mode === 'route' && state.activeRoute) {
      const chunks = sampleRouteAroundChunks(state.activeRoute.points, 1.6, 55);
      for (const polyStr of chunks) {
        queries.push(
          `[out:json][timeout:45];` +
          `(` +
          `way["highway"~"^(path|footway|track|bridleway|steps)$"](around:2500,${polyStr});` +
          `relation["route"~"^(hiking|foot)$"](around:2500,${polyStr});` +
          `);` +
          `(._;>;);out body;`
        );
      }
    } else {
      const rawBlocks = splitBboxIntoBlocks(areaSpec.bbox, 0.36);
      const blocks = (areaSpec.polygon && areaSpec.polygon.length >= 3)
        ? rawBlocks.filter((b) => rectIntersectsPolygon(b, areaSpec.polygon))
        : rawBlocks;
      for (const b of blocks) {
        const s = `${b.south.toFixed(4)},${b.west.toFixed(4)},${b.north.toFixed(4)},${b.east.toFixed(4)}`;
        queries.push(
          `[out:json][timeout:45];` +
          `(` +
          `way["highway"~"^(path|footway|track|bridleway|steps)$"](${s});` +
          `relation["route"~"^(hiking|foot)$"](${s});` +
          `);` +
          `(._;>;);out body;`
        );
      }
    }

    let saved = 0;
    for (let qIdx = 0; qIdx < queries.length; qIdx++) {
      if (onStatus) onStatus(`Descargando senderos (${qIdx + 1}/${queries.length})...`);
      const json = await fetchOverpassWithRetry(queries[qIdx], onStatus);
      const nodes = new Map();
      const hikingWayIds = new Set();

      for (const el of json.elements || []) {
        if (el.type === 'node') nodes.set(el.id, [el.lat, el.lon]);
        else if (el.type === 'relation' && Array.isArray(el.members)) {
          for (const m of el.members) {
            if (m.type === 'way') hikingWayIds.add(m.ref);
          }
        }
      }

      const batch = [];
      for (const el of json.elements || []) {
        if (el.type !== 'way' || !Array.isArray(el.nodes) || el.nodes.length < 2) continue;
        const hw = el.tags?.highway || '';
        const isHikingRoute = hikingWayIds.has(el.id);
        // Filtro estricto anti-calles urbanas
        if (URBAN_HIGHWAYS.has(hw)) continue;
        if (!MOUNTAIN_HIGHWAYS.has(hw) && !isHikingRoute) continue;

        const coords = [];
        for (const nid of el.nodes) {
          const c = nodes.get(nid);
          if (c) coords.push(c);
        }
        if (coords.length < 2) continue;

        batch.push({
          id: `way_${el.id}`,
          name: el.tags?.name || el.tags?.ref || '',
          highway: hw || 'path',
          sacScale: el.tags?.sac_scale || '',
          isHikingRoute,
          coords,
          bbox: computeCoordsBbox(coords)
        });
      }

      if (batch.length > 0) {
        await idbPutBatch('osm_trails', batch);
        saved += batch.length;
      }
      if (qIdx < queries.length - 1) await sleep(850);
    }

    await loadAllVectorCaches();
    return saved;
  }

  async function downloadOsmWaterPoisForArea(areaSpec, onStatus) {
    if (!navigator.onLine) throw new Error('Necesitas internet para descargar ríos y campings');
    const queries = [];

    const buildFilter = (areaExpr) =>
      `[out:json][timeout:45];` +
      `(` +
      `way["waterway"~"^(river|stream|brook|canal)$"](${areaExpr});` +
      `node["tourism"~"^(camp_site|alpine_hut|wilderness_hut|shelter)$"](${areaExpr});` +
      `way["tourism"~"^(camp_site|alpine_hut|wilderness_hut|shelter)$"](${areaExpr});` +
      `node["amenity"~"^(drinking_water|shelter|water_point)$"](${areaExpr});` +
      `node["natural"="spring"](${areaExpr});` +
      `node["backcountry"="yes"](${areaExpr});` +
      `);` +
      `out center; (._;>;); out skel qt;`;

    if (areaSpec.mode === 'route' && state.activeRoute) {
      const chunks = sampleRouteAroundChunks(state.activeRoute.points, 1.6, 55);
      for (const polyStr of chunks) queries.push(buildFilter(`around:2500,${polyStr}`));
    } else {
      const rawBlocks = splitBboxIntoBlocks(areaSpec.bbox, 0.42);
      const blocks = (areaSpec.polygon && areaSpec.polygon.length >= 3)
        ? rawBlocks.filter((b) => rectIntersectsPolygon(b, areaSpec.polygon))
        : rawBlocks;
      for (const b of blocks) {
        queries.push(
          buildFilter(`${b.south.toFixed(4)},${b.west.toFixed(4)},${b.north.toFixed(4)},${b.east.toFixed(4)}`)
        );
      }
    }

    let waterCount = 0;
    let poiCount = 0;

    for (let qIdx = 0; qIdx < queries.length; qIdx++) {
      if (onStatus) onStatus(`Descargando ríos y campings (${qIdx + 1}/${queries.length})...`);
      const json = await fetchOverpassWithRetry(queries[qIdx], onStatus);
      const nodes = new Map();
      for (const el of json.elements || []) {
        if (el.type === 'node') nodes.set(el.id, [el.lat, el.lon]);
      }

      const waterBatch = [];
      const poiBatch = [];

      for (const el of json.elements || []) {
        const tags = el.tags || {};
        if (el.type === 'way' && tags.waterway && Array.isArray(el.nodes)) {
          const coords = [];
          for (const nid of el.nodes) {
            const c = nodes.get(nid);
            if (c) coords.push(c);
          }
          if (coords.length >= 2) {
            waterBatch.push({
              id: `water_${el.id}`,
              name: tags.name || '',
              waterway: tags.waterway,
              coords,
              bbox: computeCoordsBbox(coords)
            });
          }
        } else if (tags.tourism || tags.amenity || tags.natural === 'spring' || tags.backcountry === 'yes') {
          const lat = el.type === 'node' ? el.lat : el.center?.lat;
          const lon = el.type === 'node' ? el.lon : el.center?.lon;
          if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
          const isWater =
            tags.natural === 'spring' ||
            tags.amenity === 'drinking_water' ||
            tags.amenity === 'water_point';
          const kindMap = {
            camp_site: 'Camping',
            alpine_hut: 'Refugio de montaña',
            wilderness_hut: 'Refugio rústico',
            shelter: 'Refugio / Vivac',
            drinking_water: 'Agua potable',
            water_point: 'Punto de agua',
            spring: 'Vertiente natural'
          };
          const rawKind = tags.natural === 'spring' ? 'spring' : (tags.tourism || tags.amenity || 'camp_site');
          poiBatch.push({
            id: `poi_${el.type}_${el.id}`,
            name: tags.name || kindMap[rawKind] || 'Punto de interés',
            category: isWater ? 'water' : 'camp',
            kind: kindMap[rawKind] || rawKind,
            lat,
            lon
          });
        }
      }

      if (waterBatch.length) {
        await idbPutBatch('osm_water', waterBatch);
        waterCount += waterBatch.length;
      }
      if (poiBatch.length) {
        await idbPutBatch('osm_pois', poiBatch);
        poiCount += poiBatch.length;
      }
      if (qIdx < queries.length - 1) await sleep(850);
    }

    await loadAllVectorCaches();
    return { waterCount, poiCount };
  }

  // Consulta unificada (senderos de montaña + ríos + campings/agua) en una sola pasada anti-429
  async function downloadOsmCombinedForArea(areaSpec, onStatus) {
    if (!navigator.onLine) throw new Error('Necesitas internet para descargar vectores');
    const queries = [];

    const buildUnified = (areaExpr) =>
      `[out:json][timeout:45];` +
      `(` +
      `way["highway"~"^(path|footway|track|bridleway|steps)$"](${areaExpr});` +
      `relation["route"~"^(hiking|foot)$"](${areaExpr});` +
      `way["waterway"~"^(river|stream|brook|canal)$"](${areaExpr});` +
      `node["tourism"~"^(camp_site|alpine_hut|wilderness_hut|shelter)$"](${areaExpr});` +
      `way["tourism"~"^(camp_site|alpine_hut|wilderness_hut|shelter)$"](${areaExpr});` +
      `node["amenity"~"^(drinking_water|shelter|water_point)$"](${areaExpr});` +
      `node["natural"="spring"](${areaExpr});` +
      `node["backcountry"="yes"](${areaExpr});` +
      `);` +
      `out center; (._;>;); out body;`;

    if (areaSpec.mode === 'route' && state.activeRoute) {
      const chunks = sampleRouteAroundChunks(state.activeRoute.points, 1.6, 55);
      for (const polyStr of chunks) queries.push(buildUnified(`around:2500,${polyStr}`));
    } else {
      const rawBlocks = splitBboxIntoBlocks(areaSpec.bbox, 0.36);
      const blocks = (areaSpec.polygon && areaSpec.polygon.length >= 3)
        ? rawBlocks.filter((b) => rectIntersectsPolygon(b, areaSpec.polygon))
        : rawBlocks;
      for (const b of blocks) {
        queries.push(
          buildUnified(`${b.south.toFixed(4)},${b.west.toFixed(4)},${b.north.toFixed(4)},${b.east.toFixed(4)}`)
        );
      }
    }

    let trailsCount = 0;
    let waterCount = 0;
    let poiCount = 0;

    for (let qIdx = 0; qIdx < queries.length; qIdx++) {
      if (onStatus) onStatus(`Descargando senderos, ríos y campings (${qIdx + 1}/${queries.length})...`);
      const json = await fetchOverpassWithRetry(queries[qIdx], onStatus);
      const nodes = new Map();
      const hikingWayIds = new Set();

      for (const el of json.elements || []) {
        if (el.type === 'node') nodes.set(el.id, [el.lat, el.lon]);
        else if (el.type === 'relation' && Array.isArray(el.members)) {
          for (const m of el.members) {
            if (m.type === 'way') hikingWayIds.add(m.ref);
          }
        }
      }

      const trailBatch = [];
      const waterBatch = [];
      const poiBatch = [];

      for (const el of json.elements || []) {
        const tags = el.tags || {};

        if (el.type === 'way' && Array.isArray(el.nodes) && el.nodes.length >= 2) {
          const hw = tags.highway || '';
          const isHikingRoute = hikingWayIds.has(el.id);

          if ((MOUNTAIN_HIGHWAYS.has(hw) || isHikingRoute) && !URBAN_HIGHWAYS.has(hw)) {
            const coords = [];
            for (const nid of el.nodes) {
              const c = nodes.get(nid);
              if (c) coords.push(c);
            }
            if (coords.length >= 2) {
              trailBatch.push({
                id: `way_${el.id}`,
                name: tags.name || tags.ref || '',
                highway: hw || 'path',
                sacScale: tags.sac_scale || '',
                isHikingRoute,
                coords,
                bbox: computeCoordsBbox(coords)
              });
            }
          }

          if (tags.waterway) {
            const coords = [];
            for (const nid of el.nodes) {
              const c = nodes.get(nid);
              if (c) coords.push(c);
            }
            if (coords.length >= 2) {
              waterBatch.push({
                id: `water_${el.id}`,
                name: tags.name || '',
                waterway: tags.waterway,
                coords,
                bbox: computeCoordsBbox(coords)
              });
            }
          }
        }

        if (tags.tourism || tags.amenity || tags.natural === 'spring' || tags.backcountry === 'yes') {
          const lat = el.type === 'node' ? el.lat : el.center?.lat;
          const lon = el.type === 'node' ? el.lon : el.center?.lon;
          if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
          const isWater =
            tags.natural === 'spring' ||
            tags.amenity === 'drinking_water' ||
            tags.amenity === 'water_point';
          const kindMap = {
            camp_site: 'Camping',
            alpine_hut: 'Refugio de montaña',
            wilderness_hut: 'Refugio rústico',
            shelter: 'Refugio / Vivac',
            drinking_water: 'Agua potable',
            water_point: 'Punto de agua',
            spring: 'Vertiente natural'
          };
          const rawKind = tags.natural === 'spring' ? 'spring' : (tags.tourism || tags.amenity || 'camp_site');
          poiBatch.push({
            id: `poi_${el.type}_${el.id}`,
            name: tags.name || kindMap[rawKind] || 'Punto de interés',
            category: isWater ? 'water' : 'camp',
            kind: kindMap[rawKind] || rawKind,
            lat,
            lon
          });
        }
      }

      if (trailBatch.length) {
        await idbPutBatch('osm_trails', trailBatch);
        trailsCount += trailBatch.length;
      }
      if (waterBatch.length) {
        await idbPutBatch('osm_water', waterBatch);
        waterCount += waterBatch.length;
      }
      if (poiBatch.length) {
        await idbPutBatch('osm_pois', poiBatch);
        poiCount += poiBatch.length;
      }
      if (qIdx < queries.length - 1) await sleep(850);
    }

    await loadAllVectorCaches();
    return { trailsCount, waterCount, poiCount };
  }

  function getCurrentMapViewAreaSpec() {
    const b = state.map.getBounds();
    const bbox = {
      south: b.getSouth(),
      west: b.getWest(),
      north: b.getNorth(),
      east: b.getEast()
    };
    return { mode: 'bbox', bbox };
  }

  /* -----------------------------------------------------------------------
     18. MODO TRAZADO HÍBRIDO (BROUTER ONLINE + DIJKSTRA MINHEAP OFFLINE + LIBRE)
     ----------------------------------------------------------------------- */
  class MinHeap {
    constructor() { this.a = []; }
    get size() { return this.a.length; }
    push(item) {
      this.a.push(item);
      let i = this.a.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (this.a[p].d <= this.a[i].d) break;
        [this.a[p], this.a[i]] = [this.a[i], this.a[p]];
        i = p;
      }
    }
    pop() {
      const top = this.a[0];
      const last = this.a.pop();
      if (this.a.length > 0) {
        this.a[0] = last;
        let i = 0;
        const n = this.a.length;
        while (true) {
          let s = i;
          const l = (i << 1) + 1;
          const r = l + 1;
          if (l < n && this.a[l].d < this.a[s].d) s = l;
          if (r < n && this.a[r].d < this.a[s].d) s = r;
          if (s === i) break;
          [this.a[i], this.a[s]] = [this.a[s], this.a[i]];
          i = s;
        }
      }
      return top;
    }
  }

  // Construye grafo de senderos locales preservando curvas completas en cada arista
  function getOfflineTrailGraph() {
    if (state.trailGraphCache) return state.trailGraphCache;
    const trails = state.trailsData;
    if (!trails || trails.length === 0) return null;

    // Agrupar vértices muy cercanos (~10 m) para unir cruces reales de senderos OSM
    const keyOf = (lat, lon) => `${Math.round(lat * 10000)},${Math.round(lon * 10000)}`;
    const pointCount = new Map();
    for (const t of trails) {
      const cs = t.coords;
      for (let i = 0; i < cs.length; i++) {
        const k = keyOf(cs[i][0], cs[i][1]);
        pointCount.set(k, (pointCount.get(k) || 0) + 1);
      }
    }

    const nodes = new Map(); // id -> { id, lat, lon, edges: [] }
    const ensureNode = (lat, lon) => {
      const id = keyOf(lat, lon);
      let n = nodes.get(id);
      if (!n) {
        n = { id, lat, lon, edges: [] };
        nodes.set(id, n);
      }
      return n;
    };

    for (const t of trails) {
      const cs = t.coords;
      if (cs.length < 2) continue;

      let segStart = 0;
      for (let i = 1; i < cs.length; i++) {
        const isLast = i === cs.length - 1;
        const isJunction = pointCount.get(keyOf(cs[i][0], cs[i][1])) > 1;
        if (isLast || isJunction) {
          const sub = cs.slice(segStart, i + 1);
          let distM = 0;
          for (let j = 1; j < sub.length; j++) {
            distM += haversineMeters(sub[j - 1][0], sub[j - 1][1], sub[j][0], sub[j][1]);
          }
          const nA = ensureNode(sub[0][0], sub[0][1]);
          const nB = ensureNode(sub[sub.length - 1][0], sub[sub.length - 1][1]);
          if (nA.id !== nB.id) {
            nA.edges.push({ to: nB.id, cost: distM, coords: sub });
            nB.edges.push({ to: nA.id, cost: distM, coords: sub.slice().reverse() });
          }
          segStart = i;
        }
      }
    }

    state.trailGraphCache = nodes;
    return nodes;
  }

  function routeOfflineDijkstra(p1, p2) {
    const graph = getOfflineTrailGraph();
    if (!graph || graph.size === 0) return null;

    const MAX_SNAP_M = 350;
    let startNode = null, endNode = null;
    let bestStartD = MAX_SNAP_M, bestEndD = MAX_SNAP_M;

    for (const n of graph.values()) {
      const d1 = haversineMeters(p1.lat, p1.lon, n.lat, n.lon);
      if (d1 < bestStartD) { bestStartD = d1; startNode = n; }
      const d2 = haversineMeters(p2.lat, p2.lon, n.lat, n.lon);
      if (d2 < bestEndD) { bestEndD = d2; endNode = n; }
    }

    if (!startNode || !endNode) return null;
    if (startNode.id === endNode.id) return [[p1.lat, p1.lon], [startNode.lat, startNode.lon], [p2.lat, p2.lon]];

    const dist = new Map([[startNode.id, 0]]);
    const prev = new Map();
    const heap = new MinHeap();
    heap.push({ id: startNode.id, d: 0 });

    const maxBudgetM = Math.max(4000, haversineMeters(p1.lat, p1.lon, p2.lat, p2.lon) * 3.8);

    while (heap.size > 0) {
      const cur = heap.pop();
      if (cur.d > (dist.get(cur.id) ?? Infinity)) continue;
      if (cur.id === endNode.id) break;
      if (cur.d > maxBudgetM) continue;

      const node = graph.get(cur.id);
      if (!node) continue;
      for (const edge of node.edges) {
        const nd = cur.d + edge.cost;
        if (nd < (dist.get(edge.to) ?? Infinity)) {
          dist.set(edge.to, nd);
          prev.set(edge.to, { from: cur.id, edge });
          heap.push({ id: edge.to, d: nd });
        }
      }
    }

    if (!prev.has(endNode.id)) return null;

    const edgeChain = [];
    let curId = endNode.id;
    while (curId !== startNode.id) {
      const step = prev.get(curId);
      if (!step) return null;
      edgeChain.push(step.edge);
      curId = step.from;
    }
    edgeChain.reverse();

    const out = [];
    if (bestStartD > 12) out.push([p1.lat, p1.lon]);
    for (let i = 0; i < edgeChain.length; i++) {
      const ec = edgeChain[i].coords;
      for (let j = i === 0 ? 0 : 1; j < ec.length; j++) out.push(ec[j]);
    }
    if (bestEndD > 12) out.push([p2.lat, p2.lon]);
    return out;
  }

  async function routeOnlineBRouter(p1, p2) {
    if (!navigator.onLine) return null;
    const profiles = ['hiking-mountain', 'trekking'];
    const lonlats = `${p1.lon.toFixed(6)},${p1.lat.toFixed(6)}|${p2.lon.toFixed(6)},${p2.lat.toFixed(6)}`;

    for (const prof of profiles) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 9500);
      try {
        const url = `https://brouter.de/brouter?lonlats=${lonlats}&profile=${prof}&alternativeidx=0&format=geojson`;
        const res = await fetch(url, { signal: ctrl.signal });
        clearTimeout(timer);
        if (!res.ok) continue;
        const geo = await res.json();
        const coords = geo?.features?.[0]?.geometry?.coordinates;
        if (Array.isArray(coords) && coords.length >= 2) {
          return coords.map((c) => [c[1], c[0]]);
        }
      } catch {
        clearTimeout(timer);
      }
    }
    return null;
  }

  async function computeDrawSegment(p1, p2) {
    if (state.drawSnapMode === 'brouter') {
      const br = await routeOnlineBRouter(p1, p2);
      if (br) return br;
      const off = routeOfflineDijkstra(p1, p2);
      if (off) {
        showToast('BRouter no disponible; unido por sendero offline');
        return off;
      }
      return [[p1.lat, p1.lon], [p2.lat, p2.lon]];
    }
    if (state.drawSnapMode === 'offline') {
      const off = routeOfflineDijkstra(p1, p2);
      if (off) return off;
      return [[p1.lat, p1.lon], [p2.lat, p2.lon]];
    }
    return [[p1.lat, p1.lon], [p2.lat, p2.lon]];
  }

  function pointToSegDistMeters(pLat, pLon, aLat, aLon, bLat, bLon) {
    const cosLat = Math.cos(((aLat + bLat) / 2) * (Math.PI / 180));
    const ax = aLon * cosLat, ay = aLat;
    const bx = bLon * cosLat, by = bLat;
    const px = pLon * cosLat, py = pLat;
    const dx = bx - ax, dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 1e-18) {
      t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    }
    const projLat = aLat + (bLat - aLat) * t;
    const projLon = aLon + (bLon - aLon) * t;
    return haversineMeters(pLat, pLon, projLat, projLon);
  }

  // Extrae anclas clave (Ramer-Douglas-Peucker top-down) conservando 100% de la geometría original entre anclas
  function extractSmartAnchorIndices(points, maxAnchors = 22) {
    const n = points.length;
    if (n <= 2) return [0, n - 1];
    if (n <= maxAnchors) return Array.from({ length: n }, (_, i) => i);

    const anchors = [0, n - 1];

    while (anchors.length < maxAnchors) {
      let bestInsertPos = -1;
      let bestIdx = -1;
      let bestScore = -1;

      for (let k = 0; k < anchors.length - 1; k++) {
        const i0 = anchors[k];
        const i1 = anchors[k + 1];
        if (i1 - i0 <= 1) continue;

        const a = points[i0];
        const b = points[i1];
        let localMaxD = -1;
        let localIdx = -1;

        for (let i = i0 + 1; i < i1; i++) {
          const d = pointToSegDistMeters(points[i].lat, points[i].lon, a.lat, a.lon, b.lat, b.lon);
          if (d > localMaxD) {
            localMaxD = d;
            localIdx = i;
          }
        }

        // Si el tramo es largo (>3.5 km) y casi recto, darle un pequeño piso para dividirlo en punto medio
        const segKm = (points[i1].dist || 0) - (points[i0].dist || 0);
        if (localMaxD < 28 && segKm > 3.5) {
          const midIdx = Math.floor((i0 + i1) / 2);
          const score = segKm * 12;
          if (score > bestScore) {
            bestScore = score;
            bestIdx = midIdx;
            bestInsertPos = k + 1;
          }
        } else if (localMaxD > bestScore) {
          bestScore = localMaxD;
          bestIdx = localIdx;
          bestInsertPos = k + 1;
        }
      }

      if (bestIdx === -1 || bestScore < 22) break;
      anchors.splice(bestInsertPos, 0, bestIdx);
    }

    return anchors;
  }

  function pushDrawHistory() {
    const snap = {
      vertices: state.drawVertices.map((v) => ({ lat: v.lat, lon: v.lon, locked: Boolean(v.locked) })),
      segments: state.drawSegments.map((seg) => seg.map((c) => c.slice()))
    };
    state.drawHistory.push(snap);
    if (state.drawHistory.length > 25) state.drawHistory.shift();
  }

  function restoreDrawSnapshot(snap) {
    state.drawLayerGroup.clearLayers();
    state.drawVertices = [];
    state.drawSegments = snap.segments.map((seg) => seg.map((c) => c.slice()));
    for (let i = 0; i < snap.vertices.length; i++) {
      const v = snap.vertices[i];
      createDrawVertexObj(v.lat, v.lon, v.locked);
    }
    renderDrawPolylines();
    updateDrawUI();
  }

  function setDrawSnapMode(mode, silent = false) {
    state.drawSnapMode = mode;
    dom.btnDrawSnap.classList.remove('on-all', 'on-trail');
    const isSegEdit = state.drawEditCtx?.mode === 'segment';
    const isFullEdit = state.drawEditCtx?.mode === 'full';

    if (mode === 'brouter') {
      dom.btnDrawSnap.classList.add('on-all');
      dom.btnDrawSnap.textContent = '⚡ BRouter';
      dom.drawHintText.textContent = isSegEdit
        ? 'Toca mapa para desviar entre A–B · toca la línea o arrastra pines'
        : isFullEdit
          ? 'Arrastra pines · toca la línea para insertar · toca un pin para borrar/cortar'
          : 'Sigue calles y senderos online (arrastra los puntos para ajustar)';
    } else if (mode === 'offline') {
      dom.btnDrawSnap.classList.add('on-trail');
      dom.btnDrawSnap.textContent = '🥾 Offline';
      dom.drawHintText.textContent =
        state.trailsData.length > 0
          ? (isSegEdit
              ? 'Imán offline entre A–B · toca la línea o arrastra pines'
              : 'Imán sobre senderos de montaña descargados')
          : 'Sin senderos descargados: trazará en línea recta';
    } else {
      dom.btnDrawSnap.textContent = '✏ Libre';
      dom.drawHintText.textContent = isSegEdit
        ? 'Línea recta entre A–B · toca mapa para añadir o arrastra pines'
        : 'Trazo directo en línea recta entre puntos';
    }
    if (!silent) showToast(`Modo trazo: ${dom.btnDrawSnap.textContent}`);
  }

  function updateDrawSaveModeBtn() {
    if (!state.drawEditCtx) {
      dom.btnDrawSaveMode.classList.add('hidden');
      return;
    }
    dom.btnDrawSaveMode.classList.remove('hidden');
    const isCopy = Boolean(state.drawEditCtx.saveAsCopy);
    dom.btnDrawSaveMode.classList.toggle('copy-mode', isCopy);
    dom.btnDrawSaveMode.textContent = isCopy ? '📑 Copia' : '💾 Sobrescribir';
  }

  function createDrawVertexObj(lat, lon, locked = false) {
    const idx = state.drawVertices.length;
    const cls = state.drawSnapMode === 'free' ? 'pin-draw' : 'pin-draw-snap';
    const marker = L.marker([lat, lon], {
      draggable: !locked,
      icon: createPinIcon(cls, String(idx + 1), 24),
      zIndexOffset: locked ? 760 : 700
    }).addTo(state.drawLayerGroup);

    const vObj = { lat, lon, marker, locked: Boolean(locked) };
    state.drawVertices.push(vObj);

    if (!locked) {
      marker.on('dragstart', () => {
        pushDrawHistory();
      });

      marker.on('dragend', async () => {
        const pos = marker.getLatLng();
        vObj.lat = pos.lat;
        vObj.lon = pos.lng;
        const vIdx = state.drawVertices.indexOf(vObj);
        if (vIdx === -1) return;
        state.drawBusy = true;
        dom.drawStatsText.textContent = 'Recalculando tramo...';
        try {
          if (vIdx > 0) {
            state.drawSegments[vIdx - 1] = await computeDrawSegment(state.drawVertices[vIdx - 1], vObj);
          }
          if (vIdx < state.drawVertices.length - 1) {
            state.drawSegments[vIdx] = await computeDrawSegment(vObj, state.drawVertices[vIdx + 1]);
          }
        } finally {
          state.drawBusy = false;
          renderDrawPolylines();
          updateDrawUI();
        }
      });
    }

    marker.on('click', (e) => {
      L.DomEvent.stopPropagation(e);
      if (state.drawBusy) return;
      const vIdx = state.drawVertices.indexOf(vObj);
      if (vIdx === -1) return;
      openDrawVertexPopup(vObj, vIdx);
    });

    return vObj;
  }

  function openDrawVertexPopup(vObj, vIdx) {
    const n = state.drawVertices.length;
    const isSegEdit = state.drawEditCtx?.mode === 'segment';

    if (vObj.locked) {
      const tag = vIdx === 0 ? 'Ancla A (inicio del tramo)' : 'Ancla B (fin del tramo)';
      L.popup({ maxWidth: 220 })
        .setLatLng([vObj.lat, vObj.lon])
        .setContent(
          `<div style="font-size:12px;"><strong>${tag}</strong><br>` +
          `<span style="color:#64748b;">Empalme fijo con el resto de la ruta</span></div>`
        )
        .openOn(state.map);
      return;
    }

    const canDelete = isSegEdit ? n > 2 : n > 1;
    const canTrimAfter = !isSegEdit && vIdx > 0 && vIdx < n - 1;
    const canTrimBefore = !isSegEdit && vIdx > 0 && vIdx < n - 1;

    let btnsHtml = '';
    if (canDelete) {
      btnsHtml += `<button class="popup-ab-btn" style="background:#ef4444;" id="btnVtxDel">🗑 Quitar</button>`;
    }
    if (canTrimAfter) {
      btnsHtml += `<button class="popup-ab-btn" style="background:#0f766e;" id="btnVtxTrimEnd">✂ Fin aquí</button>`;
    }
    if (canTrimBefore) {
      btnsHtml += `<button class="popup-ab-btn" style="background:#2563eb;" id="btnVtxTrimStart">✂ Inicio aquí</button>`;
    }

    const popup = L.popup({ maxWidth: 250 })
      .setLatLng([vObj.lat, vObj.lon])
      .setContent(
        `<div style="min-width:160px;">` +
        `<div style="font-weight:800;font-size:13px;">Punto #${vIdx + 1}</div>` +
        `<div style="font-size:11px;color:#64748b;margin-top:2px;">Arrastra para moverlo en el mapa</div>` +
        (btnsHtml ? `<div class="popup-ab-row" style="flex-wrap:wrap;">${btnsHtml}</div>` : '') +
        `</div>`
      )
      .openOn(state.map);

    setTimeout(() => {
      const el = popup.getElement();
      if (!el) return;
      const bDel = el.querySelector('#btnVtxDel');
      const bEnd = el.querySelector('#btnVtxTrimEnd');
      const bStart = el.querySelector('#btnVtxTrimStart');
      if (bDel) {
        bDel.onclick = async () => {
          state.map.closePopup();
          await deleteDrawVertexAt(vIdx);
        };
      }
      if (bEnd) {
        bEnd.onclick = () => {
          state.map.closePopup();
          trimDrawVertices(0, vIdx);
        };
      }
      if (bStart) {
        bStart.onclick = () => {
          state.map.closePopup();
          trimDrawVertices(vIdx, state.drawVertices.length - 1);
        };
      }
    }, 0);
  }

  async function deleteDrawVertexAt(vIdx) {
    if (state.drawBusy) return;
    const v = state.drawVertices[vIdx];
    if (!v || v.locked) return;

    pushDrawHistory();
    state.drawBusy = true;
    dom.drawStatsText.textContent = 'Quitando punto...';

    try {
      state.drawLayerGroup.removeLayer(v.marker);
      state.drawVertices.splice(vIdx, 1);

      if (vIdx === 0) {
        if (state.drawSegments.length > 0) state.drawSegments.shift();
      } else if (vIdx === state.drawVertices.length) {
        if (state.drawSegments.length > 0) state.drawSegments.pop();
      } else {
        const bridged = await computeDrawSegment(state.drawVertices[vIdx - 1], state.drawVertices[vIdx]);
        state.drawSegments.splice(vIdx - 1, 2, bridged);
      }
    } finally {
      state.drawBusy = false;
      renderDrawPolylines();
      updateDrawUI();
    }
  }

  function trimDrawVertices(fromIdx, toIdx) {
    if (state.drawBusy || toIdx <= fromIdx) return;
    pushDrawHistory();
    for (let i = 0; i < state.drawVertices.length; i++) {
      if (i < fromIdx || i > toIdx) {
        state.drawLayerGroup.removeLayer(state.drawVertices[i].marker);
      }
    }
    state.drawVertices = state.drawVertices.slice(fromIdx, toIdx + 1);
    state.drawSegments = state.drawSegments.slice(fromIdx, toIdx);
    renderDrawPolylines();
    updateDrawUI();
    showToast('Ruta recortada (puedes usar ↩ Deshacer)');
  }

  function insertVertexOnDrawSegment(segIdx, latlng) {
    if (state.drawBusy) return;
    const seg = state.drawSegments[segIdx];
    if (!seg || seg.length < 2) return;

    pushDrawHistory();

    // Buscar punto más cercano dentro del segmento original para partirlo sin deformar curvas
    let bestK = 1;
    let bestD = Infinity;
    for (let k = 1; k < seg.length - 1; k++) {
      const d = haversineMeters(latlng.lat, latlng.lng, seg[k][0], seg[k][1]);
      if (d < bestD) {
        bestD = d;
        bestK = k;
      }
    }

    let splitPt;
    let leftSeg;
    let rightSeg;

    if (seg.length > 2 && bestD < 80) {
      splitPt = seg[bestK];
      leftSeg = seg.slice(0, bestK + 1);
      rightSeg = seg.slice(bestK);
    } else {
      // Segmento recto de 2 puntos o toque ligeramente separado: dividir exactamente en la arista más cercana
      let edgeIdx = 0;
      let edgeMinD = Infinity;
      for (let k = 0; k < seg.length - 1; k++) {
        const d = pointToSegDistMeters(latlng.lat, latlng.lng, seg[k][0], seg[k][1], seg[k + 1][0], seg[k + 1][1]);
        if (d < edgeMinD) {
          edgeMinD = d;
          edgeIdx = k;
        }
      }
      splitPt = [latlng.lat, latlng.lng];
      leftSeg = seg.slice(0, edgeIdx + 1).concat([splitPt]);
      rightSeg = [splitPt].concat(seg.slice(edgeIdx + 1));
    }

    // Insertar nuevo vértice en segIdx + 1
    const marker = L.marker([splitPt[0], splitPt[1]], {
      draggable: true,
      icon: createPinIcon('pin-draw-snap', '', 24),
      zIndexOffset: 700
    }).addTo(state.drawLayerGroup);

    const vObj = { lat: splitPt[0], lon: splitPt[1], marker, locked: false };
    marker.on('dragstart', () => pushDrawHistory());
    marker.on('dragend', async () => {
      const pos = marker.getLatLng();
      vObj.lat = pos.lat;
      vObj.lon = pos.lng;
      const vIdx = state.drawVertices.indexOf(vObj);
      if (vIdx === -1) return;
      state.drawBusy = true;
      dom.drawStatsText.textContent = 'Recalculando tramo...';
      try {
        if (vIdx > 0) {
          state.drawSegments[vIdx - 1] = await computeDrawSegment(state.drawVertices[vIdx - 1], vObj);
        }
        if (vIdx < state.drawVertices.length - 1) {
          state.drawSegments[vIdx] = await computeDrawSegment(vObj, state.drawVertices[vIdx + 1]);
        }
      } finally {
        state.drawBusy = false;
        renderDrawPolylines();
        updateDrawUI();
      }
    });
    marker.on('click', (ev) => {
      L.DomEvent.stopPropagation(ev);
      if (state.drawBusy) return;
      const vIdx = state.drawVertices.indexOf(vObj);
      if (vIdx !== -1) openDrawVertexPopup(vObj, vIdx);
    });

    state.drawVertices.splice(segIdx + 1, 0, vObj);
    state.drawSegments.splice(segIdx, 1, leftSeg, rightSeg);
    renderDrawPolylines();
    updateDrawUI();
    showToast('Punto insertado — arrástralo para ajustar el tramo');
  }

  async function clearSegmentMiddleVertices() {
    if (state.drawBusy || state.drawEditCtx?.mode !== 'segment') return;
    if (state.drawVertices.length <= 2) return;
    pushDrawHistory();
    state.drawBusy = true;
    dom.drawStatsText.textContent = 'Limpiando tramo...';
    try {
      for (let i = 1; i < state.drawVertices.length - 1; i++) {
        state.drawLayerGroup.removeLayer(state.drawVertices[i].marker);
      }
      const startV = state.drawVertices[0];
      const endV = state.drawVertices[state.drawVertices.length - 1];
      state.drawVertices = [startV, endV];
      state.drawSegments = [await computeDrawSegment(startV, endV)];
    } finally {
      state.drawBusy = false;
      renderDrawPolylines();
      updateDrawUI();
      showToast('Tramo limpiado: toca el mapa para trazar el nuevo desvío');
    }
  }

  function startDrawMode() {
    if (state.areaPicking) cancelAreaPicking();
    closeLayersPopover();
    state.drawMode = true;
    state.drawEditCtx = null;
    state.drawHistory = [];
    state.drawVertices = [];
    state.drawSegments = [];
    state.drawLayerGroup.clearLayers();
    state.drawRefLayerGroup.clearLayers();

    dom.drawNameInput.value = '';
    dom.drawNameInput.placeholder = 'Nombre del sendero (opcional)';
    dom.btnDrawFinish.textContent = '✓ Ver altimetría';
    dom.btnDrawClearMid.classList.add('hidden');
    updateDrawSaveModeBtn();

    dom.btnDraw.classList.add('draw-active');
    dom.drawBar.classList.remove('hidden');
    dom.bottomSheet.classList.add('hidden');
    dom.btnDrawGpsPt.classList.toggle('hidden', !state.gpsPos);

    setDrawSnapMode(navigator.onLine ? 'brouter' : 'offline', true);
    updateDrawUI();
  }

  function startEditActiveRoute(forceFull = false) {
    const route = state.activeRoute;
    if (!route || !route.points || route.points.length < 2) return;
    if (state.areaPicking) cancelAreaPicking();
    closeLayersPopover();

    const maxIdx = route.points.length - 1;
    const isSubSeg = !forceFull && (state.idxA > 0 || state.idxB < maxIdx);

    state.drawMode = true;
    state.drawHistory = [];
    state.drawVertices = [];
    state.drawSegments = [];
    state.drawLayerGroup.clearLayers();
    state.drawRefLayerGroup.clearLayers();

    // Ocultar temporalmente la capa normal de la ruta para no duplicarla visualmente
    clearRouteFromMap();

    if (isSubSeg) {
      const prefixPts = route.points.slice(0, state.idxA);
      const editPts = route.points.slice(state.idxA, state.idxB + 1);
      const suffixPts = route.points.slice(state.idxB + 1);

      state.drawEditCtx = {
        mode: 'segment',
        routeId: route.id,
        origRoute: route,
        prefixPts,
        suffixPts,
        saveAsCopy: false
      };

      // Dibujar prefijo y sufijo intactos como referencia visual en el mapa
      if (prefixPts.length >= 1) {
        const prefLine = prefixPts.concat([editPts[0]]).map((p) => [p.lat, p.lon]);
        L.polyline(prefLine, { color: '#0f766e', weight: 4, opacity: 0.45, dashArray: '6, 5', interactive: false })
          .addTo(state.drawRefLayerGroup);
      }
      if (suffixPts.length >= 1) {
        const suffLine = [editPts[editPts.length - 1]].concat(suffixPts).map((p) => [p.lat, p.lon]);
        L.polyline(suffLine, { color: '#0f766e', weight: 4, opacity: 0.45, dashArray: '6, 5', interactive: false })
          .addTo(state.drawRefLayerGroup);
      }

      const segKm = (editPts[editPts.length - 1].dist || 0) - (editPts[0].dist || 0);
      const targetAnchors = Math.min(12, Math.max(3, Math.round(segKm / 1.5) + 2));
      const anchorIdxs = extractSmartAnchorIndices(editPts, targetAnchors);

      for (let k = 0; k < anchorIdxs.length; k++) {
        const pt = editPts[anchorIdxs[k]];
        const isEndpoint = k === 0 || k === anchorIdxs.length - 1;
        createDrawVertexObj(pt.lat, pt.lon, isEndpoint);
      }
      for (let k = 0; k < anchorIdxs.length - 1; k++) {
        const sub = editPts
          .slice(anchorIdxs[k], anchorIdxs[k + 1] + 1)
          .map((p) => (Number.isFinite(p.ele) ? [p.lat, p.lon, p.ele] : [p.lat, p.lon]));
        state.drawSegments.push(sub);
      }

      dom.btnDrawFinish.textContent = '✓ Guardar tramo';
      dom.btnDrawClearMid.classList.remove('hidden');
      const segBounds = L.latLngBounds(editPts.map((p) => [p.lat, p.lon]));
      state.map.fitBounds(segBounds, { paddingTopLeft: [40, 80], paddingBottomRight: [60, 210] });
    } else {
      state.drawEditCtx = {
        mode: 'full',
        routeId: route.id,
        origRoute: route,
        prefixPts: [],
        suffixPts: [],
        saveAsCopy: false
      };

      const pts = route.points;
      let anchorIdxs = null;
      if (
        Array.isArray(route.anchorIndices) &&
        route.anchorIndices.length >= 2 &&
        route.anchorIndices.length <= 45 &&
        route.anchorIndices[0] === 0 &&
        route.anchorIndices[route.anchorIndices.length - 1] === maxIdx
      ) {
        anchorIdxs = route.anchorIndices.slice();
      } else {
        const totalKm = pts[maxIdx].dist || 0;
        const targetAnchors = Math.min(24, Math.max(5, Math.round(totalKm / 3.0) + 3));
        anchorIdxs = extractSmartAnchorIndices(pts, targetAnchors);
      }

      for (let k = 0; k < anchorIdxs.length; k++) {
        const pt = pts[anchorIdxs[k]];
        createDrawVertexObj(pt.lat, pt.lon, false);
      }
      for (let k = 0; k < anchorIdxs.length - 1; k++) {
        const sub = pts
          .slice(anchorIdxs[k], anchorIdxs[k + 1] + 1)
          .map((p) => (Number.isFinite(p.ele) ? [p.lat, p.lon, p.ele] : [p.lat, p.lon]));
        state.drawSegments.push(sub);
      }

      dom.btnDrawFinish.textContent = '✓ Guardar cambios';
      dom.btnDrawClearMid.classList.add('hidden');
    }

    dom.drawNameInput.value = route.name;
    dom.drawNameInput.placeholder = 'Nombre de la ruta';
    updateDrawSaveModeBtn();

    dom.btnDraw.classList.add('draw-active');
    dom.drawBar.classList.remove('hidden');
    dom.bottomSheet.classList.add('hidden');
    dom.btnDrawGpsPt.classList.toggle('hidden', !state.gpsPos);

    setDrawSnapMode(navigator.onLine ? 'brouter' : 'offline', true);
    renderDrawPolylines();
    updateDrawUI();
    showToast(
      isSubSeg
        ? 'Editando tramo A–B: arrastra pines, toca la línea o limpia el tramo'
        : 'Editando ruta: arrastra pines o toca la línea para añadir puntos',
      3600
    );
  }

  function cancelDrawMode() {
    const prevEditRoute = state.drawEditCtx?.origRoute || null;
    state.drawMode = false;
    state.drawEditCtx = null;
    state.drawHistory = [];
    state.drawVertices = [];
    state.drawSegments = [];
    state.drawLayerGroup.clearLayers();
    state.drawRefLayerGroup.clearLayers();
    dom.btnDraw.classList.remove('draw-active');
    dom.drawBar.classList.add('hidden');
    dom.bottomSheet.classList.remove('hidden');
    dom.btnDrawClearMid.classList.add('hidden');
    dom.btnDrawSaveMode.classList.add('hidden');

    if (prevEditRoute && state.activeRoute && state.activeRoute.id === prevEditRoute.id) {
      loadRoute(prevEditRoute, { fit: false, expandSheet: true });
    }
  }

  async function addDrawVertex(lat, lon) {
    if (state.drawBusy) return;
    pushDrawHistory();
    state.drawBusy = true;

    const isSegEdit = state.drawEditCtx?.mode === 'segment';

    try {
      if (isSegEdit && state.drawVertices.length >= 2) {
        // Insertar justo antes del ancla final B: A -> ... -> nuevo -> B
        const insertIdx = state.drawVertices.length - 1;
        const prevV = state.drawVertices[insertIdx - 1];
        const endV = state.drawVertices[insertIdx];

        const marker = L.marker([lat, lon], {
          draggable: true,
          icon: createPinIcon('pin-draw-snap', '', 24),
          zIndexOffset: 700
        }).addTo(state.drawLayerGroup);

        const vObj = { lat, lon, marker, locked: false };
        marker.on('dragstart', () => pushDrawHistory());
        marker.on('dragend', async () => {
          const pos = marker.getLatLng();
          vObj.lat = pos.lat;
          vObj.lon = pos.lng;
          const vIdx = state.drawVertices.indexOf(vObj);
          if (vIdx === -1) return;
          state.drawBusy = true;
          dom.drawStatsText.textContent = 'Recalculando tramo...';
          try {
            if (vIdx > 0) {
              state.drawSegments[vIdx - 1] = await computeDrawSegment(state.drawVertices[vIdx - 1], vObj);
            }
            if (vIdx < state.drawVertices.length - 1) {
              state.drawSegments[vIdx] = await computeDrawSegment(vObj, state.drawVertices[vIdx + 1]);
            }
          } finally {
            state.drawBusy = false;
            renderDrawPolylines();
            updateDrawUI();
          }
        });
        marker.on('click', (ev) => {
          L.DomEvent.stopPropagation(ev);
          if (state.drawBusy) return;
          const vIdx = state.drawVertices.indexOf(vObj);
          if (vIdx !== -1) openDrawVertexPopup(vObj, vIdx);
        });

        state.drawVertices.splice(insertIdx, 0, vObj);
        dom.drawStatsText.textContent = 'Calculando desvío...';
        const segBefore = await computeDrawSegment(prevV, vObj);
        const segAfter = await computeDrawSegment(vObj, endV);
        state.drawSegments.splice(insertIdx - 1, 1, segBefore, segAfter);
      } else {
        const prevCount = state.drawVertices.length;
        const vObj = createDrawVertexObj(lat, lon, false);
        if (prevCount > 0) {
          dom.drawStatsText.textContent = 'Calculando trazo...';
          const seg = await computeDrawSegment(state.drawVertices[prevCount - 1], vObj);
          state.drawSegments.push(seg);
        }
      }
    } finally {
      state.drawBusy = false;
      renderDrawPolylines();
      updateDrawUI();
    }
  }

  function undoDrawVertex() {
    if (state.drawBusy) return;
    if (state.drawHistory.length > 0) {
      const prevSnap = state.drawHistory.pop();
      restoreDrawSnapshot(prevSnap);
      return;
    }
    if (!state.drawEditCtx && state.drawVertices.length > 0) {
      const popped = state.drawVertices.pop();
      state.drawLayerGroup.removeLayer(popped.marker);
      if (state.drawSegments.length > 0) state.drawSegments.pop();
      renderDrawPolylines();
      updateDrawUI();
    }
  }

  function renderDrawPolylines() {
    state.drawLayerGroup.eachLayer((l) => {
      if (l instanceof L.Polyline) state.drawLayerGroup.removeLayer(l);
    });
    const color = state.drawSnapMode === 'free' ? '#f97316' : '#9333ea';
    for (let i = 0; i < state.drawSegments.length; i++) {
      const segIdx = i;
      const latlngs = state.drawSegments[i].map((c) => [c[0], c[1]]);
      const line = L.polyline(latlngs, {
        color,
        weight: 5,
        opacity: 0.92
      }).addTo(state.drawLayerGroup);

      // Tocar la línea inserta un vértice arrastrable exactamente en ese punto
      line.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        insertVertexOnDrawSegment(segIdx, e.latlng);
      });
    }

    // Re-numerar marcadores (A y B en verde/rojo cuando son extremos fijos de tramo)
    const n = state.drawVertices.length;
    const isSegEdit = state.drawEditCtx?.mode === 'segment';
    state.drawVertices.forEach((v, i) => {
      if (isSegEdit && i === 0) {
        v.marker.setIcon(createPinIcon('pin-a', 'A', 28));
      } else if (isSegEdit && i === n - 1) {
        v.marker.setIcon(createPinIcon('pin-b', 'B', 28));
      } else {
        const cls = state.drawSnapMode === 'free' ? 'pin-draw' : 'pin-draw-snap';
        v.marker.setIcon(createPinIcon(cls, String(i + 1), 24));
      }
    });
  }

  function getStitchedDrawCoords() {
    const out = [];
    const anchorOffsets = [0];
    for (let i = 0; i < state.drawSegments.length; i++) {
      const seg = state.drawSegments[i];
      for (let j = 0; j < seg.length; j++) {
        const pt = seg[j];
        if (out.length === 0 || out[out.length - 1][0] !== pt[0] || out[out.length - 1][1] !== pt[1]) {
          out.push(pt);
        }
      }
      anchorOffsets.push(Math.max(0, out.length - 1));
    }
    return { coords: out, anchorOffsets };
  }

  function updateDrawUI() {
    const { coords } = getStitchedDrawCoords();
    let distKm = 0;
    for (let i = 1; i < coords.length; i++) {
      distKm += haversineMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]) / 1000;
    }
    const n = state.drawVertices.length;
    const prefixTxt = state.drawEditCtx?.mode === 'segment' ? 'Tramo A–B: ' : state.drawEditCtx ? 'Editando: ' : '';
    dom.drawStatsText.textContent = `${prefixTxt}${n} ${n === 1 ? 'punto' : 'puntos'} · ${distKm.toFixed(2)} km`;
    dom.btnDrawUndo.disabled = state.drawHistory.length === 0 && (Boolean(state.drawEditCtx) || n === 0);
    dom.btnDrawFinish.disabled = n < 2;
    if (state.drawEditCtx?.mode === 'segment') {
      dom.btnDrawClearMid.disabled = n <= 2;
    }
  }

  async function finishDrawMode() {
    const { coords: editedCoords } = getStitchedDrawCoords();
    if (editedCoords.length < 2) return;

    const editCtx = state.drawEditCtx;
    const customName = dom.drawNameInput.value.trim();

    // Densificar segmento por segmento para conservar los índices exactos de las anclas
    const denseCoords = [];
    const anchorIndices = [0];
    for (let i = 0; i < state.drawSegments.length; i++) {
      const dSeg = densifyVertices(state.drawSegments[i], 35);
      for (let j = i === 0 ? 0 : 1; j < dSeg.length; j++) {
        denseCoords.push(dSeg[j]);
      }
      anchorIndices.push(Math.max(0, denseCoords.length - 1));
    }

    // Cerrar modo edición sin restaurar la versión vieja
    state.drawEditCtx = null;
    state.drawMode = false;
    state.drawHistory = [];
    state.drawVertices = [];
    state.drawSegments = [];
    state.drawLayerGroup.clearLayers();
    state.drawRefLayerGroup.clearLayers();
    dom.btnDraw.classList.remove('draw-active');
    dom.drawBar.classList.add('hidden');
    dom.bottomSheet.classList.remove('hidden');
    dom.btnDrawClearMid.classList.add('hidden');
    dom.btnDrawSaveMode.classList.add('hidden');

    if (!editCtx) {
      // Nueva ruta trazada desde cero
      const now = new Date();
      const fallbackName = `Trazo ${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      showToast('Calculando altimetría (DEM local)...', 4500);
      const eles = await enrichElevations(denseCoords);
      const points = denseCoords.map((c, idx) => ({ lat: c[0], lon: c[1], ele: eles[idx], dist: 0 }));
      computeCumulativeDistances(points);
      const stats = calcElevationStats(points, 0, points.length - 1);
      const route = {
        id: uid('route'),
        name: customName || fallbackName,
        points,
        waypoints: [],
        anchorIndices,
        totalDistKm: stats.distKm,
        totalGainM: stats.gainM,
        totalLossM: stats.lossM,
        reversed: false,
        source: 'draw',
        createdAt: Date.now()
      };
      await idbPut('routes', route);
      await refreshRoutesList();
      loadRoute(route, { fit: true, expandSheet: true });
      showToast(
        stats.hasEle
          ? `Listo: ${stats.distKm.toFixed(2)} km · +${stats.gainM} m`
          : `Listo: ${stats.distKm.toFixed(2)} km (sin DEM offline en esta zona)`
      );
      return;
    }

    // Guardar edición de ruta existente (completa o tramo A-B)
    showToast('Guardando cambios y actualizando altimetría...', 4500);
    const editedEles = await enrichElevations(denseCoords);
    const editedPts = denseCoords.map((c, idx) => ({ lat: c[0], lon: c[1], ele: editedEles[idx], dist: 0 }));

    let finalPts;
    let finalAnchors = null;
    if (editCtx.mode === 'segment') {
      const pref = editCtx.prefixPts.map((p) => ({ lat: p.lat, lon: p.lon, ele: p.ele, dist: 0 }));
      const suff = editCtx.suffixPts.map((p) => ({ lat: p.lat, lon: p.lon, ele: p.ele, dist: 0 }));
      finalPts = pref.concat(editedPts, suff);
    } else {
      finalPts = editedPts;
      finalAnchors = anchorIndices;
    }

    computeCumulativeDistances(finalPts);
    const stats = calcElevationStats(finalPts, 0, finalPts.length - 1);
    const orig = editCtx.origRoute;
    const rawWpts = (orig.waypoints || []).map((w) => ({
      name: w.name,
      desc: w.desc || '',
      lat: w.lat,
      lon: w.lon,
      ele: w.ele
    }));
    const waypoints = projectWaypointsOnRoute(finalPts, rawWpts);

    const saveAsCopy = Boolean(editCtx.saveAsCopy);
    const defaultName = saveAsCopy ? `${orig.name} (editada)` : orig.name;
    const finalName = customName && customName !== orig.name
      ? customName
      : (saveAsCopy ? `${orig.name} (editada)` : (customName || defaultName));

    const updatedRoute = {
      ...orig,
      id: saveAsCopy ? uid('route') : orig.id,
      name: finalName,
      points: finalPts,
      waypoints,
      anchorIndices: finalAnchors,
      totalDistKm: stats.distKm,
      totalGainM: stats.gainM,
      totalLossM: stats.lossM,
      createdAt: saveAsCopy ? Date.now() : (orig.createdAt || Date.now()),
      updatedAt: Date.now()
    };

    await idbPut('routes', updatedRoute);
    await refreshRoutesList();
    loadRoute(updatedRoute, { fit: false, expandSheet: true });
    showToast(
      saveAsCopy
        ? `Copia guardada: ${updatedRoute.name} (${stats.distKm.toFixed(1)} km)`
        : `Ruta actualizada: ${stats.distKm.toFixed(1)} km · +${stats.gainM} m`
    );
  }

  function onMapClick(e) {
    if (state.areaPicking && state.areaPickShape === 'poly') {
      addAreaPolyVertex(e.latlng.lat, e.latlng.lng);
      return;
    }
    if (state.drawMode) {
      addDrawVertex(e.latlng.lat, e.latlng.lng);
      return;
    }
    closeLayersPopover();
  }

  /* -----------------------------------------------------------------------
     19. SELECCIÓN HÍBRIDA DE ÁREA OFFLINE (RECTÁNGULO ARRASTRABLE / POLÍGONO)
     ----------------------------------------------------------------------- */
  function createAreaHandleIcon(cls, html = '') {
    return L.divIcon({
      className: '',
      html: `<div class="area-handle-wrap"><div class="${cls}">${html}</div></div>`,
      iconSize: [38, 38],
      iconAnchor: [19, 19]
    });
  }

  function getDefaultViewportRectBbox() {
    // Centrar un rectángulo cómodo dentro de la vista actual (evitando barras superior/inferior)
    const b = state.map.getBounds();
    const latSpan = b.getNorth() - b.getSouth();
    const lonSpan = b.getEast() - b.getWest();
    return {
      south: b.getSouth() + latSpan * 0.27,
      north: b.getNorth() - latSpan * 0.21,
      west: b.getWest() + lonSpan * 0.16,
      east: b.getEast() - lonSpan * 0.16
    };
  }

  function clearAreaPickerLayers() {
    state.areaLayerGroup.clearLayers();
    state.areaRectLayer = null;
    state.areaRectHandles = null;
    state.areaPolyShape = null;
    state.areaPolyVertices = [];
  }

  function buildInteractiveRect(bbox) {
    clearAreaPickerLayers();
    state.areaDraftBbox = { ...bbox };

    const bounds = [[bbox.south, bbox.west], [bbox.north, bbox.east]];
    state.areaRectLayer = L.rectangle(bounds, {
      color: '#14b8a6',
      weight: 3,
      dashArray: '8, 6',
      fillColor: '#14b8a6',
      fillOpacity: 0.14,
      interactive: false
    }).addTo(state.areaLayerGroup);

    const makeCorner = (cornerKey, lat, lon) => {
      const m = L.marker([lat, lon], {
        draggable: true,
        icon: createAreaHandleIcon('area-handle-corner'),
        zIndexOffset: 800
      }).addTo(state.areaLayerGroup);

      let opposite = null;
      m.on('dragstart', () => {
        const b = state.areaDraftBbox;
        if (cornerKey === 'nw') opposite = { lat: b.south, lon: b.east };
        else if (cornerKey === 'ne') opposite = { lat: b.south, lon: b.west };
        else if (cornerKey === 'se') opposite = { lat: b.north, lon: b.west };
        else opposite = { lat: b.north, lon: b.east };
      });

      m.on('drag', () => {
        if (!opposite) return;
        const pos = m.getLatLng();
        const minDelta = 0.002;
        let south = Math.min(pos.lat, opposite.lat);
        let north = Math.max(pos.lat, opposite.lat);
        let west = Math.min(pos.lng, opposite.lon);
        let east = Math.max(pos.lng, opposite.lon);
        if (north - south < minDelta) north = south + minDelta;
        if (east - west < minDelta) east = west + minDelta;

        state.areaDraftBbox = { south, west, north, east };
        state.areaRectLayer.setBounds([[south, west], [north, east]]);
        syncRectHandles(cornerKey);
        updateAreaPickerUI();
      });

      m.on('dragend', () => {
        syncRectHandles(null);
        updateAreaPickerUI();
      });

      return m;
    };

    const midLat = (bbox.south + bbox.north) / 2;
    const midLon = (bbox.west + bbox.east) / 2;
    const centerMarker = L.marker([midLat, midLon], {
      draggable: true,
      icon: createAreaHandleIcon('area-handle-center', '✥'),
      zIndexOffset: 790
    }).addTo(state.areaLayerGroup);

    let dragOrigBbox = null;
    let dragOrigCenter = null;
    centerMarker.on('dragstart', () => {
      dragOrigBbox = { ...state.areaDraftBbox };
      dragOrigCenter = centerMarker.getLatLng();
    });
    centerMarker.on('drag', () => {
      if (!dragOrigBbox || !dragOrigCenter) return;
      const cur = centerMarker.getLatLng();
      const dLat = cur.lat - dragOrigCenter.lat;
      const dLon = cur.lng - dragOrigCenter.lng;
      state.areaDraftBbox = {
        south: dragOrigBbox.south + dLat,
        north: dragOrigBbox.north + dLat,
        west: dragOrigBbox.west + dLon,
        east: dragOrigBbox.east + dLon
      };
      const b = state.areaDraftBbox;
      state.areaRectLayer.setBounds([[b.south, b.west], [b.north, b.east]]);
      syncRectHandles('center');
      updateAreaPickerUI();
    });
    centerMarker.on('dragend', () => {
      syncRectHandles(null);
      updateAreaPickerUI();
    });

    state.areaRectHandles = {
      nw: makeCorner('nw', bbox.north, bbox.west),
      ne: makeCorner('ne', bbox.north, bbox.east),
      se: makeCorner('se', bbox.south, bbox.east),
      sw: makeCorner('sw', bbox.south, bbox.west),
      center: centerMarker
    };
  }

  function syncRectHandles(skipKey = null) {
    const h = state.areaRectHandles;
    const b = state.areaDraftBbox;
    if (!h || !b) return;
    if (skipKey !== 'nw') h.nw.setLatLng([b.north, b.west]);
    if (skipKey !== 'ne') h.ne.setLatLng([b.north, b.east]);
    if (skipKey !== 'se') h.se.setLatLng([b.south, b.east]);
    if (skipKey !== 'sw') h.sw.setLatLng([b.south, b.west]);
    if (skipKey !== 'center') h.center.setLatLng([(b.south + b.north) / 2, (b.west + b.east) / 2]);
  }

  function addAreaPolyVertex(lat, lon) {
    const idx = state.areaPolyVertices.length;
    const marker = L.marker([lat, lon], {
      draggable: true,
      icon: createAreaHandleIcon('area-handle-poly', String(idx + 1)),
      zIndexOffset: 800
    }).addTo(state.areaLayerGroup);

    const vObj = { lat, lon, marker };
    state.areaPolyVertices.push(vObj);

    marker.on('drag', () => {
      const p = marker.getLatLng();
      vObj.lat = p.lat;
      vObj.lon = p.lng;
      renderAreaPolyShape();
      updateAreaPickerUI();
    });

    renderAreaPolyShape();
    updateAreaPickerUI();
  }

  function undoAreaPolyVertex() {
    if (state.areaPolyVertices.length === 0) return;
    const popped = state.areaPolyVertices.pop();
    state.areaLayerGroup.removeLayer(popped.marker);
    renderAreaPolyShape();
    updateAreaPickerUI();
  }

  function clearAreaPolyVertices() {
    for (const v of state.areaPolyVertices) {
      state.areaLayerGroup.removeLayer(v.marker);
    }
    state.areaPolyVertices = [];
    renderAreaPolyShape();
    updateAreaPickerUI();
  }

  function renderAreaPolyShape() {
    if (state.areaPolyShape) {
      state.areaLayerGroup.removeLayer(state.areaPolyShape);
      state.areaPolyShape = null;
    }
    const coords = state.areaPolyVertices.map((v) => [v.lat, v.lon]);
    if (coords.length === 2) {
      state.areaPolyShape = L.polyline(coords, {
        color: '#14b8a6',
        weight: 3,
        dashArray: '7, 5',
        interactive: false
      }).addTo(state.areaLayerGroup);
    } else if (coords.length >= 3) {
      state.areaPolyShape = L.polygon(coords, {
        color: '#14b8a6',
        weight: 3,
        dashArray: '8, 6',
        fillColor: '#14b8a6',
        fillOpacity: 0.16,
        interactive: false
      }).addTo(state.areaLayerGroup);
    }

    state.areaPolyVertices.forEach((v, i) => {
      v.marker.setIcon(createAreaHandleIcon('area-handle-poly', String(i + 1)));
    });
  }

  function setAreaPickShape(shapeMode, initialCoords = null) {
    state.areaPickShape = shapeMode;
    dom.btnAreaModeRect.classList.toggle('active', shapeMode === 'rect');
    dom.btnAreaModePoly.classList.toggle('active', shapeMode === 'poly');

    if (shapeMode === 'rect') {
      dom.btnAreaAux.textContent = '⌖ Traer aquí';
      dom.btnAreaAux.disabled = false;
      dom.btnAreaClearPoly.classList.add('hidden');
      const seedBbox = initialCoords || state.customAreaBbox || getDefaultViewportRectBbox();
      buildInteractiveRect(seedBbox);
    } else {
      dom.btnAreaAux.textContent = '↩ Deshacer';
      clearAreaPickerLayers();
      if (Array.isArray(initialCoords) && initialCoords.length >= 3) {
        for (const pt of initialCoords) addAreaPolyVertex(pt[0], pt[1]);
      }
    }
    updateAreaPickerUI();
  }

  function startAreaPicking() {
    closeModal('offlineModal');
    closeLayersPopover();
    if (state.drawMode) cancelDrawMode();
    state.areaPicking = true;
    dom.areaBar.classList.remove('hidden');
    dom.bottomSheet.classList.add('hidden');
    dom.areaNameInput.value = dom.offZoneNameInput.value || '';

    if (state.areaMode === 'poly' && state.customAreaPolygon && state.customAreaPolygon.length >= 3) {
      setAreaPickShape('poly', state.customAreaPolygon);
    } else {
      const seed = state.customAreaBbox || getDefaultViewportRectBbox();
      setAreaPickShape('rect', seed);
      if (state.customAreaBbox) {
        state.map.fitBounds(
          [[seed.south, seed.west], [seed.north, seed.east]],
          { paddingTopLeft: [40, 80], paddingBottomRight: [60, 210] }
        );
      }
    }
  }

  function cancelAreaPicking() {
    state.areaPicking = false;
    clearAreaPickerLayers();
    dom.areaBar.classList.add('hidden');
    dom.bottomSheet.classList.remove('hidden');
  }

  function updateAreaPickerUI() {
    if (state.areaPickShape === 'rect') {
      const bbox = state.areaDraftBbox;
      if (!bbox) return;
      const { wKm, hKm } = bboxDimensionsKm(bbox);
      const areaKm2 = wKm * hKm;
      const tooBig = wKm > MAX_AREA_KM || hKm > MAX_AREA_KM;
      dom.areaDimsText.textContent = `Rectángulo: ${wKm.toFixed(1)} × ${hKm.toFixed(1)} km (~${Math.round(areaKm2)} km²)`;
      dom.areaHintText.textContent = tooBig
        ? `Demasiado grande (máx ~${MAX_AREA_KM}×${MAX_AREA_KM} km). Achica las esquinas.`
        : 'Arrastra las esquinas blancas o mueve el centro ✥ (puedes hacer zoom libremente)';
      dom.btnAreaConfirm.disabled = tooBig;
      dom.btnAreaClearPoly.classList.add('hidden');
    } else {
      const n = state.areaPolyVertices.length;
      dom.btnAreaAux.disabled = n === 0;
      dom.btnAreaClearPoly.classList.toggle('hidden', n === 0);

      if (n < 3) {
        dom.areaDimsText.textContent = `Polígono: ${n} ${n === 1 ? 'vértice' : 'vértices'} (mín. 3)`;
        dom.areaHintText.textContent = 'Toca el mapa para marcar el contorno exacto de tu zona';
        dom.btnAreaConfirm.disabled = true;
        return;
      }

      const poly = state.areaPolyVertices.map((v) => [v.lat, v.lon]);
      const bbox = computeCoordsBbox(poly);
      const { wKm, hKm } = bboxDimensionsKm(bbox);
      const areaKm2 = calcPolygonAreaKm2(poly);
      const tooBig = wKm > MAX_AREA_KM || hKm > MAX_AREA_KM;

      dom.areaDimsText.textContent = `Polígono (${n} pts): ~${areaKm2 < 10 ? areaKm2.toFixed(1) : Math.round(areaKm2)} km²`;
      dom.areaHintText.textContent = tooBig
        ? `Excede el límite (${wKm.toFixed(0)}×${hKm.toFixed(0)} km, máx ${MAX_AREA_KM} km). Acerca los vértices.`
        : 'Toca para añadir vértices o arrastra cualquiera para ajustar (ahorra MB)';
      dom.btnAreaConfirm.disabled = tooBig;
    }
  }

  function confirmAreaPicking() {
    const name = dom.areaNameInput.value.trim();

    if (state.areaPickShape === 'rect') {
      state.customAreaBbox = { ...state.areaDraftBbox };
      state.customAreaPolygon = null;
      state.areaMode = 'bbox';
    } else {
      const poly = state.areaPolyVertices.map((v) => [v.lat, v.lon]);
      if (poly.length < 3) return;
      state.customAreaPolygon = poly;
      state.customAreaBbox = computeCoordsBbox(poly);
      state.areaMode = 'poly';
    }

    if (name) dom.offZoneNameInput.value = name;
    cancelAreaPicking();
    openOfflineModal();
  }

  function getSelectedOfflineAreaSpec() {
    if (state.areaMode === 'route' && state.activeRoute) {
      const bbox = computeCoordsBbox(state.activeRoute.points);
      const pad = 0.015;
      return {
        mode: 'route',
        label: `Corredor GPX: ${state.activeRoute.name} (${state.activeRoute.totalDistKm.toFixed(1)} km)`,
        defaultName: state.activeRoute.name,
        polygon: null,
        bbox: {
          south: bbox.south - pad,
          north: bbox.north + pad,
          west: bbox.west - pad,
          east: bbox.east + pad
        }
      };
    }

    if (state.areaMode === 'poly' && state.customAreaPolygon && state.customAreaPolygon.length >= 3) {
      const poly = state.customAreaPolygon;
      const bbox = state.customAreaBbox || computeCoordsBbox(poly);
      const areaKm2 = calcPolygonAreaKm2(poly);
      const areaTxt = areaKm2 < 10 ? areaKm2.toFixed(1) : Math.round(areaKm2);
      return {
        mode: 'poly',
        label: `Polígono a medida (${poly.length} pts · ~${areaTxt} km²)`,
        defaultName: `Polígono ${areaTxt} km²`,
        polygon: poly,
        bbox
      };
    }

    const bbox = state.customAreaBbox || getCurrentMapViewAreaSpec().bbox;
    const { wKm, hKm } = bboxDimensionsKm(bbox);
    return {
      mode: 'bbox',
      label: `Rectángulo (${wKm.toFixed(1)} × ${hKm.toFixed(1)} km)`,
      defaultName: `Zona ${wKm.toFixed(0)}x${hKm.toFixed(0)} km`,
      polygon: null,
      bbox
    };
  }

  function getSelectedLayerConfigs() {
    const cfgs = [];
    if (dom.chkLayerEtopo.checked) cfgs.push({ id: 'etopo', maxZoom: Number(dom.zoomLayerEtopo.value) });
    if (dom.chkLayerSat.checked)   cfgs.push({ id: 'sat',   maxZoom: Number(dom.zoomLayerSat.value) });
    if (dom.chkLayerTopo.checked)  cfgs.push({ id: 'topo',  maxZoom: Number(dom.zoomLayerTopo.value) });
    if (dom.chkLayerOsm.checked)   cfgs.push({ id: 'osm',   maxZoom: Number(dom.zoomLayerOsm.value) });
    return cfgs;
  }

  function getZoomLevelsForLayer(layerId, maxZoom, fastZooms) {
    if (fastZooms) {
      // Con overzoom offline desde tile padre, basta descargar z12 y z14 (+ z15 si se pide)
      return maxZoom >= 15 ? [12, 14, 15] : [12, 14];
    }
    const minZ = TILE_LAYERS[layerId].minZoom;
    const zs = [];
    for (let z = minZ; z <= maxZoom; z++) zs.push(z);
    return zs;
  }

  // Genera lista de tiles (corredor GPX optimizado, polígono exacto o rectángulo)
  function computeTilePlan(areaSpec, layerConfigs) {
    const tasks = [];
    const seenKeys = new Set();
    const countsByLayer = { etopo: 0, topo: 0, sat: 0, osm: 0, dem: 0 };
    let estTotalBytes = 0;
    const fastZooms = Boolean(dom.chkFastZooms?.checked);

    const addTile = (layerId, z, x, y) => {
      const maxIdx = Math.pow(2, z) - 1;
      if (x < 0 || y < 0 || x > maxIdx || y > maxIdx) return;
      const key = `${layerId}/${z}/${x}/${y}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      const url = layerId === 'dem' ? getDemUrl(z, x, y) : TILE_LAYERS[layerId].url(z, x, y);
      tasks.push({ key, layerId, url });
      countsByLayer[layerId] = (countsByLayer[layerId] || 0) + 1;
      estTotalBytes += layerId === 'dem' ? DEM_AVG_BYTES : TILE_LAYERS[layerId].avgBytes;
    };

    const addCorridorForZoom = (layerId, z, padTiles) => {
      const pts = state.activeRoute.points;
      const visited = new Set();
      const dense = densifyVertices(pts.map((p) => [p.lat, p.lon]), 250);
      for (let i = 0; i < dense.length; i++) {
        const t = latLonToTile(dense[i][0], dense[i][1], z);
        const ck = `${t.x},${t.y}`;
        if (visited.has(ck)) continue;
        visited.add(ck);
        for (let dx = -padTiles; dx <= padTiles; dx++) {
          for (let dy = -padTiles; dy <= padTiles; dy++) {
            addTile(layerId, z, t.x + dx, t.y + dy);
          }
        }
      }
    };

    const addBboxOrPolyForZoom = (layerId, z, padTiles = 0) => {
      const b = areaSpec.bbox;
      const poly = (areaSpec.mode === 'poly' && areaSpec.polygon && areaSpec.polygon.length >= 3)
        ? areaSpec.polygon
        : null;
      const nw = latLonToTile(b.north, b.west, z);
      const se = latLonToTile(b.south, b.east, z);
      const minX = Math.min(nw.x, se.x);
      const maxX = Math.max(nw.x, se.x);
      const minY = Math.min(nw.y, se.y);
      const maxY = Math.max(nw.y, se.y);

      if (!poly) {
        for (let x = minX - padTiles; x <= maxX + padTiles; x++) {
          for (let y = minY - padTiles; y <= maxY + padTiles; y++) {
            addTile(layerId, z, x, y);
          }
        }
        return;
      }

      // Filtrado exacto por intersección tile-polígono (+ margen opcional para DEM z12)
      for (let x = minX; x <= maxX; x++) {
        for (let y = minY; y <= maxY; y++) {
          const tBox = tileToBbox(z, x, y);
          if (rectIntersectsPolygon(tBox, poly)) {
            for (let dx = -padTiles; dx <= padTiles; dx++) {
              for (let dy = -padTiles; dy <= padTiles; dy++) {
                addTile(layerId, z, x + dx, y + dy);
              }
            }
          }
        }
      }
    };

    for (const lc of layerConfigs) {
      const zLevels = getZoomLevelsForLayer(lc.id, lc.maxZoom, fastZooms);
      for (const z of zLevels) {
        if (areaSpec.mode === 'route' && state.activeRoute) {
          // En z15 padTiles=0 cubre ~1 km alrededor del track sin multiplicar x9
          const pad = z >= 15 ? 0 : 1;
          addCorridorForZoom(lc.id, z, pad);
        } else {
          addBboxOrPolyForZoom(lc.id, z, 0);
        }
      }
    }

    // Incluir DEM z12 siempre para altimetría offline (con margen 1 tile para interpolación bilineal)
    if (areaSpec.mode === 'route' && state.activeRoute) {
      addCorridorForZoom('dem', DEM_ZOOM, 1);
    } else {
      addBboxOrPolyForZoom('dem', DEM_ZOOM, 1);
    }

    const missingTasks = [];
    let existingBytes = 0;
    let estMissingBytes = 0;
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      if (state.tileSizeMap.has(t.key)) {
        existingBytes += state.tileSizeMap.get(t.key) || 0;
      } else {
        missingTasks.push(t);
        estMissingBytes += t.layerId === 'dem' ? DEM_AVG_BYTES : TILE_LAYERS[t.layerId].avgBytes;
      }
    }

    return {
      tasks,
      missingTasks,
      tileKeys: Array.from(seenKeys),
      countsByLayer,
      estTotalBytes,
      existingBytes,
      estMissingBytes
    };
  }

  function updateOfflineModalAreaDefault() {
    if (state.activeRoute && !state.customAreaBbox && !state.customAreaPolygon) {
      state.areaMode = 'route';
    } else if (!state.activeRoute && state.areaMode === 'route') {
      state.areaMode = state.customAreaPolygon ? 'poly' : 'bbox';
    }
  }

  function updateLayerSavedBadges() {
    const totals = { etopo: 0, topo: 0, sat: 0, osm: 0, dem: 0 };
    for (const [key, sz] of state.tileSizeMap.entries()) {
      const prefix = key.split('/')[0];
      if (totals[prefix] !== undefined) totals[prefix] += sz;
    }

    const setBadge = (el, bytes) => {
      el.textContent = formatBytes(bytes);
      el.classList.toggle('saved', bytes > 0);
    };
    setBadge(dom.badgeLayerEtopo, totals.etopo);
    setBadge(dom.badgeLayerTopo, totals.topo);
    setBadge(dom.badgeLayerSat, totals.sat);
    setBadge(dom.badgeLayerOsm, totals.osm);
  }

  function refreshOfflineEstimateUI() {
    dom.cardDlEtopo.classList.toggle('checked', dom.chkLayerEtopo.checked);
    dom.cardDlTopo.classList.toggle('checked', dom.chkLayerTopo.checked);
    dom.cardDlSat.classList.toggle('checked', dom.chkLayerSat.checked);
    dom.cardDlOsm.classList.toggle('checked', dom.chkLayerOsm.checked);

    updateLayerSavedBadges();
    updateBgFetchCheckboxUI();

    const spec = getSelectedOfflineAreaSpec();
    dom.offAreaLabel.textContent = spec.label;
    dom.btnUseRouteArea.classList.toggle('hidden', !state.activeRoute || state.areaMode === 'route');
    if (!dom.offZoneNameInput.value.trim()) {
      dom.offZoneNameInput.placeholder = `Nombre de la zona (ej: ${spec.defaultName})`;
    }

    const layers = getSelectedLayerConfigs();
    if (layers.length === 0 && !dom.chkDlTrails.checked && !dom.chkDlWaterPois.checked) {
      dom.offExtrasStatus.innerHTML = 'Selecciona al menos un mapa o capa vectorial para descargar.';
      dom.btnStartDownload.disabled = true;
      return;
    }

    const plan = computeTilePlan(spec, layers);
    const totalTiles = plan.tasks.length;
    const missing = plan.missingTasks.length;

    dom.offExtrasStatus.innerHTML =
      `Cuadrantes totales: <strong>${totalTiles.toLocaleString('es-CL')}</strong> (incluye DEM z12) · ` +
      `Por bajar: <strong>${missing.toLocaleString('es-CL')}</strong> (~${formatBytes(plan.estMissingBytes)})`;

    dom.btnStartDownload.disabled = state.isDownloadingFg;
    dom.btnStartDownload.textContent =
      missing === 0 && !dom.chkDlTrails.checked && !dom.chkDlWaterPois.checked
        ? 'Zona ya guardada ✓'
        : `Descargar zona (~${formatBytes(plan.estMissingBytes)})`;
  }

  /* -----------------------------------------------------------------------
     20. MOTOR DE DESCARGA HÍBRIDA (BACKGROUND FETCH + COLA REANUDABLE + WAKE LOCK)
     ----------------------------------------------------------------------- */
  function isBgFetchSupported() {
    return Boolean(state.swReg && 'backgroundFetch' in state.swReg);
  }

  function selectedLayersIncludeSlowServer() {
    return getSelectedLayerConfigs().some((lc) => !TILE_LAYERS[lc.id]?.fastCdn);
  }

  function updateBgFetchCheckboxUI() {
    const ok = isBgFetchSupported();
    const hasSlow = selectedLayersIncludeSlowServer();
    dom.chkBgFetch.disabled = !ok;
    if (!ok) {
      dom.chkBgFetch.checked = false;
      dom.bgFetchHint.textContent = 'No disponible en este navegador; usará cola reanudable con pantalla activa';
    } else if (hasSlow) {
      dom.bgFetchHint.textContent =
        '⚠ OpenTopo/OSM limitan 2° plano: se usará cola regulada (pantalla activa) para evitar bloqueos';
    } else {
      dom.bgFetchHint.textContent = 'Muestra notificación nativa; puedes bloquear la pantalla (CDN rápido)';
    }
  }

  async function syncActiveDownloadJobs() {
    const jobs = await idbGetAll('download_jobs');
    jobs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    state.activeJob = jobs[0] || null;

    // Verificar si hay un BackgroundFetch activo en el Service Worker
    if (isBgFetchSupported()) {
      try {
        const ids = await state.swReg.backgroundFetch.getIds();
        if (ids.length > 0) {
          const reg = await state.swReg.backgroundFetch.get(ids[0]);
          if (reg) {
            state.bgFetchReg = reg;
            attachBgFetchProgress(reg);
          }
        }
      } catch {}
    }

    renderActiveJobBanner();
  }

  function attachBgFetchProgress(bgFetch) {
    const onProgress = () => {
      if (!state.activeJob || state.activeJob.id !== bgFetch.id) return;
      const pct = bgFetch.downloadTotal > 0
        ? Math.min(100, Math.round((bgFetch.downloaded / bgFetch.downloadTotal) * 100))
        : 0;
      dom.activeJobBox.classList.remove('hidden');
      dom.activeJobBox.classList.add('running');
      dom.activeJobTitle.textContent = `Bajando "${state.activeJob.name}" (2° plano)`;
      dom.activeJobSub.textContent = `${pct}% (${formatBytes(bgFetch.downloaded)})`;
      dom.activeJobProgressWrap.classList.add('visible');
      dom.activeJobProgressFill.style.width = `${pct}%`;
      dom.btnResumeJob.classList.add('hidden');
      dom.offlineJobDot.classList.remove('hidden');
    };
    bgFetch.addEventListener('progress', onProgress);
    onProgress();
  }

  function renderActiveJobBanner() {
    const job = state.activeJob;
    if (!job || !job.tasks || job.tasks.length === 0) {
      dom.activeJobBox.classList.add('hidden');
      dom.offlineJobDot.classList.add('hidden');
      return;
    }

    dom.offlineJobDot.classList.remove('hidden');
    dom.activeJobBox.classList.remove('hidden');
    const isBg = job.status === 'bg_running' && state.bgFetchReg && state.bgFetchReg.id === job.id;
    dom.activeJobBox.classList.toggle('running', isBg);

    if (isBg) {
      dom.activeJobTitle.textContent = `Descargando "${job.name}" en 2° plano`;
      dom.activeJobSub.textContent = `${job.tasks.length} tiles en curso`;
      dom.activeJobProgressWrap.classList.add('visible');
      dom.btnResumeJob.classList.add('hidden');
    } else {
      dom.activeJobTitle.textContent = `Descarga pendiente: "${job.name}"`;
      dom.activeJobSub.textContent = `Faltan ${job.tasks.length} tiles`;
      dom.activeJobProgressWrap.classList.remove('visible');
      dom.btnResumeJob.classList.remove('hidden');
    }
  }

  async function acquireWakeLock() {
    if ('wakeLock' in navigator && !state.wakeLock) {
      try {
        state.wakeLock = await navigator.wakeLock.request('screen');
        state.wakeLock.addEventListener('release', () => { state.wakeLock = null; });
      } catch {}
    }
  }

  async function releaseWakeLock() {
    if (state.wakeLock) {
      try { await state.wakeLock.release(); } catch {}
      state.wakeLock = null;
    }
  }

  async function startOfflineDownload() {
    if (!navigator.onLine) {
      showToast('Necesitas conexión a internet para descargar');
      return;
    }
    if (state.isDownloadingFg) return;

    const spec = getSelectedOfflineAreaSpec();
    const layers = getSelectedLayerConfigs();
    const wantTrails = dom.chkDlTrails.checked;
    const wantWaterPois = dom.chkDlWaterPois.checked;

    if (layers.length === 0 && !wantTrails && !wantWaterPois) {
      showToast('Selecciona al menos un mapa o capa');
      return;
    }

    const zoneName = dom.offZoneNameInput.value.trim() || spec.defaultName;
    const plan = computeTilePlan(spec, layers);

    dom.dlProgressWrap.classList.add('visible');
    dom.dlProgressFill.style.width = '2%';
    dom.dlStatusText.classList.remove('hidden');
    dom.btnStartDownload.disabled = true;

    // 1) Vectores Overpass opcionales (consulta unificada en 1 sola pasada cuando ambos están activos)
    try {
      if (wantTrails && wantWaterPois) {
        await downloadOsmCombinedForArea(spec, (msg) => { dom.dlStatusText.textContent = msg; });
      } else if (wantTrails) {
        await downloadOsmTrailsForArea(spec, (msg) => { dom.dlStatusText.textContent = msg; });
      } else if (wantWaterPois) {
        await downloadOsmWaterPoisForArea(spec, (msg) => { dom.dlStatusText.textContent = msg; });
      }
    } catch (err) {
      showToast(`Aviso vectores: ${err.message}`, 3500);
    }

    if (layers.length === 0) {
      dom.dlProgressWrap.classList.remove('visible');
      dom.dlStatusText.classList.add('hidden');
      dom.btnStartDownload.disabled = false;
      showToast('Capas vectoriales guardadas offline');
      return;
    }

    const maxZooms = {};
    layers.forEach((l) => { maxZooms[l.id] = l.maxZoom; });

    const zoneRecord = {
      id: uid('zone'),
      name: zoneName,
      bbox: spec.bbox,
      polygon: spec.polygon || null,
      areaMode: spec.mode,
      layers: layers.map((l) => l.id),
      maxZooms,
      tileKeys: plan.tileKeys,
      bytes: plan.existingBytes,
      incompleteCount: plan.missingTasks.length,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    await idbPut('offline_zones', zoneRecord);
    await loadAllVectorCaches();

    if (plan.missingTasks.length === 0) {
      dom.dlProgressWrap.classList.remove('visible');
      dom.dlStatusText.classList.add('hidden');
      dom.btnStartDownload.disabled = false;
      refreshOfflineEstimateUI();
      showToast(`Zona "${zoneName}" lista (todos los tiles ya estaban guardados)`);
      return;
    }

    const job = {
      id: uid('job'),
      name: zoneName,
      status: 'running',
      tasks: plan.missingTasks,
      totalCount: plan.missingTasks.length,
      existingBytes: plan.existingBytes,
      savedBytes: 0,
      zoneRecord,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    // 2) Intentar Background Fetch solo para servidores CDN rápidos (Esri/AWS) sin rate-limit agresivo
    const hasSlowTasks = plan.missingTasks.some(
      (t) => t.layerId !== 'dem' && !TILE_LAYERS[t.layerId]?.fastCdn
    );
    if (dom.chkBgFetch.checked && isBgFetchSupported() && !hasSlowTasks) {
      try {
        job.status = 'bg_running';
        await idbPut('download_jobs', job);
        state.activeJob = job;

        const urls = job.tasks.map((t) => t.url);
        const bgFetch = await state.swReg.backgroundFetch.fetch(job.id, urls, {
          title: `TopoGPX: ${zoneName}`,
          icons: [{ src: './icon.svg', sizes: '192x192', type: 'image/svg+xml' }],
          downloadTotal: plan.estMissingBytes
        });

        state.bgFetchReg = bgFetch;
        attachBgFetchProgress(bgFetch);
        dom.dlProgressWrap.classList.remove('visible');
        dom.dlStatusText.classList.add('hidden');
        dom.btnStartDownload.disabled = false;
        showToast('Descarga iniciada en segundo plano (revisa la notificación)');
        return;
      } catch (err) {
        console.warn('BackgroundFetch no disponible, cambiando a cola primer plano:', err);
        job.status = 'running';
      }
    }

    // 3) Cola reanudable en primer plano con Wake Lock y checkpoints
    await idbPut('download_jobs', job);
    state.activeJob = job;
    await runForegroundDownloadJob(job);
  }

  async function fetchTileWithTimeout(url, timeoutMs = TILE_TIMEOUT_MS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) return { ok: false, status: res.status };
      const blob = await res.blob();
      if (!blob || blob.size === 0) return { ok: false, status: 0 };
      return { ok: true, status: res.status, blob };
    } catch {
      return { ok: false, status: 0 };
    } finally {
      clearTimeout(timer);
    }
  }

  async function runForegroundDownloadJob(job) {
    if (state.isDownloadingFg || !job || !job.tasks || job.tasks.length === 0) return;
    state.isDownloadingFg = true;
    state.downloadAborted = false;

    dom.btnStartDownload.classList.add('hidden');
    dom.btnCancelDownload.classList.remove('hidden');
    dom.dlProgressWrap.classList.add('visible');
    dom.dlStatusText.classList.remove('hidden');
    dom.offlineJobDot.classList.remove('hidden');

    await acquireWakeLock();

    // Separar tiles CDN rápidos (Esri / AWS DEM: 8 workers) vs servidores limitados (OpenTopo / OSM: 2 workers)
    const isFastTask = (t) => t.layerId === 'dem' || Boolean(TILE_LAYERS[t.layerId]?.fastCdn);
    const fastQueue = job.tasks.filter(isFastTask);
    const slowQueue = job.tasks.filter((t) => !isFastTask(t));
    const orderedQueue = fastQueue.concat(slowQueue);

    const total = orderedQueue.length;
    let processed = 0;
    let okCount = 0;
    let failTasks = [];
    let batchBuffer = [];
    let batchBytes = 0;
    let slowBackoffMs = 140;
    const startedAt = Date.now();
    const doneKeys = new Set();

    const flushCheckpoint = async () => {
      if (batchBuffer.length > 0) {
        await idbPutBatch('tiles', batchBuffer);
        for (const rec of batchBuffer) state.tileSizeMap.set(rec.key, rec.size);
        job.savedBytes = (job.savedBytes || 0) + batchBytes;
        batchBuffer = [];
        batchBytes = 0;
      }
      const remaining = orderedQueue.filter((t) => !doneKeys.has(t.key) && !state.tileSizeMap.has(t.key));
      job.tasks = remaining;
      job.updatedAt = Date.now();
      await idbPut('download_jobs', job);

      if (job.zoneRecord) {
        const z = (await idbGet('offline_zones', job.zoneRecord.id)) || job.zoneRecord;
        z.bytes = (job.existingBytes || 0) + (job.savedBytes || 0);
        z.incompleteCount = remaining.length;
        z.updatedAt = Date.now();
        await idbPut('offline_zones', z);
      }
    };

    const updateProgressLine = (phaseLabel) => {
      const pct = Math.round((processed / total) * 100);
      const elapsedSec = Math.max(0.5, (Date.now() - startedAt) / 1000);
      const rate = processed / elapsedSec;
      const remSec = rate > 0.1 ? Math.round((total - processed) / rate) : 0;
      const etaTxt = remSec > 60
        ? `~${Math.floor(remSec / 60)}m ${remSec % 60}s`
        : remSec > 0 ? `~${remSec}s` : '';
      dom.dlProgressFill.style.width = `${pct}%`;
      dom.dlStatusText.textContent =
        `${phaseLabel}: ${processed}/${total} (${pct}%) · ${rate.toFixed(1)} t/s` +
        (etaTxt ? ` · ${etaTxt}` : '') +
        ` · ${formatBytes((job.savedBytes || 0) + batchBytes)}`;
    };

    const runPhase = async (phaseQueue, concurrency, politeDelay, phaseLabel) => {
      if (phaseQueue.length === 0 || state.downloadAborted) return;
      let cursor = 0;
      const worker = async () => {
        while (!state.downloadAborted) {
          const idx = cursor++;
          if (idx >= phaseQueue.length) break;
          const task = phaseQueue[idx];

          if (state.tileSizeMap.has(task.key)) {
            doneKeys.add(task.key);
            processed++;
            updateProgressLine(phaseLabel);
            continue;
          }

          let saved = false;
          for (let tries = 0; tries < 2 && !saved && !state.downloadAborted; tries++) {
            const res = await fetchTileWithTimeout(task.url, TILE_TIMEOUT_MS);
            if (res.ok && res.blob) {
              batchBuffer.push({ key: task.key, layerId: task.layerId, blob: res.blob, size: res.blob.size });
              batchBytes += res.blob.size;
              doneKeys.add(task.key);
              okCount++;
              saved = true;
              if (politeDelay && slowBackoffMs > 140) {
                slowBackoffMs = Math.max(140, slowBackoffMs - 25);
              }
            } else if (res.status === 429 || res.status === 503) {
              slowBackoffMs = Math.min(900, slowBackoffMs + 180);
              await sleep(1400 + slowBackoffMs);
            } else {
              await sleep(300);
            }
          }

          if (!saved && !state.downloadAborted) failTasks.push(task);

          processed++;
          updateProgressLine(phaseLabel);

          if (batchBuffer.length >= CHECKPOINT_TILES) {
            await flushCheckpoint();
          }

          if (politeDelay && !state.downloadAborted) {
            await sleep(slowBackoffMs);
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, phaseQueue.length) }, () => worker()));
    };

    // Fase 1: Servidores CDN rápidos a 8 conexiones simultáneas
    await runPhase(fastQueue, 8, false, 'CDN rápido');
    // Fase 2: Servidores comunitarios (OpenTopo / OSM) a 2 conexiones reguladas para evitar 429
    await runPhase(slowQueue, 2, true, 'Regulado');

    await flushCheckpoint();
    await releaseWakeLock();

    state.isDownloadingFg = false;
    dom.btnStartDownload.classList.remove('hidden');
    dom.btnStartDownload.disabled = false;
    dom.btnCancelDownload.classList.add('hidden');
    dom.dlProgressWrap.classList.remove('visible');
    dom.dlStatusText.classList.add('hidden');

    if (state.downloadAborted) {
      job.status = 'paused';
      await idbPut('download_jobs', job);
      showToast(`Descarga pausada (${job.tasks.length} tiles pendientes)`);
    } else if (job.tasks.length === 0) {
      await idbDelete('download_jobs', job.id);
      state.activeJob = null;
      showToast(`"${job.name}" descargado 100% offline (${okCount} tiles)`);
    } else {
      job.status = 'incomplete';
      await idbPut('download_jobs', job);
      showToast(`Guardados ${okCount} tiles · Faltan ${job.tasks.length} (puedes reanudar)`, 3800);
    }

    await loadAllVectorCaches();
    await syncActiveDownloadJobs();
    refreshOfflineEstimateUI();
    ensurePersistentStorage(false);
  }

  async function discardActiveJob() {
    if (!state.activeJob) return;
    if (state.bgFetchReg && state.bgFetchReg.id === state.activeJob.id) {
      try { await state.bgFetchReg.abort(); } catch {}
      state.bgFetchReg = null;
    }
    await idbDelete('download_jobs', state.activeJob.id);
    state.activeJob = null;
    renderActiveJobBanner();
    showToast('Cola pendiente descartada (los tiles ya bajados se conservan)');
  }

  /* -----------------------------------------------------------------------
     21. GESTIÓN DE ZONAS GUARDADAS (LIBERAR SOLO TILES EXCLUSIVOS)
     ----------------------------------------------------------------------- */
  function renderZonesList() {
    dom.zonesList.innerHTML = '';
    if (state.zonesData.length === 0) {
      dom.zonesList.innerHTML =
        '<div style="text-align:center;color:var(--text-muted);font-size:13px;padding:18px 8px;">' +
        'No tienes zonas offline guardadas todavía.' +
        '</div>';
      return;
    }

    const sorted = state.zonesData.slice().sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));

    sorted.forEach((z) => {
      const item = document.createElement('div');
      item.className = 'route-item';

      const layersStr = (z.layers || [])
        .map((id) => `${TILE_LAYERS[id]?.short || id} z${z.maxZooms?.[id] || 14}`)
        .join(', ');
      const incStr = z.incompleteCount > 0 ? ` · ⚠ faltan ${z.incompleteCount}` : ' · ✓ completa';
      const mbStr = formatBytes(z.bytes || 0);

      item.innerHTML =
        `<div class="route-item-info">` +
        `<div class="route-item-name">${escapeHtml(z.name)}</div>` +
        `<div class="route-item-meta">${escapeHtml(layersStr)} · ${mbStr}${incStr}</div>` +
        `</div>` +
        `<div class="route-item-btns">` +
        `<button class="btn-small-act primary" title="Enfocar en mapa" data-zact="focus">📍</button>` +
        `<button class="btn-small-act" title="Renombrar zona" data-zact="rename">✎</button>` +
        `<button class="btn-del" title="Eliminar zona y liberar tiles exclusivos" data-zact="delete">🗑</button>` +
        `</div>`;

      item.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-zact]');
        const act = btn ? btn.dataset.zact : 'focus';
        e.stopPropagation();

        if (act === 'focus' && z.bbox) {
          closeModal('offlineModal');
          if (!state.showZones) toggleOverlay('zones');
          state.map.fitBounds([[z.bbox.south, z.bbox.west], [z.bbox.north, z.bbox.east]], { padding: [30, 30] });
        } else if (act === 'rename') {
          const next = prompt('Nuevo nombre para la zona:', z.name);
          if (!next || !next.trim()) return;
          z.name = next.trim().slice(0, 60);
          await idbPut('offline_zones', z);
          await loadAllVectorCaches();
          showToast('Zona renombrada');
        } else if (act === 'delete') {
          await deleteOfflineZoneExclusive(z);
        }
      });

      dom.zonesList.appendChild(item);
    });
  }

  async function deleteOfflineZoneExclusive(zone) {
    if (!confirm(`¿Eliminar la zona "${zone.name}"? Solo se borrarán sus tiles exclusivos (no afectará otras zonas).`)) {
      return;
    }

    const otherUsedKeys = new Set();
    for (const z of state.zonesData) {
      if (z.id === zone.id) continue;
      if (Array.isArray(z.tileKeys)) {
        for (let i = 0; i < z.tileKeys.length; i++) otherUsedKeys.add(z.tileKeys[i]);
      }
    }

    const exclusiveKeys = (zone.tileKeys || []).filter((k) => !otherUsedKeys.has(k));
    if (exclusiveKeys.length > 0) {
      // Borrar en lotes de 500 para no bloquear UI
      for (let i = 0; i < exclusiveKeys.length; i += 500) {
        const slice = exclusiveKeys.slice(i, i + 500);
        await idbDeleteBatch('tiles', slice);
        for (const k of slice) state.tileSizeMap.delete(k);
      }
    }

    await idbDelete('offline_zones', zone.id);
    await loadAllVectorCaches();
    refreshOfflineEstimateUI();
    ensurePersistentStorage(false);
    showToast(`Zona eliminada (${exclusiveKeys.length} tiles exclusivos liberados)`);
  }

  async function clearAllOfflineCache() {
    if (!confirm('¿Borrar TODOS los mapas offline, DEM, zonas y capas vectoriales? Tus rutas GPX guardadas NO se borrarán.')) {
      return;
    }
    if (state.bgFetchReg) {
      try { await state.bgFetchReg.abort(); } catch {}
      state.bgFetchReg = null;
    }
    await Promise.all([
      idbClear('tiles'),
      idbClear('offline_zones'),
      idbClear('download_jobs'),
      idbClear('osm_trails'),
      idbClear('osm_water'),
      idbClear('osm_pois')
    ]);
    state.tileSizeMap.clear();
    state.activeJob = null;
    state.showTrails = false;
    state.showWater = false;
    state.showPois = false;
    state.showZones = false;
    dom.btnToggleOsmTrails.classList.remove('active');
    dom.btnToggleWater.classList.remove('active');
    dom.btnTogglePois.classList.remove('active');
    dom.btnToggleZones.classList.remove('active');
    state.trailsLayer.clearLayers();
    state.waterLayer.clearLayers();
    state.poisLayer.clearLayers();
    state.zonesLayer.clearLayers();

    await loadAllVectorCaches();
    renderActiveJobBanner();
    refreshOfflineEstimateUI();
    ensurePersistentStorage(false);
    showToast('Caché offline limpiada por completo');
  }

  /* -----------------------------------------------------------------------
     22. UI HELPERS (MODALES, POPOVER, BOTTOM SHEET TÁCTIL)
     ----------------------------------------------------------------------- */
  function openModal(id) {
    closeLayersPopover();
    $(id).classList.add('open');
  }

  function closeModal(id) {
    $(id).classList.remove('open');
  }

  function openOfflineModal(tab = 'download') {
    updateOfflineModalAreaDefault();
    updateBgFetchCheckboxUI();
    switchOfflineTab(tab);
    syncActiveDownloadJobs();
    refreshOfflineEstimateUI();
    ensurePersistentStorage(false);
    openModal('offlineModal');
  }

  function switchOfflineTab(tab) {
    document.querySelectorAll('[data-off-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.offTab === tab);
    });
    dom.offTabDownload.classList.toggle('hidden', tab !== 'download');
    dom.offTabZones.classList.toggle('hidden', tab !== 'zones');
  }

  function toggleLayersPopover() {
    dom.layersPopover.classList.toggle('open');
  }

  function closeLayersPopover() {
    dom.layersPopover.classList.remove('open');
  }

  function setSheetMinimized(min) {
    state.sheetMinimized = Boolean(min);
    dom.bottomSheet.classList.toggle('minimized', state.sheetMinimized);
    dom.btnToggleSheet.textContent = state.sheetMinimized ? 'Expandir' : 'Minimizar';
  }

  function bindSheetDragGesture() {
    let startY = 0;
    let moved = false;

    dom.sheetHandle.addEventListener('touchstart', (e) => {
      if (e.target.closest('button')) return;
      startY = e.touches[0].clientY;
      moved = false;
    }, { passive: true });

    dom.sheetHandle.addEventListener('touchmove', (e) => {
      if (e.target.closest('button')) return;
      const dy = e.touches[0].clientY - startY;
      if (Math.abs(dy) > 26) {
        moved = true;
        if (dy > 26 && !state.sheetMinimized) setSheetMinimized(true);
        else if (dy < -26 && state.sheetMinimized) setSheetMinimized(false);
      }
    }, { passive: true });

    dom.sheetHandle.addEventListener('click', (e) => {
      if (moved || e.target.closest('button')) return;
      setSheetMinimized(!state.sheetMinimized);
    });
  }

  /* -----------------------------------------------------------------------
     23. EVENTOS DOM Y SERVICE WORKER
     ----------------------------------------------------------------------- */
  function bindEvents() {
    // Barra superior
    dom.btnOpenRoutes.addEventListener('click', async () => {
      await refreshRoutesList();
      openModal('routesModal');
    });
    dom.btnOfflineModal.addEventListener('click', () => openOfflineModal('download'));
    dom.btnTheme.addEventListener('click', () => applyTheme(state.theme === 'dark' ? 'light' : 'dark'));

    // Carga de GPX (sin filtro MIME estricto por bug de Android)
    const triggerGpx = () => {
      dom.gpxInput.value = '';
      dom.gpxInput.click();
    };
    dom.btnLoadGpxMain.addEventListener('click', triggerGpx);
    dom.btnLoadGpxModal.addEventListener('click', triggerGpx);
    dom.gpxInput.addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      if (f) handleGpxFileSelected(f);
    });

    // FABs derechos
    dom.btnLayerToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleLayersPopover();
    });
    dom.btnDraw.addEventListener('click', () => {
      if (state.drawMode) cancelDrawMode();
      else startDrawMode();
    });
    dom.btnDrawEmpty.addEventListener('click', startDrawMode);
    dom.btnRouteVis.addEventListener('click', cycleRouteVisibility);
    dom.btnGps.addEventListener('click', toggleGps);
    dom.btnFitRoute.addEventListener('click', fitActiveRoute);

    // Popover de mapas y capas
    dom.btnCloseLayersPop.addEventListener('click', closeLayersPopover);
    document.querySelectorAll('[data-layer-pick]').forEach((btn) => {
      btn.addEventListener('click', () => setBaseLayer(btn.dataset.layerPick));
    });
    dom.btnToggleOsmTrails.addEventListener('click', () => toggleOverlay('trails'));
    dom.btnToggleWater.addEventListener('click', () => toggleOverlay('water'));
    dom.btnTogglePois.addEventListener('click', () => toggleOverlay('pois'));
    dom.btnToggleZones.addEventListener('click', () => toggleOverlay('zones'));

    dom.btnDownloadTrailsView.addEventListener('click', async () => {
      if (state.overpassBusy) return;
      state.overpassBusy = true;
      dom.btnDownloadTrailsView.disabled = true;
      try {
        showToast('Descargando senderos de esta vista...', 4000);
        const count = await downloadOsmTrailsForArea(getCurrentMapViewAreaSpec(), (m) => showToast(m, 2500));
        if (!state.showTrails && state.trailsData.length > 0) toggleOverlay('trails');
        showToast(`Guardados ${count} tramos de senderos`);
      } catch (err) {
        showToast(err.message || 'Error descargando senderos', 3800);
      } finally {
        state.overpassBusy = false;
        dom.btnDownloadTrailsView.disabled = false;
      }
    });

    dom.btnDownloadWaterPoisView.addEventListener('click', async () => {
      if (state.overpassBusy) return;
      state.overpassBusy = true;
      dom.btnDownloadWaterPoisView.disabled = true;
      try {
        showToast('Descargando ríos y campings de esta vista...', 4000);
        const res = await downloadOsmWaterPoisForArea(getCurrentMapViewAreaSpec(), (m) => showToast(m, 2500));
        if (!state.showWater && state.waterData.length > 0) toggleOverlay('water');
        if (!state.showPois && state.poisData.length > 0) toggleOverlay('pois');
        showToast(`Guardados ${res.waterCount} cursos de agua y ${res.poiCount} campings/agua`);
      } catch (err) {
        showToast(err.message || 'Error descargando ríos/campings', 3800);
      } finally {
        state.overpassBusy = false;
        dom.btnDownloadWaterPoisView.disabled = false;
      }
    });

    document.querySelectorAll('[data-vis-preset]').forEach((btn) => {
      btn.addEventListener('click', () => applyRouteOpacity(Number(btn.dataset.visPreset)));
    });
    dom.routeOpacitySlider.addEventListener('input', (e) => applyRouteOpacity(Number(e.target.value)));

    // Bottom Sheet y controles de análisis
    dom.btnToggleSheet.addEventListener('click', (e) => {
      e.stopPropagation();
      setSheetMinimized(!state.sheetMinimized);
    });
    dom.btnRenameActive.addEventListener('click', (e) => {
      e.stopPropagation();
      renameRoute(state.activeRoute);
    });
    bindSheetDragGesture();

    dom.cardPace.addEventListener('click', () => {
      const cur = Number.isInteger(state.paceIdx) ? state.paceIdx : 0;
      state.paceIdx = (cur + 1) % PACES.length;
      localStorage.setItem('topogpx_pace', String(state.paceIdx));
      if (state.activeRoute) updateSelection(state.idxA, state.idxB);
    });

    dom.btnGpsLockA.addEventListener('click', () => {
      if (!state.gpsProj) {
        showToast('Esperando señal GPS...');
        return;
      }
      state.gpsLockA = !state.gpsLockA;
      updateGpsLockBtn();
      if (state.gpsLockA) updateGpsOnRoute();
    });

    dom.wptTargetToggle.addEventListener('click', () => {
      state.wptTargetMode = state.wptTargetMode === 'b' ? 'a' : 'b';
      dom.wptTargetToggle.classList.toggle('mode-b', state.wptTargetMode === 'b');
      dom.wptTargetToggle.classList.toggle('mode-a', state.wptTargetMode === 'a');
      dom.wptTargetToggle.textContent = state.wptTargetMode === 'b' ? 'Destino B' : 'Inicio A';
    });

    dom.sliderA.addEventListener('input', () => {
      state.gpsLockA = false;
      updateGpsLockBtn();
      let a = Number(dom.sliderA.value);
      let b = state.idxB;
      if (a >= b) b = Math.min(state.activeRoute.points.length - 1, a + 1);
      if (a >= b) a = Math.max(0, b - 1);
      updateSelection(a, b);
    });

    dom.sliderB.addEventListener('input', () => {
      let b = Number(dom.sliderB.value);
      let a = state.idxA;
      if (b <= a) a = Math.max(0, b - 1);
      if (b <= a) b = Math.min(state.activeRoute.points.length - 1, a + 1);
      updateSelection(a, b);
    });

    dom.btnResetSelection.addEventListener('click', () => {
      if (!state.activeRoute) return;
      state.gpsLockA = false;
      updateGpsLockBtn();
      updateSelection(0, state.activeRoute.points.length - 1);
    });

    dom.btnZoomSegment.addEventListener('click', () => {
      if (!state.routeSegLine) return;
      state.map.fitBounds(state.routeSegLine.getBounds(), { padding: [40, 40] });
    });

    dom.btnReverseRoute.addEventListener('click', reverseActiveRoute);
    dom.btnEditRoute.addEventListener('click', () => startEditActiveRoute(false));

    // Barra flotante: Trazado
    dom.btnDrawSnap.addEventListener('click', () => {
      const order = ['brouter', 'offline', 'free'];
      const next = order[(order.indexOf(state.drawSnapMode) + 1) % order.length];
      setDrawSnapMode(next);
    });
    dom.btnDrawGpsPt.addEventListener('click', () => {
      if (!state.gpsPos) return;
      addDrawVertex(state.gpsPos.lat, state.gpsPos.lon);
    });
    dom.btnDrawClearMid.addEventListener('click', clearSegmentMiddleVertices);
    dom.btnDrawSaveMode.addEventListener('click', () => {
      if (!state.drawEditCtx) return;
      state.drawEditCtx.saveAsCopy = !state.drawEditCtx.saveAsCopy;
      updateDrawSaveModeBtn();
      showToast(state.drawEditCtx.saveAsCopy ? 'Se guardará como ruta nueva (copia)' : 'Se sobrescribirá la ruta actual');
    });
    dom.btnDrawCancel.addEventListener('click', cancelDrawMode);
    dom.btnDrawUndo.addEventListener('click', undoDrawVertex);
    dom.btnDrawFinish.addEventListener('click', finishDrawMode);

    // Barra flotante: Área offline (Híbrido Rectángulo / Polígono)
    dom.btnAreaModeRect.addEventListener('click', () => {
      if (state.areaPickShape === 'rect') return;
      const seed = state.areaPolyVertices.length >= 3
        ? computeCoordsBbox(state.areaPolyVertices.map((v) => [v.lat, v.lon]))
        : (state.areaDraftBbox || getDefaultViewportRectBbox());
      setAreaPickShape('rect', seed);
    });
    dom.btnAreaModePoly.addEventListener('click', () => {
      if (state.areaPickShape === 'poly') return;
      setAreaPickShape('poly', state.customAreaPolygon);
    });
    dom.btnAreaClearPoly.addEventListener('click', clearAreaPolyVertices);
    dom.btnAreaAux.addEventListener('click', () => {
      if (state.areaPickShape === 'rect') {
        buildInteractiveRect(getDefaultViewportRectBbox());
        updateAreaPickerUI();
      } else {
        undoAreaPolyVertex();
      }
    });
    dom.btnAreaCancel.addEventListener('click', () => {
      cancelAreaPicking();
      openOfflineModal();
    });
    dom.btnAreaConfirm.addEventListener('click', confirmAreaPicking);

    // Modales cierre
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });
    [dom.routesModal, dom.offlineModal].forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) backdrop.classList.remove('open');
      });
    });

    // Modal Offline
    document.querySelectorAll('[data-off-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchOfflineTab(btn.dataset.offTab));
    });
    dom.btnPickAreaMap.addEventListener('click', startAreaPicking);
    dom.btnUseRouteArea.addEventListener('click', () => {
      state.areaMode = 'route';
      state.customAreaBbox = null;
      state.customAreaPolygon = null;
      refreshOfflineEstimateUI();
    });

    [
      dom.chkLayerEtopo, dom.chkLayerTopo, dom.chkLayerSat, dom.chkLayerOsm,
      dom.zoomLayerEtopo, dom.zoomLayerTopo, dom.zoomLayerSat, dom.zoomLayerOsm,
      dom.chkFastZooms, dom.chkDlTrails, dom.chkDlWaterPois
    ].forEach((el) => el.addEventListener('change', refreshOfflineEstimateUI));

    dom.btnRequestPersist.addEventListener('click', () => ensurePersistentStorage(true));
    dom.btnStartDownload.addEventListener('click', startOfflineDownload);
    dom.btnCancelDownload.addEventListener('click', () => {
      state.downloadAborted = true;
      dom.dlStatusText.textContent = 'Pausando y guardando progreso...';
    });
    dom.btnResumeJob.addEventListener('click', () => {
      if (state.activeJob) runForegroundDownloadJob(state.activeJob);
    });
    dom.btnDiscardJob.addEventListener('click', discardActiveJob);
    dom.btnToggleZonesModal.addEventListener('click', () => {
      toggleOverlay('zones');
      if (state.showZones) closeModal('offlineModal');
    });
    dom.btnClearAllOffline.addEventListener('click', clearAllOfflineCache);

    // Red y rotación de pantalla
    window.addEventListener('online', updateOnlineStatus);
    window.addEventListener('offline', updateOnlineStatus);
    window.addEventListener('resize', () => {
      if (state.map) state.map.invalidateSize();
      if (state.chart) state.chart.resize();
      if (state.areaPicking) updateAreaPickerUI();
    });
  }

  async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    try {
      const reg = await navigator.serviceWorker.register('./sw.js');
      state.swReg = await navigator.serviceWorker.ready;

      navigator.serviceWorker.addEventListener('message', async (e) => {
        const msg = e.data;
        if (!msg) return;
        if (msg.type === 'BG_FETCH_FINISHED') {
          await buildTileSizeIndex();
          await loadAllVectorCaches();
          await syncActiveDownloadJobs();
          refreshOfflineEstimateUI();
          showToast(
            msg.missingCount === 0
              ? `"${msg.name}" descargado 100% offline`
              : `"${msg.name}": ${msg.savedCount} guardados, faltan ${msg.missingCount}`,
            4000
          );
        } else if (msg.type === 'BG_FETCH_ABORTED') {
          await syncActiveDownloadJobs();
          showToast('Descarga en segundo plano detenida');
        }
      });
    } catch (err) {
      console.warn('No se pudo registrar sw.js:', err);
    }
  }

  /* -----------------------------------------------------------------------
     24. ARRANQUE DE LA APLICACIÓN
     ----------------------------------------------------------------------- */
  async function init() {
    // Sanear cualquier valor heredado de ritmo en localStorage (v1-v11)
    state.paceIdx = parseSavedPaceIdx(localStorage.getItem('topogpx_pace'));
    localStorage.setItem('topogpx_pace', String(state.paceIdx));
    applyTheme(state.theme);
    updateOnlineStatus();
    initMap();
    bindEvents();

    try {
      state.db = await openDB();
      await cleanLegacyUrbanTrails();
      await buildTileSizeIndex();
      await loadAllVectorCaches();
      await refreshRoutesList();
      await registerServiceWorker();
      await syncActiveDownloadJobs();
      ensurePersistentStorage(false);

      // Restaurar última ruta activa si existe
      const lastId = localStorage.getItem('topogpx_last_route');
      if (lastId) {
        const found = state.routes.find((r) => r.id === lastId);
        if (found) loadRoute(found, { fit: true, expandSheet: true });
      }
    } catch (err) {
      console.error('Error inicializando TopoGPX:', err);
      showToast('Error iniciando base de datos local', 4000);
    }
  }

  init();
})();
