// Pitch targets: which note each placed syllable is shifted to (spec "Pitch").
//
// The source pitch is the median of the syllable's voiced part (clip json
// f0_hz). Chord, Key-snap and Melody pick an equal-tempered note and then add
// the song's measured tuning, so a syllable lands on the recording's pitch
// rather than on A440 (positive tuning_cents = a sharp recording = a higher
// target). Manual and Natural are relative to the voice itself and get no
// tuning offset.
//
// "Nearest" is decided in the song's own tuned frame: the source is moved by
// -tuning before the search and the result moved back. Searching against the
// raw source would, for a song 40 cents sharp, pick a tone that ends up
// farther from the voice than its neighbour.
//
// Semitone ticks (owner decision 2026-12-18): after the mode's target is
// found, the syllable's default tick (clip json syllables[i].transpose_st)
// and the placement's own tick (project.json place event transpose_st,
// passed as `transpose`) are added to it, in every mode, Natural and Manual
// included: targetMidi and shift both move by their sum. The result says how
// much came from ticks (transposeSt) and what the mode alone gave
// (baseShift). A syllable the modes skip (unvoiced, voiced < 20%) has no
// usable target, so its active target is "no shift"; ticks add on top of
// that: with ticks ≠ 0 it comes back not skipped, shift = ticks exactly (no
// chord/key/melody snap, baseShift 0), ticksOnly = true and the skip reason
// kept. targetMidi = sourceMidi + ticks when the f0 is known, else both null.
// With no ticks it stays skipped and unshifted, as before.

import { POS_EPSILON } from './grid.js';
import { transposeSt } from './project.js';
import { hzToMidi, nameToPc, mod12, chordPcs, scalePcs, nearestMidiWithPc } from './music.js';
import { MelodyIndex, resolveMelodyNotes } from './melody.js';

/** Syllables voiced less than this skip pitch shifting ("s", "ch", "t"). */
export const VOICED_MIN = 0.20;
/** Melody notes below this confidence count as no note, unless the project says otherwise. */
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.35;

// Unary + turns null into 0, which would invent a chord at beat 0.
function num(v) {
  return v == null || v === '' ? NaN : +v;
}

function pcOf(x) {
  if (typeof x === 'number') return Number.isFinite(x) ? mod12(x) : null;
  if (x == null) return null;
  try { return nameToPc(x); } catch { return null; }
}

/**
 * Sorted interval list over beats with "which interval contains pos" in
 * O(log n): bisect to the last start ≤ pos, then walk back while the prefix
 * max of end times says an earlier interval might still contain pos. When
 * intervals overlap the latest-starting one wins.
 */
class IntervalIndex {
  constructor(items) {
    this.items = items.slice().sort((a, b) => a.start - b.start);
    const n = this.items.length;
    this.starts = new Float64Array(n);
    this.ends = new Float64Array(n);
    this.maxEnd = new Float64Array(n);
    let m = -Infinity;
    for (let i = 0; i < n; i++) {
      this.starts[i] = this.items[i].start;
      this.ends[i] = this.items[i].end;
      if (this.ends[i] > m) m = this.ends[i];
      this.maxEnd[i] = m;
    }
  }

  at(pos) {
    const S = this.starts;
    let lo = 0, hi = S.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (S[mid] - POS_EPSILON <= pos) lo = mid + 1; else hi = mid;
    }
    for (let j = lo - 1; j >= 0 && this.maxEnd[j] - POS_EPSILON > pos; j--) {
      if (this.ends[j] - POS_EPSILON > pos) return this.items[j];
    }
    return null;
  }
}

/**
 * Everything pitch targeting needs from a song, indexed once. buildRenderPlan
 * makes one per plan; the single-call pitchTarget() makes a throwaway one.
 * Indexes are built on first use, so a Chord-only plan never sorts the melody.
 */
