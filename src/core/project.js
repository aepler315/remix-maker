// The project file: defaults, melody source, the event list and the mix.
//
// The event list IS the remix (spec "Data model"). Two event types, place
// and rest, kept sorted by position then voice, with (voice, pos) unique.
// Everything else (undo history, fitted-clip caches, waveform peaks) is
// derived and can be rebuilt from song.json, the clip files and this.

import { canonicalPos, samePos } from './grid.js';

export const PROJECT_VERSION = 1;
export const PITCH_MODES = Object.freeze(['chord', 'keysnap', 'melody', 'manual', 'natural']);
export const LENGTH_MODES = Object.freeze(['stretch', 'overlap']);

export function defaultSettings() {
  return { pitch_mode: 'chord', length_mode: 'stretch', fill: 1.0, formant_preserve: true, step: 1.0 };
}

/**
 * A new, empty project. Each clip starts on its own voice (clip i → voice i+1).
 * @param {{ songFile?: string, clipFiles?: string[], clipIds?: string[] }} opts
 */
export function createProject({ songFile = 'song.json', clipFiles = [], clipIds = [] } = {}) {
  const clipVoices = {};
  const pointers = {};
  clipIds.forEach((id, i) => { clipVoices[id] = i + 1; pointers[id] = 0; });
  return {
    version: PROJECT_VERSION,
    song: songFile,
    clips: [...clipFiles],
    defaults: defaultSettings(),
    melody: { source: null, file: null, track: 0, offset_beats: 0, beat_scale: 1, chord_pick: 'highest', confidence_threshold: 0.35 },
    events: [],
    mix: { bed: 'song', bed_file: null, song_gain_db: 0, vocal_gain_db: 0, duck_db: 3 },
    session: {
      cursor: 0, pointers, active_clip: clipIds[0] ?? null, active_voice: 1,
      step: 1.0, triplet: false, clip_voices: clipVoices,
    },
  };
}

function compareEvents(a, b) {
  return a.pos - b.pos || a.voice - b.voice;
}

/** Canonical form of one event (copy). */
export function normalizeEvent(e) {
  const out = { type: e.type, voice: Math.max(1, Math.round(+e.voice || 1)), pos: canonicalPos(+e.pos) };
  if (e.type === 'place') {
    out.syllable = String(e.syllable);
    if (e.override && Object.keys(e.override).length) out.override = { ...e.override };
  } else if (e.type === 'rest') {
    out.hard = !!e.hard;
  }
  return out;
}

/** Canonicalize, sort and de-duplicate (the later of two events at one voice+pos wins). */
export function normalizeEvents(events) {
  const out = [];
  for (const e of (events || []).map(normalizeEvent)) {
    const i = out.findIndex((o) => o.voice === e.voice && samePos(o.pos, e.pos));
    if (i >= 0) out.splice(i, 1);
    out.push(e);
  }
  return out.sort(compareEvents);
}

function indexOfEvent(events, voice, pos) {
  // Binary search to the first event at >= pos - epsilon, then scan the few at that position.
  let lo = 0, hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].pos < pos - 1e-6) lo = mid + 1; else hi = mid;
  }
  for (let i = lo; i < events.length && events[i].pos <= pos + 1e-6; i++) {
    if (events[i].voice === voice && samePos(events[i].pos, pos)) return i;
  }
  return -1;
}

export function findEvent(project, voice, pos) {
  const i = indexOfEvent(project.events, voice, pos);
  return i >= 0 ? project.events[i] : null;
}

/** Insert in sorted order, replacing whatever the voice held at that position.
 *  Mutates project.events. @returns {{ event, replaced: object|null }} */
export function putEvent(project, event) {
  const e = normalizeEvent(event);
  const events = project.events;
  const at = indexOfEvent(events, e.voice, e.pos);
  let replaced = null;
  if (at >= 0) replaced = events.splice(at, 1)[0];
  let lo = 0, hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareEvents(events[mid], e) <= 0) lo = mid + 1; else hi = mid;
  }
  events.splice(lo, 0, e);
  return { event: e, replaced };
}

