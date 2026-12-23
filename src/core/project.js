// The project file: defaults, melody source, the event list and the mix.
//
// The event list IS the remix (spec "Data model"). Two event types, place
// and rest, kept sorted by position then voice, with (voice, pos) unique.
// Everything else (undo history, fitted-clip caches, waveform peaks) is
// derived and can be rebuilt from song.json, the clip files and this.
//
// Event shapes:
//   { type: 'place', voice, pos, syllable, override?, hold?, len?, join?, cut_in?, cut_out?, transpose_st? }
//   { type: 'rest',  voice, pos, hard }
// `hold` (optional, beats > 0) records explicit H presses after a placement
// (owner decision "Hold wins", 2026-12-18): the syllable keeps sounding
// until pos + hold even when no later event in its voice follows within the
// section (Stretch stretches its body to there, Overlap sustains at least to
// there). It is relative to the event's own pos, so a drag or a propagated
// copy keeps it; a grid remap scales it (remapEvent). An older reader that
// does not know the field just plays natural length, as before.
//
// `len` (optional, beats > 0) is an explicit note length (owner decision
// 2026-12-22, + / - in the editor): the syllable is fitted to end at pos + len,
// or at the next event in its voice if that comes first. `hold` and `len` both
// set where the syllable ends, so an event keeps one: `hold` when both appear.
//
// `cut_in` / `cut_out` (optional, seconds > 0) are cut off the start and end of
// the syllable's slice for this placement only (Q / W, src/core/trim.js).
//
// `transpose_st` (optional, place events only, a whole number of semitones,
// owner decision 2026-12-18 "per-syllable semitone ticks"): the placement's
// own up/down ticks. It adds on top of whatever pitch target is active
// (Chord, Key-snap, Melody, Natural, Manual) and on top of the syllable's
// own default tick (clip json syllables[i].transpose_st). Stored only when
// non-zero, clamped to ±TRANSPOSE_MAX_ST; a non-integer is rounded, and an
// invalid value drops the field, never the event. Like `hold`, it travels
// with its event through drags, swaps, grid remaps and propagation.
//
// mix levels (song_gain_db, vocal_gain_db, duck_db) are finite numbers.
// parseProject coerces a hand-edited null or string level to the default and
// reports it through its `warnings` option.

import { cutSeconds } from './trim.js';
import { DEFAULT_UNIT, UNITS } from './slices.js';
import { DEFAULT_SNAP, validSnap } from './tapIn.js';
import { canonicalPos, samePos, POS_EPSILON } from './grid.js';

/** 2: the default length mode is 'natural'. A version 1 default of 'stretch' was never a choice, so it becomes 'natural' on load. */
export const PROJECT_VERSION = 2;
export const PITCH_MODES = Object.freeze(['chord', 'keysnap', 'melody', 'manual', 'natural']);
export const LENGTH_MODES = Object.freeze(['natural', 'stretch', 'overlap']);

/** A tick field (placement or syllable) is clamped to ±this many semitones. */
export const TRANSPOSE_MAX_ST = 24;

/**
 * A valid tick value: an integer in [−TRANSPOSE_MAX_ST, TRANSPOSE_MAX_ST]
 * (a number or numeric string; a fraction rounds half away from zero, so
 * ±1.5 → ±2 mirror each other; out of range clamps);
 * 0 for anything else (null, '', NaN, objects). Used for both the
 * placement's `transpose_st` and the clip syllable's `transpose_st`.
 */
export function transposeSt(v) {
  const x = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  if (!Number.isFinite(x)) return 0;
  const r = Math.max(-TRANSPOSE_MAX_ST, Math.min(TRANSPOSE_MAX_ST, Math.sign(x) * Math.round(Math.abs(x))));
  return r === 0 ? 0 : r; // folds -0
}

