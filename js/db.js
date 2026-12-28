// Pulse storage: IndexedDB with two stores.
//   tracks -> small metadata records (title, artist, cover thumbnail...)
//   files  -> the audio Blob itself, keyed by track id
//
// iPhone can cut the app's connection to its storage while it sits in the background
// (after a phone call, or a long time locked). Every job below therefore goes through
// withDB(): if the connection has gone, it reconnects once and tries again, so the
// app never has to be closed and reopened to reach its songs.
const DB_NAME = 'afrobox';
const DB_VERSION = 1;
let dbPromise;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('tracks', { keyPath: 'id', autoIncrement: true });
      db.createObjectStore('files');
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { dbPromise = null; };                          // closed by the system
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

// Runs a storage job; on failure reconnects once and runs it again.
async function withDB(job) {
  try {
    return await job(await open());
  } catch (err) {
    console.warn('Storage connection lost, reconnecting', err);
    dbPromise = null;
    return job(await open());
  }
}

const wrap = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

export function addTrack(meta, blob) {
  return withDB((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(['tracks', 'files'], 'readwrite');
    let id;
    const req = tx.objectStore('tracks').add(meta);
    req.onsuccess = () => {
      id = req.result;
      tx.objectStore('files').put(blob, id);
    };
    tx.oncomplete = () => resolve(id);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('Could not save track'));
  }));
}

export function getAllTracks() {
  return withDB((db) => wrap(db.transaction('tracks').objectStore('tracks').getAll()));
}

// Merge new fields into an existing track record (lyrics, analysis results...)
export function updateTrack(id, patch) {
  return withDB((db) => new Promise((resolve, reject) => {
    const tx = db.transaction('tracks', 'readwrite');
    const store = tx.objectStore('tracks');
    const req = store.get(id);
    req.onsuccess = () => { if (req.result) store.put({ ...req.result, ...patch }); };
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  }));
}

export function getFile(id) {
  return withDB((db) => wrap(db.transaction('files').objectStore('files').get(id)));
}

export function deleteTrack(id) {
  return withDB((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(['tracks', 'files'], 'readwrite');
    tx.objectStore('tracks').delete(id);
    tx.objectStore('files').delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  }));
}

export function clearAll() {
  return withDB((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(['tracks', 'files'], 'readwrite');
    tx.objectStore('tracks').clear();
    tx.objectStore('files').clear();
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  }));
}

// Ask the browser not to evict our data when storage is tight.
export async function requestPersistence() {
  try { if (navigator.storage?.persist) return await navigator.storage.persist(); } catch {}
  return false;
}
