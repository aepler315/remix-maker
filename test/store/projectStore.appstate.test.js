// AppState persistence against a ProjectStore-shaped fake: the flush of an
// outgoing project on load(), the autosave maximum wait, and which state
// changes keep the placement loop's undo history.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppState, folderTextFiles, applyJournal } from '../../src/ui/state.js';
import { createProject } from '../../src/core/project.js';
import { shiftGrid } from '../../src/core/gridEdit.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FX = path.join(ROOT, 'fixtures');
const HAVE_FX = fs.existsSync(path.join(FX, 'hyrule_castle.song.json')) && fs.existsSync(path.join(FX, 'clip_c1.json'));
const fx = (name) => JSON.parse(fs.readFileSync(path.join(FX, name), 'utf8'));

// A tiny song and clip, so these tests need no fixtures.
function miniSong() {
  const beats = Array.from({ length: 33 }, (_, i) => ({ t: +(i * 0.5).toFixed(3), downbeat: i % 4 === 0 }));
  return {
    title: 'Mini', audio: 'mini.wav', sample_rate: 44100, duration_s: 16.5, bpm: 120, beats,
    sections: [{ label: 'A', start_beat: 0, end_beat: 16 }, { label: 'B', start_beat: 16, end_beat: 32 }],
    chords: [], melody: [], key: { tonic: 'C', scale: 'major', confidence: 0.8 }, grid_verified: false,
  };
}
function miniClip(id = 'c1', n = 4) {
  return {
    id, audio: `${id}.wav`, sample_rate: 44100, duration_s: n * 0.25, transcript: 'one two three four',
    syllables: Array.from({ length: n }, (_, i) => ({ id: `${id}s${i + 1}`, label: `s${i + 1}`, kind: 'word', start: i * 0.25, end: (i + 1) * 0.25, anchor: i * 0.25 + 0.05 })),
  };
}
const buf = { numberOfChannels: 1, length: 16, sampleRate: 44100, duration: 16 / 44100, getChannelData: () => new Float32Array(16) };

/** A store that records every save; `fail(id)` makes saves of that id reject. */
function fakeStore() {
  const saves = [];
  const failing = new Set();
  return {
    saves,
    fail(id) { failing.add(id); },
    async save(folder) {
      await new Promise((r) => setTimeout(r, 2));
      if (failing.has(folder.id)) throw new Error(`disk full (${folder.id})`);
      saves.push({ id: folder.id, at: Date.now(), events: JSON.parse(folder.files['project.json']).events.length });
      return {};
    },
  };
}

function openProject(state, id, { clips = [miniClip()] } = {}) {
  state.load({
    folder: { id, name: `Project ${id}` }, files: {}, song: miniSong(),
    clips: clips.map((json) => ({ json, buffer: buf })),
    project: createProject({ clipFiles: clips.map((c) => `clip_${c.id}.json`), clipIds: clips.map((c) => c.id) }),
    songBuffer: buf,
  });
}

const settle = (state) => state._saveChain.then(() => new Promise((r) => setTimeout(r, 5)));

test('load() writes the unsaved edits of the project it replaces', async () => {
  const state = new AppState();
  const store = fakeStore();
  state.services.store = store;
  openProject(state, 'A');
  for (let i = 0; i < 5; i++) state.act('placeNext');
  // A starved autosave timer (a long main-thread stall) is the case that lost edits.
  clearTimeout(state._saveTimer);
  assert.equal(state.dirty, true);
  const savedEvents = [];
  state.addEventListener('saved', (e) => savedEvents.push(e.detail.id));
  openProject(state, 'B');
  assert.equal(state.folder.id, 'B');
  assert.equal(state.dirty, false, 'the new project is clean');
  await settle(state);
  const a = store.saves.filter((s) => s.id === 'A');
  assert.equal(a.length, 1, 'A was written once');
  assert.equal(a[0].events, 5, 'with all five placements');
  assert.equal(store.saves.some((s) => s.id === 'B'), false, 'B is not written: it has no changes');
  assert.deepEqual(savedEvents, ['A']);
  assert.equal(state.saving, false);
  assert.equal(state.dirty, false, "A's save does not touch B's dirty flag");
});

