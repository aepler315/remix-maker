// Melody-note lookup for Melody pitch mode and the read-only note overlay.
//
// Notes come from one of two sources (spec "Pitch"): the detected melody in
// song.json (rough: right on pitch about half the time) or a MIDI file already
// aligned into song beats by analysis/midi.js. Either way a note is
// { start_beat, end_beat, midi, confidence } and sounds on [start_beat, end_beat).
// Detected notes can overlap (and MIDI chords may survive alignment), so a
// lookup returns the highest note sounding, as the spec's default chord pick.

import { POS_EPSILON } from './grid.js';

/** Confidence of a note: MIDI notes and notes without the field count as certain. */
export function noteConfidence(note) {
  const c = num(note?.confidence);
  return Number.isFinite(c) ? c : 1;
}

// Unary + turns null into 0, which would invent a note at beat 0 or MIDI 0.
function num(v) {
  return v == null || v === '' ? NaN : +v;
}

function cleanNotes(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const n of list) {
    if (!n) continue;
    const s = num(n.start_beat), e = num(n.end_beat), m = num(n.midi);
    if (!(Number.isFinite(s) && Number.isFinite(e) && Number.isFinite(m)) || !(e > s)) continue;
    out.push({ start_beat: s, end_beat: e, midi: m, confidence: noteConfidence(n) });
  }
  return out.sort((a, b) => a.start_beat - b.start_beat || b.midi - a.midi);
}

/**
 * The detected melody of a song: song.json `melody`, validated, given a
 * confidence (1 when absent) and sorted by start.
 * @param {{ melody?: Array<{start_beat: number, end_beat: number, midi: number, confidence?: number}> }} song
 * @returns {Array<{start_beat: number, end_beat: number, midi: number, confidence: number}>}
 */
export function detectedMelody(song) {
  return cleanNotes(song?.melody);
}

function sounds(n, pos) {
  return pos >= n.start_beat - POS_EPSILON && pos < n.end_beat - POS_EPSILON;
}

/**
 * The note sounding at `pos` (start_beat ≤ pos < end_beat), highest pitch
 * winning when several sound at once. Linear scan, any order: for many
 * lookups build a MelodyIndex.
 * @param {Array} notes
 * @param {number} pos beats
 * @param {{ minConfidence?: number }} [opts] notes below this confidence are ignored
 * @returns {object|null} the note object from `notes`
 */
export function noteAt(notes, pos, { minConfidence = -Infinity } = {}) {
  let best = null;
  if (!Array.isArray(notes)) return null;
  for (const n of notes) {
    if (!n || !sounds(n, pos)) continue;
    if (noteConfidence(n) < minConfidence) continue;
    if (best === null || n.midi > best.midi) best = n;
  }
  return best;
}

/** Notes overlapping [fromPos, toPos), in start order (for the overlay). */
export function notesInRange(notes, fromPos, toPos) {
  const out = [];
  if (!Array.isArray(notes)) return out;
  for (const n of notes) if (n && n.end_beat > fromPos + POS_EPSILON && n.start_beat < toPos - POS_EPSILON) out.push(n);
  return out.sort((a, b) => a.start_beat - b.start_beat);
}

/**
 * Sorted note index for repeated lookups (a render plan asks once per
 * placement). Bisect to the last note starting at or before pos, then walk
 * back only while some earlier note could still be sounding: the prefix max
 * of end times bounds the walk, so overlapping notes are found without a
 * scan of the whole song.
 */
export class MelodyIndex {
  /** @param {Array} notes any order; invalid notes are dropped */
  constructor(notes) {
    this.notes = cleanNotes(notes);
    const n = this.notes.length;
    this.starts = new Float64Array(n);
    this.ends = new Float64Array(n);
    this.midis = new Float64Array(n);
    this.conf = new Float64Array(n);
    this.maxEnd = new Float64Array(n);
    let m = -Infinity;
    for (let i = 0; i < n; i++) {
      const note = this.notes[i];
      this.starts[i] = note.start_beat;
      this.ends[i] = note.end_beat;
      this.midis[i] = note.midi;
      this.conf[i] = note.confidence;
      if (note.end_beat > m) m = note.end_beat;
      this.maxEnd[i] = m;
    }
  }

  get length() { return this.notes.length; }

  /**
   * The highest note sounding at pos, or null.
   * @param {number} pos
   * @param {number} [minConfidence] notes below it count as no note
   */
  at(pos, minConfidence = -Infinity) {
    const S = this.starts;
    let lo = 0, hi = S.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (S[mid] - POS_EPSILON <= pos) lo = mid + 1; else hi = mid;
    }
    let best = -1;
    for (let j = lo - 1; j >= 0 && this.maxEnd[j] - POS_EPSILON > pos; j--) {
      if (this.ends[j] - POS_EPSILON <= pos || this.conf[j] < minConfidence) continue;
      if (best < 0 || this.midis[j] > this.midis[best]) best = j;
    }
    return best < 0 ? null : this.notes[best];
  }
}

/**
 * The notes Melody mode should use for a project.
 * - Notes passed in (an aligned MIDI melody from analysis/midi.js) win.
 * - With a project, only melody.source "detected" reads the song's detected
 *   melody. Source null (the Mix screen's None, a new project's default) or
 *   "midi" with no notes loaded gets none, so every Melody placement uses
 *   the Chord target ('chord-fallback'), as the Mix and Setup screens say,
 *   rather than silently using rough notes the user did not choose.
 * - Without a project (a standalone pitchTarget call), the detected melody.
 */
export function resolveMelodyNotes({ project = null, song, midiNotes = null } = {}) {
  if (Array.isArray(midiNotes)) return midiNotes;
  if (project && project.melody?.source !== 'detected') return [];
  return detectedMelody(song);
}
