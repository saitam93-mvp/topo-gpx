const CACHE_NAME = 'topogpx-shell-v11';
const DB_NAME = 'TopoGPX_DB';
const DB_VERSION = 4;

const PRECACHE_URLS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icon.svg',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
  'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.all(
        PRECACHE_URLS.map((url) =>
          cache.add(new Request(url, { mode: url.startsWith('http') ? 'cors' : 'same-origin' }))
            .catch((err) => console.warn('No se pudo precachear:', url, err))
        )
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  if (
    url.hostname.includes('openstreetmap.org') ||
    url.hostname.includes('opentopomap.org') ||
    url.hostname.includes('arcgisonline.com') ||
    url.hostname.includes('s3.amazonaws.com') ||
    url.hostname.includes('api.open-meteo.com') ||
    url.hostname.includes('overpass-api.de') ||
    url.hostname.includes('kumi.systems') ||
    url.hostname.includes('maps.mail.ru')
  ) {
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        if (response && response.status === 200 && event.request.method === 'GET') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      }).catch(() => {
        if (event.request.mode === 'navigate') {
          return caches.match('./index.html');
        }
      });
    })
  );
});

/* =========================================================================
   INDEXEDDB EN SERVICE WORKER (PARA GUARDAR TILES EN SEGUNDO PLANO)
   ========================================================================= */
function openSwDB() {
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

async function swIdbGet(db, store, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function swIdbPut(db, store, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function swIdbPutBatch(db, store, values) {
  if (!values || values.length === 0) return;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    for (let i = 0; i < values.length; i++) os.put(values[i]);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function swIdbDelete(db, store, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function swIdbGetAllKeys(db, store) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAllKeys();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function notifyAllClients(payload) {
  const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of list) {
    client.postMessage(payload);
  }
}

/* =========================================================================
   EVENTOS DE BACKGROUND FETCH (ÉXITO, RESCATE EN FALLO, ABORTO Y CLIC)
   ========================================================================= */
async function processBackgroundFetch(event) {
  const bgFetch = event.registration;
  const db = await openSwDB();
  const job = await swIdbGet(db, 'download_jobs', bgFetch.id);

  if (!job) {
    try {
      await event.updateUI({ title: 'TopoGPX: Descarga finalizada' });
    } catch {}
    return;
  }

  const urlToTask = new Map();
  for (let i = 0; i < job.tasks.length; i++) {
    urlToTask.set(job.tasks[i].url, job.tasks[i]);
  }

  let savedCount = 0;
  let savedBytes = 0;

  try {
    const records = await bgFetch.matchAll();
    const CHUNK_SIZE = 20;

    // Procesar en lotes pequeños para evitar picos de RAM en Android
    for (let i = 0; i < records.length; i += CHUNK_SIZE) {
      const slice = records.slice(i, i + CHUNK_SIZE);
      const tileBatch = [];

      await Promise.all(
        slice.map(async (rec) => {
          try {
            const res = await rec.responseReady;
            if (!res || !res.ok) return;
            const task = urlToTask.get(rec.request.url);
            if (!task) return;
            const blob = await res.blob();
            if (!blob || blob.size === 0) return;
            savedCount++;
            savedBytes += blob.size;
            tileBatch.push({
              key: task.key,
              layerId: task.layerId,
              blob,
              size: blob.size
            });
          } catch {
            // Un cuadrante fallido no impide rescatar los demás
          }
        })
      );

      if (tileBatch.length > 0) {
        await swIdbPutBatch(db, 'tiles', tileBatch);
      }
    }
  } catch (err) {
    console.warn('Error leyendo registros BackgroundFetch:', err);
  }

  // Verificar qué cuadrantes siguen faltando en IndexedDB
  const existingKeys = new Set(await swIdbGetAllKeys(db, 'tiles'));
  const missingTasks = job.tasks.filter((t) => !existingKeys.has(t.key));

  // Guardar o actualizar la zona offline
  if (job.zoneRecord) {
    const existingZone = await swIdbGet(db, 'offline_zones', job.zoneRecord.id);
    const prevBytes = existingZone ? (existingZone.bytes || 0) : (job.existingBytes || 0);
    const updatedZone = {
      ...job.zoneRecord,
      bytes: prevBytes + savedBytes,
      incompleteCount: missingTasks.length,
      updatedAt: Date.now()
    };
    await swIdbPut(db, 'offline_zones', updatedZone);
  }

  const iconCfg = [{ src: './icon.svg', sizes: '192x192', type: 'image/svg+xml' }];

  if (missingTasks.length === 0) {
    await swIdbDelete(db, 'download_jobs', job.id);
    try {
      await event.updateUI({
        title: `TopoGPX: "${job.name}" listo offline`,
        icons: iconCfg
      });
    } catch {}
  } else {
    job.tasks = missingTasks;
    job.status = 'incomplete';
    job.savedBytes = (job.savedBytes || 0) + savedBytes;
    job.updatedAt = Date.now();
    await swIdbPut(db, 'download_jobs', job);
    try {
      await event.updateUI({
        title: `TopoGPX: "${job.name}" (faltan ${missingTasks.length} tiles)`,
        icons: iconCfg
      });
    } catch {}
  }

  await notifyAllClients({
    type: 'BG_FETCH_FINISHED',
    jobId: job.id,
    name: job.name,
    savedCount,
    missingCount: missingTasks.length
  });
}

self.addEventListener('backgroundfetchsuccess', (event) => {
  event.waitUntil(processBackgroundFetch(event));
});

self.addEventListener('backgroundfetchfail', (event) => {
  event.waitUntil(processBackgroundFetch(event));
});

self.addEventListener('backgroundfetchabort', (event) => {
  event.waitUntil((async () => {
    const db = await openSwDB();
    const job = await swIdbGet(db, 'download_jobs', event.registration.id);
    if (job) {
      job.status = 'paused';
      job.updatedAt = Date.now();
      await swIdbPut(db, 'download_jobs', job);
    }
    await notifyAllClients({ type: 'BG_FETCH_ABORTED', jobId: event.registration.id });
  })());
});

self.addEventListener('backgroundfetchclick', (event) => {
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of list) {
      if ('focus' in client) return client.focus();
    }
    return self.clients.openWindow('./index.html');
  })());
});