export function defaultSettings() {
  // semitones/cents: the Manual default offset (Setup), used when an event's
  // effective pitch mode is Manual and it has no offset override.
  return { pitch_mode: 'chord', length_mode: 'natural', fill: 1.0, formant_preserve: true, step: 1.0, semitones: 0, cents: 0, snap: DEFAULT_SNAP, unit: DEFAULT_UNIT };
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

/**
 * Canonical form of one event (copy), or null when the event cannot be
 * placed: an unknown type, a non-finite position, a voice that is not an
 * integer >= 1, or a place without a syllable. Invalid events are dropped
 * rather than coerced, because a coerced voice or position could silently
 * replace a real event.
 */
export function normalizeEvent(e) {
  if (!e || (e.type !== 'place' && e.type !== 'rest')) return null;
  const pos = typeof e.pos === 'number' ? e.pos : (typeof e.pos === 'string' && e.pos.trim() !== '' ? Number(e.pos) : NaN);
  const voice = typeof e.voice === 'number' ? e.voice : Number(e.voice);
  if (!Number.isFinite(pos) || !Number.isInteger(voice) || voice < 1) return null;
  const out = { type: e.type, voice, pos: canonicalPos(pos) };
  if (e.type === 'place') {
    if (e.syllable == null || e.syllable === '') return null;
    out.syllable = String(e.syllable);
    if (e.override && typeof e.override === 'object' && Object.keys(e.override).length) out.override = { ...e.override };
    const hold = holdBeats(e.hold);
    const len = holdBeats(e.len);
    if (hold > 0) out.hold = hold;
    else if (len > 0) out.len = len;
    const join = holdBeats(e.join);
    if (join > 0) out.join = join;
    for (const k of ['cut_in', 'cut_out']) if (cutSeconds(e[k]) > 0) out[k] = e[k];
    const tr = transposeSt(e.transpose_st);
    if (tr !== 0) out.transpose_st = tr;
  } else {
    out.hard = !!e.hard;
  }
  return out;
}

/**
 * A valid hold length in beats (finite, > POS_EPSILON, a number or numeric
 * string), canonicalized like a position; 0 for anything else. An invalid
 * hold drops only the field, never the event.
 */
export function holdBeats(v) {
  const x = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  if (!Number.isFinite(x) || !(x > POS_EPSILON)) return 0;
  return canonicalPos(x);
}

/** Beat where an event's explicit hold ends (pos + hold), or null without one. */
export function holdEnd(e) {
  const h = holdBeats(e?.hold);
  return h > 0 ? canonicalPos(+e.pos + h) : null;
}

/**
 * An event moved through a grid-edit position map (gridEdit mapPos): pos
 * maps, and a hold keeps its musical end, map(pos + hold) − map(pos). A copy.
 */
export function remapEvent(e, mapPos) {
  const out = { ...e, pos: canonicalPos(mapPos(e.pos)) };
  if (e.override) out.override = { ...e.override };
  const end = holdEnd(e);
  if (end !== null) {
    const h = holdBeats(canonicalPos(mapPos(end)) - out.pos);
    if (h > 0) out.hold = h; else delete out.hold;
  }
  const len = holdBeats(e.len);
  if (len > 0) {
    const l = holdBeats(canonicalPos(mapPos(canonicalPos(e.pos + len))) - out.pos);
    if (l > 0) out.len = l; else delete out.len;
  }
  const join = holdBeats(e.join);
  if (join > 0) {
    const j = holdBeats(out.pos - canonicalPos(mapPos(canonicalPos(e.pos - join))));
    if (j > 0) out.join = j; else delete out.join;
  }
  return out;
}

/** Key that is equal for two positions of one voice within POS_EPSILON (bucketed). */
function slotKey(voice, pos) {
  return `${voice}:${Math.round(pos / POS_EPSILON)}`;
}

/** Canonicalize, sort and de-duplicate (the later of two events at one
 *  voice+pos wins). Invalid events are dropped. O(n log n). */
export function normalizeEvents(events) {
  if (!Array.isArray(events)) return [];
  const bySlot = new Map();
  for (const raw of events) {
    const e = normalizeEvent(raw);
    if (!e) continue;
    const k = slotKey(e.voice, e.pos);
    bySlot.delete(k); // re-insert so the later event wins
    bySlot.set(k, e);
  }
  return [...bySlot.values()].sort(compareEvents);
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
  if (!e) throw new Error(`Cannot place an invalid event: ${JSON.stringify(event)}`);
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
  const m = /^(.*)s\d+(?:-\d+)?$/.exec(String(syllableId));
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
    semitones: o.semitones ?? d.semitones ?? 0,
    cents: o.cents ?? d.cents ?? 0,
  };
}

