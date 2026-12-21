const DB_NAME = 'clicksite_db';
const DB_VERSION = 1;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains('captures')) {
        const store = db.createObjectStore('captures', { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('images')) {
        db.createObjectStore('images', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('sessions')) {
        db.createObjectStore('sessions', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export function generateId(prefix = 'cap') {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now()}_${rand}`;
}

/**
 * Stores a temporary capture session (raw viewport tiles) to pass from the service worker
 * to the Editor tab without hitting messaging payload limits.
 */
export async function saveSession(session) {
  const db = await openDb();
  const tx = db.transaction('sessions', 'readwrite');
  tx.objectStore('sessions').put(session);
  await txDone(tx);
  return session.id;
}

export async function getSession(id) {
  const db = await openDb();
  const tx = db.transaction('sessions', 'readonly');
  return reqPromise(tx.objectStore('sessions').get(id));
}

export async function deleteSession(id) {
  const db = await openDb();
  const tx = db.transaction('sessions', 'readwrite');
  tx.objectStore('sessions').delete(id);
  await txDone(tx);
}

/**
 * Saves a finished stitched capture (metadata + thumbnail + image slice blobs).
 */
export async function saveCapture(meta, sliceBlobs, maxItems = 40) {
  const db = await openDb();
  const tx = db.transaction(['captures', 'images'], 'readwrite');
  const captures = tx.objectStore('captures');
  const images = tx.objectStore('images');

  captures.put(meta);
  images.put({ id: meta.id, blobs: sliceBlobs, updatedAt: Date.now() });
  await txDone(tx);

  if (maxItems > 0) {
    await pruneCaptures(maxItems);
  }
  return meta;
}

export async function updateCaptureMeta(id, patch) {
  const db = await openDb();
  const tx = db.transaction('captures', 'readwrite');
  const store = tx.objectStore('captures');
  const existing = await reqPromise(store.get(id));
  if (!existing) return null;
  const updated = { ...existing, ...patch };
  store.put(updated);
  await txDone(tx);
  return updated;
}

export async function updateCaptureImage(id, sliceBlobs, metaPatch = {}) {
  const db = await openDb();
  const tx = db.transaction(['captures', 'images'], 'readwrite');
  const captures = tx.objectStore('captures');
  const images = tx.objectStore('images');

  const existing = await reqPromise(captures.get(id));
  if (existing) {
    captures.put({ ...existing, ...metaPatch });
  }
  images.put({ id, blobs: sliceBlobs, updatedAt: Date.now() });
  await txDone(tx);
}

export async function getCapture(id) {
  const db = await openDb();
  const tx = db.transaction(['captures', 'images'], 'readonly');
  const [meta, img] = await Promise.all([
    reqPromise(tx.objectStore('captures').get(id)),
    reqPromise(tx.objectStore('images').get(id)),
  ]);
  if (!meta) return null;
  return { meta, blobs: img?.blobs || [] };
}

export async function listCaptures(limit = 100) {
  const db = await openDb();
  const tx = db.transaction('captures', 'readonly');
  const all = await reqPromise(tx.objectStore('captures').getAll());
  all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return limit > 0 ? all.slice(0, limit) : all;
}

export async function deleteCapture(id) {
  const db = await openDb();
  const tx = db.transaction(['captures', 'images'], 'readwrite');
  tx.objectStore('captures').delete(id);
  tx.objectStore('images').delete(id);
  await txDone(tx);
}

export async function clearAllCaptures() {
  const db = await openDb();
  const tx = db.transaction(['captures', 'images', 'sessions'], 'readwrite');
  tx.objectStore('captures').clear();
  tx.objectStore('images').clear();
  tx.objectStore('sessions').clear();
  await txDone(tx);
}

async function pruneCaptures(maxItems) {
  const all = await listCaptures(0);
  if (all.length <= maxItems) return;
  const toRemove = all.slice(maxItems);
  const db = await openDb();
  const tx = db.transaction(['captures', 'images'], 'readwrite');
  const captures = tx.objectStore('captures');
  const images = tx.objectStore('images');
  for (const item of toRemove) {
    captures.delete(item.id);
    images.delete(item.id);
  }
  await txDone(tx);
}

export async function getStorageStats() {
  const all = await listCaptures(0);
  let totalBytes = 0;
  for (const c of all) {
    totalBytes += Number(c.byteSize || 0);
  }
  let quota = 0;
  let usage = totalBytes;
  if (navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      quota = est.quota || 0;
      usage = est.usage || totalBytes;
    } catch {
      // Ignore estimate errors on restricted contexts.
    }
  }
  return { count: all.length, totalBytes, usage, quota };
}
