// AppState: the one place the open project lives in the browser.
//
// Screens never mutate song/clips/project directly. They call a method here,
// which mutates, emits a typed event, and marks the project dirty for
// autosave. Screens subscribe to the events they draw. Everything heavy
// (render plan, melody notes, peaks) is derived lazily and invalidated by
// the events that change its inputs.
//
// Events (CustomEvent, detail in parentheses):
//   loaded    (null)            a project was opened or created
//   song      ({ reason })      song.json changed (grid edit, sections, chords, verify flag)
//   clips     ({ clipId })      a clip json was replaced (slice edits); a syllable's
//                               semitone tick sends { clipId, syllableId, reason: 'transpose',
//                               transpose_st } with the same json object, edited in place
//   events    (Change)          placements/rests changed (loop action, edit, undo)
//   session   (state)           cursor / pointer / step / clip / voice changed
//   project   ({ key })         defaults or melody settings changed
//   mix       (mix)             bed / gains / ducking changed
//   bed       (null)            the bed audio changed
//   screen    ({ name })        the visible screen changed
//   plan      (plan)            the render plan was recomputed
//   saving    ({ id })          a save started (id: the folder being written)
//   saved     ({ at, id })      a save finished; id may be a project that is no longer open
//   savefailed({ error, id, name }) a save failed (the open project stays dirty)
//   closed    (null)            the open project was closed (deleted, or home)

import { BeatGrid } from '../core/grid.js';
import { parseProject, serializeProject, clipIdOf, remapEvent, transposeSt } from '../core/project.js';
import { sliceOf, syllablesIn } from '../core/slices.js';
import { snapSpans } from '../core/gridEdit.js';
import { tempoCurve } from '../analysis/songJson.js';
import { PlacementLoop } from '../core/loop.js';
import { buildRenderPlan } from '../core/renderPlan.js';
import { detectedMelody } from '../core/melody.js';
import { midiMelody } from '../analysis/midi.js';

const PERSISTED = new Set(['song', 'clips', 'events', 'session', 'project', 'mix', 'bed']);
const AUTOSAVE_MS = 1200;
// The debounce alone never fires while the user keeps placing on the beat
// (a key every 0.5-0.9 s); a crash would then lose the whole run. A save at
// most this long after the first unsaved change bounds the loss. A save
// rewrites only project.json (16-21 ms with 2,800 events).
const AUTOSAVE_MAX_WAIT_MS = 4000;
// A failed autosave retries on its own after these delays (the last repeats),
// so storage that recovers is caught up without another edit.
const SAVE_RETRY_MS = [2000, 5000, 15000];
const JOURNAL_PREFIX = 'remix-maker:journal:';

function defaultJournalStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

export class AppState extends EventTarget {
  constructor() {
    super();
    /** { id, name } of the open project folder, or null */
    this.folder = null;
    /** Audio and MIDI files of the folder by name: { 'hyrule_castle.flac': Blob, ... } */
    this.files = {};
    this.song = null;
    this.grid = null;
    /** Decoded song (AudioBuffer). The bed defaults to it. */
    this.songBuffer = null;
    /** Decoded instrumental/stem bed (AudioBuffer) or null. */
    this.bedBuffer = null;
    /** [{ json: clip json, buffer: AudioBuffer, mono: Float32Array }] in project order */
    this.clips = [];
    this.project = null;
    this.loop = null;
    /** { name, parsed } of a loaded MIDI file, or null */
    this.midi = null;
    /** Visible section index pair in the editor, and other cross-screen view state. */
    this.view = { screen: 'home', section: 0 };
    /** Set by app.js: { store, fit, renderer, preview, transport } */
    this.services = {};
    this._plan = null;
    this._melody = undefined;
    this._saveTimer = null;
    this.dirty = false;
    /** True while a save is in flight. */
    this.saving = false;
    /** The last save error, cleared by the next successful save. */
    this.saveError = null;
    // Bumped by every change: a save only clears `dirty` when nothing
    // changed while it was writing.
    this._rev = 0;
    this._saveChain = Promise.resolve();
    /** Autosave idle debounce and its maximum wait (ms); instance fields so tests can shorten them. */
    this.autosaveMs = AUTOSAVE_MS;
    this.autosaveMaxWaitMs = AUTOSAVE_MAX_WAIT_MS;
    // When the oldest change not yet in a save snapshot was made (null: none).
    this._dirtySince = null;
    /** Retry delays after a failed save (ms); an instance field so tests can shorten it. */
    this.saveRetryMs = SAVE_RETRY_MS;
    this._saveFailures = 0;
    /**
     * Synchronous key-value storage for the unload journal (localStorage in
     * the browser); tests pass a stand-in, null disables it.
     */
    this.journalStorage = defaultJournalStorage();
  }