/** Structural validation. Problems that would corrupt playback are errors;
 *  everything else is a warning (the tool warns and never blocks). */
export function validateProject(json) {
  const errors = [], warnings = [];
  if (!json || typeof json !== 'object') return { ok: false, errors: ['not an object'], warnings };
  if (json.version !== PROJECT_VERSION && json.version !== 1) warnings.push(`version ${json.version} (expected ${PROJECT_VERSION})`);
  const events = Array.isArray(json.events) ? json.events : [];
  if (!Array.isArray(json.events)) errors.push('events is not an array');
  const d = json.defaults || {};
  if (d.pitch_mode && !PITCH_MODES.includes(d.pitch_mode)) errors.push(`unknown pitch_mode ${d.pitch_mode}`);
  if (d.length_mode && !LENGTH_MODES.includes(d.length_mode)) errors.push(`unknown length_mode ${d.length_mode}`);
  for (const k of ['semitones', 'cents']) {
    if (d[k] != null && !Number.isFinite(d[k])) warnings.push(`defaults.${k} ${JSON.stringify(d[k])} is not a number: 0 is used`);
  }
  const seen = new Set();
  for (const [i, e] of events.entries()) {
    if (!e || typeof e !== 'object') { errors.push(`event ${i}: not an object`); continue; }
    if (e.type !== 'place' && e.type !== 'rest') { errors.push(`event ${i}: unknown type ${e.type}`); continue; }
    if (!Number.isFinite(e.pos)) errors.push(`event ${i}: pos is not a number`);
    if (!(Number.isInteger(e.voice) && e.voice >= 1)) errors.push(`event ${i}: voice must be an integer >= 1`);
    if (e.type === 'place' && !e.syllable) errors.push(`event ${i}: place without syllable`);
    if (e.hold !== undefined && (e.type !== 'place' || !(holdBeats(e.hold) > 0))) warnings.push(`event ${i}: hold ${JSON.stringify(e.hold)} ignored (a positive number of beats on a place event)`);
    if (e.len !== undefined && (e.type !== 'place' || !(holdBeats(e.len) > 0))) warnings.push(`event ${i}: len ${JSON.stringify(e.len)} ignored (a positive number of beats on a place event)`);
    if (e.transpose_st !== undefined) {
      const t = e.transpose_st;
      if (e.type !== 'place') warnings.push(`event ${i}: transpose_st ignored (place events only)`);
      else if (!(typeof t === 'number' && Number.isInteger(t) && Math.abs(t) <= TRANSPOSE_MAX_ST)) {
        warnings.push(`event ${i}: transpose_st ${JSON.stringify(t)} is not a whole number of semitones within ±${TRANSPOSE_MAX_ST}: ${transposeSt(t)} is used`);
      }
    }
    const o = e.override || {};
    if (o.pitch_mode && !PITCH_MODES.includes(o.pitch_mode)) errors.push(`event ${i}: unknown pitch_mode ${o.pitch_mode}`);
    if (o.length_mode && !LENGTH_MODES.includes(o.length_mode)) errors.push(`event ${i}: unknown length_mode ${o.length_mode}`);
    if (Number.isFinite(e.pos)) {
      // Neighbouring buckets too, so two positions within POS_EPSILON that
      // straddle a bucket edge still count as one position.
      const b = Math.round(e.pos / POS_EPSILON);
      if ([b - 1, b, b + 1].some((x) => seen.has(`${e.voice}:${x}`))) warnings.push(`event ${i}: duplicate voice ${e.voice} at ${e.pos}`);
      seen.add(`${e.voice}:${b}`);
    }
  }
  for (let i = 1; i < events.length; i++) {
    const a = events[i - 1], b = events[i];
    if (a && b && compareEvents(a, b) > 0) { warnings.push('events are not sorted'); break; }
  }
  if (json.mix !== undefined && (json.mix === null || typeof json.mix !== 'object')) warnings.push('mix is not an object');
  else if (json.mix) for (const k of MIX_LEVELS) if (k in json.mix && !isLevel(json.mix[k])) warnings.push(`mix.${k} ${JSON.stringify(json.mix[k])} is not a number of dB`);
  return { ok: errors.length === 0, errors, warnings };
}