export class PitchContext {
  /**
   * @param {{ song: object, melodyNotes?: Array|null, confidenceThreshold?: number, project?: object|null }} opts
   *   melodyNotes null = the project's melody source when a project is given
   *   (resolveMelodyNotes: no notes unless melody.source is 'detected', so
   *   Melody falls back to the Chord target, as the plan does), else the
   *   song's detected melody.
   */
  constructor({ song, melodyNotes = null, confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD, project = null } = {}) {
    this.song = song || {};
    this._project = project && typeof project === 'object' ? project : null;
    const tc = num(this.song.tuning_cents);
    /** song.tuning_cents, and the same offset in semitones for chord/keysnap/melody targets. */
    this.tuningCents = Number.isFinite(tc) ? tc : 0;
    this.tuning = this.tuningCents / 100;
    const ct = num(confidenceThreshold);
    this.confidenceThreshold = Number.isFinite(ct) ? ct : DEFAULT_CONFIDENCE_THRESHOLD;
    this._melodyNotes = melodyNotes;
    this._chords = null;
    this._regions = null;
    this._globalKey = undefined;
    this._melody = null;
  }

  get chords() {
    if (!this._chords) {
      const items = [];
      for (const c of this.song.chords || []) {
        const root = pcOf(c?.root);
        const s = num(c?.start_beat), e = num(c?.end_beat);
        if (root === null || !(e > s)) continue;
        items.push({ start: s, end: e, chord: c, pcs: chordPcs(root, c.quality) });
      }
      this._chords = new IntervalIndex(items);
    }
    return this._chords;
  }

  get keyRegions() {
    if (!this._regions) {
      const items = [];
      for (const r of this.song.key_regions || []) {
        const tonicPc = pcOf(r?.tonic);
        const s = num(r?.start_beat), e = num(r?.end_beat);
        if (tonicPc === null || !(e > s)) continue;
        items.push({ start: s, end: e, key: { tonicPc, scale: r.scale || 'major' } });
      }
      this._regions = new IntervalIndex(items);
    }
    return this._regions;
  }

  get globalKey() {
    if (this._globalKey === undefined) {
      const k = this.song.key;
      const tonicPc = pcOf(k?.tonic);
      this._globalKey = tonicPc === null ? null : { tonicPc, scale: k.scale || 'major' };
    }
    return this._globalKey;
  }

  get melody() {
    if (!this._melody) {
      const notes = Array.isArray(this._melodyNotes) ? this._melodyNotes : resolveMelodyNotes({ project: this._project, song: this.song });
      this._melody = new MelodyIndex(notes);
    }
    return this._melody;
  }

  /** The chord whose [start_beat, end_beat) contains pos: { chord, pcs } or null. */
  chordAt(pos) {
    return this.chords.at(pos);
  }

  /** The key at pos: its key region, else the song key. { tonicPc, scale } or null. */
  keyAt(pos) {
    const r = this.keyRegions.at(pos);
    return r ? r.key : this.globalKey;
  }

  /** The confident melody note sounding at pos, or null. */
  melodyAt(pos) {
    return this.melody.at(pos, this.confidenceThreshold);
  }
}

function result(sourceMidi, targetMidi, usedMode, reason = null, skipped = false, tuningCents = 0) {
  const shift = targetMidi == null || sourceMidi == null ? 0 : targetMidi - sourceMidi;
  return { sourceMidi, targetMidi, shift, skipped, reason, usedMode, tuningCents };
}

/** The semitone ticks of one placement: the syllable's default plus the placement's own (integers). */
export function ticksOf(syllable, transpose = 0) {
  return transposeSt(syllable?.transpose_st) + transposeSt(transpose);
}

/** Add `ticks` semitones on top of a mode's target; a skipped target is "no shift", so ticks alone. */
function withTicks(r, ticks) {
  r.transposeSt = ticks;
  r.baseShift = r.shift;
  r.ticksOnly = false;
  if (!ticks) return r;
  if (r.skipped) {
    r.skipped = false;
    r.ticksOnly = true;
    r.baseShift = 0;
    r.targetMidi = r.sourceMidi != null ? r.sourceMidi + ticks : null;
    r.shift = ticks;
  } else if (r.targetMidi != null && r.sourceMidi != null) {
    r.targetMidi += ticks;
    r.shift = r.targetMidi - r.sourceMidi;
  }
  return r;
}

function chordTarget(ctx, src, pos, usedMode, reason) {
  const t = ctx.tuning;
  const ch = ctx.chordAt(pos);
  if (ch) return result(src, nearestMidiWithPc(src - t, ch.pcs) + t, usedMode, reason, false, ctx.tuningCents);
  const key = ctx.keyAt(pos);
  if (key) {
    const why = reason ? `${reason}; no chord` : 'no chord';
    return result(src, nearestMidiWithPc(src - t, [key.tonicPc]) + t, 'key-tonic', why, false, ctx.tuningCents);
  }
  return result(src, src, 'natural', 'no chord or key');
}