test('a failed flush of the outgoing project is reported without marking the new one failed', async () => {
  const state = new AppState();
  const store = fakeStore();
  store.fail('A');
  state.services.store = store;
  openProject(state, 'A');
  state.act('placeNext');
  clearTimeout(state._saveTimer);
  const failed = [];
  state.addEventListener('savefailed', (e) => failed.push({ id: e.detail.id, name: e.detail.name }));
  openProject(state, 'B');
  await settle(state);
  assert.deepEqual(failed, [{ id: 'A', name: 'Project A' }]);
  assert.equal(state.saveError, null, 'B shows no save error');
  assert.equal(state.saving, false);
});

test('a clean project is not written again on load()', async () => {
  const state = new AppState();
  const store = fakeStore();
  state.services.store = store;
  openProject(state, 'A');
  openProject(state, 'B');
  await settle(state);
  assert.equal(store.saves.length, 0);
});

test('close() does not write the project (deleting it must not bring it back)', async () => {
  const state = new AppState();
  const store = fakeStore();
  state.services.store = store;
  openProject(state, 'A');
  state.act('placeNext');
  state.close();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(store.saves.length, 0);
});

test('autosave fires within the maximum wait while edits never pause', async () => {
  const state = new AppState();
  const store = fakeStore();
  state.services.store = store;
  state.autosaveMs = 120;
  state.autosaveMaxWaitMs = 300;
  openProject(state, 'A', { clips: [miniClip('c1', 64)] });
  const t0 = Date.now();
  // One placement every 60 ms (faster than the 120 ms debounce) for 1 s.
  await new Promise((resolve) => {
    const iv = setInterval(() => {
      state.act('placeNext');
      if (Date.now() - t0 >= 1000) { clearInterval(iv); resolve(); }
    }, 60);
  });
  const during = store.saves.filter((s) => s.at - t0 < 1000);
  assert.ok(during.length >= 2, `saves while placing: ${during.length}`);
  const times = [t0, ...during.map((s) => s.at)];
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] < 300 + 150, `gap ${times[i] - times[i - 1]} ms`);
  await new Promise((r) => setTimeout(r, 250));
  await settle(state);
  assert.equal(state.dirty, false, 'the last edits are saved after the pause');
  assert.equal(store.saves.at(-1).events, state.project.events.length);
});

test('a single edit still waits for the idle debounce', async () => {
  const state = new AppState();
  const store = fakeStore();
  state.services.store = store;
  state.autosaveMs = 150;
  state.autosaveMaxWaitMs = 1000;
  openProject(state, 'A');
  state.act('placeNext');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(store.saves.length, 0, 'not before the debounce');
  await new Promise((r) => setTimeout(r, 150));
  await settle(state);
  assert.equal(store.saves.length, 1);
  assert.equal(state.dirty, false);
});

test('new sections or beats keep the undo history', () => {
  const state = new AppState();
  openProject(state, 'A');
  for (let i = 0; i < 3; i++) state.act('placeNext');
  state.setSongField('sections', [{ label: 'A', start_beat: 0, end_beat: 8 }, { label: 'B', start_beat: 8, end_beat: 32 }]);
  assert.equal(state.loop.canUndo, true);
  assert.equal(state.loop.sections.length, 2);
  assert.equal(state.loop.sections[0].end_beat, 8, 'the loop reports against the new sections');
  const beats = state.song.beats.map((b) => ({ ...b, t: b.t + 0.01 }));
  state.setSongField('beats', beats);
  assert.equal(state.loop.grid, state.grid, 'the loop uses the new grid');
  assert.equal(state.loop.canUndo, true);
  const change = state.act('undo');
  assert.equal(change.message, 'Undo place');
  assert.equal(state.project.events.length, 2);
  assert.equal(state.loop.cursor, 2, 'the cursor steps back');
});

test('a slice edit that keeps the syllable ids keeps the undo history', () => {
  const state = new AppState();
  openProject(state, 'A');
  for (let i = 0; i < 3; i++) state.act('placeNext');
  const json = structuredClone(state.clipById('c1').json);
  json.syllables[1].start += 0.02; // a moved cut
  json.syllables[2].label = 'three';
  state.setClipJson(json);
  assert.equal(state.loop.canUndo, true);
  assert.equal(state.loop.pointerSyllable('c1').id, 'c1s4', 'the pointer survives');
  assert.equal(state.loop.syllable('c1s3').label, 'three', 'the loop sees the new json');
  state.act('undo');
  assert.equal(state.project.events.length, 2);
  assert.equal(state.loop.pointerSyllable('c1').id, 'c1s3');
});