/** The mix levels in dB; each must be a finite number. */
export const MIX_LEVELS = Object.freeze(['song_gain_db', 'vocal_gain_db', 'duck_db']);
const isLevel = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * The mix block merged over the defaults, every level a finite number: a
 * null, string, boolean or non-finite level falls back to its default
 * (spec: project files are safe to hand-edit, so the screen, the preview and
 * the export must all read one value). Each fallback adds a warning.
 */
export function normalizeMix(mix, warnings = null) {
  const def = createProject().mix;
  const raw = mix && typeof mix === 'object' && !Array.isArray(mix) ? mix : {};
  if (mix != null && raw !== mix) warnings?.push('mix is not an object: default mix used');
  const out = { ...def, ...raw };
  for (const k of MIX_LEVELS) {
    if (isLevel(out[k])) continue;
    warnings?.push(`mix.${k} ${JSON.stringify(out[k] ?? null)} is not a number of dB: using the default ${def[k]} dB`);
    out[k] = def[k];
  }
  return out;
}

/** Defaults merged over the base; a Manual default offset (semitones/cents)
 *  that is not a finite number falls back to 0, with a warning. */
function normalizeDefaults(base, raw, warnings = null) {
  const out = { ...base, ...(raw && typeof raw === 'object' ? raw : {}) };
  if (!validSnap(out.snap)) out.snap = DEFAULT_SNAP;
  if (!UNITS.includes(out.unit)) out.unit = DEFAULT_UNIT;
  for (const k of ['semitones', 'cents']) {
    if (Number.isFinite(out[k])) continue;
    if (out[k] != null) warnings?.push(`defaults.${k} ${JSON.stringify(out[k])} is not a number: 0 is used`);
    out[k] = 0;
  }
  return out;
}

export function serializeProject(project) {
  return `${JSON.stringify({ ...project, events: normalizeEvents(project.events) }, null, 2)}\n`;
}

/**
 * Parse project.json text (or an already parsed object), filling any missing
 * optional field. Idempotent: parsing a parsed project changes nothing.
 * @param {string|object} text
 * @param {{ warnings?: string[] }} [opts] repairs a hand-edited file needed
 *   (a mix level that was not a number) are pushed onto `warnings`
 */
export function parseProject(text, { warnings = null } = {}) {
  const raw = typeof text === 'string' ? JSON.parse(text) : text;
  const base = createProject({ songFile: raw.song || 'song.json', clipFiles: raw.clips || [] });
  const defaults = normalizeDefaults(base.defaults, raw.defaults, warnings);
  const old = !(raw.version >= 2);
  if (old && defaults.length_mode === 'stretch') defaults.length_mode = 'natural';
  return {
    ...base,
    ...raw,
    version: old ? PROJECT_VERSION : raw.version,
    defaults,
    melody: { ...base.melody, ...(raw.melody || {}) },
    mix: normalizeMix(raw.mix, warnings),
    session: { ...base.session, ...(raw.session || {}) },
    events: normalizeEvents(Array.isArray(raw.events) ? raw.events : []),
  };
}
