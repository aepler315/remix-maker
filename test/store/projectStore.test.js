import test from 'node:test';
import assert from 'node:assert/strict';
import { writeZip, readZip } from '../../src/store/zip.js';
import {
  ProjectStore, uniqueName, mimeOf, isTextFile, safeFileName, songSummary, projectSummary,
  filesFromZipEntries, zipEntriesFromFiles, checkFolderFiles,
} from '../../src/store/projectStore.js';

// The IndexedDB surface ProjectStore uses: out-of-line array keys, keyPath
// stores, get/put/delete/getAll, requests that complete asynchronously in
// order, and transactions that complete once no request is pending. Blobs are
// stored by reference (as Chrome hands back an equivalent Blob); other values
// are structured-cloned. `puts` counts writes per store so tests can see what
// a save actually wrote.
function fakeIndexedDB() {
  const dbs = new Map();
  const puts = { meta: 0, files: 0, filesByKey: [] };
  const later = (fn) => setTimeout(fn, 0);
  const keyOf = (k) => JSON.stringify(k);
  const clone = (v) => (v instanceof Blob || typeof v !== 'object' ? v : structuredClone(v));
  function makeDb() {
    const stores = new Map();
    return {
      stores,
      objectStoreNames: { contains: (n) => stores.has(n) },
      createObjectStore(n, opts = {}) { stores.set(n, { keyPath: opts.keyPath ?? null, map: new Map() }); },
      close() {},
      transaction(names, mode) {
        const list = Array.isArray(names) ? names : [names];
        for (const n of list) if (!stores.has(n)) throw new Error(`NotFoundError ${n}`);
        let pending = 0, finished = false;
        const tx = { error: null };
        const settle = () => later(() => { if (!pending && !finished) { finished = true; tx.oncomplete?.(); } });
        const request = (fn) => {
          const r = {};
          pending++;
          later(() => {
            try { r.result = fn(); r.onsuccess?.(); } catch (e) { r.error = e; r.onerror?.(); tx.error = e; finished = true; tx.onerror?.(); return; }
            pending--;
            settle();
          });
          return r;
        };
        tx.objectStore = (n) => {
          if (!list.includes(n)) throw new Error('NotFoundError');
          const s = stores.get(n);
          const rw = () => { if (mode !== 'readwrite') throw new Error('ReadOnlyError'); };
          return {
            get: (k) => request(() => clone(s.map.get(keyOf(k)))),
            getAll: () => request(() => [...s.map.values()].map(clone)),
            put: (v, k) => {
              rw();
              const key = s.keyPath ? v[s.keyPath] : k;
              puts[n] = (puts[n] || 0) + 1;
              if (n === 'files') puts.filesByKey.push(key);
              return request(() => { s.map.set(keyOf(key), clone(v)); return key; });
            },
            delete: (k) => { rw(); return request(() => { s.map.delete(keyOf(k)); }); },
          };
        };
        settle();
        return tx;
      },
    };
  }
  return {
    dbs,
    puts,
    open(name) {
      const req = {};
      later(() => {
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

const SONG = { version: 1, audio: 'hyrule_castle.flac', title: 'Hyrule Castle', artist: 'Koji Kondo', beats: [{ t: 0.2, downbeat: true }, { t: 1, downbeat: false }] };
const PROJECT = { version: 1, song: 'song.json', clips: ['clip_c1.json'], events: [{ type: 'place', voice: 1, pos: 0, syllable: 'c1s1' }] };
const CLIP = { version: 1, id: 'c1', audio: 'clip1.wav', syllables: [] };
const bytes = (n, seed = 7) => Uint8Array.from({ length: n }, (_, i) => (i * seed + 3) & 0xff);

function folder(id = 'p1', extra = {}) {
  return {
    id,
    name: 'My remix',
    files: {
      'song.json': JSON.stringify(SONG),
      'project.json': JSON.stringify(PROJECT),
      'clip_c1.json': JSON.stringify(CLIP),
      'hyrule_castle.flac': new Blob([bytes(5000)], { type: 'audio/flac' }),
      'clip1.wav': new Blob([bytes(800, 3)], { type: 'audio/wav' }),
      ...extra,
    },
  };
}

test('save, list and load round-trip; list reads only meta', async () => {
  const idb = fakeIndexedDB();
  const store = new ProjectStore({ indexedDB: idb });
  const f = folder();
  const meta = await store.save(f);
  assert.equal(meta.id, 'p1');
  assert.equal(meta.name, 'My remix');
  assert.equal(meta.songTitle, 'Hyrule Castle');
  assert.equal(meta.songArtist, 'Koji Kondo');
  assert.equal(meta.clipCount, 1);
  assert.equal(meta.eventCount, 1);
  assert.equal(meta.bytes, 5800 + f.files['song.json'].length + f.files['project.json'].length + f.files['clip_c1.json'].length);
  assert.ok(meta.updatedAt > 0 && meta.createdAt === meta.updatedAt);
  const list = await store.list();
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], meta);

  const back = await new ProjectStore({ indexedDB: idb }).load('p1');
  assert.equal(back.name, 'My remix');
  assert.deepEqual(Object.keys(back.files).sort(), Object.keys(f.files).sort());
  assert.equal(back.files['project.json'], f.files['project.json']);
  assert.deepEqual(new Uint8Array(await back.files['hyrule_castle.flac'].arrayBuffer()), bytes(5000));
  assert.deepEqual(back.missing, []);
});

test('autosave writes only what changed, also after a reload', async () => {
  const idb = fakeIndexedDB();
  const store = new ProjectStore({ indexedDB: idb });
  const f = folder();
  await store.save(f);
  assert.equal(idb.puts.files, 5);
  // A cursor move: project.json changes, the audio Blobs are the same objects.
  idb.puts.filesByKey.length = 0;
  await store.save({ ...f, files: { ...f.files, 'project.json': JSON.stringify({ ...PROJECT, session: { cursor: 3 } }) } });
  assert.deepEqual(idb.puts.filesByKey, [['p1', 'project.json']]);
  // Nothing changed: no file writes at all (meta still records the save).
  idb.puts.filesByKey.length = 0;
  const m0 = (await store.list())[0];
  await new Promise((r) => setTimeout(r, 2));
  await store.save({ ...f, files: { ...f.files, 'project.json': JSON.stringify({ ...PROJECT, session: { cursor: 3 } }) } });
  assert.deepEqual(idb.puts.filesByKey, []);
  assert.ok((await store.list())[0].updatedAt > m0.updatedAt);

  // After a reload: a fresh store that loaded the folder skips the Blobs it handed out.
  const fresh = new ProjectStore({ indexedDB: idb });
  const loaded = await fresh.load('p1');
  idb.puts.filesByKey.length = 0;
  await fresh.save({ id: 'p1', name: loaded.name, files: { ...loaded.files, 'project.json': '{"version":1,"clips":[],"events":[]}' } });
  assert.deepEqual(idb.puts.filesByKey, [['p1', 'project.json']]);
  const m = (await fresh.list())[0];
  assert.equal(m.clipCount, 0);
  assert.equal(m.songTitle, 'Hyrule Castle', 'title kept when song.json was not rewritten');
});

test('a file dropped from the folder is deleted; a new one is added', async () => {
  const idb = fakeIndexedDB();
  const store = new ProjectStore({ indexedDB: idb });
  const f = folder();
  await store.save(f);
  const files = { ...f.files };
  delete files['clip1.wav'];
  files['bed.wav'] = new Blob([bytes(10)]);
  await store.save({ ...f, files });
  const back = await new ProjectStore({ indexedDB: idb }).load('p1');
  assert.ok(!('clip1.wav' in back.files));
  assert.ok('bed.wav' in back.files);
  assert.equal(idb.dbs.get('remix-maker').stores.get('files').map.size, 5);
});

test('overlapping saves do not write the same Blob twice and land in order', async () => {
  const idb = fakeIndexedDB();
  const store = new ProjectStore({ indexedDB: idb });
  const f = folder();
  const a = store.save(f);
  const b = store.save({ ...f, files: { ...f.files, 'project.json': '{"version":1,"clips":["a","b"],"events":[]}' } });
  await Promise.all([a, b]);
  const blobWrites = idb.puts.filesByKey.filter(([, n]) => n.endsWith('.flac'));
  assert.equal(blobWrites.length, 1);
  assert.equal((await store.list())[0].clipCount, 2, 'the later save wins');
});

test('remove deletes the meta and every file', async () => {
  const idb = fakeIndexedDB();
  const store = new ProjectStore({ indexedDB: idb });
  await store.save(folder('p1'));
  await store.save(folder('p2'));
  assert.equal(await store.remove('p1'), true);
  assert.equal(await store.remove('p1'), false);
  assert.deepEqual((await store.list()).map((m) => m.id), ['p2']);
  const fileKeys = [...idb.dbs.get('remix-maker').stores.get('files').map.keys()];
  assert.ok(fileKeys.every((k) => JSON.parse(k)[0] === 'p2'));
  await assert.rejects(store.load('p1'), /No project p1/);
  // Saving it again after removal writes every file (nothing is assumed stored).
  idb.puts.filesByKey.length = 0;
  await store.save(folder('p1'));
  assert.equal(idb.puts.filesByKey.length, 5);
});

test('setMeta renames and records the screen without touching the edit time', async () => {
  const store = new ProjectStore({ indexedDB: fakeIndexedDB() });
  const m = await store.save(folder());
  await new Promise((r) => setTimeout(r, 2));
  const n = await store.setMeta('p1', { lastScreen: 'editor', name: '  New name ' });
  assert.equal(n.lastScreen, 'editor');
  assert.equal(n.name, 'New name');
  assert.equal(n.updatedAt, m.updatedAt);
  assert.equal(await store.setMeta('nope', { lastScreen: 'x' }), null);
  // A later save keeps the screen and the name given at save time.
  const s = await store.save({ ...folder(), name: 'New name' });
  assert.equal(s.lastScreen, 'editor');
  assert.equal(s.createdAt, m.createdAt);
});

test('exportZip then importZip gives an equal folder under a new id', async () => {
  const idb = fakeIndexedDB();
  const store = new ProjectStore({ indexedDB: idb });
  const f = folder();
  await store.save(f);
  const zip = await store.exportZip('p1');
  assert.equal(zip.type, 'application/zip');
  const entries = await readZip(new Uint8Array(await zip.arrayBuffer()));
  assert.deepEqual(entries.map((e) => e.name), ['project.json', 'song.json', 'clip_c1.json', 'clip1.wav', 'hyrule_castle.flac']);

  const imp = await store.importZip(zip, { name: 'My remix' });
  assert.notEqual(imp.id, 'p1');
  assert.equal(imp.name, 'My remix (2)', 'a name already in the list gets a number');
  assert.deepEqual(imp.warnings, []);
  const back = await store.load(imp.id);
  for (const [name, v] of Object.entries(f.files)) {
    if (typeof v === 'string') assert.equal(back.files[name], v, name);
    else assert.deepEqual(new Uint8Array(await back.files[name].arrayBuffer()), new Uint8Array(await v.arrayBuffer()), name);
  }
  assert.equal(back.files['clip1.wav'].type, 'audio/wav');
  // Without a name, the song title names it.
  const imp2 = await store.importZip(new Uint8Array(await zip.arrayBuffer()));
  assert.equal(imp2.name, 'Hyrule Castle');
  assert.equal((await store.list()).length, 3);
});

test('importZip strips one top folder, skips junk, warns on missing clip audio, rejects non-projects', async () => {
  const store = new ProjectStore({ indexedDB: fakeIndexedDB() });
  const zip = writeZip([
    { name: 'remix/', data: new Uint8Array(0) },
    { name: 'remix/project.json', data: JSON.stringify(PROJECT) },
    { name: 'remix/song.json', data: JSON.stringify(SONG) },
    { name: 'remix/clip_c1.json', data: JSON.stringify(CLIP) },
    { name: 'remix/hyrule_castle.flac', data: bytes(100) },
    { name: 'remix/.DS_Store', data: bytes(4) },
  ]);
  const imp = await store.importZip(zip);
  assert.deepEqual(imp.files.sort(), ['clip_c1.json', 'hyrule_castle.flac', 'project.json', 'song.json']);
  assert.ok(imp.warnings.some((w) => /clip audio clip1\.wav is missing/.test(w)));
  assert.ok(imp.warnings.some((w) => /skipped 1 entry/.test(w)));

  await assert.rejects(store.importZip(writeZip([{ name: 'song.json', data: '{}' }])), /Not a Remix Maker project: project\.json is missing/);
  await assert.rejects(store.importZip(writeZip([
    { name: 'project.json', data: JSON.stringify(PROJECT) }, { name: 'song.json', data: JSON.stringify(SONG) },
  ])), /song audio hyrule_castle\.flac is missing/);
  await assert.rejects(store.importZip(bytes(64)), /Not a readable zip/);
});

test('no IndexedDB: a clear error, and the next call can retry', async () => {
  const store = new ProjectStore({ indexedDB: null });
  await assert.rejects(store.list(), /IndexedDB\) is unavailable/);
  store.idb = fakeIndexedDB();
  assert.deepEqual(await store.list(), []);
});

test('pure helpers', async () => {
  assert.equal(uniqueName('clip1.wav', ['song.json']), 'clip1.wav');
  assert.equal(uniqueName('clip1.wav', ['CLIP1.wav']), 'clip1 (2).wav');
  assert.equal(uniqueName('clip1.wav', ['clip1.wav', 'clip1 (2).wav']), 'clip1 (3).wav');
  assert.equal(uniqueName('Mix v1.2', ['Mix v1.2'], { ext: false }), 'Mix v1.2 (2)');
  assert.equal(safeFileName('C:\\music\\a:b?.wav'), 'a_b_.wav');
  assert.equal(safeFileName(''), 'file');
  assert.equal(mimeOf('x.FLAC'), 'audio/flac');
  assert.equal(mimeOf('x.mid'), 'audio/midi');
  assert.equal(mimeOf('x.bin'), '');
  assert.ok(isTextFile('clip_c1.json') && !isTextFile('clip1.wav'));
  assert.deepEqual(songSummary(JSON.stringify({ audio: 'hyrule_castle.flac' })), { songTitle: 'Hyrule Castle', songArtist: null, songFile: 'hyrule_castle.flac' });
  assert.deepEqual(songSummary('not json'), { songTitle: null, songFile: null, songArtist: null });
  assert.deepEqual(projectSummary(JSON.stringify(PROJECT)), { clipCount: 1, eventCount: 1 });

  const { files, skipped } = filesFromZipEntries([
    { name: 'a/project.json', data: new TextEncoder().encode('{"x":"é"}') },
    { name: 'a/sub/deep.wav', data: bytes(3) },
    { name: '__MACOSX/a/._project.json', data: bytes(3) },
    { name: 'a/x.wav', data: bytes(3) },
  ]);
  // __MACOSX is junk, so the remaining entries share the prefix a/.
  assert.deepEqual(Object.keys(files).sort(), ['project.json', 'x.wav']);
  assert.equal(files['project.json'], '{"x":"é"}');
  assert.deepEqual(skipped.sort(), ['__MACOSX/a/._project.json', 'a/sub/deep.wav']);

  const entries = await zipEntriesFromFiles({ 'b.wav': new Blob([bytes(4)]), 'project.json': '{}', 'c.mid': bytes(2) });
  assert.deepEqual(entries.map((e) => e.name), ['project.json', 'b.wav', 'c.mid']);
  assert.deepEqual(entries[1].data, bytes(4));

  const ok = checkFolderFiles(folder().files);
  assert.deepEqual(ok, { errors: [], warnings: [] });
  const bad = checkFolderFiles({ 'project.json': JSON.stringify({ ...PROJECT, mix: { bed_files: ['stem1.wav'] }, melody: { file: 'x.mid' } }), 'song.json': JSON.stringify(SONG), 'hyrule_castle.flac': new Blob([]) });
  assert.deepEqual(bad.errors, []);
  assert.deepEqual(bad.warnings, ['clip_c1.json is missing or not valid JSON', 'bed file stem1.wav is missing', 'MIDI file x.mid is missing']);
});

test('save records the caller\'s snapshot time (default: the commit time) for the unload journal', async () => {
  const store = new ProjectStore({ indexedDB: fakeIndexedDB() });
  const m1 = await store.save(folder());
  assert.equal(m1.snapshotAt, m1.updatedAt);
  const m2 = await store.save({ ...folder(), snapshotAt: 12345 });
  assert.equal(m2.snapshotAt, 12345);
  assert.ok(m2.updatedAt >= m1.updatedAt);
  assert.equal((await store.load('p1')).meta.snapshotAt, 12345);
});