/** Removes and returns the event at (voice, pos), or null. Mutates project.events. */
export function removeEvent(project, voice, pos) {
  const i = indexOfEvent(project.events, voice, pos);
  return i >= 0 ? project.events.splice(i, 1)[0] : null;
}

/** Events in one voice, sorted by position. */
export function eventsInVoice(project, voice) {
  return project.events.filter((e) => e.voice === voice);
}

/** Sorted voice numbers that hold at least one event. */
export function voicesInUse(project) {
  return [...new Set(project.events.map((e) => e.voice))].sort((a, b) => a - b);
}

/** Clip id of a syllable id such as "c1s8" → "c1". */
export function clipIdOf(syllableId) {
  const m = /^(.*)s\d+$/.exec(String(syllableId));
  return m ? m[1] : null;
}

/** An event's settings with its override merged over the project defaults. */
export function effectiveSettings(project, event) {
  const d = { ...defaultSettings(), ...(project.defaults || {}) };
  const o = event?.override || {};
  return {
    pitch_mode: o.pitch_mode ?? d.pitch_mode,
    length_mode: o.length_mode ?? d.length_mode,
    fill: o.fill ?? d.fill,
    formant_preserve: o.formant_preserve ?? d.formant_preserve,
    semitones: o.semitones ?? 0,
    cents: o.cents ?? 0,
  };
}

/** Structural validation. Problems that would corrupt playback are errors;
 *  everything else is a warning (the tool warns and never blocks). */
export function validateProject(json) {
  const errors = [], warnings = [];
  if (!json || typeof json !== 'object') return { ok: false, errors: ['not an object'], warnings };
  if (json.version !== PROJECT_VERSION) warnings.push(`version ${json.version} (expected ${PROJECT_VERSION})`);
  if (!Array.isArray(json.events)) errors.push('events is not an array');
  const d = json.defaults || {};
  if (d.pitch_mode && !PITCH_MODES.includes(d.pitch_mode)) errors.push(`unknown pitch_mode ${d.pitch_mode}`);
  if (d.length_mode && !LENGTH_MODES.includes(d.length_mode)) errors.push(`unknown length_mode ${d.length_mode}`);
  const seen = new Set();
  for (const [i, e] of (json.events || []).entries()) {
    if (e.type !== 'place' && e.type !== 'rest') { errors.push(`event ${i}: unknown type ${e.type}`); continue; }
    if (!Number.isFinite(e.pos)) errors.push(`event ${i}: pos is not a number`);
    if (!(Number.isInteger(e.voice) && e.voice >= 1)) errors.push(`event ${i}: voice must be an integer >= 1`);
    if (e.type === 'place' && !e.syllable) errors.push(`event ${i}: place without syllable`);
    const o = e.override || {};
    if (o.pitch_mode && !PITCH_MODES.includes(o.pitch_mode)) errors.push(`event ${i}: unknown pitch_mode ${o.pitch_mode}`);
    if (o.length_mode && !LENGTH_MODES.includes(o.length_mode)) errors.push(`event ${i}: unknown length_mode ${o.length_mode}`);
    const k = `${e.voice}@${canonicalPos(+e.pos)}`;
    if (seen.has(k)) warnings.push(`event ${i}: duplicate voice ${e.voice} at ${e.pos}`);
    seen.add(k);
  }
  for (let i = 1; i < (json.events || []).length; i++) {
    if (compareEvents(json.events[i - 1], json.events[i]) > 0) { warnings.push('events are not sorted'); break; }
  }
  return { ok: errors.length === 0, errors, warnings };
}

export function serializeProject(project) {
  return `${JSON.stringify({ ...project, events: normalizeEvents(project.events) }, null, 2)}\n`;
}

/** Parse project.json text, filling any missing optional field. */
export function parseProject(text) {
  const raw = typeof text === 'string' ? JSON.parse(text) : text;
  const base = createProject({ songFile: raw.song || 'song.json', clipFiles: raw.clips || [] });
  return {
    ...base,
    ...raw,
    defaults: { ...base.defaults, ...(raw.defaults || {}) },
    melody: { ...base.melody, ...(raw.melody || {}) },
    mix: { ...base.mix, ...(raw.mix || {}) },
    session: { ...base.session, ...(raw.session || {}) },
    events: normalizeEvents(raw.events || []),
  };
}