  emit(type, detail = null) {
    if (type === 'events' || type === 'song' || type === 'clips' || type === 'project') this._plan = null;
    if (type === 'song' || type === 'project') this._melody = undefined;
    this.dispatchEvent(new CustomEvent(type, { detail }));
    if (PERSISTED.has(type)) this.markDirty();
  }

  /** subscribe(['events', 'song'], fn) → remover. fn(detail, type). */
  subscribe(types, fn) {
    const list = Array.isArray(types) ? types : [types];
    const handlers = list.map((t) => { const h = (e) => fn(e.detail, t); this.addEventListener(t, h); return [t, h]; });
    return () => handlers.forEach(([t, h]) => this.removeEventListener(t, h));
  }

  get isOpen() { return !!(this.song && this.project); }

  /**
   * Install a whole project. clips: [{ json, buffer }]. Builds the grid and
   * the placement loop (restoring project.session) and emits `loaded`.
   * Unsaved edits of the project it replaces are written first: saveNow
   * snapshots synchronously, so no caller (a create finishing in the
   * background, an e2e seed) can drop them.
   */
  load({ folder, files = {}, song, clips, project, songBuffer, bedBuffer = null, midi = null }) {
    if (this.dirty && this.folder && this.services.store) this.saveNow().catch(() => {});
    this.folder = folder;
    this.files = { ...files };
    this.song = song;
    this.grid = new BeatGrid(song.beats);
    this.songBuffer = songBuffer;
    this.bedBuffer = bedBuffer;
    this.clips = clips.map((c) => ({ ...c, mono: c.mono || monoOf(c.buffer) }));
    this.project = typeof project === 'string' ? parseProject(project) : parseProject(project);
    this.midi = midi;
    this._rebuildLoop();
    this._plan = null;
    this._melody = undefined;
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    this._saveFailures = 0;
    this._dirtySince = null;
    this.dirty = false;
    this.saveError = null;
    this.view = { ...this.view, section: 0 };
    this.emit('loaded');
  }

