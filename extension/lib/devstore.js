// Dev mode's storage, in this browser only (IndexedDB, shared by the background worker and the extension's pages):
//   frames    pictures of the tab taken while recording, { segId, t, data }
//   sessions  a finished session: its transcript, line times, and which lines made which task
// Nothing here is sent anywhere. Kept: the last KEEP_SESSIONS sessions, and up to KEEP_CONFIRMED a person confirmed.

const DB = 'dev';
const KEEP_SESSIONS = 8;
const KEEP_CONFIRMED = 500;
let dbp = null;

function db() {
  dbp ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore('frames', { autoIncrement: true }).createIndex('segId', 'segId');
      d.createObjectStore('sessions', { keyPath: 'id' }).createIndex('start', 'start');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

const done = (tx) => new Promise((res, rej) => ((tx.oncomplete = () => res()), (tx.onerror = () => rej(tx.error)), (tx.onabort = () => rej(tx.error))));
const result = (req) => new Promise((res, rej) => ((req.onsuccess = () => res(req.result)), (req.onerror = () => rej(req.error))));

export async function addFrame(segId, t, data) {
  const tx = (await db()).transaction('frames', 'readwrite');
  tx.objectStore('frames').add({ segId, t, data });
  return done(tx);
}

export async function frames(segId) {
  const tx = (await db()).transaction('frames');
  return result(tx.objectStore('frames').index('segId').getAll(segId));
}

export async function lastFrame(segId) {
  const tx = (await db()).transaction('frames');
  const cur = await result(tx.objectStore('frames').index('segId').openCursor(IDBKeyRange.only(segId), 'prev'));
  return cur?.value || null;
}

export async function frameCount(segId) {
  const tx = (await db()).transaction('frames');
  return result(tx.objectStore('frames').index('segId').count(segId));
}

// Halve a session's frames (every other one), to keep a long session within bounds.
export async function thinFrames(segId) {
  const tx = (await db()).transaction('frames', 'readwrite');
  const idx = tx.objectStore('frames').index('segId');
  let i = 0;
  await new Promise((res, rej) => {
    const req = idx.openCursor(IDBKeyRange.only(segId));
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return res();
      if (i++ % 2 === 1) c.delete();
      c.continue();
    };
    req.onerror = () => rej(req.error);
  });
  return done(tx);
}

export async function saveSession(s) {
  const d = await db();
  const tx = d.transaction('sessions', 'readwrite');
  tx.objectStore('sessions').put(s);
  await done(tx);
  const all = await sessions();
  // Sessions a person confirmed are training labels (devview's "These tasks are right"): kept longer, without pictures.
  for (const old of all.filter((x) => !x.corrected).slice(KEEP_SESSIONS)) await removeSession(old.id);
  for (const old of all.filter((x) => x.corrected).slice(KEEP_CONFIRMED)) await removeSession(old.id);
  for (const old of all.slice(KEEP_SESSIONS).filter((x) => x.corrected)) await removeFrames(old.id);
}

export async function sessions() {
  const tx = (await db()).transaction('sessions');
  const all = await result(tx.objectStore('sessions').getAll());
  return all.sort((a, b) => b.start - a.start);
}

async function removeFrames(segId) {
  const tx = (await db()).transaction('frames', 'readwrite');
  const store = tx.objectStore('frames');
  store.index('segId').openKeyCursor(IDBKeyRange.only(segId)).onsuccess = (e) => {
    const c = e.target.result;
    if (c) {
      store.delete(c.primaryKey);
      c.continue();
    }
  };
  return done(tx);
}

export async function removeSession(id) {
  const tx = (await db()).transaction(['sessions', 'frames'], 'readwrite');
  tx.objectStore('sessions').delete(id);
  const idx = tx.objectStore('frames').index('segId');
  idx.openKeyCursor(IDBKeyRange.only(id)).onsuccess = (e) => {
    const c = e.target.result;
    if (c) {
      tx.objectStore('frames').delete(c.primaryKey);
      c.continue();
    }
  };
  return done(tx);
}

export async function clearAll() {
  const tx = (await db()).transaction(['sessions', 'frames'], 'readwrite');
  tx.objectStore('sessions').clear();
  tx.objectStore('frames').clear();
  return done(tx);
}
