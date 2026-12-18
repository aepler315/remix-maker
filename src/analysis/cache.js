// Browser cache of analysed songs, keyed by the vendored SongFingerprint key
// (analyzeSong.js songFingerprint): re-opening the same recording skips the
// analysis. IndexedDB database 'remix-maker-analysis', one object store.
//
// Entries carry the analysis identity; a song.json made by another analysis
// revision or exporter version is treated as a miss rather than trusted.
import { ANALYSIS_REVISION } from '../../vendor/midio-pixel/src/audio/AnalysisRevision.js';
import { SONG_JSON_VERSION } from './songJson.js';

export const CACHE_DB = 'remix-maker-analysis';
const STORE = 'songs';
/** Bump when song.json from the same audio would come out differently. */
export const CACHE_IDENTITY = `${ANALYSIS_REVISION}/song-v${SONG_JSON_VERSION}/fit-3`;

/** The live connection (or the open in flight) for one IDBFactory. Never a
 *  failure: a failed or blocked open is forgotten so the next call retries. */
let conn = null; // { idb, promise, db }

function forget(db) {
  if (conn && conn.db === db) conn = null;
}

function openDb(idb) {
  if (!idb) return Promise.resolve(null);
  if (conn && conn.idb === idb) return conn.promise;
  const entry = { idb, promise: null, db: null };
  // Registered before the executor runs: a synchronous throw from open()
  // must be able to clear it again.
  conn = entry;
  entry.promise = new Promise((resolve) => {
    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      if (conn === entry) conn = null;
      resolve(null);
    };
    let req;
    try { req = idb.open(CACHE_DB, 1); } catch { fail(); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      // Another tab upgrading the database, or the browser dropping the
      // connection: close and reopen on the next call rather than fail every
      // transaction from then on.
      db.onversionchange = () => { try { db.close(); } catch { /* already closed */ } forget(db); };
      db.onclose = () => forget(db);
      if (settled) {
        // Blocked earlier (that call ran without the cache), open now: keep
        // the connection for later calls instead of leaking it.
        if (!conn) conn = { idb, promise: Promise.resolve(db), db };
        else try { db.close(); } catch { /* nothing to release */ }
        return;
      }
      settled = true;
      entry.db = db;
      resolve(db);
    };
    // Private browsing, a quota error or another tab holding an old version:
    // run without a cache this time.
    req.onerror = fail;
    req.onblocked = fail;
  });
  return entry.promise;
}

/** One request in its own transaction: resolves { ok, value }, never rejects.
 *  `stale` marks a connection that can no longer start transactions. */
function run(db, mode, fn) {
  return new Promise((resolve) => {
    let tx, req;
    try { tx = db.transaction(STORE, mode); } catch { resolve({ ok: false, stale: true }); return; }
    try { req = fn(tx.objectStore(STORE)); } catch { resolve({ ok: false }); return; }
    tx.oncomplete = () => resolve({ ok: true, value: req.result });
    tx.onerror = () => resolve({ ok: false });
    tx.onabort = () => resolve({ ok: false });
  });
}

/** run() against the cache database, reopening once if the connection died. */
async function request(idb, mode, fn) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const db = await openDb(idb);
    if (!db) return { ok: false };
    const r = await run(db, mode, fn);
    if (!r.stale) return r;
    forget(db);
    try { db.close(); } catch { /* already closed */ }
  }
  return { ok: false };
}

/**
 * The cached song.json for a fingerprint key, or null.
 * @param {string} fingerprintKey
 * @param {{indexedDB?: IDBFactory}} [scope] for tests; defaults to globalThis
 */
export async function getCachedSong(fingerprintKey, scope = globalThis) {
  if (!fingerprintKey) return null;
  const { value: entry } = await request(scope?.indexedDB, 'readonly', (s) => s.get(fingerprintKey));
  return entry && entry.identity === CACHE_IDENTITY && entry.song ? entry.song : null;
}

/**
 * Store song.json under its fingerprint key. Resolves true when written.
 * @param {string} fingerprintKey
 * @param {object} songJson
 */
export async function putCachedSong(fingerprintKey, songJson, scope = globalThis) {
  if (!fingerprintKey || !songJson) return false;
  const entry = { identity: CACHE_IDENTITY, savedAt: Date.now(), song: songJson };
  return (await request(scope?.indexedDB, 'readwrite', (s) => s.put(entry, fingerprintKey))).ok;
}

/** Remove one cached song. */
export async function deleteCachedSong(fingerprintKey, scope = globalThis) {
  if (!fingerprintKey) return false;
  return (await request(scope?.indexedDB, 'readwrite', (s) => s.delete(fingerprintKey))).ok;
}
