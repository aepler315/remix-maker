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
//   clips     ({ clipId })      a clip json was replaced (slice edits)
//   events    (Change)          placements/rests changed (loop action, edit, undo)
//   session   (state)           cursor / pointer / step / clip / voice changed
//   project   ({ key })         defaults or melody settings changed
//   mix       (mix)             bed / gains / ducking changed
//   bed       (null)            the bed audio changed
//   screen    ({ name })        the visible screen changed
//   plan      (plan)            the render plan was recomputed
//   saved     ({ at })          autosave finished

import { BeatGrid } from '../core/grid.js';
import { parseProject, serializeProject, clipIdOf } from '../core/project.js';
import { PlacementLoop } from '../core/loop.js';
import { buildRenderPlan } from '../core/renderPlan.js';
import { detectedMelody } from '../core/melody.js';
import { midiMelody } from '../analysis/midi.js';

const PERSISTED = new Set(['song', 'clips', 'events', 'session', 'project', 'mix', 'bed']);
const AUTOSAVE_MS = 1200;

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
   */
  load({ folder, files = {}, song, clips, project, songBuffer, bedBuffer = null, midi = null }) {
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
    this.dirty = false;
    this.emit('loaded');
  }

  _rebuildLoop() {
    this.loop = PlacementLoop.fromSession
      ? PlacementLoop.fromSession({ project: this.project, clips: this.clipJsons, grid: this.grid, sections: this.song.sections, session: this.project.session })
      : new PlacementLoop({ project: this.project, clips: this.clipJsons, grid: this.grid, sections: this.song.sections });
  }

  get clipJsons() { return this.clips.map((c) => c.json); }
  clipById(id) { return this.clips.find((c) => c.json.id === id) || null; }
  syllableById(sid) {
    const clip = this.clipById(clipIdOf(sid));
    return clip?.json.syllables.find((s) => s.id === sid) || null;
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
   * musically. Identity maps skip the work.
   */
  applyGridEdit({ beats, mapPos = null }, reason = 'grid') {
    const map = mapPos && !isIdentity(mapPos) ? mapPos : null;
    if (map) {
      const span = (o) => ({ ...o, start_beat: map(o.start_beat), end_beat: map(o.end_beat) });
      this.song.sections = this.song.sections.map(span);
      this.song.chords = this.song.chords.map(span);
      this.song.melody = (this.song.melody || []).map(span);
      if (this.song.key_regions) this.song.key_regions = this.song.key_regions.map(span);
      this.project.events = this.project.events.map((e) => ({ ...e, pos: map(e.pos) }));
      this.project.events.sort((a, b) => a.pos - b.pos || a.voice - b.voice);
      if (this.project.session) this.project.session.cursor = map(this.project.session.cursor ?? 0);
    }
    this.song.beats = beats;
    this.grid = new BeatGrid(beats);
    this._rebuildLoop();
    this.emit('song', { reason });
    if (map) this.emit('events', { added: [], removed: [], audition: null, message: 'grid remapped' });
  }

  setSongField(key, value) {
    this.song[key] = value;
    if (key === 'beats') this.grid = new BeatGrid(value);
    if (key === 'beats' || key === 'sections') this._rebuildLoop();
    this.emit('song', { reason: key });
  }

  // ---- Clips -------------------------------------------------------------

  /** Replace one clip's json (slice editor). Keeps the decoded audio. */
  setClipJson(json) {
    const c = this.clipById(json.id);
    if (!c) throw new Error(`No clip ${json.id}`);
    c.json = json;
    this._rebuildLoop();
    this.emit('clips', { clipId: json.id });
  }

  /** Add a decoded clip with its (possibly empty) json; it gets the next voice. */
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
    this.midi = midi;
    if (midi?.name && midi.file) this.files[midi.name] = midi.file;
    this.emit('project', { key: 'midi' });
  }

  setMix(patch) {
    Object.assign(this.project.mix, patch);
    this.emit('mix', this.project.mix);
  }

  setBed(buffer, { fileName = null, file = null } = {}) {
    this.bedBuffer = buffer;
    if (file && fileName) this.files[fileName] = file;
    this.project.mix.bed = buffer ? 'file' : 'song';
    this.project.mix.bed_file = buffer ? fileName : null;
    this.emit('bed');
    this.emit('mix', this.project.mix);
  }

  /** The buffer the mix uses as its backing. */
  get bedOrSong() { return this.bedBuffer || this.songBuffer; }

  showScreen(name) {
    this.view.screen = name;
    this.emit('screen', { name });
  }

  // ---- Persistence -------------------------------------------------------

  /** The folder's text files, ready for ProjectStore.save / zip export. */
  textFiles() {
    if (this.loop) this.project.session = this.loop.toSession();
    const out = {
      'song.json': `${JSON.stringify(this.song, null, 1)}\n`,
      'project.json': serializeProject(this.project),
    };
    for (const c of this.clips) out[`clip_${c.json.id}.json`] = `${JSON.stringify(c.json, null, 1)}\n`;
    return out;
  }

  markDirty() {
    this.dirty = true;
    if (!this.services.store || !this.folder) return;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow().catch((e) => console.error('autosave failed', e)), AUTOSAVE_MS);
  }

  async saveNow() {
    if (!this.services.store || !this.folder) return;
    clearTimeout(this._saveTimer);
    await this.services.store.save({ id: this.folder.id, name: this.folder.name, files: { ...this.files, ...this.textFiles() } });
    this.dirty = false;
    this.dispatchEvent(new CustomEvent('saved', { detail: { at: Date.now() } }));
  }
}

function isIdentity(map) {
  return map.identity === true || [0, 1.5, 7.25, 100].every((p) => Math.abs(map(p) - p) < 1e-9);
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