  /**
   * Forget the open project (after deleting it, or to start another). A
   * pending autosave is cancelled, so a deleted project is never written back.
   */
  close() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    this._saveFailures = 0;
    this.folder = null;
    this.files = {};
    this.song = null;
    this.grid = null;
    this.songBuffer = null;
    this.bedBuffer = null;
    this.clips = [];
    this.project = null;
    this.loop = null;
    this.midi = null;
    this._plan = null;
    this._melody = undefined;
    this._dirtySince = null;
    this.dirty = false;
    this.saveError = null;
    this.view = { screen: this.view.screen, section: 0 };
    this.dispatchEvent(new CustomEvent('closed', { detail: null }));
  }

  _rebuildLoop() {
    const end = this._songEndPos();
    this.loop = PlacementLoop.fromSession
      ? PlacementLoop.fromSession({ project: this.project, clips: this.clipJsons, grid: this.grid, sections: this.song.sections, session: this.project.session, end })
      : new PlacementLoop({ project: this.project, clips: this.clipJsons, grid: this.grid, sections: this.song.sections, end });
  }

  /** The song's end in beats, the loop cursor's upper bound: grid.posAt of
   *  song.duration_s (or the decoded song's length), else the last beat (the
   *  editor's songEndPos rule). */
  _songEndPos() {
    const g = this.grid;
    if (!g) return Infinity;
    const d = this.song?.duration_s || this.songBuffer?.duration;
    if (Number.isFinite(d) && d > 0) {
      const p = g.posAt(d);
      if (Number.isFinite(p)) return Math.max(0, p);
    }
    return Number.isFinite(g.lastPos) ? Math.max(0, g.lastPos) : Infinity;
  }

  get clipJsons() { return this.clips.map((c) => c.json); }
  clipById(id) { return this.clips.find((c) => c.json.id === id) || null; }
  syllableById(sid) {
    const clip = this.clipById(clipIdOf(sid));
    return clip ? sliceOf(clip.json, sid) : null;
  }
  get sections() { return this.song?.sections || []; }

  /** Notes Melody mode reads: from the loaded MIDI with the project's
   *  alignment, or the detected melody, or null. Cached until song/project change. */
  get melodyNotes() {
    if (this._melody !== undefined) return this._melody;
    const m = this.project?.melody;
    let notes = null;
    if (m?.source === 'midi' && this.midi?.parsed) {
      notes = midiMelody(this.midi.parsed, { track: m.track, offsetBeats: m.offset_beats, beatScale: m.beat_scale, chordPick: m.chord_pick });
    } else if (m?.source === 'detected' && this.song) {
      notes = detectedMelody(this.song);
    }
    this._melody = notes;
    return notes;
  }

  /** The render plan for the whole project (recomputed lazily). */
  get plan() {
    if (!this._plan && this.isOpen) {
      this._plan = buildRenderPlan({ project: this.project, song: this.song, clips: this.clipJsons, grid: this.grid, melodyNotes: this.melodyNotes });
      this.dispatchEvent(new CustomEvent('plan', { detail: this._plan }));
    }
    return this._plan;
  }

  // ---- Placement loop ----------------------------------------------------

  /**
   * Run a PlacementLoop action by name ('placeNext', 'repeat', 'rest', 'fullStop',
   * 'hold', 'pick', 'skip', 'undo', 'redo', 'setCursor', 'halveStep', 'doubleStep',
   * 'toggleTriplet', 'setStep', 'switchClip', 'setVoice'). Emits `events` when
   * the event list changed and `session` always. Returns the loop's result.
   */
  act(action, ...args) {
    const fn = this.loop?.[action];
    if (typeof fn !== 'function') throw new Error(`Unknown loop action ${action}`);
    const change = fn.apply(this.loop, args);
    if (change && (change.added?.length || change.removed?.length)) this.emit('events', change);
    this.project.session = this.loop.toSession();
    this.emit('session', this.loop.state);
    return change;
  }

  /** An undoable editor command over the event list (drag, delete, swap,
   *  override, propagation). fn(project) mutates through core/project.js. */
  edit(label, fn) {
    const change = this.loop.applyEdit(label, fn);
    if (change && (change.added?.length || change.removed?.length)) this.emit('events', change);
    this.project.session = this.loop.toSession();
    this.emit('session', this.loop.state);
    return change;
  }

  // ---- Song --------------------------------------------------------------

  /**
   * Apply a grid correction from core/gridEdit.js ({ beats, mapPos }).
   * mapPos re-maps every beat position in the song (sections, chords, key
   * regions, melody) and in the project (events, cursor) so nothing moves
   * musically. Identity maps skip the work. After a real map, sections,
   * chords and key regions are snapped back onto whole beats (gridEdit
   * snapSpans; sections re-tile 0..last beat), and event holds keep their
   * musical end (remapEvent). song.tempo_curve is recomputed from the new
   * beats on every call.
   *
   * The loop is rebuilt, which drops its undo history, on purpose: history
   * entries hold positions from before the remap, so undoing one afterwards
   * would remove whatever now sits at the old position. The grid screen keeps
   * its own undo stack for grid edits; its remapWith() only calls this method
   * and makes no event edit of its own.
   */
  applyGridEdit({ beats, mapPos = null }, reason = 'grid') {
    const map = mapPos && !isIdentity(mapPos, this._gridProbePoints()) ? mapPos : null;
    if (map) {
      const span = (o) => ({ ...o, start_beat: map(o.start_beat), end_beat: map(o.end_beat) });
      this.song.sections = this.song.sections.map(span);
      this.song.chords = this.song.chords.map(span);
      this.song.melody = (this.song.melody || []).map(span);
      if (this.song.key_regions) this.song.key_regions = this.song.key_regions.map(span);
      // Back on whole beats for every caller (ARCHITECTURE "Sections"): sections
      // tile beat 0 to the last beat of the new grid; melody notes keep their moments.
      this.song.sections = snapSpans(this.song.sections, { tile: true, start: 0, end: beats.length - 1 });
      this.song.chords = snapSpans(this.song.chords);
      if (this.song.key_regions) this.song.key_regions = snapSpans(this.song.key_regions);
      // remapEvent keeps a hold's musical end (halve/double rescale it).
      this.project.events = this.project.events.map((e) => remapEvent(e, map));
      this.project.events.sort((a, b) => a.pos - b.pos || a.voice - b.voice);
      if (this.project.session) this.project.session.cursor = map(this.project.session.cursor ?? 0);
    }
    this.song.beats = beats;
    this.song.tempo_curve = tempoCurve(beats);
    this.grid = new BeatGrid(beats);
    this._rebuildLoop();
    this.emit('song', { reason });
    if (map) this.emit('events', { added: [], removed: [], audition: null, message: 'grid remapped' });
  }

  /** Every position applyGridEdit's map could move. */
  _gridProbePoints() {
    const pts = [0];
    // A hold's end is probed too: a map that moves only a hold's end is not
    // the identity, and remapEvent must rescale that hold.
    for (const e of this.project?.events || []) {
      pts.push(e.pos);
      if (e.hold > 0) pts.push(e.pos + e.hold);
    }
    if (this.project?.session) pts.push(this.project.session.cursor ?? 0);
    for (const k of ['sections', 'chords', 'melody', 'key_regions']) {
      for (const o of this.song?.[k] || []) pts.push(o.start_beat, o.end_beat);
    }
    return pts;
  }

  /** Change the section the editor shows. Emits 'view', so the renderer
   *  re-prioritises the current and next section at once. */
  setViewSection(index) {
    if (this.view.section === index) return;
    this.view.section = index;
    this.emit('view', { section: index });
  }

  /**
   * Set one song.json field. New beats or sections only change what the loop
   * reports against: positions are in beats, so the undo history stays valid
   * and is kept. (applyGridEdit, setClipJson and addClip still rebuild the
   * loop and drop the history; see their comments.)
   */
  setSongField(key, value) {
    this.song[key] = value;
    if (key === 'beats') { this.grid = new BeatGrid(value); this.song.tempo_curve = tempoCurve(value); }
    if ((key === 'beats' || key === 'sections' || key === 'duration_s') && this.loop) this.loop.setGrid(this.grid, this.song.sections, this._songEndPos());
    this.emit('song', { reason: key });
  }

  // ---- Clips -------------------------------------------------------------

  /**
   * Replace one clip's json (slice editor). Keeps the decoded audio.
   * A slice edit that keeps every syllable id (moved cuts or anchors, new
   * labels) keeps the undo history. One that renumbers the syllables
   * rebuilds the loop and drops it: older entries name syllables that no
   * longer exist, and the clips screen relies on the rebuild to drop its
   * 'Follow renumbered slices' edit.
   */
  setClipJson(json) {
    const c = this.clipById(json.id);
    if (!c) throw new Error(`No clip ${json.id}`);
    const sameIds = sameSyllableIds(c.json, json);
    c.json = json;
    if (sameIds && this.loop) this.loop.setClips(this.clipJsons);
    else this._rebuildLoop();
    this.emit('clips', { clipId: json.id });
  }

  /**
   * Add a decoded clip with its (possibly empty) json; it gets the next voice.
   * The loop is rebuilt and its history dropped: an undo would restore
   * voice and pointer maps from before the clip existed, and the new clip
   * would fall back to voice 1 and overwrite clip 1's placements.
   */
  addClip({ json, buffer, file = null, fileName = null }) {
    this.clips.push({ json, buffer, mono: monoOf(buffer) });
    if (file && fileName) this.files[fileName] = file;
    const name = `clip_${json.id}.json`;
    if (!this.project.clips.includes(name)) this.project.clips.push(name);
    const s = this.project.session;
    if (s) {
      s.clip_voices = { ...(s.clip_voices || {}) };
      if (!s.clip_voices[json.id]) s.clip_voices[json.id] = Math.max(0, ...Object.values(s.clip_voices)) + 1;
      s.pointers = { ...(s.pointers || {}), [json.id]: s.pointers?.[json.id] ?? 0 };
      s.active_clip = s.active_clip ?? json.id;
    }
    this._rebuildLoop();
    this.emit('clips', { clipId: json.id });
  }

  /**
   * Set a syllable's default semitone ticks (clip json
   * `syllables[i].transpose_st`, owner decision 2026-12-18): every placement
   * of the syllable is shifted by it on top of its pitch target and its own
   * placement tick. `st` is clamped to a whole number within
   * ±TRANSPOSE_MAX_ST (24); 0 removes the field.
   *
   * One undo step in the editor's history (Ctrl+Z / Backspace), recorded as a
   * loop edit with hooks, since the value lives in the clip json and not in
   * the event list. The clip json object keeps its identity (the syllable is
   * edited in place), so the Clips screen's slice history survives. Emits
   * `clips` with { clipId, syllableId, reason: 'transpose', transpose_st }
   * on the change and again on its undo and redo, which drops the render plan:
   * the next plan gives the syllable's placements their new shift, and only
   * those entries get a new fit job key (fitJobKey includes the semitones), so
   * only they refit.
   * @param {string} clipId
   * @param {string} syllableId
   * @param {number} st
   * @returns {{ clipId: string, syllableId: string, from: number, to: number, placements: number }|null}
   *   null when nothing changed (the same value); placements = how many events place the syllable
   */
  setSyllableTranspose(clipId, syllableId, st) {
    const c = this.clipById(clipId);
    if (!c) throw new Error(`No clip ${clipId}`);
    // A word's tick goes to every syllable in it.
    const find = () => syllablesIn(this.clipById(clipId)?.json, syllableId);
    const syl = this.syllableById(syllableId);
    if (!syl) throw new Error(`No syllable ${syllableId} in clip ${clipId}`);
    const from = transposeSt(syl.transpose_st), to = transposeSt(st);
    const old = find().map((x) => x.transpose_st);
    if (old.every((v) => transposeSt(v) === to && (v === undefined || v === to))) return null;
    const apply = (v, each = null) => {
      const list = find();
      if (!list.length) return;
      list.forEach((x, i) => { const n = each ? transposeSt(each[i]) : v; if (n) x.transpose_st = n; else delete x.transpose_st; });
      this.emit('clips', { clipId, syllableId, reason: 'transpose', transpose_st: v });
    };
    const label = `syllable ${syl.label || syllableId} ${to > 0 ? '+' : ''}${to} st`;
    if (this.loop) {
      this.loop.applyEdit(label, () => {}, { undo: () => apply(from, old), redo: () => apply(to) });
      this.project.session = this.loop.toSession();
    }
    apply(to);
    if (this.loop) this.emit('session', this.loop.state);
    const placements = (this.project?.events || []).filter((e) => e.type === 'place' && e.syllable === syllableId).length;
    return { clipId, syllableId, from, to, placements };
  }

  // ---- Project settings --------------------------------------------------

  setDefaults(patch) {
    Object.assign(this.project.defaults, patch);
    this.emit('project', { key: 'defaults' });
  }

  setMelody(patch) {
    Object.assign(this.project.melody, patch);
    this.emit('project', { key: 'melody' });
  }

  setMidi(midi) {
    const prev = this.midi?.name;
    this.midi = midi;
    if (midi?.name && midi.file) this.files[midi.name] = midi.file;
    // A replaced MIDI leaves the folder (and the zip) with it, unless the song
    // or a clip happens to use the same file name.
    if (prev && prev !== midi?.name && prev !== this.song?.audio
        && !this.clips.some((c) => c.json.audio === prev)) delete this.files[prev];
    this.emit('project', { key: 'midi' });
  }

  setMix(patch) {
    const bedBefore = this.bedOrSong;
    // A new object, so a reader holding the old one keeps a consistent snapshot.
    this.project.mix = { ...this.project.mix, ...patch };
    // Switching mix.bed between 'song' and 'file' swaps the backing audio.
    if (this.bedOrSong !== bedBefore) this.emit('bed');
    this.emit('mix', this.project.mix);
  }

  /**
   * Load (or clear, with null) the instrumental bed. `stems` lists every
   * file summed into it ([{ fileName, file }]); a single file can be given as
   * fileName/file. mix.bed_file names the first file and mix.bed_files (an
   * addition to project.json) all of them, so a multi-stem bed reopens
   * as the same sum.
   */
  setBed(buffer, { fileName = null, file = null, stems = null } = {}) {
    const list = stems?.length ? stems : (fileName ? [{ fileName, file }] : []);
    this.bedBuffer = buffer;
    for (const s of list) if (s.file && s.fileName) this.files[s.fileName] = s.file;
    // Files of a replaced bed leave the folder with it.
    const old = new Set([...(this.project.mix.bed_files || []), this.project.mix.bed_file].filter(Boolean));
    for (const s of list) old.delete(s.fileName);
    for (const f of old) if (!this._fileInUse(f)) delete this.files[f];
    this.project.mix.bed = buffer ? 'file' : 'song';
    this.project.mix.bed_file = buffer ? (list[0]?.fileName ?? null) : null;
    this.project.mix.bed_files = buffer && list.length ? list.map((s) => s.fileName) : null;
    this.emit('bed');
    this.emit('mix', this.project.mix);
  }

  _fileInUse(name) {
    return name === this.song?.audio || this.clips.some((c) => c.json.audio === name) || name === this.project?.melody?.file;
  }

  /** The buffer the mix uses as its backing: the loaded bed when mix.bed is
   *  'file' (or unset), else the song. Switching back to the song keeps the
   *  bed loaded. */
  get bedOrSong() {
    if (this.bedBuffer && this.project?.mix?.bed !== 'song') return this.bedBuffer;
    return this.songBuffer;
  }

  showScreen(name) {
    this.view.screen = name;
    this.emit('screen', { name });
  }

  // ---- Persistence -------------------------------------------------------

  /** The folder's text files, ready for ProjectStore.save / zip export. */
  textFiles() {
    if (this.loop) this.project.session = this.loop.toSession();
    return folderTextFiles(this);
  }

  /**
   * Autosave: a save once edits pause for autosaveMs, and never later than
   * autosaveMaxWaitMs after the first edit the store does not have yet.
   */
  markDirty() {
    this.dirty = true;
    this._rev++;
    const now = Date.now();
    if (this._dirtySince == null) this._dirtySince = now;
    if (!this.services.store || !this.folder) return;
    clearTimeout(this._saveTimer);
    const delay = Math.min(this.autosaveMs, Math.max(0, this._dirtySince + this.autosaveMaxWaitMs - now));
    // A failed autosave is reported through 'savefailed' (the shell shows it);
    // the catch only keeps it from being an unhandled rejection.
    this._saveTimer = setTimeout(() => this.saveNow().catch(() => {}), delay);
  }

  /**
   * Write the open project to the store now. Saves run one after another;
   * `dirty` clears only if nothing changed while this one was writing.
   */
  saveNow() {
    if (!this.services.store || !this.folder) return Promise.resolve();
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    const folder = this.folder;
    const rev = this._rev;
    // Snapshot synchronously: the text is what the project is now.
    const files = { ...this.files, ...this.textFiles() };
    const snapshotAt = Date.now();
    this._dirtySince = null;
    const store = this.services.store;
    // A save of a project that was closed or replaced meanwhile (load()
    // flushes the outgoing one) says nothing about the open one's state. By
    // id: rename() swaps the folder object.
    const stillOpen = () => this.folder?.id === folder.id;
    const run = async () => {
      this.saving = true;
      this.dispatchEvent(new CustomEvent('saving', { detail: { id: folder.id } }));
      try {
        await store.save({ id: folder.id, name: folder.name, files, snapshotAt });
      } catch (error) {
        this.saving = false;
        if (stillOpen()) {
          this.saveError = error;
          this._scheduleRetry();
        }
        console.warn('save failed:', error);
        this.dispatchEvent(new CustomEvent('savefailed', { detail: { error, id: folder.id, name: folder.name } }));
        throw error;
      }
      this.saving = false;
      if (stillOpen()) {
        this.saveError = null;
        this._saveFailures = 0;
        if (this._rev === rev) {
          this.dirty = false;
          this.dropJournal(folder.id);
        }
      } else {
        // The flush of a project no longer open wrote its last state.
        this.dropJournal(folder.id);
      }
      // Always sent: the status and the home list re-render from the state.
      this.dispatchEvent(new CustomEvent('saved', { detail: { at: Date.now(), id: folder.id } }));
    };
    const p = this._saveChain.then(run, run);
    this._saveChain = p.catch(() => {});
    return p;
  }

  /**
   * After a failed save of the open project: try again later with backoff.
   * The retry lives on _saveTimer, so an edit (markDirty) or saveNow
   * replaces it, and load()/close() cancel it.
   */
  _scheduleRetry() {
    if (!this.dirty) this.dirty = true;
    if (this._dirtySince == null) this._dirtySince = Date.now();
    const steps = this.saveRetryMs;
    if (!steps?.length) return;
    const delay = steps[Math.min(this._saveFailures, steps.length - 1)];
    this._saveFailures++;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow().catch(() => {}), delay);
  }

  // ---- Unload journal --------------------------------------------------------

  /**
   * Write the open project's text files to the synchronous journal. Called
   * at unload, where an IndexedDB save may never commit; openProject replays
   * it. Returns false when there is nothing to write to or the write failed
   * (quota): the caller then keeps the leave prompt.
   */
  writeJournal() {
    const ls = this.journalStorage;
    if (!ls || !this.folder || !this.isOpen) return false;
    try {
      ls.setItem(JOURNAL_PREFIX + this.folder.id, JSON.stringify({ at: Date.now(), files: this.textFiles() }));
      return true;
    } catch (e) {
      console.warn('journal write failed:', e);
      return false;
    }
  }

  /** The journal of a project ({ at, files }) or null. */
  readJournal(id) {
    const ls = this.journalStorage;
    if (!ls || !id) return null;
    try {
      const raw = ls.getItem(JOURNAL_PREFIX + id);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  /** Forget a project's journal (its store copy caught up, or it was deleted). */
  dropJournal(id) {
    const ls = this.journalStorage;
    if (!ls || !id) return;
    try { ls.removeItem(JOURNAL_PREFIX + id); } catch { /* unavailable */ }
  }

  /** Rename the open project (the store's name; no file changes). */
  async rename(name) {
    const n = String(name || '').trim();
    if (!n || !this.folder) return;
    this.folder = { ...this.folder, name: n };
    await this.services.store?.setMeta(this.folder.id, { name: n });
    this.dispatchEvent(new CustomEvent('renamed', { detail: { name: n } }));
  }
}

/**
 * Lay an unload journal's text files over a stored folder (in place), when
 * the journal is newer than the store's last committed snapshot. Text files
 * the journal lacks were dropped after that save (a removed clip). Audio
 * added after the last save cannot be journaled; the open warns about it
 * like any missing file.
 * By snapshot time, not presence: a journal kept because edits landed while
 * a save was writing can be older than a later save that did commit, and
 * replaying it would undo that save.
 * @param {{ files: Record<string, string|Blob>, meta?: { snapshotAt?: number, updatedAt?: number }, missing?: string[] }} folder
 * @param {{ at: number, files: Record<string, string> } | null} journal
 * @returns {boolean} whether it was replayed
 */
export function applyJournal(folder, journal) {
  if (!journal?.files || typeof journal.files['project.json'] !== 'string' || !Number.isFinite(journal.at)) return false;
  const storedAt = folder.meta?.snapshotAt ?? folder.meta?.updatedAt ?? 0;
  // Equal times: the same snapshot (the unload path journals, then saves).
  if (journal.at < storedAt) return false;
  for (const [n, v] of Object.entries(folder.files)) if (typeof v === 'string' && !(n in journal.files)) delete folder.files[n];
  for (const [n, v] of Object.entries(journal.files)) if (typeof v === 'string') folder.files[n] = v;
  folder.missing = (folder.missing || []).filter((n) => !(n in journal.files));
  return true;
}

/**
 * The text files of a project folder (song.json, project.json, clip_<id>.json)
 * from { song, project, clips: [{ json }] }: what AppState.textFiles() saves,
 * for a project that is not loaded yet (a create stores it before opening it).
 */
export function folderTextFiles({ song, project, clips }) {
  const out = {
    'song.json': `${JSON.stringify(song, null, 1)}\n`,
    'project.json': serializeProject(project),
  };
  for (const c of clips) out[`clip_${c.json.id}.json`] = `${JSON.stringify(c.json, null, 1)}\n`;
  return out;
}

function sameSyllableIds(a, b) {
  const x = a?.syllables || [], y = b?.syllables || [];
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i].id !== y[i].id) return false;
  return true;
}

/** True when the map moves none of the given positions (every one it could
 *  move: events, cursor and span ends), or declares itself the identity. */
function isIdentity(map, points) {
  if (map.identity === true) return true;
  for (const p of points) if (Math.abs(map(p) - p) >= 1e-9) return false;
  return true;
}

/** Channel average of an AudioBuffer (or AudioBuffer-like) as one Float32Array. */
export function monoOf(buffer) {
  if (!buffer) return new Float32Array(0);
  const n = buffer.numberOfChannels;
  if (n === 1) return buffer.getChannelData(0);
  const out = new Float32Array(buffer.length);
  for (let c = 0; c < n; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += d[i] / n;
  }
  return out;
}