test('renumbered slices, a new clip and a grid remap drop the history (documented contract)', () => {
  let state = new AppState();
  openProject(state, 'A');
  for (let i = 0; i < 3; i++) state.act('placeNext');
  const json = structuredClone(state.clipById('c1').json);
  json.syllables = json.syllables.slice(0, 3).map((s, i) => ({ ...s, id: `c1s${i + 1}` }));
  json.syllables.push({ ...json.syllables[2], id: 'c1s4', start: 0.75, end: 0.9, anchor: 0.8 });
  json.syllables.push({ ...json.syllables[2], id: 'c1s5', start: 0.9, end: 1.0, anchor: 0.92 });
  state.setClipJson(json);
  assert.equal(state.loop.canUndo, false, 'renumbered: old entries would name missing syllables');

  state = new AppState();
  openProject(state, 'A');
  state.act('placeNext');
  state.addClip({ json: miniClip('c2'), buffer: buf });
  assert.equal(state.loop.canUndo, false, 'a new clip: undo would restore voices from before it');
  assert.equal(state.loop.clipVoices.c2, 2, 'the new clip gets the next voice');

  state = new AppState();
  openProject(state, 'A');
  state.act('placeNext');
  state.applyGridEdit(shiftGrid(state.song.beats, 0.01));
  assert.equal(state.loop.canUndo, false, 'grid edits are undone on the grid screen');
});

test('folderTextFiles writes what textFiles() writes for the same project', () => {
  const state = new AppState();
  openProject(state, 'A');
  state.act('placeNext');
  const a = state.textFiles();
  const b = folderTextFiles({ song: state.song, project: state.project, clips: state.clips });
  assert.deepEqual(Object.keys(b).sort(), ['clip_c1.json', 'project.json', 'song.json']);
  assert.deepEqual(b, a);
});

test('the fixture project keeps its history across an unchanged slice edit', { skip: !HAVE_FX && 'fixtures missing' }, () => {
  const state = new AppState();
  state.load({
    folder: null, song: fx('hyrule_castle.song.json'), clips: [{ json: fx('clip_c1.json'), buffer: buf }],
    project: createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] }), songBuffer: buf,
  });
  for (let i = 0; i < 3; i++) state.act('placeNext');
  state.setClipJson(structuredClone(state.clipById('c1').json));
  assert.deepEqual(state.loop.history, ['place', 'place', 'place']);
  state.setSongField('sections', state.song.sections);
  assert.equal(state.act('undo').message, 'Undo place');
});

// ---- autosave retry and the unload journal (review findings) ----------------

