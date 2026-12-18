import test from 'node:test';
import assert from 'node:assert/strict';
import { getCachedSong, putCachedSong, deleteCachedSong, CACHE_DB, CACHE_IDENTITY } from '../../src/analysis/cache.js';

// The smallest IndexedDB stand-in that behaves like the real one for the
// calls cache.js makes: asynchronous requests, upgrade on first open,
// structured-clone storage, transactions completing after their requests.
function fakeIndexedDB({ failOpen = false } = {}) {
  const dbs = new Map();
  const later = (fn) => setTimeout(fn, 0);
  function makeDb() {
    const stores = new Map();
    return {
      stores,
      objectStoreNames: { contains: (n) => stores.has(n) },
      createObjectStore(n) { stores.set(n, new Map()); },
      transaction(name, mode) {
        const map = stores.get(name);
        if (!map) throw new Error('NotFoundError');
        const tx = {};
        const request = (fn) => { const r = {}; r.result = fn(); return r; };
        tx.objectStore = () => ({
          get: (k) => request(() => (map.has(k) ? structuredClone(map.get(k)) : undefined)),
          put: (v, k) => { if (mode !== 'readwrite') throw new Error('ReadOnlyError'); return request(() => { map.set(k, structuredClone(v)); return k; }); },
          delete: (k) => { if (mode !== 'readwrite') throw new Error('ReadOnlyError'); return request(() => { map.delete(k); }); },
        });
        later(() => tx.oncomplete?.());
        return tx;
      },
    };
  }
  return {
    dbs,
    open(name) {
      const req = {};
      later(() => {
        if (failOpen) { req.onerror?.(); return; }
        let db = dbs.get(name);
        const fresh = !db;
        if (fresh) { db = makeDb(); dbs.set(name, db); }
        req.result = db;
        if (fresh) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

const SONG = { version: 1, audio: 'a.flac', beats: [{ t: 0.5, downbeat: true }, { t: 1, downbeat: false }], fingerprint: 'fp2_abc' };

test('miss, put, hit, delete', async () => {
  const scope = { indexedDB: fakeIndexedDB() };
  assert.equal(await getCachedSong('fp2_abc', scope), null);
  assert.equal(await putCachedSong('fp2_abc', SONG, scope), true);
  assert.deepEqual(await getCachedSong('fp2_abc', scope), SONG);
  assert.ok(scope.indexedDB.dbs.has(CACHE_DB));
  assert.equal(await getCachedSong('fp2_other', scope), null);
  assert.equal(await deleteCachedSong('fp2_abc', scope), true);
  assert.equal(await getCachedSong('fp2_abc', scope), null);
});

test('an entry from another analysis identity is a miss', async () => {
  const scope = { indexedDB: fakeIndexedDB() };
  await putCachedSong('k', SONG, scope);
  const store = scope.indexedDB.dbs.get(CACHE_DB).stores.get('songs');
  store.set('k', { ...store.get('k'), identity: 'analysis-v4/song-v1' });
  assert.equal(await getCachedSong('k', scope), null);
  assert.match(CACHE_IDENTITY, /^analysis-v5\//);
});

test('no IndexedDB, a failed open or a missing key: no cache, no throw', async () => {
  assert.equal(await getCachedSong('k', {}), null);
  assert.equal(await putCachedSong('k', SONG, {}), false);
  const failing = { indexedDB: fakeIndexedDB({ failOpen: true }) };
  assert.equal(await getCachedSong('k', failing), null);
  assert.equal(await putCachedSong('k', SONG, failing), false);
  assert.equal(await getCachedSong(null, { indexedDB: fakeIndexedDB() }), null);
  assert.equal(await putCachedSong('', SONG, { indexedDB: fakeIndexedDB() }), false);
});

/** An IndexedDB stand-in whose opens follow a script: each entry is
 *  'blocked', 'error', 'ok', or 'blocked-then-ok' (onblocked, then onsuccess
 *  on the same request). The database can be closed under the cache. */
function scriptedIndexedDB(script) {
  const later = (fn) => setTimeout(fn, 0);
  const store = new Map();
  const dbs = [];
  let opens = 0;
  function makeDb() {
    const db = {
      closed: false,
      objectStoreNames: { contains: () => true },
      createObjectStore() {},
      close() { db.closed = true; },
      transaction() {
        if (db.closed) { const e = new Error('The database connection is closing.'); e.name = 'InvalidStateError'; throw e; }
        const tx = {};
        tx.objectStore = () => ({
          get: (k) => ({ result: store.has(k) ? structuredClone(store.get(k)) : undefined }),
          put: (v, k) => { store.set(k, structuredClone(v)); return { result: k }; },
          delete: (k) => { store.delete(k); return { result: undefined }; },
        });
        later(() => tx.oncomplete?.());
        return tx;
      },
    };
    dbs.push(db);
    return db;
  }
  return {
    dbs,
    get opens() { return opens; },
    open() {
      const step = script[Math.min(opens, script.length - 1)];
      opens++;
      const req = {};
      later(() => {
        if (step === 'error') { req.onerror?.(); return; }
        if (step === 'blocked') { req.onblocked?.(); return; }
        if (step === 'blocked-then-ok') {
          req.onblocked?.();
          later(() => { req.result = makeDb(); req.onsuccess?.(); });
          return;
        }
        req.result = makeDb();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

test('regression: a blocked or failed open is not remembered; the next call opens again', async () => {
  for (const first of ['blocked', 'error']) {
    const idb = scriptedIndexedDB([first, 'ok']);
    const scope = { indexedDB: idb };
    assert.equal(await putCachedSong('k', SONG, scope), false, `${first}: the first call runs without a cache`);
    assert.equal(await putCachedSong('k', SONG, scope), true, `${first}: the second call opens and writes`);
    assert.deepEqual(await getCachedSong('k', scope), SONG);
    assert.equal(idb.opens, 2);
  }
});

test('regression: an open that succeeds after reporting blocked is kept, not leaked', async () => {
  const idb = scriptedIndexedDB(['blocked-then-ok', 'ok']);
  const scope = { indexedDB: idb };
  assert.equal(await putCachedSong('k', SONG, scope), false);
  await new Promise((r) => setTimeout(r, 5)); // the late onsuccess
  assert.equal(await putCachedSong('k', SONG, scope), true);
  assert.equal(idb.opens, 1, 'the late connection is reused');
  assert.equal(idb.dbs.length, 1);
});

test('regression: a connection closed under the cache is reopened', async () => {
  const idb = scriptedIndexedDB(['ok']);
  const scope = { indexedDB: idb };
  assert.equal(await putCachedSong('k', SONG, scope), true);
  // The browser closes the connection without telling the page (transactions
  // then throw InvalidStateError).
  idb.dbs[0].close();
  assert.deepEqual(await getCachedSong('k', scope), SONG);
  assert.equal(idb.opens, 2);
  // Another tab asks to upgrade: the cache closes its connection and the
  // next call opens a fresh one.
  idb.dbs[1].onversionchange();
  assert.equal(idb.dbs[1].closed, true);
  assert.equal(await deleteCachedSong('k', scope), true);
  assert.equal(idb.opens, 3);
  assert.equal(await getCachedSong('k', scope), null);
});