/**
 * Pitch target using a prepared context (the fast path for many lookups).
 * @param {PitchContext} ctx
 * @param {{ mode: string, syllable: object, pos: number, manual?: { semitones?: number, cents?: number },
 *   transpose?: number }} args
 *   transpose: the placement's own semitone ticks (place event transpose_st); the syllable's
 *   default ticks (syllable.transpose_st) are read from the syllable. Both add to the target.
 * @returns {{ sourceMidi: number|null, targetMidi: number|null, shift: number, skipped: boolean,
 *   reason: string|null, usedMode: string, tuningCents: number, transposeSt: number, baseShift: number,
 *   ticksOnly: boolean }}
 *   usedMode is the rule that produced the target: 'chord' | 'key-tonic' | 'keysnap' | 'melody' |
 *   'chord-fallback' (Melody with no usable note) | 'manual' | 'natural'.
 *   shift = baseShift (the mode's own shift) + transposeSt (ticks). A syllable the modes skip
 *   (unvoiced, voiced<20%) with ticks ≠ 0 is returned not skipped with shift = ticks, baseShift 0,
 *   ticksOnly true and its skip reason; with no ticks it stays skipped (shift 0).
 */
export function pitchTargetIn(ctx, { mode, syllable, pos, manual = null, transpose = 0 }) {
  return withTicks(modeTarget(ctx, mode, syllable, pos, manual), ticksOf(syllable, transpose));
}

function modeTarget(ctx, mode, syllable, pos, manual) {
  const f0 = syllable?.f0_hz;
  if (!(Number.isFinite(f0) && f0 > 0)) return result(null, null, 'natural', 'unvoiced', true);
  const src = hzToMidi(f0);
  const voiced = syllable.voiced;
  if (Number.isFinite(voiced) && voiced < VOICED_MIN) return result(src, src, 'natural', 'voiced<20%', true);
  const t = ctx.tuning;

  switch (mode) {
    case 'natural':
      return result(src, src, 'natural');
    case 'manual': {
      const st = num(manual?.semitones), ct = num(manual?.cents);
      const shift = (Number.isFinite(st) ? st : 0) + (Number.isFinite(ct) ? ct : 0) / 100;
      return result(src, src + shift, 'manual');
    }
    case 'keysnap': {
      const key = ctx.keyAt(pos);
      if (!key) return result(src, src, 'natural', 'no key');
      return result(src, nearestMidiWithPc(src - t, scalePcs(key.tonicPc, key.scale)) + t, 'keysnap', null, false, ctx.tuningCents);
    }
    case 'melody': {
      const note = ctx.melodyAt(pos);
      if (note) return result(src, nearestMidiWithPc(src - t, [mod12(note.midi)]) + t, 'melody', null, false, ctx.tuningCents);
      const why = ctx.melody.at(pos) ? 'melody note below confidence' : 'no melody note';
      return chordTarget(ctx, src, pos, 'chord-fallback', why);
    }
    case 'chord':
    default:
      return chordTarget(ctx, src, pos, 'chord', null);
  }
}

/**
 * The target note of one placement (contract signature). `grid` is accepted
 * for the contract but unused: chords, keys and notes are all in beats.
 * @param {{ mode: string, syllable: object, pos: number, song: object, grid?: object,
 *   melodyNotes?: Array|null, manual?: {semitones?: number, cents?: number},
 *   confidenceThreshold?: number, project?: object|null, transpose?: number }} args
 *   transpose: the placement's own semitone ticks, added with the syllable's (see pitchTargetIn).
 *   project (optional): with melodyNotes null, its melody.source decides the
 *   notes exactly as buildRenderPlan does (None or an unloaded MIDI = no
 *   notes = 'chord-fallback'), so a preview matches the placement. Without
 *   it, null still means the detected melody.
 */
export function pitchTarget({ mode, syllable, pos, song, grid = null, melodyNotes = null, manual = null, confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD, project = null, transpose = 0 }) {
  void grid;
  const ctx = new PitchContext({ song, melodyNotes, confidenceThreshold, project });
  return pitchTargetIn(ctx, { mode, syllable, pos, manual, transpose });
}