function memoryStorage() {
  const m = new Map();
  return {
    m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
}

test('a failed autosave retries on its own and clears dirty once storage recovers', async () => {
  const store = fakeStore();
  const state = new AppState();
  state.services.store = store;
  state.journalStorage = memoryStorage();
  state.autosaveMs = 5;
  state.saveRetryMs = [20, 40];
  openProject(state, 'A');
  store.fail('A');
  state.act('placeNext');
  await new Promise((r) => setTimeout(r, 15));
  await settle(state);
  assert.equal(state.dirty, true);
  assert.ok(state.saveError, 'the failure is recorded');
  assert.equal(store.saves.length, 0);
  // Storage recovers; no further edit is made.
  store.save = (async (folder) => {
    await new Promise((r) => setTimeout(r, 2));
    store.saves.push({ id: folder.id, events: JSON.parse(folder.files['project.json']).events.length });
    return {};
  });
  await new Promise((r) => setTimeout(r, 120));
  await settle(state);
  assert.equal(store.saves.length, 1, 'the retry saved');
  assert.equal(store.saves[0].events, 1);
  assert.equal(state.dirty, false);
  assert.equal(state.saveError, null);
  assert.equal(state._saveFailures, 0);
});

test('retries back off and stop when the project is closed', async () => {
  let attempts = 0;
  const state = new AppState();
  state.services.store = { async save() { attempts++; throw new Error('quota'); } };
  state.journalStorage = memoryStorage();
  state.autosaveMs = 5;
  state.saveRetryMs = [15, 30];
  openProject(state, 'A');
  state.act('placeNext');
  await new Promise((r) => setTimeout(r, 100));
  await settle(state);
  const before = attempts;
  // 1 autosave + retries at +15, +30, +30 ms...: a loaded CPU may run fewer.
  assert.ok(before >= 2 && before <= 6, `retried with backoff (${before} attempts in 100 ms)`);
  state.close();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(attempts, before, 'no retry after close()');
});

test('the journal holds the unsaved text files and is dropped by the save that catches up', async () => {
  const store = fakeStore();
  const ls = memoryStorage();
  const state = new AppState();
  state.services.store = store;
  state.journalStorage = ls;
  state.autosaveMs = 10000;
  openProject(state, 'A');
  state.act('placeNext');
  state.act('placeNext');
  assert.equal(state.writeJournal(), true);
  const j = state.readJournal('A');
  assert.ok(j && typeof j.at === 'number');
  assert.deepEqual(Object.keys(j.files).sort(), ['clip_c1.json', 'project.json', 'song.json']);
  assert.equal(JSON.parse(j.files['project.json']).events.length, 2);
  // A save that started before a newer edit does not drop the journal.
  const p = state.saveNow();
  state.act('placeNext');
  await p;
  assert.ok(state.readJournal('A'), 'kept: the store is still behind');
  await state.saveNow();
  assert.equal(state.readJournal('A'), null, 'dropped once the store caught up');
  assert.equal(ls.m.size, 0);
});

test('writeJournal reports a failed write (quota), so the leave prompt stays', () => {
  const state = new AppState();
  state.journalStorage = { setItem() { throw new Error('QuotaExceededError'); }, getItem: () => null, removeItem() {} };
  openProject(state, 'A');
  state.act('placeNext');
  assert.equal(state.writeJournal(), false);
  state.journalStorage = null;
  assert.equal(state.writeJournal(), false);
});

test('save() passes its snapshot time; a stale journal is never replayed over a newer save', async () => {
  const store = fakeStore();
  const seen = [];
  const orig = store.save;
  store.save = (folder) => { seen.push(folder.snapshotAt); return orig(folder); };
  const state = new AppState();
  state.services.store = store;
  state.journalStorage = memoryStorage();
  state.autosaveMs = 10000;
  openProject(state, 'A');
  state.act('placeNext');
  const t0 = Date.now();
  await state.saveNow();
  assert.ok(Number.isFinite(seen[0]) && seen[0] >= t0 - 1, 'snapshotAt sent with the save');

  const text = (events) => JSON.stringify({ events: Array.from({ length: events }, () => ({})) });
  const stored = () => ({ files: { 'project.json': text(5), 'song.json': 'S', 'clip_c2.json': 'C2', 'a.wav': new Blob(['x']) }, meta: { snapshotAt: 2000, updatedAt: 2100 }, missing: ['c3.wav'] });
  // Older than the store's snapshot (kept while saves raced edits, then a crash): skipped.
  let f = stored();
  assert.equal(applyJournal(f, { at: 1500, files: { 'project.json': text(3), 'song.json': 'S' } }), false);
  assert.equal(f.files['project.json'], text(5));
  // Newer: its text files win, a text file it lacks goes, audio stays.
  f = stored();
  assert.equal(applyJournal(f, { at: 2500, files: { 'project.json': text(7), 'song.json': 'S2', 'c3.wav': 'not text?' } }), true);
  assert.equal(f.files['project.json'], text(7));
  assert.equal(f.files['song.json'], 'S2');
  assert.ok(!('clip_c2.json' in f.files), 'a clip json dropped after the save stays dropped');
  assert.ok(f.files['a.wav'] instanceof Blob);
  // The same snapshot (journal then save at unload) replays harmlessly; old meta falls back to updatedAt.
  f = stored(); delete f.meta.snapshotAt;
  assert.equal(applyJournal(f, { at: 2100, files: { 'project.json': text(5) } }), true);
  assert.equal(applyJournal(stored(), null), false);
  assert.equal(applyJournal(stored(), { at: 3000, files: {} }), false, 'a journal without project.json is ignored');
});
