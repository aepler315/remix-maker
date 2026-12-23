// Slice editor (spec "Speech analysis", "Slice editor", "Anchor"): one clip at
// a time, with a clip picker. Every clip passes through here, so the screen is
// built for speed: the proposed cuts are a head start and the user fixes them
// with a few clicks, a drag or a tap pass.
//
// DATA FLOW. The clip json in AppState is the only truth. Every edit reads the
// json's slices into a plain list (explicitly whitelisted fields, so a
// transcript edit still relabels word slices), changes that list, and rebuilds
// the whole json with buildClip on the clip's own mono array: measurements,
// zero-crossing trims, fades, the octave guard and phrases stay current, and
// buildClip is under a millisecond once the clip's envelopes are cached. The
// result goes back through state.setClipJson. Undo is a per-clip stack of json
// snapshots kept here (AppState has no clip history).
//
// GESTURES on the shared TimelineView (time ruler, no grid):
//   wave area   click: add a cut · drag a cut line: move it · its × or Delete:
//               merge its two slices · drag the green anchor knob: move the
//               anchor · drag on empty wave: select a range (A adds it as a
//               region slice, Space plays it, T taps over it)
//   slices lane click a slice: select and audition it
//   regions lane click: select and audition · drag an edge or the anchor knob
//   middle-drag pans, the wheel zooms (the view's defaults)
//
// IDS. buildClip numbers syllables in clip order, so a cut edit or a region
// renumbers the ids after it. Placements that use this clip are moved to the
// new id of the slice they overlapped most (one AppState.edit per change), so
// a region inserted before "bitch" does not silently turn its placements into
// the region.
//
// WORDS FIRST (owner decision 2026-12-18: "Make it just detect words, and have
// an interface for the user to quickly type the word, click to next, type the
// word, click to next"). A clip's slices come from its word segments:
//   DETECT  adding a clip finds its words with no transcript
//           (detectWordsWithAligner: the CTC model when it is loaded, else the
//           loudness envelope). A model that still has to download never holds
//           the user up: the envelope's words come first, and the model's
//           replace them when it lands unless the user has started typing (then
//           they are offered in the pending bar).
//   LABEL   the labeler (a row above the waveform) plays the current word and
//           the box takes its text: type, Enter, type, Enter. Shift+Enter goes
//           back, ↑ replays, Tab takes the model's faint guess, Alt+S skips
//           (not a word; Enter on an empty box does the same), Alt+M merges with
//           the next word, Esc / Ctrl+Enter / Done closes it. Edges drag on the
//           waveform. Clicking a word chip reopens it at that word.
//   SYLLABLES every change rebuilds the clip at once from the segments
//           (syllablesFromSegments: each typed token is a unit, a word of
//           several syllables is split by the envelope inside its own segment),
//           then the aligner refines the boxes of several syllables against
//           their own segment's emissions (syllablesForWords) and that lands in
//           the same undo step. Segments whose edges, text and skip are unchanged
//           keep the slices they have (spliceWordSlices), so a hand-moved cut,
//           anchor, note or tick in one word survives relabelling another, and
//           a cut edit in the slice editor moves the edge of the word it belongs
//           to (syncSegmentsToSlices).
// The clip json keeps word_segments / word_source and the transcript is
// derived from the boxes. An old clip without them shows its slices as before
// and offers 'Detect words'; its boxes are prefilled from its labelled slices
// (prefillFromSlices), else from its transcript when the counts match.

import { h, fill, Disposer, toast, loadCss, modal, fileDrop, fmtBytes } from '../dom.js';
import { TimelineView } from '../canvas/timeline.js';
import { peaksOf } from '../canvas/peaks.js';
import { monoOf } from '../state.js';
import { syllabify } from '../../speech/syllabify.js';
import { activityEnvelope } from '../../speech/cuts.js';
import { buildClip } from '../../speech/clip.js';
import { measureSlice } from '../../speech/measure.js';
import {
  detectWordsEnvelope, syllablesFromSegments, prefillSegmentText, transcriptFromSegments, cleanBoxText, boxProblem,
} from '../../speech/words.js';
import { F0_MIN_HZ, F0_MAX_HZ } from '../../speech/measure.js';
import { hzToMidi, midiToHz, midiName, nameToPc, keyPrefersFlats } from '../../core/music.js';
import { mapRun } from '../../core/slices.js';
import { clipIdOf, findEvent, putEvent, removeEvent, transposeSt, TRANSPOSE_MAX_ST } from '../../core/project.js';
import { MODELS, DEFAULT_MODEL, modelUrl } from '../../speech/align/models.js';
import { decodeFile } from '../../audio/decode.js';

// Guarded so node:test can import the pure helpers below.
if (typeof document !== 'undefined') loadCss(new URL('./clips.css', import.meta.url));

/** Shortest slice a cut may leave on either side (seconds). */
export const MIN_SLICE_S = 0.02;
/** Pointer tolerance for cut lines and anchor knobs (CSS px). */
const HIT_PX = 6;
/** Two word slices whose edges are this close share one cut. */
const JOIN_EPS_S = 2e-6;
/** A first tap this soon after the speech start (or the cut before the
 *  tapped range) marks that syllable rather than a new cut. Taps are reaction
 *  times: the first one always lands a little after its syllable starts. */
export const FIRST_TAP_S = 0.25;
/** Merge mode keeps an existing cut over a tap this close to it. */
export const MERGE_TAP_S = 0.04;
/** Tap snapping: a tap moves to the quietest point of the 1 ms activity
 *  envelope this far before / after it, when that point is a real dip. Taps
 *  run late (reaction) and cuts belong before the consonant. */
const SNAP_BACK_S = 0.08;
const SNAP_FWD_S = 0.02;
const SNAP_MIN_DIP_DB = 3;
/** Once the lag is taken out a tap is only jitter away from its cut. */
const SNAP_LAGGED_S = 0.04;
/** Tap lag search: up to this late, from this many taps, ties to the smaller. */
const TAP_LAG_MAX_S = 0.3;
const TAP_LAG_MIN_TAPS = 4;
const TAP_LAG_COST_DB_PER_S = 10;
/** Typing bursts and arrow nudges within this long are one undo step. */
const COALESCE_MS = 1500;
const KNOB = 14;
const ANCHOR_BAND = 20;
const LANE_SLICES = 46;
const LANE_REGIONS = 24;

// ---- pure helpers (exported for the e2e and for reuse) ---------------------

const LETTER = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const NOTE_RE = /^([A-Ga-g])\s*([#b♯♭]?)\s*(-?\d+)?\s*(?:([+\-−])\s*(\d+(?:\.\d+)?)\s*(?:¢|c|ct|cents?)?)?$/;
const HZ_RE = /^(\d+(?:\.\d+)?)\s*(?:hz)?$/i;

/**
 * A typed pitch: a note name with an optional octave and cents (A3, F#4,
 * Bb3 -20¢, "a" = the A nearest refHz) or a frequency (220, 220 Hz).
 * @returns {{hz: number}|{clear: true}|{error: string}}
 */
export function parseNote(text, refHz = null) {
  const s = String(text ?? '').trim();
  if (!s || s === '—' || s === '-' || s === '–') return { clear: true };
  let m = HZ_RE.exec(s);
  if (m) {
    const hz = Number(m[1]);
    return hz > 0 ? { hz } : { error: `${s} is not a frequency` };
  }
  m = NOTE_RE.exec(s);
  if (!m) return { error: `"${s}" is neither a note (A3, F#4, Bb3) nor a frequency (220 Hz)` };
  const acc = m[2] === '#' || m[2] === '♯' ? 1 : m[2] ? -1 : 0;
  const semis = LETTER[m[1].toUpperCase()] + acc;
  let midi;
  if (m[3] != null) midi = (Number(m[3]) + 1) * 12 + semis;
  else {
    // No octave: the one nearest the measured pitch, so "A" means the A the voice is near.
    const ref = refHz > 0 ? hzToMidi(refHz) : 57;
    const pc = nameToPc(m[1] + (m[2] || ''));
    midi = pc + 12 * Math.round((ref - pc) / 12);
  }
  const cents = m[4] ? (m[4] === '+' ? 1 : -1) * Number(m[5]) : 0;
  return { hz: midiToHz(midi + cents / 100) };
}

/** 306.6 Hz -> "D#4 −26¢" (sharps unless flats). */
export function formatNote(hz, flats = false) {
  if (!(hz > 0)) return '';
  const midi = hzToMidi(hz);
  const r = Math.round(midi);
  const cents = Math.round((midi - r) * 100);
  return `${midiName(r, { flats })}${cents ? ` ${cents > 0 ? '+' : '−'}${Math.abs(cents)}¢` : ''}`;
}

/** The buildClip input for one syllable: only the fields buildClip must keep.
 *  A word slice carries no label or word index, so the transcript relabels it. */
export function sliceInput(s) {
  const kind = s.kind === 'region' ? 'region' : 'word';
  const o = { start: s.start, end: s.end, kind };
  if (kind === 'region') o.label = s.label || 'region';
  if (s.f0_manual) { o.f0_manual = true; o.f0_hz = s.f0_hz; }
  if (s.anchor_manual) { o.anchor_manual = true; o.anchor = s.anchor; }
  // The syllable's default semitone ticks (owner decision 2026-12-18): a cut
  // edit rebuilds the clip from these inputs, so dropping them here would
  // silently reset every tick.
  const st = transposeSt(s.transpose_st);
  if (st) o.transpose_st = st;
  return o;
}

/**
 * Cut handles of the word slices (sorted by start): a shared edge is one
 * 'cut' (left and right set), the outer edges are 'edge', and the two sides of
 * a gap are 'gap'. left/right index the word list (-1 when absent).
 */
export function handlesOf(words) {
  const out = [];
  const n = words.length;
  for (let i = 0; i < n; i++) {
    if (i === 0) out.push({ t: words[0].start, left: -1, right: 0, kind: 'edge' });
    else if (Math.abs(words[i].start - words[i - 1].end) <= JOIN_EPS_S) out.push({ t: words[i].start, left: i - 1, right: i, kind: 'cut' });
    else {
      out.push({ t: words[i - 1].end, left: i - 1, right: -1, kind: 'gap' });
      out.push({ t: words[i].start, left: -1, right: i, kind: 'gap' });
    }
  }
  if (n) out.push({ t: words[n - 1].end, left: n - 1, right: -1, kind: 'edge' });
  return out;
}

/** Manual pitch, semitone ticks and anchors survive a re-cut: each goes to
 *  the new slice holding the old slice's middle (pitch, ticks) or the anchor
 *  itself. */
export function carryManual(oldWords, newWords) {
  const at = (t) => newWords.find((w) => t >= w.start && t < w.end);
  for (const o of oldWords) {
    if (o.f0_manual) {
      const w = at((o.start + o.end) / 2);
      if (w && !w.f0_manual) { w.f0_manual = true; w.f0_hz = o.f0_hz; }
    }
    const st = transposeSt(o.transpose_st);
    if (st) {
      const w = at((o.start + o.end) / 2);
      if (w && !transposeSt(w.transpose_st)) w.transpose_st = st;
    }
    if (o.anchor_manual && Number.isFinite(o.anchor)) {
      const w = at(o.anchor);
      if (w && !w.anchor_manual) { w.anchor_manual = true; w.anchor = o.anchor; }
    }
  }
  return newWords;
}

/**
 * Old syllable id -> new id, for the ids that changed: each old slice maps to
 * the new slice of the same kind it overlaps most (intersection over union).
 * A slice with no same-kind overlap (a deleted region, say) maps to null: its
 * old id may now name an unrelated slice, so keeping it would silently turn a
 * breath placement into "moth".
 */
export function remapIds(oldJson, newJson) {
  const map = new Map();
  const nu = newJson?.syllables || [];
  for (const o of oldJson?.syllables || []) {
    const kind = o.kind ?? 'word';
    let best = null, score = 0;
    for (const n of nu) {
      if ((n.kind ?? 'word') !== kind) continue;
      const inter = Math.min(o.end, n.end) - Math.max(o.start, n.start);
      if (inter <= 0) continue;
      const s = inter / (Math.max(o.end, n.end) - Math.min(o.start, n.start));
      if (s > score) { score = s; best = n; }
    }
    if (!best) map.set(o.id, null);
    else if (best.id !== o.id) map.set(o.id, best.id);
  }
  return map;
}

/**
 * Placement moves for a remap: [{ voice, pos, from, to, event }] where to is
 * null for a placement whose slice is gone (event keeps a copy to restore).
 * Recorded so undo/redo replay exactly what happened instead of guessing the
 * reverse mapping (a merge maps two ids onto one, which no overlap can undo).
 */
export function placementMoves(events, map) {
  const moves = [];
  if (!map.size) return moves;
  for (const e of events) {
    const to = e.type === 'place' ? mapRun(map, e.syllable) : undefined;
    if (to === undefined) continue;
    moves.push({ voice: e.voice, pos: e.pos, from: e.syllable, to, event: to === null ? JSON.parse(JSON.stringify(e)) : null });
  }
  return moves;
}

/** Apply moves to a project (dir 1) or revert them (dir -1). A placement the
 *  user has since changed is left alone. Mutates project.events. */
export function applyMoves(project, moves, dir) {
  const list = dir > 0 ? moves : [...moves].reverse();
  for (const m of list) {
    const e = findEvent(project, m.voice, m.pos);
    const want = dir > 0 ? m.from : m.to;
    if (m.to === null) {
      if (dir > 0) { if (e && e.type === 'place' && e.syllable === m.from) removeEvent(project, m.voice, m.pos); }
      else if (!e) putEvent(project, m.event);
    } else if (e && e.type === 'place' && e.syllable === want) {
      e.syllable = dir > 0 ? m.to : m.from;
    }
  }
}

/**
 * The user's tap lag (seconds of clip time): the shift that puts the taps, as
 * a group, on the quietest points of the 1 ms activity envelope `db`. Taps
 * from a key run late by a near-constant reaction time, and connected speech
 * (er|son, of|a) has no dip for a local snap to find, so the lag has to come
 * from the cuts that do have one. A small cost per second of lag makes ties
 * go to the smaller shift. Needs a few taps; fewer give 0.
 */
export function estimateTapLag(taps, db, hop, maxS = TAP_LAG_MAX_S) {
  const n = taps.length;
  if (n < TAP_LAG_MIN_TAPS || !db?.length) return 0;
  const last = db.length - 1;
  const kMax = Math.round(maxS / hop);
  let best = 0, bestScore = Infinity;
  for (let k = 0; k <= kMax; k++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const j = Math.round(taps[i] / hop) - k;
      sum += db[j < 0 ? 0 : j > last ? last : j];
    }
    const score = sum / n + k * hop * TAP_LAG_COST_DB_PER_S;
    if (score < bestScore - 1e-9) { bestScore = score; best = k; }
  }
  return best * hop;
}

/** t moved to the quietest envelope point in [t - back, t + fwd] when that
 *  point is a real dip (SNAP_MIN_DIP_DB under t), else t. */
export function snapToEnvelope(t, db, hop, back, fwd) {
  const k = Math.round(t / hop);
  if (k < 0 || k >= db.length) return t;
  const k0 = Math.max(0, Math.round((t - back) / hop)), k1 = Math.min(db.length - 1, Math.round((t + fwd) / hop));
  let b = k;
  for (let i = k0; i <= k1; i++) if (db[i] < db[b]) b = i;
  return db[k] - db[b] >= SNAP_MIN_DIP_DB ? b * hop : t;
}

/**
 * Taps -> cut times inside [from, to] (the word span or the tapped range,
 * already widened to the cuts around it). Does the first tap mark the
 * syllable that starts at `from` (no cut) or a cut? With `expect` (the number
 * of syllables in the span) and exactly that many taps, one per syllable, so
 * it does whatever its time. Otherwise it marks the syllable when it lands
 * within FIRST_TAP_S after `from` (pass lag-corrected taps).
 * Taps closer than MIN_SLICE_S to each other or to the ends are dropped.
 * @returns {{cuts: number[], dropped: number}}
 */
export function tapsToCuts(taps, from, to, { expect = 0 } = {}) {
  const sorted = taps.filter(Number.isFinite).sort((a, b) => a - b);
  let dropped = 0;
  const first = expect > 1 && sorted.length === expect ? true : sorted.length > 0 && sorted[0] < from + FIRST_TAP_S;
  if (first) sorted.shift();
  const cuts = [];
  for (const t of sorted) {
    const prev = cuts.length ? cuts[cuts.length - 1] : from;
    if (t <= prev + MIN_SLICE_S || t >= to - MIN_SLICE_S) { dropped++; continue; }
    cuts.push(t);
  }
  return { cuts, dropped };
}

/**
 * Tap placement, per tap. A tapper hits each syllable a reaction time after
 * they hear it, and they hear it at its vowel; the cut sits before the
 * consonant, so one global lag (estimateTapLag) comes out as reaction plus a
 * typical consonant. That is right for taps that find a dip near the shifted
 * point (the snap absorbs the rest), but a vowel-initial syllable ("of a")
 * has no consonant and no dip, and the global lag puts its cut 50-70 ms
 * early. Such a tap gets its own lag instead: the tapper's reaction R,
 * measured as the median time from each tap back to the vowel onset (the
 * steepest rise in the envelope) it follows, and its cut goes just before the
 * onset it follows. A dip that sits inside frication ("s" before its vowel)
 * is the fricative's own edge: the cut goes back to where the frication
 * starts.
 */
export const TAP_PLACE = {
  onsetRiseS: 0.015, // a vowel onset: the envelope rises this much within this long
  onsetRiseDb: 5,
  onsetMaxLagS: 0.35, // how far back from a tap its onset may be
  onsetJitterS: 0.035, // a tap's own lag within this of R: it follows that onset
  onsetLeadS: 0.01, // cut this far before the onset when it has no dip of its own
  fricHopS: 0.005,
  fricAboveDb: 6, // frication: high-frequency share this far over the clip's median
  fricMaxS: 0.12, // the longest fricative walked back over
};

/** Vowel onsets (seconds): starts of envelope rises of onsetRiseDb within
 *  onsetRiseS, one per rise (the steepest point's start). */
export function envelopeOnsets(db, hop, P = TAP_PLACE) {
  const w = Math.max(1, Math.round(P.onsetRiseS / hop));
  const out = [];
  let k = 0;
  while (k + w < db.length) {
    if (db[k + w] - db[k] < P.onsetRiseDb) { k++; continue; }
    // The run of strong rises: its steepest start is the onset.
    let best = k, bestRise = db[k + w] - db[k];
    let j = k + 1;
    for (; j + w < db.length && db[j + w] - db[j] >= P.onsetRiseDb; j++) if (db[j + w] - db[j] > bestRise) { bestRise = db[j + w] - db[j]; best = j; }
    out.push(best * hop);
    k = j + w;
  }
  return out;
}

/**
 * High-frequency share of each frame (dB, second difference over the signal),
 * relative to the clip's median: frication ("s", "f", "ch") reads high.
 * @returns {{rel: Float32Array, hop: number}}
 */
export function fricationTrack(mono, sampleRate, hop = TAP_PLACE.fricHopS) {
  const step = Math.max(1, Math.round(hop * sampleRate));
  const n = Math.floor(mono.length / step);
  const raw = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let e = 0, h = 0;
    const a = f * step, b = a + step;
    for (let i = Math.max(2, a); i < b; i++) {
      const x = mono[i], d = x - 2 * mono[i - 1] + mono[i - 2];
      e += x * x; h += d * d;
    }
    raw[f] = 10 * Math.log10((h + 1e-12) / (e + 1e-12));
  }
  const sorted = Float32Array.from(raw).sort();
  const med = n ? sorted[n >> 1] : 0;
  for (let f = 0; f < n; f++) raw[f] -= med;
  return { rel: raw, hop: step / sampleRate };
}

/** t moved back to the start of the frication it sits in (at most fricMaxS),
 *  or t when it is not in frication. */
export function fricationStart(t, fric, P = TAP_PLACE) {
  if (!fric?.rel?.length) return t;
  const { rel, hop } = fric;
  let f = Math.min(rel.length - 1, Math.round(t / hop));
  if (f < 0 || rel[f] < P.fricAboveDb) return t;
  const stop = Math.max(0, Math.round((t - P.fricMaxS) / hop));
  while (f - 1 >= stop && rel[f - 1] >= P.fricAboveDb) f--;
  return Math.min(t, f * hop);
}

/**
 * Taps -> cuts (see TAP_PLACE). `env` is the 1 ms activity envelope
 * ({ db, hop }); `fric` an optional fricationTrack. Returns tapsToCuts'
 * result plus `lag` (the global lag) and `lags` (each sorted tap's own).
 * @returns {{cuts: number[], dropped: number, lag: number, lags: number[], reaction: number}}
 */
export function placeTapCuts(taps, env, { from, to, expect = 0, fric = null, params = null } = {}) {
  const P = params ? { ...TAP_PLACE, ...params } : TAP_PLACE;
  const sorted = taps.filter(Number.isFinite).sort((a, b) => a - b);
  const { db, hop } = env;
  // Not the first tap: it often marks the first syllable, which a tapper
  // hits later than a cut (there is no rhythm to anticipate yet), and inside
  // that syllable it finds its own dips that pull the estimate.
  const est = sorted.length > TAP_LAG_MIN_TAPS ? sorted.slice(1) : sorted;
  const lag = estimateTapLag(est, db, hop);
  if (!(lag > 0)) {
    const placed = sorted.map((x) => snapToEnvelope(x, db, hop, SNAP_BACK_S, SNAP_FWD_S));
    return { ...tapsToCuts(placed, from, to, { expect }), lag: 0, lags: sorted.map((x, i) => x - placed[i]), reaction: 0 };
  }
  // The reaction: the lag from tap back to vowel onset that most taps share
  // (each tap may follow any onset up to onsetMaxLagS back; a consonant lead
  // does not enter it, so it is the tapper's own time).
  const onsets = envelopeOnsets(db, hop, P);
  const pairs = est.map((x) => onsets.filter((o) => o <= x && x - o <= P.onsetMaxLagS).map((o) => x - o));
  let reaction = lag, votes = 0;
  for (const cand of pairs.flat()) {
    const hits = [];
    for (const ls of pairs) {
      let b = null;
      for (const v of ls) if (Math.abs(v - cand) <= P.onsetJitterS && (b == null || Math.abs(v - cand) < Math.abs(b - cand))) b = v;
      if (b != null) hits.push(b);
    }
    hits.sort((a, b) => a - b);
    const r = hits.length ? hits[hits.length >> 1] : lag;
    if (hits.length > votes || (hits.length === votes && r < reaction)) { votes = hits.length; reaction = r; }
  }
  if (votes < TAP_LAG_MIN_TAPS - 1 || reaction > lag) reaction = lag;
  const followed = (x) => {
    let best = null;
    for (const o of onsets) if (o <= x && Math.abs(x - o - reaction) <= P.onsetJitterS && (best == null || Math.abs(x - o - reaction) < Math.abs(x - best - reaction))) best = o;
    return best;
  };
  // The global lag is over the reaction by more than the jitter: it carries a
  // consonant lead, which a tap with neither a dip nor an onset (a vowel after
  // a vowel) does not have. Otherwise (a tapper aiming at the cuts) the global
  // lag stands.
  const leadIn = lag - reaction > P.onsetJitterS;
  // A cut never moves forward over a vowel onset: past it is the next
  // syllable's vowel, so its consonant would land in this slice.
  const nextOnset = (t) => { for (const o of onsets) if (o > t) return o; return Infinity; };
  const beforeOnset = (o) => fricationStart(snapToEnvelope(o - P.onsetLeadS, db, hop, SNAP_LAGGED_S, 0), fric, P);
  const placed = sorted.map((x) => {
    const shifted = x - lag;
    const next = nextOnset(shifted);
    // With a lead in the global lag, a syllable without one has its dip up
    // to (lag - reaction) later than the shifted tap; not past the next onset.
    const extra = leadIn ? Math.max(0, Math.min(lag - reaction, next - P.onsetLeadS - shifted - SNAP_LAGGED_S)) : 0;
    const snapped = snapToEnvelope(shifted, db, hop, SNAP_LAGGED_S, SNAP_LAGGED_S + extra);
    if (snapped !== shifted) return fricationStart(snapped, fric, P);
    if (reaction === lag) return shifted;
    // No dip near the global guess: this tap's own lag. After the onset it
    // follows, the cut goes just before that onset (to a dip there if any);
    // with no onset (a vowel after a vowel), one reaction before the tap,
    // unless that crosses an onset, which it then goes just before.
    const o = followed(x);
    if (o == null) {
      if (!leadIn) return shifted;
      return x - reaction > next ? beforeOnset(next) : x - reaction;
    }
    return beforeOnset(o);
  });
  return { ...tapsToCuts(placed, from, to, { expect }), lag, lags: sorted.map((x, i) => x - placed[i]), reaction };
}

/** Key of a slice for the review set: its edges to 0.1 ms. A slice whose
 *  edges move is a different slice and has to be heard again. */
export const sliceKey = (s) => `${s.start.toFixed(4)}|${s.end.toFixed(4)}`;

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The count chip. It compares the typed words' syllables (the transcript) with the word
 * slices; matching counts alone say nothing about where the cuts are, so
 * they read neutral. The check mark appears only when the user has also
 * heard or edited every slice (reviewed = how many of the current slices).
 * @returns {{text: string, cls: ''|'good'|'warn', title: string}}
 */
export function countChipState(labels, slices, reviewed = 0) {
  const L = plural(labels, 'label'), S = plural(slices, 'slice');
  if (!labels) return { text: `${S} · no words`, cls: 'warn', title: 'No words typed yet: press L (Detect words) and type each word' };
  const diff = slices - labels;
  if (diff > 0) return { text: `${L} · ${S}: ${diff} unlabeled`, cls: 'warn', title: 'More slices than syllables in the typed words: merge a cut, or press L and type the word with a dot where the cut is (mo.ther)' };
  if (diff < 0) return { text: `${L} · ${S}: ${plural(-diff, 'label')} left over`, cls: 'warn', title: 'Fewer slices than syllables in the typed words: add a cut where one is missing, or press L and fix the word' };
  const done = Math.min(reviewed, slices);
  if (slices && done >= slices) return { text: `${L} · ${S} ✓`, cls: 'good', title: 'Counts match and every slice has been heard or edited' };
  return {
    text: `${L} · ${S}`, cls: '',
    title: `Counts match, which does not mean the cuts are right. ${done} of ${slices} slices heard or edited: click each slice to hear it (the chip gets a ✓ when all are)`,
  };
}

// ---- confidence and ticks (owner decisions 2026-12-18) ---------------------------

/** The aligner's per-syllable confidence (the model's probability for the
 *  syllable's letters) under this is shown as uncertain. It is not a boundary
 *  check: the aligner track measured correct "of"/"a" on clip1 at 0.01 and
 *  misplaced syllables at 0.07-0.32 (src/speech/align/index.js), and the words
 *  track 'of' 0.00 and 'go' 0.03 in the rant, so it only says "listen to this
 *  one". Never an error. */
export const LOW_CONF = 0.05;

/** '+2', '−1', '0': a syllable's default ticks as the slice table shows them. */
export function tickText(st) {
  const v = transposeSt(st);
  return v > 0 ? `+${v}` : v < 0 ? `−${-v}` : '0';
}

/** Is a confidence value low enough to flag? Unknown (null) is not low. */
export function isLowConf(c) {
  return Number.isFinite(c) && c < LOW_CONF;
}

// ---- word segments (owner decision 2026-12-18, words first) --------------------

/** A dragged word edge keeps its segment at least this long (seconds). */
export const MIN_SEGMENT_S = 0.03;
/** Two segment edges this close are one shared cut (finishSegments' convention). */
const EDGE_EPS_S = 2e-6;
const r6 = (x) => Math.round(x * 1e6) / 1e6;

/** Identity of a word segment: its slices were built from exactly this. */
export function segKey(s) {
  return `${Number(s.start).toFixed(6)}|${Number(s.end).toFixed(6)}|${s.skip ? 1 : 0}|${cleanBoxText(s.text)}`;
}

/** Plain copies in time order. */
export function cloneSegments(list) {
  return (Array.isArray(list) ? list : []).map((s) => ({ ...s })).sort((a, b) => a.start - b.start || a.end - b.end);
}

/** How many syllables (slices) a box makes: its tokens are the units. */
export function boxSyllables(text) {
  return syllabify(cleanBoxText(text)).syllables.length;
}

/** Segment i with the box text `text` (cleaned). Text keeps the segment as a
 *  word (un-skips it); '' leaves skip as it is. Returns new segments. */
export function setSegmentText(segs, i, text) {
  const out = segs.map((s) => ({ ...s }));
  const s = out[i];
  if (!s) return out;
  s.text = cleanBoxText(text);
  if (s.text) delete s.skip;
  return out;
}

/** Segment i marked "not a word" (skip: no slices, not in the transcript), or back. */
export function setSegmentSkip(segs, i, skip = true) {
  const out = segs.map((s) => ({ ...s }));
  const s = out[i];
  if (!s) return out;
  if (skip) s.skip = true; else delete s.skip;
  return out;
}

/** "Skip rest": every segment from i on that has no text is not a word (the
 *  music after the speech); typed ones stay. */
export function skipRest(segs, i) {
  return segs.map((s, k) => (k >= i && !cleanBoxText(s.text) ? { ...s, skip: true } : { ...s }));
}

/** Segments i and i + 1 as one: its box holds both texts ("son" + "of a" =
 *  "son of a"), its edges are the outer ones (with their manual flags).
 *  Returns null when there is no next segment. */
export function mergeWithNext(segs, i) {
  const a = segs[i], b = segs[i + 1];
  if (!a || !b) return null;
  const m = { start: a.start, end: Math.max(a.end, b.end), text: cleanBoxText(`${a.skip ? '' : a.text || ''} ${b.skip ? '' : b.text || ''}`) };
  if (a.skip && b.skip) m.skip = true;
  if (a.start_manual) m.start_manual = true;
  if (b.end_manual) m.end_manual = true;
  const g = cleanBoxText(`${a.guess || ''} ${b.guess || ''}`);
  if (g) m.guess = g;
  return [...segs.slice(0, i).map((s) => ({ ...s })), m, ...segs.slice(i + 2).map((s) => ({ ...s }))];
}

/**
 * Where segment i's `side` edge may go: between its neighbour and its own
 * other edge, keeping minLen. An edge shared with the neighbour (no pause
 * between the words) is one cut and moves both.
 * @returns {{ lo: number, hi: number, shared: boolean }}
 */
export function edgeLimits(segs, i, side, { duration = Infinity, minLen = MIN_SEGMENT_S } = {}) {
  const s = segs[i];
  if (side === 'start') {
    const p = segs[i - 1];
    const shared = !!p && Math.abs(p.end - s.start) <= EDGE_EPS_S;
    return { lo: shared ? p.start + minLen : p ? p.end : 0, hi: s.end - minLen, shared };
  }
  const n = segs[i + 1];
  const shared = !!n && Math.abs(n.start - s.end) <= EDGE_EPS_S;
  return { lo: s.start + minLen, hi: shared ? n.end - minLen : n ? n.start : duration, shared };
}

/** Segment i's edge dragged to t (clamped by edgeLimits); the moved edges get
 *  start_manual / end_manual so a later detection can keep them. */
export function moveSegmentEdge(segs, i, side, t, opts = {}) {
  const out = segs.map((s) => ({ ...s }));
  const s = out[i];
  if (!s || !Number.isFinite(t)) return out;
  const { lo, hi, shared } = edgeLimits(out, i, side, opts);
  const v = r6(Math.max(lo, Math.min(hi, t)));
  if (side === 'start') {
    s.start = v; s.start_manual = true;
    if (shared) { out[i - 1].end = v; out[i - 1].end_manual = true; }
  } else {
    s.end = v; s.end_manual = true;
    if (shared) { out[i + 1].start = v; out[i + 1].start_manual = true; }
  }
  return out;
}

/**
 * A segment's state as far as the screen can tell without the model: the
 * engine's own box checks (boxProblem: no letters, a number typed as digits,
 * an empty segment, more syllables than fit), so the screen, the engine and
 * validateClip say the same thing. The aligner adds unspellable letters.
 * A box with a problem makes no slices (buildWords).
 * @returns {{ status: 'ok'|'skipped'|'unlabeled'|'error', error: { name: string, message: string, token: string|null, kind: string }|null, count: number }}
 */
export function segmentStatus(seg) {
  if (!seg) return { status: 'unlabeled', error: null, count: 0 };
  if (seg.skip) return { status: 'skipped', error: null, count: 0 };
  const text = cleanBoxText(seg.text);
  if (!text) return { status: 'unlabeled', error: null, count: 0 };
  const n = syllabify(text).syllables.length;
  const p = boxProblem(seg);
  if (p) return { status: 'error', error: { name: p.name, message: p.message, token: p.token, kind: p.kind }, count: n };
  return { status: 'ok', error: null, count: n };
}

/** The words that make slices: typed, not skipped, and no box problem
 *  (boxProblem). A word the aligner could not align still has its envelope
 *  split, so it keeps its slices. */
export function wordsWithSlices(segs) {
  return (segs || []).filter((s) => !s.skip && cleanBoxText(s.text) && !boxProblem(s));
}

/** Index of the first segment from `from` on with no text that is not skipped, else -1. */
export function firstUnlabeled(segs, from = 0) {
  for (let k = Math.max(0, from); k < (segs?.length || 0); k++) if (!segs[k].skip && !cleanBoxText(segs[k].text)) return k;
  return -1;
}

/** 'Word 3 of 6'. */
export function labelerProgressText(i, n) {
  return n ? `Word ${Math.min(n, i + 1)} of ${n}` : 'No words';
}

/** Each slice's segment (the one it overlaps most, skipped segments never),
 *  -1 when it overlaps none. */
export function assignToSegments(slices, segs) {
  return (slices || []).map((x) => {
    let best = -1, bo = 0;
    (segs || []).forEach((s, j) => {
      if (s.skip) return;
      const o = Math.min(x.end, s.end) - Math.max(x.start, s.start);
      if (o > bo) { bo = o; best = j; }
    });
    return best;
  });
}

/**
 * The word slices for a set of segments, keeping what is already there:
 * a segment whose edges, text and skip are those of a `basis` segment keeps
 * the old slices it overlaps (when their count is its box's syllable count),
 * so hand-moved inner cuts, anchors, notes and ticks stay. Every other
 * labelled segment takes its `fresh` slices (key -> { slices }), and the old
 * slices' manual fields carry over by time (carryManual). Keys in `replace`
 * take their fresh slices even when unchanged (the aligner's refinement).
 * @param {{ oldWords: Array<Object>, basis: Array<Object>|null, segs: Array<Object>,
 *   fresh: Map<string, { slices: Array<{ start: number, end: number }> }>, replace?: Set<string>|null }} p
 * @returns {{ words: Array<Object>, keptKeys: string[], madeKeys: string[] }}
 *   words: buildClip inputs (kind 'word') in time order, one per syllable of every labelled box
 */
export function spliceWordSlices({ oldWords = [], basis = null, segs = [], fresh = new Map(), replace = null }) {
  const byBasis = slicesByBasis(oldWords, basis);
  const kept = [], made = [], keptKeys = [], madeKeys = [];
  for (const s of segs) {
    if (s.skip) continue;
    const n = boxSyllables(s.text);
    if (!n) continue;
    const key = segKey(s);
    const old = byBasis.get(key);
    const f = fresh.get(key);
    const oldOk = !!old && old.length === n;
    if (oldOk && !(replace?.has(key) && f?.slices?.length === n)) {
      kept.push(...old.map((x) => ({ ...x })));
      keptKeys.push(key);
    } else if (f?.slices?.length === n) {
      made.push(...f.slices.map((x) => ({ start: x.start, end: x.end, kind: 'word' })));
      madeKeys.push(key);
    } else {
      // No slices of the right count anywhere (never for a build of these
      // segments): equal parts keep the labels in step.
      const step = (s.end - s.start) / n;
      for (let k = 0; k < n; k++) made.push({ start: s.start + k * step, end: s.start + (k + 1) * step, kind: 'word' });
      madeKeys.push(key);
    }
  }
  carryManual(oldWords, made);
  return { words: [...kept, ...made].sort((a, b) => a.start - b.start || a.end - b.end), keptKeys, madeKeys };
}

/** segKey -> the old word slices of each word of `basis` (the words they were built from). */
function slicesByBasis(oldWords, basis) {
  const byBasis = new Map();
  if (Array.isArray(basis) && basis.length) {
    const own = assignToSegments(oldWords, basis);
    basis.forEach((b, j) => { if (!b.skip) byBasis.set(segKey(b), oldWords.filter((_, k) => own[k] === j)); });
  }
  return byBasis;
}

/**
 * The labelled words of `segs` that spliceWordSlices will keep as they are
 * (same edges, text and skip as a basis word holding one old slice per
 * syllable): only the others need new slices, so a build after one typed
 * word splits one word, not the whole clip.
 * @returns {Set<string>} segKeys
 */
export function keptWordKeys({ oldWords = [], basis = null, segs = [] }) {
  const byBasis = slicesByBasis(oldWords, basis);
  const out = new Set();
  for (const s of segs) {
    if (s.skip) continue;
    const n = boxSyllables(s.text);
    const key = segKey(s);
    if (n && byBasis.get(key)?.length === n) out.add(key);
  }
  return out;
}

/** fresh slices per segment key from a syllablesFromSegments result for `segs`
 *  (same order): { slices, conf, status, error, method }. */
export function freshBySegment(segs, result) {
  const m = new Map();
  (segs || []).forEach((s, i) => {
    const info = result?.segments?.[i];
    if (!info) return;
    const a = info.first ?? 0, n = info.count ?? 0;
    m.set(segKey(s), {
      slices: (result.slices || []).slice(a, a + n),
      conf: (result.confidence || []).slice(a, a + n),
      status: info.status, error: info.error ?? null, method: info.method ?? null,
    });
  });
  return m;
}

/**
 * After a cut edit in the slice editor: the word segment whose outer slice
 * edge moved follows it (and gets start_manual / end_manual). Old word
 * slices belong to the segment they overlap most; each new slice to the old
 * slice it overlaps most (a moved cut keeps both slices' identities).
 * @returns {Array<Object>} segs itself when nothing moved, else new segments
 */
export function syncSegmentsToSlices(segs, oldWords, newWords) {
  if (!Array.isArray(segs) || !segs.length || !oldWords?.length) return segs;
  const own = assignToSegments(oldWords, segs);
  const n = segs.length;
  const olo = new Array(n).fill(Infinity), ohi = new Array(n).fill(-Infinity);
  const lo = new Array(n).fill(Infinity), hi = new Array(n).fill(-Infinity);
  oldWords.forEach((x, k) => { const j = own[k]; if (j >= 0) { olo[j] = Math.min(olo[j], x.start); ohi[j] = Math.max(ohi[j], x.end); } });
  for (const x of newWords || []) {
    let best = -1, bo = 0;
    oldWords.forEach((o, k) => {
      const v = Math.min(x.end, o.end) - Math.max(x.start, o.start);
      if (v > bo) { bo = v; best = k; }
    });
    const j = best >= 0 ? own[best] : -1;
    if (j >= 0) { lo[j] = Math.min(lo[j], x.start); hi[j] = Math.max(hi[j], x.end); }
  }
  let changed = false;
  const out = segs.map((s, j) => {
    if (!Number.isFinite(olo[j]) || !Number.isFinite(lo[j])) return s;
    const x = { ...s };
    if (Math.abs(lo[j] - olo[j]) > 1e-6) { x.start = r6(lo[j]); x.start_manual = true; changed = true; }
    if (Math.abs(hi[j] - ohi[j]) > 1e-6) { x.end = r6(hi[j]); x.end_manual = true; changed = true; }
    return x;
  });
  return changed ? out : segs;
}

/**
 * Boxes prefilled from an old clip's labelled slices: each word slice's
 * syllable goes to the segment it overlaps most, and a segment's box is its
 * syllables in order, a word's syllables joined back into the word (with
 * dots when the syllabifier would split it otherwise), so the box makes the
 * same slices and spliceWordSlices can keep them. Boxes that already hold
 * text are left alone; segments that get nothing stay empty.
 * @returns {{ segs: Array<Object>, applied: boolean, words: number, lost: number }}
 *   words: syllables placed; lost: labelled slices that overlap no segment
 */
export function prefillFromSlices(segs, json) {
  const ws = (json?.syllables || []).filter((s) => (s.kind ?? 'word') === 'word' && s.label).sort((a, b) => a.start - b.start);
  if (!segs?.length || !ws.length) return { segs, applied: false, words: 0, lost: 0 };
  const own = assignToSegments(ws, segs);
  const out = segs.map((s) => ({ ...s }));
  let words = 0, lost = 0, applied = false;
  out.forEach((s, j) => {
    if (s.skip || cleanBoxText(s.text)) return;
    const mine = ws.filter((_, k) => own[k] === j);
    if (!mine.length) return;
    const tokens = [];
    for (let k = 0; k < mine.length;) {
      let e = k + 1;
      while (e < mine.length && mine[e].word != null && mine[e].word === mine[k].word) e++;
      const labels = mine.slice(k, e).map((x) => String(x.label).replace(/[\s.]+/g, ''));
      const joined = labels.join('');
      const same = syllabify(joined).syllables.map((x) => x.label);
      tokens.push(same.length === labels.length && same.every((x, q) => x === labels[q]) ? joined : labels.join('.'));
      k = e;
    }
    s.text = cleanBoxText(tokens.join(' '));
    words += mine.length;
    applied = true;
  });
  own.forEach((j) => { if (j < 0) lost++; });
  return { segs: applied ? out : segs, applied, words, lost };
}

const overlapS = (a, b) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
const labelledWords = (json) => (json?.syllables || []).filter((s) => (s.kind ?? 'word') === 'word' && s.label).sort((a, b) => a.start - b.start);

/** Index of the segment of `segs` that overlaps `s` most (-1 when none does). */
export function bestOverlap(segs, s) {
  let best = -1, bo = 0;
  if (!s) return -1;
  (segs || []).forEach((x, j) => { const o = overlapS(x, s); if (o > bo) { bo = o; best = j; } });
  return best;
}

/**
 * An old clip's prefilled words (prefillFromSlices) take the span of the
 * labelled slices they were filled from as their edges, so a word confirmed
 * unchanged keeps its hand cuts AND they lie inside it: a later retype splits
 * inside those edges and cannot overlap a neighbour. Words without slices are
 * clamped off the snapped ones (a sliver under MIN_SEGMENT_S is dropped).
 * @returns {Array<Object>} new segments in time order
 */
export function snapToSlices(segs, json) {
  const out = cloneSegments(segs);
  const ws = labelledWords(json);
  if (!out.length || !ws.length) return out;
  const own = assignToSegments(ws, out);
  const lo = out.map(() => Infinity), hi = out.map(() => -Infinity);
  ws.forEach((x, k) => { const j = own[k]; if (j >= 0) { lo[j] = Math.min(lo[j], x.start); hi[j] = Math.max(hi[j], x.end); } });
  const snapped = out.map((s, j) => Number.isFinite(lo[j]) && !!cleanBoxText(s.text));
  out.forEach((s, j) => { if (snapped[j]) { s.start = r6(lo[j]); s.end = r6(hi[j]); } });
  const res = [];
  for (let j = 0; j < out.length; j++) {
    const s = out[j];
    const prev = res[res.length - 1];
    if (prev && s.start < prev.end) s.start = prev.end;
    if (!snapped[j]) {
      const k = snapped.indexOf(true, j + 1);
      if (k >= 0 && s.end > out[k].start) s.end = out[k].start;
      if (s.end - s.start < MIN_SEGMENT_S) continue;
    }
    if (s.end <= s.start) continue;
    res.push(s);
  }
  return res;
}

/** Empty new words that lie mostly over words the user skipped stay skipped. */
export function carrySkips(segs, oldSegs) {
  const skipped = (oldSegs || []).filter((s) => s.skip);
  if (!skipped.length) return segs;
  return segs.map((s) => {
    if (s.skip || cleanBoxText(s.text)) return s;
    const o = skipped.reduce((a, k) => a + overlapS(s, k), 0);
    return o >= 0.5 * (s.end - s.start) ? { ...s, skip: true } : s;
  });
}

/** Typed boxes that made no slices (a box with a problem: "bitch5") go to the
 *  empty new word they overlap most, so new words never lose what was typed. */
export function carryUnbuilt(segs, oldSegs, json) {
  const typed = (oldSegs || []).filter((s) => !s.skip && cleanBoxText(s.text));
  if (!typed.length) return segs;
  const ws = (json?.syllables || []).filter((x) => (x.kind ?? 'word') === 'word');
  const own = assignToSegments(ws, typed);
  const out = segs.map((s) => ({ ...s }));
  typed.forEach((o, j) => {
    if (own.includes(j)) return;
    const k = bestOverlap(out, o);
    if (k >= 0 && !out[k].skip && !cleanBoxText(out[k].text)) out[k].text = cleanBoxText(o.text);
  });
  return out;
}

/** carryOneToOne: a pair's words must each cover this much of the other. */
const CARRY_COVER = 0.75;

/**
 * The model's words onto words the user has started on, when that is
 * unambiguous: every typed or skipped old word has exactly one new word that
 * covers most of it (CARRY_COVER) and that it covers most of, and no two old
 * words share one. The new word then takes the old one's box as typed (and its
 * skip). Returns null otherwise (a word split or joined, an edge dragged by
 * hand): the model's words are then offered, not swapped in.
 * @returns {Array<Object>|null}
 */
export function carryOneToOne(detected, oldSegs) {
  const segs = cloneSegments(detected).map((s) => ({ ...s, text: cleanBoxText(s.text) }));
  const worked = (oldSegs || []).filter((s) => s.skip || cleanBoxText(s.text));
  if ((oldSegs || []).some((s) => s.start_manual || s.end_manual)) return null;
  const used = new Set();
  for (const o of worked) {
    const j = bestOverlap(segs, o);
    if (j < 0 || used.has(j)) return null;
    const v = overlapS(segs[j], o);
    if (v < CARRY_COVER * (o.end - o.start) || v < CARRY_COVER * (segs[j].end - segs[j].start)) return null;
    used.add(j);
    if (o.skip) { segs[j].skip = true; segs[j].text = ''; } else { segs[j].text = cleanBoxText(o.text); delete segs[j].skip; }
  }
  return segs;
}

/**
 * Newly detected words for a clip that may already have words or slices:
 * the boxes are prefilled from its labelled slices (prefillFromSlices), else
 * from its transcript (prefillSegmentText: by time with the slices, else in
 * order); typed boxes that made no slices and skips carry over by time. The
 * basis (the words the current slices count as built from) is the clip's own
 * word_segments when it has them, so a word whose edges or text changed is
 * split again inside its new edges and one that came out the same keeps its
 * slices; an old clip's prefilled words snap to their hand cuts (snapToSlices).
 * @param {Array<Object>} detected new segments ({ start, end, text: '' ...})
 * @param {Object} json the clip json
 * @param {{ oldSegs?: Array<Object>|null, prefill?: boolean }} [opts]
 *   prefill false: boxes already carried (carryOneToOne), no prefill
 * @returns {{ segs: Array<Object>, basis: Array<Object>|null, prefill: 'slices'|'transcript'|null, method: string|null }}
 */
export function planWords(detected, json, { oldSegs = null, prefill = true } = {}) {
  let segs = cloneSegments(detected);
  let how = null, method = null;
  if (prefill) {
    const pre = prefillFromSlices(segs, json);
    if (pre.applied) { segs = pre.segs; how = 'slices'; method = 'time'; } else if (json?.transcript) {
      const p2 = prefillSegmentText(segs, json.transcript, { syllables: json.syllables });
      if (p2.applied) { segs = p2.segments; how = 'transcript'; method = p2.method; }
    }
    segs = carrySkips(carryUnbuilt(segs, oldSegs, json), oldSegs);
  }
  const built = Array.isArray(json?.word_segments);
  if (!built && how === 'slices') segs = snapToSlices(segs, json);
  return { segs, basis: built ? cloneSegments(json.word_segments) : cloneSegments(segs), prefill: how, method };
}

/**
 * The word-source chip: which detector found the words and why it fell back.
 * info: { source: 'aligner'|'envelope', fallbackReason, model, backend, loading, low, envelopeSplits }.
 * @returns {{ text: string, cls: ''|'warn', title: string }|null}
 */
export function wordSourceState(info) {
  if (!info?.source) return null;
  const low = info.low ? ` · ${info.low} uncertain` : '';
  const lowTitle = info.low ? ` ${info.low} syllable${info.low === 1 ? '' : 's'} the model barely heard: listen to ${info.low === 1 ? 'it' : 'them'} (uncertain, not wrong).` : '';
  const split = info.envelopeSplits ? ` ${info.envelopeSplits} word${info.envelopeSplits === 1 ? '' : 's'} of several syllables split by the envelope inside the word (the model was not ready).` : '';
  if (info.source === 'aligner') {
    const model = MODELS[info.model]?.label || info.model || 'speech model';
    return {
      text: `Words: model${low}`, cls: '',
      title: `Words found by the speech model (${model}${info.backend ? `, ${info.backend}` : ''}); syllables inside each typed word are aligned against that word alone.${lowTitle}${split}`,
    };
  }
  const why = info.fallbackReason;
  const offered = why === MODEL_OFFERED, kept = why === MODEL_KEPT;
  const short = info.loading ? (why === MODEL_RUNNING ? 'model working…' : 'model loading…')
    : offered ? 'model words offered'
      : kept ? 'kept over the model'
        : !why ? 'no model'
          : /cancel/i.test(why) ? 'model cancelled'
            : /heard no words/i.test(why) ? 'model heard no words'
              : /did not answer/i.test(why) ? 'model timed out'
                : 'model unavailable';
  const tail = info.loading ? ' The model is still working: its words replace these when they are ready (what you typed carries over).'
    : offered ? ' The model\'s words are offered above: Use them (Alt+U) or Keep mine (Alt+K).'
      : kept ? ' You kept these over the model\'s words.'
        : ' Skip what is not a word and merge words the envelope split.';
  return {
    text: `Words: envelope (${short})${low}`,
    cls: info.loading || offered || kept ? '' : 'warn',
    title: `Words found from the loudness envelope (pauses and dips), not the speech model${why && !offered && !kept ? `: ${why}` : ''}.${tail}${lowTitle}${split}`,
  };
}

/**
 * Semitone ticks from the clip json in use (`from`) onto a json being
 * restored (`to`, an undo snapshot), so a tick set while the snapshot sat in
 * the history (in the Editor, say) is not undone by a cut undo. A restored
 * slice takes the tick of the current slice with the same edges, else of its
 * best-overlapping current slice of the same kind when that pairing is
 * one-to-one (a merge undo restores each half's own tick). Returns `to`
 * itself when nothing changes, else a copy.
 */
export function carryTicks(from, to) {
  const cur = from?.syllables || [], old = to?.syllables || [];
  if (!cur.length || !old.length) return to;
  const kindOf = (s) => s.kind ?? 'word';
  const byKey = new Map(cur.map((s) => [`${kindOf(s)}|${sliceKey(s)}`, s]));
  const best = old.map((o) => {
    const same = byKey.get(`${kindOf(o)}|${sliceKey(o)}`);
    if (same) return { s: same, exact: true };
    let b = null, score = 0;
    for (const n of cur) {
      if (kindOf(n) !== kindOf(o)) continue;
      const inter = Math.min(o.end, n.end) - Math.max(o.start, n.start);
      if (inter <= 0) continue;
      const sc = inter / (Math.max(o.end, n.end) - Math.min(o.start, n.start));
      if (sc > score) { score = sc; b = n; }
    }
    return b ? { s: b, exact: false } : null;
  });
  const uses = new Map();
  for (const m of best) if (m) uses.set(m.s, (uses.get(m.s) || 0) + 1);
  let changed = false;
  const syllables = old.map((o, i) => {
    const m = best[i];
    if (!m || (!m.exact && uses.get(m.s) > 1)) return o;
    const want = transposeSt(m.s.transpose_st);
    if (want === transposeSt(o.transpose_st) && (want !== 0 || o.transpose_st === undefined)) return o;
    changed = true;
    const x = { ...o };
    if (want) x.transpose_st = want; else delete x.transpose_st;
    return x;
  });
  return changed ? { ...to, syllables } : to;
}

/**
 * How the Clips screen's Ctrl+Z (dir -1) or Ctrl+Y (dir 1) handles a tick
 * entry `e` ({ from, to, edEntry }: edEntry = the Editor history entry
 * setSyllableTranspose made). 'shared': the Editor's matching stack has
 * that entry on top, so pop it there (state.act undo/redo) and both
 * histories agree. 'skip': the value is already where this step would put
 * it (undone or redone in the Editor): pass over the entry. 'set': the
 * Editor history no longer holds it (rebuilt): set the value directly.
 */
export function tickStepAction(e, dir, { valueNow, loopTop }) {
  if (e?.edEntry && loopTop === e.edEntry) return 'shared';
  const target = dir < 0 ? e.from : e.to;
  if (valueNow === null || valueNow === undefined || valueNow === target) return 'skip';
  return 'set';
}

/** Does a 'clips' event mean the screen's undo snapshots no longer apply?
 *  A tick edits the json in place (reason 'transpose'): the snapshots stand. */
export function historyInvalidated(detail, json, ownJson) {
  if (!json || detail?.reason === 'transpose') return false;
  return json !== ownJson;
}

/** A clip whose last word build took longer (ms) is built when the labeler rests or closes. */
const FAST_BUILD_MS = 60;
/** ...rests this long (ms). */
const BUILD_IDLE_MS = 2500;

/** fallbackReason of envelope words found while the model downloads. */
export const MODEL_LOADING = 'the speech model is loading';
/** ...while the model (loaded or in the browser cache) finds the words behind them. */
export const MODEL_RUNNING = 'the speech model is finding the words';
/** ...once the model's words arrived and are offered in the pending bar. */
export const MODEL_OFFERED = 'the speech model\'s words are offered';
/** ...after Keep mine. */
export const MODEL_KEPT = 'you kept these over the speech model\'s words';
/** A loaded model gets this long (ms) to find a new clip's words before the
 *  envelope's are shown instead (its words then replace them): no swap and no
 *  second play of word 1 when it is quick (WebGPU: about 150 ms on clip1). */
export const MODEL_RACE_MS = 250;

/** The progress line while the model loads or runs. */
export function alignProgressText(p, totalBytes = 0) {
  if (!p) return '';
  if (p.phase === 'download') {
    const total = p.total || totalBytes;
    if (p.cached) return `Speech model from cache (${fmtBytes(total)})`;
    return `Downloading speech model ${fmtBytes(p.loaded || 0)} / ${fmtBytes(total)}`;
  }
  if (p.phase === 'compile') return 'Preparing the speech model…';
  if (p.phase === 'detect') return p.total > 1 ? `Finding words… ${p.done}/${p.total}` : 'Finding words…';
  if (p.phase === 'align') return p.total > 1 ? `Splitting syllables… ${p.done}/${p.total}` : 'Splitting syllables…';
  return `Starting the speech model (${fmtBytes(totalBytes)} the first time)…`;
}

// ---- screen -----------------------------------------------------------------

export default function create(state, app) {
  const d = new Disposer(); // lives as long as the screen
  let md = null; // per mount

  // DOM ----------------------------------------------------------------------
  const picker = h('div.clip-picker', { role: 'tablist', 'aria-label': 'Clips' });
  const addBtn = h('button.btn.small.add-clip-btn', { onclick: () => toggleAddPanel(), title: 'Add a speech clip to the project' }, '+ Add clip');
  const placedChip = h('span.chip.placed-chip.hidden');
  // The clip's words (owner decision 2026-12-18): one chip per detected word
  // segment, the typed text (the transcript is derived from them). A click
  // opens the labeler at that word. An old clip without words shows its
  // transcript read-only here.
  const wordStrip = h('div.word-strip', { role: 'list', 'aria-label': 'Words' });
  const countChip = h('span.chip.count-chip');
  const MODEL_BYTES = MODELS[DEFAULT_MODEL]?.bytes || 0;
  const detectBtn = h('button.btn.small.primary.detect-btn', {
    onclick: () => labelOrDetect(),
    title: `Find the words in this clip (a ${fmtBytes(MODEL_BYTES)} speech model, downloaded once and cached in the browser; the loudness envelope until it is ready), then type each one (L)`,
  }, 'Detect words');
  const redetectBtn = h('button.btn.small.ghost.redetect-btn.hidden', { onclick: () => redetect(), title: 'Find the words again (the boxes are prefilled from the current slices)' }, 'Detect again');
  const sourceChip = h('span.chip.cut-source.word-source.hidden');
  // A click on these never takes the focus from the labeler's box: the next
  // typed word must not turn into screen hotkeys.
  const noFocusSteal = { onmousedown: (e) => e.preventDefault() };
  const alignBar = h('progress.align-bar', { max: 1, value: 0 });
  const alignText = h('span.align-text.small.muted');
  const alignCancel = h('button.btn.small.ghost.align-cancel', { ...noFocusSteal, onclick: () => { cancelAlign(); focusBox(); }, title: 'Stop loading or running the speech model; the envelope\'s words stay' }, 'Cancel');
  const alignStatus = h('span.align-status.hidden', { role: 'status' }, alignBar, alignText, alignCancel);
  // The model's words, held when they arrived after the user had started on
  // the envelope's and could not be carried over word for word.
  const pendingBar = h('div.pending-bar.hidden', { role: 'status' },
    h('span.small.pending-text', null, ''),
    h('button.btn.small.primary.pending-apply', { ...noFocusSteal, onclick: () => applyOffer(), title: 'Use the speech model\'s words; what you typed goes into their boxes (Alt+U)' }, 'Use them'),
    h('button.btn.small.ghost.pending-drop', { ...noFocusSteal, onclick: () => dropOffer(), title: 'Keep the envelope\'s words (Alt+K)' }, 'Keep mine'));

  // The labeler: type the word, Enter, type the word, Enter.
  const labBox = h('input.lab-input', { type: 'text', spellcheck: false, autocomplete: 'off', 'aria-label': 'The word you hear' });
  const labProgress = h('span.lab-progress.num');
  const labSpan = h('span.lab-span.small.muted.num');
  const labNote = h('span.lab-note.small');
  const labBtn = (cls, label, title, fn) => h(`button.btn.small.${cls}`, { ...noFocusSteal, title, onclick: () => { fn(); focusBox(); } }, label);
  const labBack = labBtn('ghost.lab-back', '← Back', 'The previous word (Shift+Enter)', () => labBackStep());
  const labReplay = labBtn('ghost.lab-replay', '↻ Replay', 'Play this word again (↑)', () => playSegment(lab?.index ?? 0));
  const labSkip = labBtn('ghost.lab-skip', 'Skip', 'Not a word: no slices, left out of the transcript (Alt+S, or Enter on an empty box)', () => labSkipStep());
  const labMerge = labBtn('ghost.lab-merge', 'Merge →', 'Join this word with the next one into one box (Alt+M)', () => labMergeStep());
  const labRest = labBtn('ghost.lab-rest', 'Skip rest', 'This word and every word after it that has no text are not words (music after the speech) (Alt+R)', () => labSkipRestStep());
  const labNext = labBtn('primary.lab-next', 'Next →', 'Keep the word and go to the next one (Enter)', () => labNextStep());
  const labDone = labBtn('ghost.lab-done', 'Done', 'Close the labeler (Esc or Ctrl+Enter)', () => closeLabeler());
  const labeler = h('div.labeler.hidden', { role: 'group', 'aria-label': 'Label the words' },
    labProgress, labBox, labNext, labBack, labReplay, labSkip, labMerge, labRest, labDone,
    h('span.lab-info', null, labSpan, labNote));

  const tapBtn = h('button.btn.small.tap-btn', { onclick: () => (tap?.running ? finishTap() : startTap()), title: 'Play the clip and tap any key on each syllable (T)' }, 'Tap to split');
  const speedBtns = [1, 0.5].map((r) => h('button.btn.small.speed-btn', { onclick: () => setSpeed(r), dataset: { rate: String(r) }, title: r === 1 ? 'Tap at normal speed' : 'Tap at half speed (tape: an octave lower)' }, r === 1 ? '1×' : '½×'));
  const snapBox = h('input.snap-box', { type: 'checkbox', checked: true, onchange: () => { snapTaps = snapBox.checked; } });
  const regionBtn = h('button.btn.small.region-btn', { onclick: () => addRegion(), title: 'Add the selected range as a region slice (A)' }, 'Add region');
  const undoBtn = h('button.btn.small.undo-btn', { onclick: () => undo(), title: 'Undo (Ctrl+Z)' }, 'Undo');
  const redoBtn = h('button.btn.small.redo-btn', { onclick: () => redo(), title: 'Redo (Ctrl+Y)' }, 'Redo');
  const playBtn = h('button.btn.small.play-btn', { onclick: () => togglePlayAll(), title: 'Play the clip, or the selected range (Enter)' }, '▶ Play');
  const tapBanner = h('div.tap-banner.hidden', { role: 'status' });
  const host = h('div.clips-timeline');
  const readout = h('span.readout.num');
  const tbody = h('tbody');
  const table = h('table.data.slices-table', null,
    h('thead', null, h('tr', null,
      h('th.num', null, '#'), h('th', null, 'Label'), h('th.num', null, 'Start'), h('th.num', null, 'End'),
      h('th.num', null, 'Length'), h('th.num', null, 'Anchor'), h('th', null, 'Note'), h('th.num', null, 'Hz'),
      h('th.num', null, 'Voiced'), h('th.num', { title: 'Loudness: RMS level of the slice in dBFS' }, 'Level'), h('th.num', null, 'Phrase'),
      h('th.tick-head', { title: 'Semitone ticks for every placement of this syllable, added on top of its pitch target (Chord, Key, Melody, Natural or Manual). Alt+↑/↓ on the selected slice. A placement can add its own ticks in the Editor.' }, 'Ticks'),
      h('th', null, ''))),
    tbody);
  const tableWrap = h('div.slices-table-wrap', null, table);
  const empty = h('div.clips-empty.hidden', null, h('p.muted', null, 'This project has no speech clip yet.'));

  // Add-clip panel: just the audio. Its words are found when it is added.
  const ADD_TEXT = 'Drop a speech clip here or click to choose (WAV, FLAC, MP3, Ogg, M4A): its words are found for you to type';
  const addZone = h('div.add-zone', null, h('div.add-zone-text', null, ADD_TEXT));
  const addGo = h('button.btn.primary.small.add-go', { disabled: true, onclick: () => addClipNow() }, 'Add clip');
  const addStatus = h('span.muted.small.add-status');
  const addPanel = h('div.add-panel.hidden', null, addZone,
    h('div.row', null, addGo, h('button.btn.small.ghost', { onclick: () => toggleAddPanel(false) }, 'Cancel'), addStatus));
  let addFile = null;
  d.add(fileDrop(addZone, {
    accept: '.wav,.flac,.mp3,.ogg,.oga,.opus,.m4a,.aac,.webm,audio/*', id: 'clip-file-input',
    onFiles: (files) => {
      addFile = files[0];
      addZone.classList.add('filled');
      addZone.querySelector('.add-zone-text').textContent = `${addFile.name} · ${fmtBytes(addFile.size)}`;
      addGo.disabled = false;
      addGo.focus(); // Enter adds it
    },
  }).dispose);

  // The next step of the journey (UI.md tabs: Song · Clips · Setup · Editor), as the Song screen's 'Next: Clips →'.
  const nextBtn = h('button.btn.primary.small.next-btn', { onclick: () => app.show('editor', { tap: true }), title: 'Tap the syllables into the song' }, 'Next: tap it in →');

  const sliceHints = h('div.hint-list.slice-hints', null,
    hint('Click wave', 'add cut'), hint('Drag line', 'move'), hint('× / Del', 'merge'),
    hint('Drag green knob', 'anchor', 'Drag knob'), hint('Drag empty wave', 'select', 'Drag wave'), hint('A', 'region'),
    hint('Click label strip', 'play slice', 'Click label'), hint('Space', 'play'), hint('T', 'tap to split'), hint('L', 'label words', null, 'hint-wide'),
    hint('Alt+↑ / Alt+↓', 'semitone', null, 'hint-wide'), hint('Ctrl+Z / Ctrl+Y', 'undo / redo', 'Ctrl+Z / Y'), hint('Tab', 'next clip'));
  const labelHints = h('div.hint-list.label-hints.hidden', null,
    hint('Enter', 'next'), hint('Shift+Enter', 'back'), hint('↑', 'replay'), hint('Tab', 'take guess'),
    hint('Enter on empty', 'not a word', 'Empty Enter'), hint('Alt+S', 'skip'), hint('Alt+M', 'merge'),
    hint('Alt+R', 'skip rest', null, 'hint-wide'),
    hint('Drag edge', 'move edge'), hint('Click word', 'go to it'), hint('Esc', 'done'));

  const el = h('section.screen.clips-screen', null,
    h('div.clips-bar', null, picker, addBtn, h('span.spacer'), placedChip, nextBtn),
    addPanel,
    empty,
    h('div.clips-tools', null,
      wordStrip,
      countChip,
      h('span.tool-sep'),
      detectBtn,
      redetectBtn,
      sourceChip,
      alignStatus,
      h('span.tap-group', null, tapBtn, ...speedBtns, h('label.snap-label.small.muted', { title: 'Move each tap to the quietest point just before it' }, snapBox, 'snap')),
      regionBtn,
      playBtn,
      h('span.tool-sep'),
      undoBtn, redoBtn),
    tapBanner,
    pendingBar,
    labeler,
    host,
    tableWrap,
    h('div.clips-hints.small.muted', null, sliceHints, labelHints, readout));

  // `short`: the key as shown on narrow screens (clips.css swaps it in under
  // 1500 px so the hints stay on one line at 1366x768); the full one stays the
  // tooltip.
  // `cls` 'hint-wide': shown only on screens 1500 px and wider (the Ticks
  // column header and buttons name the key on narrow ones).
  function hint(k, what, short = null, cls = '') {
    const key = short
      ? h('kbd', { title: k }, h('span.hint-long', null, k), h('span.hint-short', null, short))
      : h('kbd', null, k);
    return h('span.hint', cls ? { class: `hint ${cls}` } : null, key, ` ${what}`);
  }

  // State ------------------------------------------------------------------
  let view = null;
  let clipId = null;
  let selection = null; // { type: 'cut', t } | { type: 'syl', id }
  let range = null; // { t0, t1 } seconds
  let drag = null;
  let hover = null;
  let tap = null; // { taps, t0, t1, from, to, rate, running }
  let speed = 1;
  let snapTaps = true;
  let lastAudition = null;
  let lastTapLag = null; // seconds taken off the last tap pass
  let ownJson = null; // the json this screen installed last (its own 'clips' events)
  // clipId -> { conf: Map sliceKey -> the aligner's confidence for that slice }.
  const alignInfo = new Map();
  let alignJob = null; // { id, kind: 'detect'|'load', clipId, cancelled, progress }
  let alignSeq = 0;
  const detectQueue = []; // clip ids waiting for the model job in progress
  const alignLog = []; // progress lines as shown (debug, e2e)
  let alignerMod = null;
  // clipId -> the clip's words state (wordsOf): { source, fallbackReason, model,
  // backend, loading, draft, draftBasis, touched, offer, status, needsRefine }.
  //   draft: segments found for a clip whose slices were not made from them
  //     (an old clip), kept here until the first change commits them;
  //   draftBasis: the segments the clip's current slices count as built from;
  //   status: Map segKey -> { status, error, method, conf } from the last builds;
  //   needsRefine: segKeys split by the envelope that the aligner should redo.
  const wordState = new Map();
  let lab = null; // the open labeler: { clipId, index, session }
  // Keys typed between Enter on Add clip (or a first Detect words) and the
  // labeler opening: { clipId|null, keys: [char | 'Backspace' | 'Enter'], at }.
  // They are typed into the labeler when it opens, never taken as hotkeys.
  let typeAhead = null;
  let raceMs = MODEL_RACE_MS; // test hook: _raceMs
  let labSession = 0;
  let labStep = 0; // numbers the undo steps of word builds
  let refining = 0; // aligner refinements in flight (debug, e2e)
  const labLog = []; // labeler timings (debug, e2e): { kind, at, ms }
  const histories = new Map(); // clipId -> { undo: [], redo: [] }
  // clipId -> Set of sliceKey: word slices the user has heard (audition) or
  // made by hand (a cut added, moved or merged). Feeds the count chip's ✓.
  const reviewedSlices = new Map();
  const reviewedOf = (id = clipId) => {
    let x = reviewedSlices.get(id);
    if (!x) { x = new Set(); reviewedSlices.set(id, x); }
    return x;
  };
  const peaksCache = new WeakMap();
  let colors = null;
  let geo = { json: null, words: [], wordIdx: [], regionIdx: [], handles: [], labels: [] };
  // Scratch geometry for drawing a drag preview without allocating per frame.
  let gs = new Float64Array(16), ge = new Float64Array(16), ga = new Float64Array(16);
  const widths = new Map();

  const current = () => (clipId ? state.clipById(clipId) : null);
  const durationOf = (c) => (c ? c.mono.length / c.buffer.sampleRate : 0);
  const hist = (id = clipId) => {
    let x = histories.get(id);
    if (!x) { x = { undo: [], redo: [] }; histories.set(id, x); }
    return x;
  };
  const flats = () => {
    const k = state.song?.key;
    try { return k?.tonic ? keyPrefersFlats(nameToPc(k.tonic), k.scale) : false; } catch { return false; }
  };

  /** Geometry of the current json: word/region indices and cut handles (cached per json object). */
  function geometry() {
    const c = current();
    const json = c?.json || null;
    if (geo.json === json) return geo;
    const syls = json?.syllables || [];
    const wordIdx = [], regionIdx = [];
    syls.forEach((s, i) => ((s.kind ?? 'word') === 'region' ? regionIdx : wordIdx).push(i));
    wordIdx.sort((a, b) => syls[a].start - syls[b].start);
    const words = wordIdx.map((i) => syls[i]);
    geo = { json, words, wordIdx, regionIdx, handles: handlesOf(words), labels: syllabify(json?.transcript || '').syllables };
    if (gs.length < syls.length) { const n = syls.length * 2; gs = new Float64Array(n); ge = new Float64Array(n); ga = new Float64Array(n); }
    return geo;
  }

  // ---- edits --------------------------------------------------------------

  /**
   * One undoable slice edit. fn(items, ctx) mutates the buildClip inputs
   * (clip order) and may return { transcript, wordSegments, wordSource } or
   * false (no change). Without wordSegments, a clip's word segments follow
   * the cuts (syncSegmentsToSlices). `id`: the clip (default the current
   * one). Commits with the same `coalesce` key within `coalesceMs` are one
   * undo step.
   */
  function commit(label, fn, { id = clipId, coalesce = null, coalesceMs = COALESCE_MS, review = true, quiet = false } = {}) {
    const c = id ? state.clipById(id) : null;
    if (!c) return null;
    const before = c.json;
    const items = before.syllables.map(sliceInput);
    const beforeWords = wordList(items.map((x) => ({ ...x })));
    let text = before.transcript ?? '';
    const r = fn(items, c);
    if (r === false) return null;
    if (r && typeof r.transcript === 'string') text = r.transcript;
    let wordSegments = null, wordSource = before.word_source ?? null;
    if (r && Array.isArray(r.wordSegments)) {
      wordSegments = r.wordSegments;
      if (r.wordSource) wordSource = r.wordSource;
    } else if (Array.isArray(before.word_segments)) {
      wordSegments = syncSegmentsToSlices(before.word_segments, beforeWords, wordList(items));
      // A hand edit: a refinement still to come must not overwrite it.
      wordState.get(before.id)?.needsRefine.clear();
    }
    const warnings = [];
    const built = buildClip({
      id: before.id, audio: before.audio, sampleRate: c.buffer.sampleRate, duration: durationOf(c),
      transcript: text, slices: items, mono: c.mono, warnings, wordSegments, wordSource,
    });
    // Unknown top-level fields written by other tools survive the rebuild.
    const after = { ...before, ...built };
    if (sameClip(before, after)) return null;
    if (!quiet) for (const w of warnings) toast(w, 'warn', 5000);
    // Word slices this hand edit made (new edges) count as looked at. Proposals
    // (a tap pass, a word build) make slices nobody has checked yet.
    if (review) {
      const old = new Set((before.syllables || []).filter((x) => (x.kind ?? 'word') === 'word').map(sliceKey));
      const seen = reviewedOf(before.id);
      for (const x of after.syllables) if ((x.kind ?? 'word') === 'word' && !old.has(sliceKey(x))) seen.add(sliceKey(x));
    }
    const hx = hist(before.id);
    const last = hx.undo[hx.undo.length - 1];
    const now = performance.now();
    const { moves } = install(after, before);
    if (coalesce && last && last.coalesce === coalesce && now - last.at < coalesceMs) {
      last.at = now;
      if (moves.length) last.moves = (last.moves || []).concat(moves);
    } else hx.undo.push({ json: before, label, coalesce, at: now, moves, restore: [] });
    hx.redo.length = 0;
    return after;
  }

  function sameClip(a, b) {
    return a.transcript === b.transcript && JSON.stringify(a.syllables) === JSON.stringify(b.syllables)
      && JSON.stringify(a.word_segments ?? null) === JSON.stringify(b.word_segments ?? null) && (a.word_source ?? null) === (b.word_source ?? null);
  }

  /**
   * Put a json in the state; placements follow their slices to new ids, and
   * placements of a deleted slice are removed. Returns { moves, removed }:
   * the placement moves made by a fresh edit (kept in its undo entry) and the
   * placements removed because their slice is gone in `next`.
   *
   * Undo and redo pass `replay` ({ moves, dir, restore }) to replay the
   * recorded moves rather than re-derive a mapping: a merge folds two ids
   * into one, and no overlap rule can split them again. `restore` are the
   * placements the opposite step removed, put back now. A placement the user
   * added since (on a slice this step deletes) is removed and recorded too.
   */
  function install(next, prev, replay = null) {
    // Same id list: syllable n is still syllable n (a moved cut or anchor, a
    // relabel), so placements stay put even where the overlap shifted.
    const map = sameIdList(prev, next) ? new Map() : remapIds(prev, next);
    let moves = [], removed = [];
    const restore = replay?.restore || [];
    if (state.project && map.size) {
      if (!replay) {
        moves = placementMoves(state.project.events, map);
        removed = moves.filter((m) => m.to === null);
      } else {
        moves = replay.moves;
        const key = (m) => `${m.voice}@${m.pos}`;
        const covered = new Set([...moves, ...restore].map(key));
        const gone = new Map();
        for (const [k, v] of map) if (v === null) gone.set(k, null);
        removed = placementMoves(state.project.events, gone).filter((m) => !covered.has(key(m)));
      }
    } else if (replay) moves = replay.moves;
    if ((moves.length || removed.length || restore.length) && state.loop && state.project) {
      // Before setClipJson: it rebuilds the placement loop, so this remap is
      // not left behind as an editor undo step pointing at the old numbering.
      state.edit('Follow renumbered slices', (project) => {
        applyMoves(project, moves, replay ? replay.dir : 1);
        applyMoves(project, restore, -1);
        if (replay) applyMoves(project, removed, 1);
      });
      if (removed.length) toast(`${removed.length} placement${removed.length === 1 ? '' : 's'} of a deleted slice removed (Ctrl+Z restores ${removed.length === 1 ? 'it' : 'them'})`, 'warn', 5000);
    }
    if (next.id === clipId && selection?.type === 'syl' && map.has(selection.id)) {
      const id = map.get(selection.id);
      selection = id ? { type: 'syl', id } : null;
    }
    ownJson = next;
    state.setClipJson(next);
    return { moves: replay ? [] : moves, removed: replay ? removed : [] };
  }

  function undo() { step(-1); }
  function redo() { step(1); }

  /** Undo (dir -1) or redo (dir 1) one entry of the clip's history: a cut
   *  edit (a json snapshot) or a syllable tick. */
  function step(dir) {
    if (clipId) flushWords(clipId);
    const c = current();
    const hx = c && hist();
    const from = dir < 0 ? hx?.undo : hx?.redo, to = dir < 0 ? hx?.redo : hx?.undo;
    let e = from?.pop();
    // A tick already undone (or redone) in the Editor is passed over: this
    // Ctrl+Z goes on to the newest step still in effect.
    const skipped = [];
    while (e?.kind === 'tick' && tickStepAction(e, dir, { valueNow: tickNow(e), loopTop: loopTop(dir) }) === 'skip') {
      to.push(e);
      skipped.push(e.label);
      e = from.pop();
    }
    if (!e) {
      if (skipped.length) { flash(`${skipped.join(', ')}: already ${dir < 0 ? 'undone' : 'redone'} in the Editor`); updateTools(); } else toast(dir < 0 ? 'Nothing to undo' : 'Nothing to redo');
      return;
    }
    if (e.kind === 'tick') {
      if (tickStepAction(e, dir, { valueNow: tickNow(e), loopTop: loopTop(dir) }) === 'shared') {
        // The Editor's own entry: pop it there, so both histories agree.
        state.act(dir < 0 ? 'undo' : 'redo');
      } else {
        setTick(e.clipId, e.syllableId, dir < 0 ? e.from : e.to);
        e.edEntry = loopTop(-1);
      }
      to.push(e);
    } else {
      const moves = e.moves || [];
      const was = c.json; // install replaces c.json
      // Ticks set since the snapshot (here or in the Editor) stay.
      const { removed } = install(carryTicks(was, e.json), was, { moves, dir, restore: e.restore || [] });
      to.push({ json: was, label: e.label, at: 0, moves, restore: removed });
      // The words go back with the slices; a draft of words not yet committed is gone.
      const w = wordState.get(c.json.id);
      if (w) { w.draft = null; w.draftBasis = null; }
    }
    flash(`${dir < 0 ? 'Undo' : 'Redo'}: ${e.label}`);
    updateTools();
  }

  /** The top of the Editor (placement loop) undo (dir -1) or redo stack. */
  function loopTop(dir) {
    const s = dir < 0 ? state.loop?._undo : state.loop?._redo;
    return Array.isArray(s) && s.length ? s[s.length - 1] : null;
  }

  /** A tick entry's syllable value now, or null when the syllable is gone. */
  function tickNow(e) {
    const s = state.clipById(e.clipId)?.json.syllables?.find((x) => x.id === e.syllableId);
    return s ? transposeSt(s.transpose_st) : null;
  }

  function setTick(cid, sid, st) {
    try { return state.setSyllableTranspose(cid, sid, st); } catch (err) { toast(err.message, 'warn', 4000); return null; }
  }

  /** One semitone tick on a syllable's default (every placement of it). */
  function tickSyllable(index, delta) {
    const c = current();
    const s = c?.json.syllables[index];
    if (!s) return;
    const from = transposeSt(s.transpose_st), want = transposeSt(from + delta);
    if (want === from) { flash(`Ticks stop at ±${TRANSPOSE_MAX_ST} st`); return; }
    const r = setTick(c.json.id, s.id, want);
    if (!r) return;
    const hx = hist(c.json.id);
    const label = `${s.label || s.id} ${tickText(r.to)} st`;
    hx.undo.push({ kind: 'tick', clipId: c.json.id, syllableId: s.id, from: r.from, to: r.to, label, at: performance.now(), edEntry: loopTop(-1) });
    hx.redo.length = 0;
    select({ type: 'syl', id: s.id });
    flash(`${label}${r.placements ? ` · ${r.placements} placement${r.placements === 1 ? '' : 's'}` : ''}`);
    audition(index);
    updateTools();
  }

  const wordList = (items) => items.filter((s) => s.kind === 'word').sort((a, b) => a.start - b.start);

  function addCut(t) {
    const c = current();
    if (!c) return;
    const w = geometry().words.find((s) => t > s.start && t < s.end);
    if (!w) { toast('Click inside a slice to cut it; drag an outer edge to extend the speech', 'warn'); return; }
    if (t - w.start < MIN_SLICE_S || w.end - t < MIN_SLICE_S) { toast('Too close to a cut', 'warn'); return; }
    commit('Add cut', (items) => {
      const words = wordList(items);
      const it = words.find((s) => t > s.start && t < s.end);
      if (!it) return false;
      const right = { start: t, end: it.end, kind: 'word' };
      it.end = t;
      // Manual fields stay with the piece holding the manual anchor (else the left one).
      if (it.anchor_manual && it.anchor >= t) {
        Object.assign(right, pick(it, ['anchor', 'anchor_manual', 'f0_hz', 'f0_manual', 'transpose_st']));
        for (const k of ['anchor', 'anchor_manual', 'f0_hz', 'f0_manual', 'transpose_st']) delete it[k];
      }
      items.push(right);
    });
    selection = { type: 'cut', t };
  }

  function mergeAt(handle) {
    if (!handle || handle.kind === 'edge') { toast('An outer edge cannot be merged; drag it instead', 'warn'); return; }
    const L = handle.left >= 0 ? handle.left : handle.right - 1;
    const R = L + 1;
    const g = geometry();
    if (L < 0 || R >= g.words.length) return;
    const t0 = g.words[L].start, t1 = g.words[R].start;
    commit('Merge slices', (items) => {
      const words = wordList(items);
      const a = words.find((s) => Math.abs(s.start - t0) < 1e-9);
      const b = words.find((s) => Math.abs(s.start - t1) < 1e-9);
      if (!a || !b || a === b) return false;
      a.end = Math.max(a.end, b.end);
      // The left slice's manual fields win; the right one only fills a gap
      // in pitch and ticks.
      if (!a.f0_manual && b.f0_manual) { a.f0_manual = true; a.f0_hz = b.f0_hz; }
      if (!transposeSt(a.transpose_st) && transposeSt(b.transpose_st)) a.transpose_st = transposeSt(b.transpose_st);
      items.splice(items.indexOf(b), 1);
    });
    if (selection?.type === 'cut') selection = null;
  }

  function moveHandle(handle, t, { nudge = false } = {}) {
    const g = geometry();
    const L = handle.left >= 0 ? g.words[handle.left] : null;
    const R = handle.right >= 0 ? g.words[handle.right] : null;
    const ls = L?.start, rs = R?.start;
    commit(handle.kind === 'cut' ? 'Move cut' : 'Move edge', (items) => {
      const words = wordList(items);
      const a = L ? words.find((s) => Math.abs(s.start - ls) < 1e-9) : null;
      const b = R ? words.find((s) => Math.abs(s.start - rs) < 1e-9) : null;
      if (a) a.end = t;
      if (b) b.start = t;
    }, { coalesce: nudge ? `nudge:${handle.left}:${handle.right}` : null });
    if (handle.kind === 'cut') selection = { type: 'cut', t };
  }

  /** A slice the user set something on by hand counts as looked at. */
  function markReviewed(json, index) {
    const s = json?.syllables[index];
    if (s && (s.kind ?? 'word') === 'word') reviewedOf(json.id).add(sliceKey(s));
  }

  function setAnchor(index, t) {
    const syl = current()?.json.syllables[index];
    if (!syl) return;
    markReviewed(commit('Move anchor', (items) => { items[index].anchor = t; items[index].anchor_manual = true; }), index);
  }

  function resetAnchor(index) {
    markReviewed(current()?.json, index);
    commit('Reset anchor', (items) => {
      if (!items[index]?.anchor_manual) return false;
      delete items[index].anchor_manual;
      delete items[index].anchor;
    });
  }

  function setNote(index, text) {
    const syl = current()?.json.syllables[index];
    if (!syl) return;
    const r = parseNote(text, syl.f0_hz || current().json.f0_median_hz);
    if (r.error) { toast(r.error, 'warn', 4000); refreshTable(); return; }
    if (r.clear) {
      commit('Clear note', (items) => {
        if (!items[index].f0_manual) return false;
        delete items[index].f0_manual;
        delete items[index].f0_hz;
      });
      return;
    }
    // Warn, never block: a typed pitch outside the speaking range still applies.
    if (r.hz < F0_MIN_HZ || r.hz > F0_MAX_HZ) toast(`${r.hz.toFixed(1)} Hz is outside the speaking range (${F0_MIN_HZ}–${F0_MAX_HZ} Hz); applied anyway`, 'warn', 4000);
    markReviewed(commit('Set note', (items) => { items[index].f0_manual = true; items[index].f0_hz = Math.round(r.hz * 100) / 100; }), index);
  }

  function addRegion(r = range) {
    if (!current()) return;
    if (!r || !(r.t1 - r.t0 >= MIN_SLICE_S)) { toast('Drag across the waveform to select a range first', 'warn'); return; }
    const t0 = Math.max(0, r.t0), t1 = Math.min(durationOf(current()), r.t1);
    const after = commit('Add region', (items) => { items.push({ start: t0, end: t1, kind: 'region', label: 'region' }); });
    if (!after) return;
    const reg = after.syllables.filter((s) => s.kind === 'region').sort((a, b) => Math.abs(a.start - t0) - Math.abs(b.start - t0))[0];
    range = null;
    view?.setSelection(null);
    if (reg) {
      selection = { type: 'syl', id: reg.id };
      // Name it right away: the label is how the tray tells a laugh from a breath.
      requestAnimationFrame(() => {
        const inp = tbody.querySelector(`input.region-label[data-id="${reg.id}"]`);
        if (inp) { inp.focus(); inp.select(); }
      });
    }
  }

  function deleteRegion(index) {
    commit('Delete region', (items) => {
      if (items[index]?.kind !== 'region') return false;
      items.splice(index, 1);
    });
    selection = null;
  }

  function renameRegion(index, label) {
    const v = String(label || '').trim() || 'region';
    commit('Rename region', (items) => {
      if (items[index]?.kind !== 'region' || items[index].label === v) return false;
      items[index].label = v;
    });
  }

  function moveRegionEdge(index, side, t) {
    commit('Resize region', (items) => {
      const it = items[index];
      if (it?.kind !== 'region') return false;
      if (side === 'start') it.start = t; else it.end = t;
    });
  }

  // ---- words: detect, label, syllables (owner decision 2026-12-18) -------------

  const clipKeyOf = (c) => `${c.json.id}|${c.json.audio}`;
  const hasWordSlices = (json) => (json?.syllables || []).some((s) => (s.kind ?? 'word') === 'word');
  /** Clips given their first detection while shown this session (autoDetect runs it once per clip). */
  const autoTried = new Set();

  /**
   * A clip with no words yet (no word slices and no word_segments: what New
   * project creates) gets its words found when it is first shown, and the
   * labeler opens on them, as Add clip does (and again on later visits while
   * none is typed). Finding runs once per clip per session, so a
   * clip whose envelope hears nothing is not run again on every visit.
   */
  function autoDetect(id) {
    const c = id ? state.clipById(id) : null;
    if (!md || !c || tap?.running) return;
    if (hasWordSlices(c.json) || wordState.get(id)?.draft) return;
    if (c.json.word_segments?.length) {
      // Found on an earlier visit and never typed: carry on with the typing.
      if (!lab) openLabeler(id);
      return;
    }
    if (autoTried.has(id) || Array.isArray(c.json.word_segments)) return;
    if (alignJob?.clipId === id || detectQueue.includes(id) || wordState.get(id)?.loading) return;
    autoTried.add(id);
    detectClip(id);
  }

  /** The clip's words state (see wordState). */
  function wordsOf(id = clipId) {
    let w = wordState.get(id);
    if (!w) {
      const j = state.clipById(id)?.json;
      w = {
        source: j?.word_source ?? null, fallbackReason: null, model: null, backend: null, loading: false,
        draft: null, draftBasis: null, touched: false, offer: null, status: new Map(), needsRefine: new Set(),
        refining: false, refineAgain: false, buildMs: 0, deferred: false, flushTimer: 0,
      };
      wordState.set(id, w);
    }
    return w;
  }

  /** The clip's word segments: a draft not committed yet, else the json's; null when it has none. */
  function segsOf(id = clipId) {
    const w = wordState.get(id);
    if (w?.draft) return w.draft;
    const j = state.clipById(id)?.json;
    return Array.isArray(j?.word_segments) ? j.word_segments : null;
  }

  /** A segment's status: from the last build when known, else what the screen can tell. */
  function statusOfSeg(id, seg) {
    return wordState.get(id)?.status.get(segKey(seg)) || segmentStatus(seg);
  }

  function confOf(id) {
    let a = alignInfo.get(id);
    if (!a) { a = { conf: new Map() }; alignInfo.set(id, a); }
    return a.conf;
  }

  /** Word slices of the current json per segment index (overlap). */
  function slicesBySegment(json, segs) {
    const ws = (json?.syllables || []).filter((s) => (s.kind ?? 'word') === 'word').sort((a, b) => a.start - b.start);
    const own = assignToSegments(ws, segs || []);
    const out = (segs || []).map(() => []);
    ws.forEach((s, k) => { if (own[k] >= 0) out[own[k]].push(s); });
    return out;
  }

  async function alignModule() {
    alignerMod ??= await import('../../speech/align/index.js');
    return alignerMod;
  }

  /** The shared aligner (state.services.aligner), made on first need. */
  function alignerClient(mod) {
    state.services ||= {};
    state.services.aligner ??= new mod.AlignerClient();
    return state.services.aligner;
  }

  /** Is the model in the browser cache, so loading it takes a second rather than a download? */
  async function modelCached(mod, a) {
    try { return await mod.isModelCached(modelUrl(a?.model || DEFAULT_MODEL, a?.baseUrl ?? null)); } catch { return false; }
  }

  /** 'Detect words' for a clip without words, else the labeler at the first word still to type. */
  function labelOrDetect() {
    const c = current();
    if (!c || tap?.running) return;
    const segs = segsOf(c.json.id);
    if (segs?.length) { const k = firstUnlabeled(segs); openLabeler(c.json.id, k >= 0 ? k : 0); return; }
    detectClip(c.json.id, { ask: true });
  }

  /** Find the words again. Typed words go back into the new boxes (planWords:
   *  where their slices fall, a word that comes out the same keeps its cuts);
   *  words whose edges were dragged by hand come back exactly (the detector's
   *  `previous`, reconcileSegments). */
  async function redetect() {
    const c = current();
    if (!c) return;
    const segs = segsOf(c.json.id) || [];
    const typed = segs.filter((s) => cleanBoxText(s.text)).length;
    const hand = segs.filter((s) => s.start_manual || s.end_manual).length;
    if (typed || hand) {
      const ok = await modal({
        title: 'Find the words again?',
        body: h('p.muted', null, `${typed ? `The ${plural(typed, 'typed word')} go back into the new words' boxes where their slices fall, and a word that comes out the same keeps its cuts. ` : ''}${hand ? `${plural(hand, 'word')} whose edges you dragged ${hand === 1 ? 'stays' : 'stay'} as ${hand === 1 ? 'it is' : 'they are'}. ` : ''}Ctrl+Z restores the rest once you change something.`),
        actions: [{ label: 'Cancel', value: null }, { label: 'Detect again', value: true, kind: 'primary' }],
      });
      if (!ok || current()?.json.id !== c.json.id) return;
    }
    if (lab) closeLabeler();
    detectClip(c.json.id, { again: true });
  }

  const RACE_LOST = Symbol('race');

  /**
   * Finds a clip's words. A clip with no words yet gets the envelope's at
   * once (detectWordsEnvelope, a few ms) and the labeler opens on them; the
   * model (loaded, in the browser cache or downloading) runs behind them and
   * its words replace them when they land (modelWords). A loaded model gets
   * MODEL_RACE_MS first, so a quick one shows its own words straight away
   * (keys typed meanwhile wait in typeAhead). Detect again waits for the
   * model (the progress line, Cancel / Esc), except behind a download.
   */
  async function detectClip(cid, { ask = false, again = false } = {}) {
    const c0 = state.clipById(cid);
    if (!c0) return;
    if (ask && hasWordSlices(c0.json) && !Array.isArray(c0.json.word_segments)) {
      const n = c0.json.syllables.filter((s) => (s.kind ?? 'word') === 'word').length;
      const ok = await modal({
        title: 'Label this clip word by word?',
        body: h('p.muted', null, `Its words are found in the audio and their boxes prefilled from the ${plural(n, 'labelled slice')} it has. A word you confirm unchanged keeps its cuts; a word you change gets new ones (Ctrl+Z restores them).`),
        actions: [{ label: 'Cancel', value: null }, { label: 'Detect words', value: true, kind: 'primary' }],
      });
      if (!ok) return;
    }
    const c = state.clipById(cid);
    if (!c) return;
    const sr = c.buffer.sampleRate;
    const fresh = !(segsOf(cid)?.length);
    if (fresh && cid === clipId && !typeAhead) typeAhead = { clipId: cid, keys: [], at: performance.now() };
    const envelope = (why) => ({ ...detectWordsEnvelope(c.mono, sr), source: 'envelope', fallbackReason: why });
    if (alignJob) {
      if (alignJob.clipId !== cid && !detectQueue.includes(cid)) detectQueue.push(cid);
      // Behind another clip's model job (a download, or a slow WASM run): the
      // envelope's words now, so the labeler opens at once; the model's
      // follow on this clip's turn (modelWords).
      if (fresh && alignJob.clipId !== cid && !wordsOf(cid).loading) deliverWords(cid, envelope(MODEL_LOADING), { loading: true });
      else flash('The speech model is busy with another clip: this one is next');
      updateTools();
      return;
    }
    const job = { id: ++alignSeq, kind: 'detect', clipId: cid, cancelled: false, progress: null, behind: false };
    alignJob = job;
    const ahead = () => { job.behind = true; if (!wordsOf(cid).loading) deliverWords(cid, envelope(MODEL_RUNNING), { loading: true }); };
    // The model is not loaded: the envelope's words before anything is awaited.
    if (wordsOf(cid).loading) job.behind = true;
    else if (fresh && !state.services?.aligner?.ready) ahead();
    showProgress(job, { phase: 'start' });
    let r = null;
    try {
      const mod = await alignModule();
      if (job.cancelled) return;
      const aligner = alignerClient(mod);
      const opts = { aligner, clipKey: clipKeyOf(c), onProgress: (p) => showProgress(job, p) };
      if (again) opts.previous = (segsOf(cid) || []).filter((s) => s.start_manual || s.end_manual);
      if (!aligner.ready) {
        const cached = await modelCached(mod, aligner);
        if (job.cancelled) return;
        if (!cached) {
          // A download: the envelope's words now (unless they are in), the model's when it lands.
          if (!wordsOf(cid).loading) { job.behind = true; deliverWords(cid, envelope(MODEL_LOADING), { loading: true }); } else wordsOf(cid).fallbackReason = MODEL_LOADING;
          job.kind = 'load';
          updateTools();
        }
        try {
          await aligner.load({ onProgress: (p) => showProgress(job, p) });
        } catch (e) {
          if (job.cancelled) return;
          endJob(job);
          if (wordsOf(cid).loading) modelFailed(cid, e);
          else { console.warn('speech model unavailable:', e); deliverWords(cid, envelope(`the speech model is unavailable: ${e?.message || e}`)); }
          return;
        }
        if (job.cancelled) return;
        job.kind = 'detect';
        r = await mod.detectWordsWithAligner(c.mono, sr, opts);
      } else if (fresh && !wordsOf(cid).loading) {
        // Loaded: a short head start, then the envelope's words while it finishes.
        const run = mod.detectWordsWithAligner(c.mono, sr, opts);
        const first = await Promise.race([run, new Promise((res) => setTimeout(() => res(RACE_LOST), raceMs))]);
        if (job.cancelled) return;
        if (first === RACE_LOST) { ahead(); r = await run; } else r = first;
      } else {
        r = await mod.detectWordsWithAligner(c.mono, sr, opts);
      }
    } catch (e) {
      if (job.cancelled) return;
      if (wordsOf(cid).loading) { endJob(job); modelFailed(cid, e); return; }
      console.warn('speech model unavailable:', e);
      r = envelope(`the speech model is unavailable: ${e?.message || e}`);
    }
    if (job.cancelled) return;
    endJob(job);
    // A clip showing the envelope's words: the model's replace them, or are carried or offered.
    if (wordsOf(cid).loading) modelWords(cid, r); else deliverWords(cid, r);
  }

  /**
   * The model's words after the envelope's went in. Untouched: they replace
   * them. Started on: carried over word for word when every typed or skipped
   * word has one clear match (carryOneToOne; the box being typed in keeps its
   * text), else offered in the pending bar (Use them / Keep mine).
   */
  function modelWords(cid, r) {
    const w = wordsOf(cid);
    w.loading = false;
    for (const id of wordState.keys()) if (id !== cid) scheduleRefine(id);
    const c = state.clipById(cid);
    if (!c) return;
    if (r?.source !== 'aligner') {
      w.fallbackReason = r?.fallbackReason || 'the model heard no words';
      if (!(segsOf(cid)?.length)) dropTypeAhead(cid, 'no words were found');
      refreshAll();
      return;
    }
    if (!w.touched && !boxDirty(cid)) { deliverWords(cid, r, { swap: true }); return; }
    flushWords(cid);
    const json = state.clipById(cid).json;
    const carried = Array.isArray(json.word_segments) ? carryOneToOne(detectedSegs(r), segsOf(cid)) : null;
    if (carried) { deliverWords(cid, { ...r, segments: carried }, { swap: true, carried: true, build: true }); return; }
    w.offer = r;
    w.fallbackReason = MODEL_OFFERED;
    labLog.push({ kind: 'offer', at: performance.now(), clipId: cid, words: r.segments?.length || 0 });
    refreshAll();
  }

  function modelFailed(cid, e) {
    const w = wordsOf(cid);
    w.loading = false;
    w.fallbackReason = `the speech model is unavailable: ${e?.message || e}`;
    console.warn('speech model unavailable:', e);
    if (!(segsOf(cid)?.length)) dropTypeAhead(cid, 'no words were found');
    toast(`The speech model did not load (${e?.message || e}): the words come from the envelope`, 'warn', 6000);
    refreshAll();
  }

  const offerShown = () => !!(clipId && wordState.get(clipId)?.offer);

  /** "Use them" (Alt+U): the model's words, what was typed in their boxes
   *  (planWords), built now; the labeler stays on the word it was on. */
  function applyOffer() {
    const c = current();
    const w = c && wordState.get(c.json.id);
    if (!w?.offer) return;
    const r = w.offer;
    w.offer = null;
    const cid = c.json.id;
    if (lab?.clipId === cid) applyBox();
    flushWords(cid);
    // An old hand-labelled clip keeps its draft until each word is confirmed.
    deliverWords(cid, r, { swap: true, build: Array.isArray(state.clipById(cid)?.json.word_segments), accepted: true });
    focusBox();
  }

  /** "Keep mine" (Alt+K). */
  function dropOffer() {
    const c = current();
    const w = c && wordState.get(c.json.id);
    if (w?.offer) { w.offer = null; w.fallbackReason = MODEL_KEPT; }
    refreshAll();
    focusBox();
  }

  /** Has the user typed in the labeler box something not committed yet? */
  function boxDirty(cid) {
    if (!lab || lab.clipId !== cid) return false;
    const s = segsOf(cid)?.[lab.index];
    return cleanBoxText(labBox.value) !== cleanBoxText(s?.skip ? '' : s?.text);
  }

  /** A detection result's segments as empty boxes (edges rounded, the model's guess kept). */
  function detectedSegs(r) {
    return cloneSegments((r?.segments || []).map((s) => {
      const x = { start: r6(s.start), end: r6(s.end), text: '' };
      if (s.guess) x.guess = String(s.guess);
      if (Number.isFinite(s.confidence)) x.confidence = s.confidence;
      if (s.skip) x.skip = true;
      if (s.text) x.text = cleanBoxText(s.text);
      if (s.start_manual) x.start_manual = true;
      if (s.end_manual) x.end_manual = true;
      return x;
    }));
  }

  /**
   * Detected words -> the clip (planWords: boxes prefilled, skips carried, and
   * the basis its slices count as built from). A clip with slices keeps them
   * as a draft until the first change (words confirmed unchanged keep their
   * cuts), unless `build` (the model's words accepted or carried word for
   * word: built now, a word whose edges changed split again inside them);
   * a clip without slices is built at once.
   * The labeler: a first detection opens it (word 1 when boxes were
   * prefilled, else the first word to type) and types what was typed ahead;
   * new words for a clip being labelled keep it on the word overlapping the
   * one it was on, with the box as typed (it plays again only when that word
   * moved); "Use them" with nothing left to type closes it.
   */
  function deliverWords(cid, r, { swap = false, loading = false, build = false, carried = false, accepted = false } = {}) {
    const c = state.clipById(cid);
    if (!c) return;
    const w = wordsOf(cid);
    const oldSegs = segsOf(cid);
    const builtBefore = Array.isArray(c.json.word_segments);
    const wasOpen = lab?.clipId === cid;
    const oldCur = wasOpen ? oldSegs?.[lab.index] || null : null;
    const dirty = wasOpen && boxDirty(cid) ? labBox.value : null;
    Object.assign(w, { source: r.source, fallbackReason: r.fallbackReason ?? null, model: r.model ?? null, backend: r.backend ?? null, loading, touched: false, offer: null });
    const plan = planWords(detectedSegs(r), c.json, { oldSegs, prefill: !carried });
    const segs = plan.segs;
    const how = plan.prefill;
    if (hasWordSlices(c.json) && !build) {
      w.draft = segs;
      w.draftBasis = plan.basis;
    } else {
      w.draft = null;
      w.draftBasis = null;
      // The envelope's words and the model's that replace them untouched are one undo step.
      if (!swap || !w.detectKey || accepted || carried) w.detectKey = `detect:${cid}:${++labStep}`;
      buildWords(cid, segs, { label: accepted ? 'Use the model words' : carried ? 'The speech model\'s words' : 'Detect words', coalesce: w.detectKey });
    }
    labLog.push({ kind: swap ? 'swap' : 'detected', at: performance.now(), clipId: cid, source: r.source, words: segs.length, prefill: how, carried, accepted });
    if (!segs.length) {
      if (loading) { refreshAll(); return; } // the envelope heard nothing: the model's words may still come
      if (wasOpen) closeLabeler();
      dropTypeAhead(cid, 'no words were found');
      toast(`No words found in this clip${r.fallbackReason ? ` (${r.fallbackReason})` : ''}`, 'warn', 5000);
      refreshAll();
      return;
    }
    const src = r.source === 'aligner' ? 'the speech model' : 'the loudness envelope';
    const check = plan.method === 'order' ? ': check each box, they were filled in order' : ': check each with Enter';
    toast(carried ? `The speech model's words replace the envelope's (${plural(segs.length, 'word')}, what you typed kept)`
      : accepted ? `The speech model's ${plural(segs.length, 'word')} are in, with what you typed`
        : swap ? `The speech model found ${plural(segs.length, 'word')}: they replace the envelope's${how ? ' (boxes prefilled again)' : ''}`
          : `${plural(segs.length, 'word')} found by ${src}${how ? `, boxes prefilled from the ${how === 'slices' ? 'labelled slices' : 'transcript'}${check}` : ': type each one, Enter for the next'}`);
    if (clipId !== cid || tap?.running) { refreshAll(); return; }
    const k = firstUnlabeled(segs);
    if (wasOpen) {
      if (accepted && k < 0) { closeLabeler(); return; }
      const at = how === 'slices' && !builtBefore ? 0 : Math.max(0, bestOverlap(segs, oldCur));
      const s = segs[at];
      const moved = !oldCur || Math.abs(s.start - oldCur.start) > 0.03 || Math.abs(s.end - oldCur.end) > 0.03;
      goTo(at, { commitBox: false, play: moved });
      if (dirty != null && lab) { labBox.value = dirty; try { labBox.setSelectionRange(dirty.length, dirty.length); } catch { /* detached */ } refreshAll(); }
    } else if (!swap || !oldSegs?.length) openLabeler(cid, how ? 0 : k >= 0 ? k : 0);
    else if (accepted && k >= 0) openLabeler(cid, k);
    else refreshAll();
  }

  /** A key typed before the labeler opened (typeAhead): kept for it, never a hotkey. */
  function bufferKey(e) {
    const ta = typeAhead;
    if (!ta || lab || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return false;
    if (performance.now() - ta.at > 120000) { typeAhead = null; return false; }
    const k = e.key;
    let n = 0; // characters in the box being typed (since the last Enter)
    for (const x of ta.keys) n = x === 'Enter' ? 0 : x === 'Backspace' ? Math.max(0, n - 1) : n + 1;
    if (k === 'Escape') { typeAhead = null; return false; }
    // Every Enter counts, a leading one too: an empty Enter skips a word (a breath before the first), and dropping
    // it would put every later word one box early. The Enter that added the clip came before typeAhead was armed.
    if (k === 'Enter') { if (!e.repeat) ta.keys.push('Enter'); return true; }
    if (k === 'Backspace') { if (n > 0) ta.keys.push('Backspace'); return true; }
    if (k === ' ') { if (n > 0) ta.keys.push(' '); return true; }
    if (k.length === 1) { ta.keys.push(k); return true; }
    return false;
  }

  /** The keys typed ahead, typed into the labeler that just opened on clip cid. */
  function applyTypeAhead(cid) {
    const ta = typeAhead;
    if (!ta || (ta.clipId != null && ta.clipId !== cid)) return;
    typeAhead = null;
    if (!lab || lab.clipId !== cid || !ta.keys.length) return;
    labLog.push({ kind: 'typeahead', at: performance.now(), clipId: cid, keys: ta.keys.length });
    for (const k of ta.keys) {
      if (!lab) break;
      if (k === 'Enter') { labNextStep(); continue; }
      const a = labBox.selectionStart ?? labBox.value.length, b = labBox.selectionEnd ?? a;
      if (k === 'Backspace') { if (a !== b) labBox.setRangeText('', a, b, 'end'); else if (a > 0) labBox.setRangeText('', a - 1, a, 'end'); } else labBox.setRangeText(k, a, b, 'end');
    }
  }

  /** Forget what was typed ahead for clip cid (no labeler will open for it). */
  function dropTypeAhead(cid, why) {
    const ta = typeAhead;
    if (!ta || (ta.clipId != null && ta.clipId !== cid)) return;
    typeAhead = null;
    const text = ta.keys.filter((x) => x.length === 1).join('');
    if (text.trim()) toast(`What you typed ("${text.trim().slice(0, 30)}") was dropped: ${why}`, 'warn', 5000);
  }

  /**
   * Segments -> the clip, at once (syllablesFromSegments: a box of several
   * syllables is split by the envelope inside its segment). Segments whose
   * slices are unchanged keep them (spliceWordSlices). Every build of one
   * labeler session is one undo step. Boxes of several syllables are then
   * refined by the aligner when it is loaded (scheduleRefine).
   */
  function buildWords(cid, segs, { label = 'Label words', coalesce = null } = {}) {
    const c = state.clipById(cid);
    if (!c) return null;
    const w = wordsOf(cid);
    const t0 = performance.now();
    clearTimeout(w.flushTimer);
    w.flushTimer = 0;
    w.deferred = false;
    const sorted = cloneSegments(segs);
    const basis = w.draft ? w.draftBasis : (Array.isArray(c.json.word_segments) ? c.json.word_segments : null);
    // Only the words that do not keep their slices are split (the rest would
    // be thrown away): one typed word costs one word's split.
    const keep = keptWordKeys({ oldWords: wordList(c.json.syllables.map(sliceInput)), basis, segs: sorted });
    const todo = sorted.filter((s) => !s.skip && cleanBoxText(s.text) && !keep.has(segKey(s)));
    const res = syllablesFromSegments(c.mono, c.buffer.sampleRate, todo);
    const fresh = freshBySegment(todo, res);
    // A box with a problem (a digit, no letters, more syllables than fit) makes
    // no slices and stays out of the transcript, so the labels stay one per
    // slice and no 7 ms slice reaches the song; its chip is red until fixed.
    const made = wordsWithSlices(sorted);
    const transcript = transcriptFromSegments(made);
    // One undo step per labeler action (a staged batch on a long clip is one).
    const key = coalesce ?? (lab?.clipId === cid ? `label:${lab.session}:${++labStep}` : `words:${cid}:${++labStep}`);
    let info = null;
    const after = commit(label, (items) => {
      const regions = items.filter((x) => x.kind === 'region');
      info = spliceWordSlices({ oldWords: wordList(items), basis, segs: made, fresh });
      items.length = 0;
      items.push(...info.words, ...regions);
      return { transcript, wordSegments: sorted, wordSource: w.source || c.json.word_source || 'envelope' };
    }, { id: cid, coalesce: key, coalesceMs: Infinity, review: false, quiet: true });
    w.draft = null;
    w.draftBasis = null;
    const kept = new Set(info?.keptKeys || []);
    for (const s of sorted) {
      const k = segKey(s), f = fresh.get(k);
      if (!f) continue;
      const prev = w.status.get(k);
      w.status.set(k, { status: f.status, error: f.error, method: kept.has(k) && prev ? prev.method : f.method, count: boxSyllables(s.text) });
    }
    for (const k of info?.madeKeys || []) if ((fresh.get(k)?.slices.length || 0) > 1) w.needsRefine.add(k);
    const live = new Set(sorted.map(segKey));
    for (const k of [...w.needsRefine]) if (!live.has(k)) w.needsRefine.delete(k);
    for (const k of [...w.status.keys()]) if (!live.has(k)) w.status.delete(k);
    w.buildMs = performance.now() - t0;
    labLog.push({ kind: 'build', at: performance.now(), ms: Math.round(w.buildMs * 10) / 10, clipId: cid, changed: !!after, split: todo.length });
    scheduleRefine(cid);
    return after;
  }

  /**
   * A labeler change to the words. On a clip whose last build was quick it
   * is built at once; on a long clip (buildClip measures every slice, about
   * 4 ms a syllable) it waits in the draft until the labeler closes, moves to
   * another clip, or rests for BUILD_IDLE_MS, so typing never waits on it.
   */
  function stageWords(cid, segs) {
    const w = wordsOf(cid);
    w.touched = true;
    if (!(w.buildMs > FAST_BUILD_MS)) { buildWords(cid, segs); return; }
    if (!w.draft) {
      const j = state.clipById(cid)?.json;
      w.draftBasis = Array.isArray(j?.word_segments) ? cloneSegments(j.word_segments) : null;
    }
    w.draft = cloneSegments(segs);
    w.deferred = true;
    clearTimeout(w.flushTimer);
    w.flushTimer = setTimeout(() => flushWords(cid), BUILD_IDLE_MS);
    labLog.push({ kind: 'staged', at: performance.now(), clipId: cid });
  }

  /** Builds words the labeler staged (stageWords). */
  function flushWords(cid) {
    const w = wordState.get(cid);
    if (!w) return;
    clearTimeout(w.flushTimer);
    w.flushTimer = 0;
    if (!w.deferred || !w.draft || !state.clipById(cid)) return;
    buildWords(cid, w.draft);
    refreshSoon();
  }

  /** The aligner redoes the envelope-split boxes when it is loaded; never awaited by the labeler. */
  function scheduleRefine(cid) {
    const w = wordState.get(cid);
    if (!w?.needsRefine.size || w.draft) return;
    if (w.refining) { w.refineAgain = true; return; }
    // On a long clip its rebuild would land mid-typing: it waits for the labeler to close.
    if (lab?.clipId === cid && w.buildMs > FAST_BUILD_MS) return;
    const aligner = state.services?.aligner;
    const c = state.clipById(cid);
    if (!c || typeof aligner?.alignWords !== 'function') return;
    // The model's output for this clip, kept from its detection, refines on
    // the main thread even after a timeout teardown left the worker unloaded.
    let kept = false;
    try { kept = !!aligner.hasEmissions?.(c.mono, c.buffer.sampleRate, clipKeyOf(c)); } catch { kept = false; }
    if (!aligner.ready && !kept) return;
    refine(cid, aligner);
  }

  async function refine(cid, aligner) {
    const w = wordsOf(cid);
    const c = state.clipById(cid);
    const snap = cloneSegments(segsOf(cid) || []);
    if (!c || !snap.length) return;
    w.refining = true;
    refining++;
    updateTools();
    const t0 = performance.now();
    let res = null;
    try {
      const mod = await alignModule();
      res = await mod.syllablesForWords(c.mono, c.buffer.sampleRate, snap, { aligner, clipKey: clipKeyOf(c) });
    } catch (e) { console.warn('syllable refinement failed:', e); }
    w.refining = false;
    refining--;
    if (res && !res.fallbackReason && state.clipById(cid) && !w.draft) applyRefine(cid, snap, res);
    else if (res?.fallbackReason) { w.needsRefine.clear(); w.refineFailed = res.fallbackReason; }
    labLog.push({ kind: 'refine', at: performance.now(), ms: Math.round(performance.now() - t0), clipId: cid });
    if (w.refineAgain) { w.refineAgain = false; scheduleRefine(cid); }
    refreshSoon();
  }

  /** The aligner's slices for the boxes still waiting for them (and unchanged since the request). */
  function applyRefine(cid, snap, res) {
    const w = wordsOf(cid);
    const c = state.clipById(cid);
    const fresh = freshBySegment(snap, res);
    const cur = cloneSegments(segsOf(cid) || []);
    const live = new Set(cur.map(segKey));
    const replace = new Set([...w.needsRefine].filter((k) => live.has(k) && fresh.has(k)));
    for (const k of [...w.needsRefine]) if (!live.has(k)) w.needsRefine.delete(k);
    if (!replace.size) return;
    // The refinement belongs to the word step that asked for it (on top unless something came since).
    const top = hist(cid).undo[hist(cid).undo.length - 1];
    const key = top && /^(label|words|detect):/.test(top.coalesce || '') ? top.coalesce : `refine:${cid}:${++labStep}`;
    const made = wordsWithSlices(cur);
    commit('Label words', (items) => {
      const regions = items.filter((x) => x.kind === 'region');
      const info = spliceWordSlices({ oldWords: wordList(items), basis: made, segs: made, fresh, replace });
      items.length = 0;
      items.push(...info.words, ...regions);
      return { transcript: transcriptFromSegments(made), wordSegments: cur, wordSource: c.json.word_source || w.source || 'envelope' };
    }, { id: cid, coalesce: key, coalesceMs: Infinity, review: false, quiet: true });
    // Confidence per refined slice (shown as uncertain when low, never an error).
    const conf = confOf(cid);
    const per = slicesBySegment(state.clipById(cid).json, cur);
    cur.forEach((s, j) => {
      const k = segKey(s);
      if (!replace.has(k)) return;
      const f = fresh.get(k);
      per[j].forEach((syl, q) => { const v = f.conf?.[q]; if (Number.isFinite(v)) conf.set(sliceKey(syl), v); else conf.delete(sliceKey(syl)); });
      w.status.set(k, { status: f.status, error: f.error, method: f.method, count: boxSyllables(s.text) });
      w.needsRefine.delete(k);
    });
  }

  // ---- the labeler ---------------------------------------------------------------

  /**
   * buildClip's first measure of a clip analyses the whole clip (its pitch
   * frames, vowels and voice register: 113 ms for the 27 s vox_full, then
   * cached per sample array): done while the first word plays, not on the
   * first Enter.
   */
  function prewarm(c) {
    if (!c || warmed.has(c.mono)) return;
    warmed.add(c.mono);
    const sr = c.buffer.sampleRate;
    const run = () => { try { measureSlice(c.mono, sr, { start: 0, end: Math.min(c.mono.length / sr, 0.05) }); } catch (e) { console.warn(e); } };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 400 }); else setTimeout(run, 30);
  }

  function openLabeler(cid, index = 0) {
    if (tap?.running) return;
    if (cid !== clipId) selectClip(cid);
    prewarm(state.clipById(cid));
    const segs = segsOf(cid);
    if (!segs?.length) return;
    range = null;
    view?.setSelection(null);
    const fresh = !lab || lab.clipId !== cid;
    if (fresh) lab = { clipId: cid, index: 0, session: ++labSession };
    goTo(index, { commitBox: !fresh });
    applyTypeAhead(cid);
  }

  /** The labeler at word i: its box, the view on it, and it plays. */
  function goTo(i, { commitBox = true, play = true } = {}) {
    if (!lab) return;
    if (commitBox) applyBox();
    const segs = segsOf(lab.clipId) || [];
    if (!segs.length) { closeLabeler(); return; }
    lab.index = Math.max(0, Math.min(segs.length - 1, i));
    setBoxFrom(segs[lab.index]);
    ensureSegVisible(segs[lab.index]);
    refreshAll();
    focusBox();
    if (play) playSegment(lab.index);
  }

  function setBoxFrom(s) {
    const v = s && !s.skip ? s.text || '' : '';
    labBox.value = v;
    labBox.dataset.value = v;
    labBox.dataset.key = s ? segKey(s) : '';
    try { labBox.select(); } catch { /* not attached */ }
  }

  function focusBox() {
    if (lab && el.isConnected && document.activeElement !== labBox) labBox.focus({ preventScroll: true });
  }

  /** The box's text onto the current word, when it changed (navigation: '' clears, it does not skip). */
  function applyBox() {
    if (!lab) return false;
    const segs = segsOf(lab.clipId);
    const s = segs?.[lab.index];
    if (!s) return false;
    const v = cleanBoxText(labBox.value);
    if (v === cleanBoxText(s.skip ? '' : s.text)) return false;
    stageWords(lab.clipId, setSegmentText(segs, lab.index, v));
    return true;
  }

  /** Enter: keep the word (an empty box: not a word) and go to the next; on the last word, finish. */
  function labNextStep() {
    if (!lab) return;
    const t0 = performance.now();
    const cid = lab.clipId, i = lab.index;
    const segs = segsOf(cid);
    const s = segs?.[i];
    if (!s) return;
    const v = cleanBoxText(labBox.value);
    if (!v) {
      if (!s.skip) {
        stageWords(cid, setSegmentSkip(setSegmentText(segs, i, ''), i, true));
        flash('Not a word: skipped (Shift+Enter goes back)');
      }
    } else {
      // A prefilled box confirmed as it is still makes the clip's words (an
      // old clip's draft): unchanged words keep their slices.
      if (!applyBox() && wordsOf(cid).draft && !wordsOf(cid).deferred) stageWords(cid, segsOf(cid));
      if (!wordsOf(cid).deferred) markHeard(cid, i);
    }
    const n = (segsOf(cid) || []).length;
    // After the last word the next step is one more Enter away.
    if (i >= n - 1) { closeLabeler(); if (!state.project.events.length) nextBtn.focus({ focusVisible: true }); }
    else goTo(i + 1, { commitBox: false });
    labLog.push({ kind: 'next', at: performance.now(), ms: Math.round((performance.now() - t0) * 10) / 10, clipId: cid, index: i });
  }

  /** A one-syllable word confirmed after it played: its slice counts as heard. */
  function markHeard(cid, i) {
    const c = state.clipById(cid);
    const segs = segsOf(cid);
    if (!c || !segs?.[i] || boxSyllables(segs[i].text) !== 1) return;
    const mine = slicesBySegment(c.json, segs)[i];
    if (mine.length === 1) reviewedOf(cid).add(sliceKey(mine[0]));
  }

  function labBackStep() {
    if (!lab) return;
    if (lab.index <= 0) { applyBox(); playSegment(0); flash('This is the first word'); return; }
    goTo(lab.index - 1);
  }

  /** Skip (not a word) and go on; on a skipped word, keep it again. */
  function labSkipStep() {
    if (!lab) return;
    const cid = lab.clipId, i = lab.index;
    const segs = segsOf(cid);
    const s = segs?.[i];
    if (!s) return;
    if (s.skip) {
      stageWords(cid, setSegmentSkip(segs, i, false));
      goTo(i, { commitBox: false });
      return;
    }
    stageWords(cid, setSegmentSkip(setSegmentText(segs, i, ''), i, true));
    if (i >= segs.length - 1) closeLabeler();
    else goTo(i + 1, { commitBox: false });
  }

  /** This word and the next in one box. */
  function labMergeStep() {
    if (!lab) return;
    applyBox();
    const cid = lab.clipId, i = lab.index;
    const m = mergeWithNext(segsOf(cid) || [], i);
    if (!m) { flash('This is the last word: nothing to merge it with'); return; }
    stageWords(cid, m);
    goTo(i, { commitBox: false });
  }

  /** Every word from here on with no text is not a word (the music tail); then finish. */
  function labSkipRestStep() {
    if (!lab) return;
    applyBox();
    const cid = lab.clipId, i = lab.index;
    const segs = segsOf(cid) || [];
    const n = segs.slice(i).filter((s) => !s.skip && !cleanBoxText(s.text)).length;
    if (n) stageWords(cid, skipRest(segs, i));
    flash(`${plural(n, 'word')} skipped`);
    closeLabeler();
  }

  function acceptGuess() {
    if (!lab) return;
    const s = segsOf(lab.clipId)?.[lab.index];
    if (!s?.guess || cleanBoxText(labBox.value)) return;
    labBox.value = s.guess;
    labBox.select();
  }

  /** A word edge dragged on the waveform (a shared edge moves both words). */
  function moveSegEdge(i, side, t) {
    if (!lab) return;
    applyBox();
    const cid = lab.clipId;
    const next = moveSegmentEdge(segsOf(cid) || [], i, side, t, { duration: durationOf(state.clipById(cid)) });
    stageWords(cid, next);
    goTo(i, { commitBox: false });
  }

  /** Close the labeler (the box's text kept) and show the slice table. */
  function closeLabeler() {
    if (!lab) return;
    applyBox();
    const cid = lab.clipId;
    lab = null;
    flushWords(cid);
    scheduleRefine(cid);
    if (playing?.kind === 'segment') stopPlayback();
    if (document.activeElement === labBox) labBox.blur();
    refreshAll();
    const segs = segsOf(cid) || [];
    const typed = segs.filter((s) => !s.skip && cleanBoxText(s.text)).length;
    const skipped = segs.filter((s) => s.skip).length;
    const left = segs.length - typed - skipped;
    const errors = segs.filter((s) => statusOfSeg(cid, s).status === 'error').length;
    const sl = (state.clipById(cid)?.json.syllables || []).filter((s) => (s.kind ?? 'word') === 'word').length;
    labLog.push({ kind: 'closed', at: performance.now(), clipId: cid });
    if (segs.length) {
      toast(`${plural(typed, 'word')} · ${plural(sl, 'syllable')}${skipped ? ` · ${skipped} skipped` : ''}${left ? ` · ${left} still to type (no slices yet)` : ''}${errors ? ` · ${plural(errors, 'word')} with a problem (red)` : ''}`, errors || left ? 'warn' : undefined, errors || left ? 5000 : undefined);
    }
  }

  function playSegment(i) {
    const segs = segsOf(lab?.clipId ?? clipId);
    const s = segs?.[i];
    if (!s || tap?.running || !current()) return;
    startPlayback(s.start, s.end, { kind: 'segment' });
    lastSegmentPlay = { index: i, start: s.start, end: s.end, at: Math.round(performance.now()) };
  }

  /** Keep word s in view: the whole clip when it is short, else a window around it. */
  function ensureSegVisible(s) {
    const c = current();
    if (!view || !s || !c) return;
    const dur = durationOf(c);
    const span = view.t1 - view.t0;
    if (dur <= 8) { if (span < dur - 1e-6) view.setTimeRange(0, dur, { animate: 120 }); return; }
    const pad = Math.max(0.3, (s.end - s.start) * 0.4);
    if (s.start - pad >= view.t0 && s.end + pad <= view.t1 && span <= 12) return;
    const wdt = Math.min(dur, Math.max(6, (s.end - s.start) * 3));
    const a = Math.max(0, Math.min(dur - wdt, (s.start + s.end) / 2 - wdt / 2));
    view.setTimeRange(a, a + wdt, { animate: 120 });
  }

  let lastSegmentPlay = null;
  const warmed = new WeakSet(); // sample arrays prewarm has measured

  /** Alt+U / Alt+K (the model's offer), Alt+S / Alt+M / Alt+R (skip, merge,
   *  skip rest) from the box or the screen. True when the key was one of them. */
  function altLabelerKey(e) {
    const key = /^Key[A-Z]$/.test(e.code || '') ? e.code.slice(3).toLowerCase() : String(e.key || '').toLowerCase();
    if (key === 'u' && offerShown()) { applyOffer(); return true; }
    if (key === 'k' && offerShown()) { dropOffer(); return true; }
    if (!lab) return false;
    if (key === 's') { focusBox(); labSkipStep(); return true; }
    if (key === 'm') { focusBox(); labMergeStep(); return true; }
    if (key === 'r') { focusBox(); labSkipRestStep(); return true; }
    return false;
  }

  // While labelling, a click anywhere on the screen (a pause in the waveform,
  // the regions lane, a bar, a gap between buttons) keeps the focus in the
  // box: the next typed word must not go to the screen's hotkeys. Fields and
  // the add panel take the focus as usual.
  el.addEventListener('mousedown', (e) => {
    if (lab && !e.target?.closest?.('input, textarea, select, .add-panel')) e.preventDefault();
  });

  labBox.addEventListener('keydown', (e) => {
    if (!lab || e.isComposing) return;
    const k = e.key;
    if (k === 'Enter') {
      e.preventDefault();
      if (e.repeat) return;
      if (e.ctrlKey || e.metaKey) closeLabeler();
      else if (e.shiftKey) labBackStep();
      else labNextStep();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && /^[zZyY]$/.test(k) && !boxDirty(lab.clipId)) {
      e.preventDefault();
      if (k === 'y' || k === 'Y' || e.shiftKey) redo(); else undo();
      refreshAll();
      return;
    }
    if (k === 'ArrowUp' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) { e.preventDefault(); playSegment(lab.index); return; }
    if (k === 'Tab') { e.preventDefault(); acceptGuess(); return; }
    if (e.altKey && !e.ctrlKey && !e.metaKey && altLabelerKey(e)) { e.preventDefault(); return; }
    // The shell has already blurred the box on Escape.
    if (k === 'Escape') { e.preventDefault(); closeLabeler(); }
  });

  function showProgress(job, p) {
    if (alignJob !== job || job.cancelled) return;
    job.progress = p;
    alignStatus.classList.remove('hidden');
    if (p.phase === 'download' && (p.total || MODEL_BYTES)) { alignBar.max = p.total || MODEL_BYTES; alignBar.value = p.cached ? alignBar.max : (p.loaded || 0); } else if ((p.phase === 'detect' || p.phase === 'align') && p.total > 1) { alignBar.max = p.total; alignBar.value = p.done; } else alignBar.removeAttribute('value');
    const text = alignProgressText(p, MODEL_BYTES);
    alignText.textContent = text;
    alignStatus.title = text;
    alignLog.push({ job: job.id, at: Math.round(performance.now()), phase: p.phase, loaded: p.loaded ?? null, total: p.total ?? null, cached: p.cached ?? null, text, shown: alignStatus.isConnected && !alignStatus.classList.contains('hidden') });
    if (alignLog.length > 400) alignLog.splice(0, alignLog.length - 400);
    updateTools();
  }

  function endJob(job) {
    if (alignJob !== job) return;
    alignJob = null;
    alignStatus.classList.add('hidden');
    updateTools();
    const next = detectQueue.shift();
    if (next && state.clipById(next)) setTimeout(() => detectClip(next), 0);
  }

  /** Stops the model load or run: the worker is ended (the next request
   *  loads it again, from the browser cache when the download finished) and
   *  the envelope's words stand in. */
  function cancelAlign() {
    const job = alignJob;
    if (!job) return false;
    job.cancelled = true;
    alignJob = null;
    alignStatus.classList.add('hidden');
    try { state.services?.aligner?.dispose?.(); } catch (e) { console.warn(e); }
    const w = wordsOf(job.clipId);
    // Behind the envelope's words (a download, or the model finding a new
    // clip's words): they stay as they are, with what was typed on them.
    if (job.kind === 'load' || job.behind || w.loading) {
      w.loading = false;
      w.fallbackReason = job.kind === 'load' ? 'the model download was cancelled' : 'the speech model was cancelled';
      toast('Speech model cancelled: the envelope\'s words stay');
      if (!(segsOf(job.clipId)?.length)) dropTypeAhead(job.clipId, 'the speech model was cancelled');
      // The clips queued behind a download keep (or get) the envelope's words: nothing restarts it.
      for (const id of job.kind === 'load' ? detectQueue.splice(0) : []) {
        const q = state.clipById(id);
        if (!q) continue;
        const wq = wordsOf(id);
        if (wq.loading) { wq.loading = false; wq.fallbackReason = 'the model download was cancelled'; } else deliverWords(id, { ...detectWordsEnvelope(q.mono, q.buffer.sampleRate), source: 'envelope', fallbackReason: 'the model download was cancelled' });
      }
      refreshAll();
    } else {
      const c = state.clipById(job.clipId);
      if (c) deliverWords(job.clipId, { ...detectWordsEnvelope(c.mono, c.buffer.sampleRate), source: 'envelope', fallbackReason: 'the speech model was cancelled' });
    }
    const next = detectQueue.shift();
    if (next && state.clipById(next)) setTimeout(() => detectClip(next), 0);
    updateTools();
    return true;
  }

  // ---- tap to split -------------------------------------------------------

  function setSpeed(r) {
    speed = r;
    for (const b of speedBtns) b.classList.toggle('active', Number(b.dataset.rate) === r);
  }

  /** The cut times around [t0, t1]: the tap pass covers whole slices. */
  function tapSpan(r) {
    const g = geometry();
    const c = current();
    const dur = durationOf(c);
    if (!g.words.length) return { from: r ? r.t0 : 0, to: r ? r.t1 : dur };
    const bounds = [g.words[0].start];
    for (const hd of g.handles) if (hd.kind !== 'edge') bounds.push(hd.t);
    bounds.push(g.words[g.words.length - 1].end);
    if (!r) return { from: bounds[0], to: bounds[bounds.length - 1] };
    let from = bounds[0], to = bounds[bounds.length - 1];
    for (const b of bounds) { if (b <= r.t0 + 1e-6) from = b; }
    for (let i = bounds.length - 1; i >= 0; i--) { if (bounds[i] >= r.t1 - 1e-6) to = bounds[i]; }
    return { from, to: Math.max(to, from + MIN_SLICE_S) };
  }

  function startTap() {
    const c = current();
    if (!c || tap?.running) return;
    stopPlayback();
    const { from, to } = tapSpan(range);
    const dur = durationOf(c);
    // A little pre-roll so the first syllable is not a surprise.
    const t0 = Math.max(0, from - 0.2), t1 = Math.min(dur, to + 0.1);
    tap = { taps: [], t0, t1, from, to, rate: speed, running: true, clipId };
    startPlayback(t0, t1, { rate: speed, kind: 'tap', onEnd: () => finishTap() });
    updateTools();
    view?.invalidateDynamic();
  }

  function recordTap(perfMs) {
    if (!tap?.running || !playing) return;
    const t = clipTimeAt(perfMs);
    if (!Number.isFinite(t)) return;
    tap.taps.push(Math.max(tap.t0, Math.min(tap.t1, t)));
    tapBanner.querySelector('.tap-count').textContent = String(tap.taps.length);
    view?.invalidateDynamic();
  }

  async function finishTap() {
    if (!tap?.running) return;
    tap.running = false;
    stopPlayback();
    updateTools();
    const t = tap;
    if (!t.taps.length) { tap = null; view?.invalidateDynamic(); toast('No taps recorded'); return; }
    const words = geometry().words.length;
    const choice = await modal({
      title: `${t.taps.length} tap${t.taps.length === 1 ? '' : 's'} recorded`,
      body: h('p.muted', null, `Replace makes one slice per tap between ${t.from.toFixed(2)} and ${t.to.toFixed(2)} s (now ${words} slice${words === 1 ? '' : 's'} in the clip). Merge adds the taps as extra cuts and keeps a cut wherever a tap lands within ${Math.round(MERGE_TAP_S * 1000)} ms of it.`),
      actions: [{ label: 'Discard', value: null }, { label: 'Merge with cuts', value: 'merge' }, { label: 'Replace cuts', value: 'replace', kind: 'primary' }],
    });
    // The modal is async: the taps belong to the clip they were tapped on.
    if (choice && t.clipId === clipId && current()) applyTaps(t, choice);
    if (tap === t) tap = null;
    view?.invalidateDynamic();
  }

  /**
   * Taps -> cuts: take out the user's reaction lag (estimated from the taps
   * that sit just after clear dips), then snap each tap to a nearby dip.
   * Without enough taps for an estimate the snap window leans back instead.
   */
  const fricCache = new WeakMap(); // clip mono -> fricationTrack

  /** Taps -> cuts (placeTapCuts): a lag per tap, snapped to the dips. */
  function placeTaps(t, mode) {
    const c = current();
    // A Replace over every word slice expects one tap per transcript syllable.
    const g = geometry();
    const whole = g.words.length && t.from <= g.words[0].start + 1e-6 && t.to >= g.words[g.words.length - 1].end - 1e-6;
    const expect = mode === 'replace' && whole ? g.labels.length : 0;
    if (!snapTaps) return { ...tapsToCuts(t.taps, t.from, t.to, { expect }), lag: 0 };
    const { fine } = activityEnvelope(c.mono, c.buffer.sampleRate);
    let fric = fricCache.get(c.mono);
    if (!fric) { fric = fricationTrack(c.mono, c.buffer.sampleRate); fricCache.set(c.mono, fric); }
    return placeTapCuts(t.taps, fine, { from: t.from, to: t.to, expect, fric });
  }

  function applyTaps(t, mode) {
    const { cuts, dropped, lag, reaction } = placeTaps(t, mode);
    lastTapLag = lag;
    let added = 0, kept = 0;
    commit(mode === 'replace' ? 'Tap to split' : 'Tap to split (merge)', (items) => {
      const words = wordList(items);
      if (mode === 'replace') {
        const old = words.map((w) => ({ ...w }));
        const span0 = words.length ? Math.min(words[0].start, t.from) : t.from;
        const span1 = words.length ? Math.max(words[words.length - 1].end, t.to) : t.to;
        const outside = handlesOf(words).filter((hd) => hd.kind !== 'edge' && (hd.t < t.from + 1e-6 || hd.t > t.to - 1e-6)).map((hd) => hd.t);
        kept = outside.length;
        const bounds = [...new Set([span0, ...outside, ...cuts, span1])].sort((a, b) => a - b);
        const fresh = [];
        for (let i = 0; i + 1 < bounds.length; i++) if (bounds[i + 1] - bounds[i] > 1e-6) fresh.push({ start: bounds[i], end: bounds[i + 1], kind: 'word' });
        carryManual(old, fresh);
        const regions = items.filter((s) => s.kind === 'region');
        items.length = 0;
        items.push(...fresh, ...regions);
        added = cuts.length;
      } else {
        for (const x of cuts) {
          const ws = wordList(items);
          if (ws.some((w) => Math.abs(w.start - x) < MERGE_TAP_S || Math.abs(w.end - x) < MERGE_TAP_S)) continue;
          const w = ws.find((s) => x > s.start + MIN_SLICE_S && x < s.end - MIN_SLICE_S);
          if (!w) continue;
          items.push({ start: x, end: w.end, kind: 'word' });
          w.end = x;
          if (w.anchor_manual && w.anchor >= x) { delete w.anchor_manual; delete w.anchor; }
          added++;
        }
      }
    }, { review: false });
    const n = geometry().words.length;
    toast(`${t.taps.length} taps → ${added} new cut${added === 1 ? '' : 's'}${mode === 'replace' && kept ? ` (+${kept} kept outside the range)` : ''}${dropped ? `, ${dropped} too close` : ''}${lag >= 0.005 ? `, tap lag ${Math.round((reaction ?? lag) * 1000)} ms (+ each syllable's consonant) taken out` : ''}: ${n} slices`);
  }

  // ---- audio ------------------------------------------------------------------

  let ownCtx = null;
  let playing = null; // { ctx, node, when, offset, rate, end, kind, onEnd }

  function audioCtx() {
    const pv = state.services.preview;
    if (pv) {
      try { return typeof pv.resume === 'function' ? pv.resume() : pv.ctx; } catch (e) { console.warn('preview context unavailable:', e.message); }
    }
    if (!ownCtx) {
      const C = window.AudioContext || window.webkitAudioContext;
      ownCtx = new C({ latencyHint: 'interactive' });
    }
    if (ownCtx.state !== 'running') ownCtx.resume().catch(() => {});
    return ownCtx;
  }

  /** Context time being heard at performance time perfMs (output latency included). */
  function heardAt(ctx, perfMs) {
    const ts = ctx.getOutputTimestamp?.();
    if (ts && ts.performanceTime > 0 && ts.contextTime > 0) return ts.contextTime + (perfMs - ts.performanceTime) / 1000;
    return ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0) - (performance.now() - perfMs) / 1000;
  }

  /** Clip seconds heard at perfMs during playback, else null. */
  function clipTimeAt(perfMs = performance.now()) {
    const p = playing;
    if (!p) return null;
    const dt = heardAt(p.ctx, perfMs) - p.when;
    return p.offset + Math.max(0, dt) * p.rate;
  }

  /** Play clip seconds t0..t1, from the clip's buffer or from `buffer`, which
   *  holds exactly those seconds (a slice with its fades). */
  function startPlayback(t0, t1, { rate = 1, kind = 'clip', onEnd = null, buffer = null } = {}) {
    const c = current();
    if (!c) return null;
    stopPlayback();
    const ctx = audioCtx();
    const node = ctx.createBufferSource();
    node.buffer = buffer || c.buffer;
    node.playbackRate.value = rate;
    const g = ctx.createGain();
    node.connect(g).connect(ctx.destination);
    // A short fixed delay makes the start time exact instead of "next quantum".
    const when = ctx.currentTime + 0.04;
    const dur = Math.max(0.005, t1 - t0);
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(1, when + 0.004);
    g.gain.setValueAtTime(1, when + dur / rate - 0.004);
    g.gain.linearRampToValueAtTime(0, when + dur / rate);
    node.start(when, buffer ? 0 : t0, buffer ? buffer.duration : dur);
    const p = { ctx, node, gain: g, when, offset: t0, rate, end: t1, kind, onEnd };
    playing = p;
    node.onended = () => { if (playing === p) endPlayback(); };
    view?.setPlayheadSource(playheadNow);
    updateTools();
    return p;
  }

  function playheadNow() {
    const p = playing;
    if (!p) return null;
    return Math.min(p.end, clipTimeAt());
  }

  function endPlayback() {
    const p = playing;
    playing = null;
    view?.setPlayheadSource(null);
    view?.setPlayhead(null);
    updateTools();
    p?.onEnd?.();
  }

  function stopPlayback() {
    const p = playing;
    if (!p) return;
    playing = null;
    if (p.node) {
      const now = p.ctx.currentTime;
      try {
        p.gain.gain.cancelScheduledValues(now);
        p.gain.gain.setValueAtTime(p.gain.gain.value, now);
        p.gain.gain.linearRampToValueAtTime(0, now + 0.01);
        p.node.stop(now + 0.012);
      } catch { /* already stopped */ }
    }
    view?.setPlayheadSource(null);
    view?.setPlayhead(null);
    updateTools();
  }

  /** The slice's samples with its boundary fades, as the renderer's raw preview plays them. */
  function sliceSamples(c, s) {
    const sr = c.buffer.sampleRate;
    const a = Math.max(0, Math.round(s.start * sr)), b = Math.min(c.mono.length, Math.round(s.end * sr));
    const out = c.mono.slice(a, Math.max(a + 1, b));
    const fi = Math.min(out.length >> 1, Math.round(((s.fade_in_ms ?? 4) * sr) / 1000));
    const fo = Math.min(out.length >> 1, Math.round(((s.fade_out_ms ?? 4) * sr) / 1000));
    for (let i = 0; i < fi; i++) out[i] *= i / fi;
    for (let i = 0; i < fo; i++) out[out.length - 1 - i] *= i / fo;
    return out;
  }

  function audition(index) {
    const c = current();
    const s = c?.json.syllables[index];
    if (!s) return;
    if (tap?.running) return;
    // Not through preview.audition: it returns no handle, so Space/Esc could
    // not stop a long region and Play would start over it. Our own node in
    // the same context (audioCtx() is the preview's when there is one) plays
    // the same faded samples and stops like any other playback.
    const samples = sliceSamples(c, s);
    const ctx = audioCtx();
    const buffer = ctx.createBuffer(1, samples.length, c.buffer.sampleRate);
    buffer.copyToChannel(samples, 0);
    // The syllable's ticks, as the raw preview plays a shift (tape-style rate).
    const st = transposeSt(s.transpose_st);
    const rate = 2 ** (st / 12);
    startPlayback(s.start, s.end, { kind: 'slice', buffer, rate });
    lastAudition = { id: s.id, start: s.start, end: s.end, via: 'local', duration: buffer.duration / rate, transposeSt: st, rate, at: performance.now() };
    if ((s.kind ?? 'word') === 'word') {
      const seen = reviewedOf(c.json.id), k = sliceKey(s);
      if (!seen.has(k)) { seen.add(k); updateCount(); }
    }
  }

  function togglePlayAll() {
    if (playing) { if (tap?.running) finishTap(); else stopPlayback(); return; }
    const c = current();
    if (!c) return;
    if (range) startPlayback(range.t0, range.t1, { kind: 'range' });
    else startPlayback(0, durationOf(c), { kind: 'clip' });
  }

  // ---- clips: picker, add -------------------------------------------------

  function selectClip(id, { keepView = false } = {}) {
    if (lab && lab.clipId !== id) closeLabeler();
    if (typeAhead && typeAhead.clipId != null && typeAhead.clipId !== id) typeAhead = null;
    const c = id ? state.clipById(id) : null;
    if (tap?.running) { tap.running = false; tap = null; }
    stopPlayback();
    if (!keepView || id !== clipId) { selection = null; range = null; drag = null; hover = null; }
    clipId = c ? id : null;
    colors = null;
    if (view) {
      view.setSelection(range);
      if (c) {
        let pk = peaksCache.get(c.buffer);
        if (!pk) { pk = peaksOf(c.buffer); peaksCache.set(c.buffer, pk); }
        if (view.peaks !== pk) {
          view.setAudio(pk, durationOf(c));
          view.setTimeRange(0, durationOf(c));
        }
      } else view.setAudio(null, 0);
      view.invalidate();
    }
    refreshAll();
    // A task later: a project load (the 'loaded' handler lands here) is followed by
    // resetScreens, which unmounts this instance, and its detection must not run on.
    const shown = clipId;
    if (shown) setTimeout(() => { if (clipId === shown) autoDetect(shown); }, 0);
  }

  function clipColor(i) { return `var(--clip-${(i % 8) + 1})`; }

  function renderPicker() {
    const list = state.clips;
    fill(picker, list.map((c, i) => {
      const json = c.json;
      const labels = syllabify(json.transcript || '').syllables.length;
      const words = json.syllables.filter((s) => (s.kind ?? 'word') === 'word').length;
      const ok = !labels || labels === words;
      return h('button.clip-tab', {
        class: `clip-tab${json.id === clipId ? ' active' : ''}`,
        role: 'tab', 'aria-selected': json.id === clipId ? 'true' : 'false',
        style: { '--clip-color': clipColor(i) }, dataset: { clip: json.id },
        title: `${json.audio} · ${json.transcript || 'no transcript'}`,
        onclick: () => selectClip(json.id),
      }, h('span.clip-swatch'), `Clip ${i + 1}`, h('span.clip-tab-count.num', { class: `clip-tab-count num${ok ? '' : ' warn-text'}` }, labels ? `${words}/${labels}` : String(words)));
    }));
  }

  function toggleAddPanel(open = addPanel.classList.contains('hidden')) {
    addPanel.classList.toggle('hidden', !open);
    if (open) addZone.focus();
  }

  function uniqueFileName(name) {
    const safe = String(name || 'clip.wav').replace(/[\\/:*?"<>|]+/g, '_');
    const used = new Set([...Object.keys(state.files || {}), ...state.clips.map((c) => c.json.audio), state.song?.audio]);
    if (!used.has(safe)) return safe;
    const dot = safe.lastIndexOf('.');
    const stem = dot > 0 ? safe.slice(0, dot) : safe, ext = dot > 0 ? safe.slice(dot) : '';
    for (let k = 2; ; k++) if (!used.has(`${stem}-${k}${ext}`)) return `${stem}-${k}${ext}`;
  }

  function nextClipId() {
    let n = 0;
    for (const c of state.clips) { const m = /^c(\d+)$/.exec(c.json.id); if (m) n = Math.max(n, Number(m[1])); }
    return `c${n + 1}`;
  }

  /** Adds the chosen file as a clip with no slices and starts finding its words. */
  async function addClipNow() {
    if (!addFile || !state.isOpen) return;
    const file = addFile;
    addGo.disabled = true;
    addStatus.textContent = 'Decoding…';
    // From here until the labeler opens, typed keys are the first word (typeAhead), not hotkeys.
    const ta = { clipId: null, keys: [], at: performance.now() };
    typeAhead = ta;
    try {
      const buffer = await decodeAudio(file);
      const mono = monoOf(buffer);
      const id = nextClipId();
      const fileName = uniqueFileName(file.name);
      const json = buildClip({ id, audio: fileName, sampleRate: buffer.sampleRate, transcript: '', slices: [], mono });
      if (typeAhead === ta) ta.clipId = id;
      state.addClip({ json, buffer, file, fileName });
      labLog.push({ kind: 'added', at: performance.now(), clipId: id });
      addFile = null;
      addZone.classList.remove('filled');
      addZone.querySelector('.add-zone-text').textContent = ADD_TEXT;
      addStatus.textContent = '';
      toggleAddPanel(false);
      if (lab) closeLabeler();
      autoTried.add(id); // found just below, not a second time by selectClip
      selectClip(id);
      detectClip(id);
    } catch (e) {
      console.warn('add clip failed:', e);
      if (typeAhead === ta) typeAhead = null;
      addStatus.textContent = '';
      toast(e.message || String(e), 'error', 6000);
    } finally {
      addGo.disabled = !addFile;
    }
  }

  async function decodeAudio(file) {
    try {
      return await decodeFile(file, { name: file.name });
    } catch (e) {
      // decode.js names the format problem; a bare context decode is the last resort.
      const C = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!C) throw e;
      try { return await new C(1, 1, 44100).decodeAudioData(await file.arrayBuffer()); } catch { throw e; }
    }
  }

  // ---- UI refresh ---------------------------------------------------------------

  const refreshAll = () => {
    renderPicker();
    const c = current();
    if (lab && (!c || lab.clipId !== c.json.id || !segsOf(lab.clipId)?.length)) lab = null;
    if (lab) lab.index = Math.min(lab.index, segsOf(lab.clipId).length - 1);
    empty.classList.toggle('hidden', !!c);
    el.classList.toggle('no-clip', !c);
    el.classList.toggle('labeling', !!lab);
    renderWords();
    updateLabeler();
    updateCount();
    updatePlaced();
    updateTools();
    if (!lab) refreshTable();
    view?.invalidate();
  };
  const refreshSoon = (() => { let q = false; return () => { if (q) return; q = true; requestAnimationFrame(() => { q = false; refreshAll(); }); }; })();

  function labelsOf(json) { return syllabify(json?.transcript || '').syllables; }

  /** The word chips (or an old clip's transcript, read-only). */
  function renderWords() {
    const c = current();
    if (!c) { fill(wordStrip); return; }
    const cid = c.json.id;
    const segs = segsOf(cid);
    if (!segs?.length) {
      const t = c.json.transcript || '';
      const finding = alignJob?.clipId === cid || detectQueue.includes(cid) || !!wordState.get(cid)?.loading;
      fill(wordStrip, h('span.word-transcript.small', { class: `word-transcript small${t ? '' : ' muted'}`, title: t ? 'The transcript the slices are labelled with. Detect words to label the clip word by word.' : 'No words yet: Detect words finds them' },
        t || (finding ? 'Finding words…' : 'No words yet')));
      wordStrip.dataset.mode = 'transcript';
      return;
    }
    wordStrip.dataset.mode = 'words';
    const cur = lab?.clipId === cid ? lab.index : -1;
    const chips = segs.map((s, i) => {
      const st = statusOfSeg(cid, s);
      const text = s.skip ? '–' : cleanBoxText(s.text);
      const cls = ['word-chip', st.status, i === cur ? 'current' : ''].filter(Boolean).join(' ');
      const title = st.status === 'error' ? `Word ${i + 1}: ${st.error.message}${boxProblem(s) ? ' (it makes no slices until it is fixed)' : ''}`
        : st.status === 'skipped' ? `Word ${i + 1}: not a word (skipped)`
          : st.status === 'unlabeled' ? `Word ${i + 1}: not typed yet${s.guess ? ` (the model heard “${s.guess}”)` : ''}`
            : `Word ${i + 1}: ${text} (${plural(st.count ?? boxSyllables(s.text), 'syllable')})`;
      return h('button.word-chip', {
        class: cls, role: 'listitem', title, dataset: { index: String(i), status: st.status },
        onmousedown: lab ? (e) => e.preventDefault() : null,
        onclick: () => openLabeler(cid, i),
      }, text || `${i + 1}`);
    });
    fill(wordStrip, chips);
    if (cur >= 0) chips[cur]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  /** The labeler row: progress, the box's placeholder, the word's state. */
  function updateLabeler() {
    labeler.classList.toggle('hidden', !lab);
    sliceHints.classList.toggle('hidden', !!lab);
    labelHints.classList.toggle('hidden', !lab);
    tableWrap.classList.toggle('hidden', !!lab);
    if (!lab) return;
    const cid = lab.clipId;
    const segs = segsOf(cid) || [];
    const s = segs[lab.index];
    if (!s) return;
    labProgress.textContent = labelerProgressText(lab.index, segs.length);
    labSpan.textContent = `${s.start.toFixed(2)}–${s.end.toFixed(2)} s`;
    labBox.placeholder = s.skip ? 'not a word (skipped): type to keep it' : s.guess ? `${s.guess}? (Tab takes it)` : 'type the word you hear';
    labBox.dataset.guess = s.guess || '';
    labBox.classList.toggle('skipped', !!s.skip);
    // The box is refilled when the word under it changed (a swap, an undo).
    if (labBox.dataset.key !== segKey(s) && document.activeElement !== labBox) setBoxFrom(s);
    else if (labBox.dataset.key !== segKey(s) && cleanBoxText(labBox.value) === cleanBoxText(labBox.dataset.value)) setBoxFrom(s);
    labBack.disabled = lab.index <= 0;
    labMerge.disabled = lab.index >= segs.length - 1;
    labNext.textContent = lab.index >= segs.length - 1 ? 'Finish ✓' : 'Next →';
    labSkip.textContent = s.skip ? 'Keep' : 'Skip';
    const st = statusOfSeg(cid, s);
    let note = '', cls = 'lab-note small';
    if (st.status === 'error') { note = st.error.message; cls += ' error'; } else {
      const conf = alignInfo.get(cid)?.conf;
      const mine = slicesBySegment(c0json(cid), segs)[lab.index] || [];
      const low = conf ? mine.filter((x) => isLowConf(conf.get(sliceKey(x)))).length : 0;
      const w = wordState.get(cid);
      if (low) { note = `uncertain: listen to ${low === 1 ? 'it' : 'them'}`; cls += ' warn'; } else if (w?.needsRefine.has(segKey(s)) && w.refining) note = 'splitting syllables…';
      else if (st.count > 1) note = `${st.count} syllables`;
    }
    labNote.textContent = note;
    labNote.className = cls;
  }

  const c0json = (cid) => state.clipById(cid)?.json || null;

  function updateCount() {
    const c = current();
    if (!c) { countChip.textContent = ''; countChip.className = 'chip count-chip hidden'; return; }
    const labels = labelsOf(c.json).length;
    const ws = geometry().words;
    const seen = reviewedOf(c.json.id);
    let reviewed = 0;
    for (const s of ws) if (seen.has(sliceKey(s))) reviewed++;
    const { text, cls, title } = countChipState(labels, ws.length, reviewed);
    countChip.textContent = text;
    countChip.className = `chip count-chip${cls ? ` ${cls}` : ''}`;
    countChip.title = title;
    countChip.dataset.labels = String(labels);
    countChip.dataset.slices = String(ws.length);
    countChip.dataset.reviewed = String(reviewed);
  }

  function updatePlaced() {
    const n = clipId && state.project ? state.project.events.filter((e) => e.type === 'place' && clipIdOf(e.syllable) === clipId).length : 0;
    placedChip.classList.toggle('hidden', !n);
    placedChip.textContent = `${n} placement${n === 1 ? '' : 's'} use this clip`;
    placedChip.title = 'Cut edits renumber the syllables after them; placements follow the slice they overlapped most.';
  }

  function updateTools() {
    const c = current();
    const hx = c ? hist() : null;
    undoBtn.disabled = !hx?.undo.length;
    redoBtn.disabled = !hx?.redo.length;
    undoBtn.title = hx?.undo.length ? `Undo: ${hx.undo[hx.undo.length - 1].label} (Ctrl+Z)` : 'Undo (Ctrl+Z)';
    redoBtn.title = hx?.redo.length ? `Redo: ${hx.redo[hx.redo.length - 1].label} (Ctrl+Y)` : 'Redo (Ctrl+Y)';
    for (const b of [tapBtn, playBtn]) b.disabled = !c || !!lab;
    updateSource();
    regionBtn.disabled = !c || !range || !!lab;
    const running = !!tap?.running;
    tapBtn.textContent = running ? '■ Stop (Esc)' : 'Tap to split';
    tapBtn.classList.toggle('active', running);
    playBtn.textContent = playing && !running && playing.kind !== 'segment' ? '■ Stop' : '▶ Play';
    tapBanner.classList.toggle('hidden', !running);
    if (running && !tapBanner.firstChild) {
      fill(tapBanner, h('strong', null, 'Tapping'), ' · press any key on each syllable · ', h('span.tap-count.num', null, '0'), ' taps · Esc stops');
    }
    if (running) tapBanner.querySelector('.tap-count').textContent = String(tap.taps.length);
    for (const b of speedBtns) b.classList.toggle('active', Number(b.dataset.rate) === speed);
  }

  /** The word-source chip, the Detect / Label button, the model's offer. */
  function updateSource() {
    const c = current();
    const cid = c?.json.id;
    const w = c ? wordState.get(cid) : null;
    const segs = c ? segsOf(cid) : null;
    let low = 0;
    const conf = c ? alignInfo.get(cid)?.conf : null;
    if (conf?.size) for (const x of geometry().words) if (isLowConf(conf.get(sliceKey(x)))) low++;
    const source = w?.source || c?.json.word_source || null;
    const splits = segs && w && !w.refining ? segs.filter((s) => w.status.get(segKey(s))?.method === 'envelope' && boxSyllables(s.text) > 1).length : 0;
    const st = c && segs ? wordSourceState({ source, fallbackReason: w?.fallbackReason, model: w?.model, backend: w?.backend, loading: !!w?.loading, low, envelopeSplits: splits }) : null;
    sourceChip.classList.toggle('hidden', !st);
    if (st) {
      sourceChip.textContent = st.text;
      sourceChip.className = `chip cut-source word-source${st.cls ? ` ${st.cls}` : ''}`;
      sourceChip.title = st.title;
      sourceChip.dataset.source = source;
      sourceChip.dataset.loading = String(!!w?.loading);
      sourceChip.dataset.low = String(low);
    }
    const busyHere = alignJob?.clipId === cid && alignJob?.kind === 'detect';
    const left = segs ? segs.filter((s) => !s.skip && !cleanBoxText(s.text)).length : 0;
    detectBtn.textContent = !segs?.length ? 'Detect words' : left ? `Label words (${left} left)` : 'Label words';
    detectBtn.classList.toggle('primary', !segs?.length || left > 0);
    detectBtn.classList.toggle('hidden', !!lab);
    detectBtn.disabled = !c || busyHere || !!tap?.running || detectQueue.includes(cid);
    redetectBtn.classList.toggle('hidden', !c || !segs?.length || !!lab);
    redetectBtn.disabled = !c || !!alignJob;
    const offer = c && w?.offer;
    pendingBar.classList.toggle('hidden', !offer);
    if (offer) {
      pendingBar.querySelector('.pending-text').textContent = `The speech model found ${plural(offer.segments?.length || 0, 'word')} (the envelope found ${plural(segs?.length || 0, 'word')}), split differently. Use them (Alt+U)? What you typed goes into their boxes.`;
    }
  }

  let flashTimer = 0;
  function flash(msg) {
    readout.textContent = msg;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { readout.textContent = ''; }, 1800);
  }

  const fmt3 = (x) => (Number.isFinite(x) ? x.toFixed(3) : '–');

  function refreshTable() {
    const c = current();
    const active = document.activeElement;
    const focus = active && tbody.contains(active) ? { field: active.dataset.field, id: active.dataset.id, a: active.selectionStart, b: active.selectionEnd } : null;
    if (!c) { fill(tbody); return; }
    const json = c.json;
    const fl = flats();
    const selId = selection?.type === 'syl' ? selection.id : null;
    const conf = alignInfo.get(json.id)?.conf;
    // A word's problem (a digit, too short to split) shows on its own slices.
    const segs = segsOf(json.id);
    const errOf = new Map();
    if (segs?.length) {
      const ws = json.syllables.filter((x) => (x.kind ?? 'word') === 'word');
      const own = assignToSegments(ws, segs);
      ws.forEach((x, k) => {
        const seg = own[k] >= 0 ? segs[own[k]] : null;
        const st = seg ? statusOfSeg(json.id, seg) : null;
        if (st?.status === 'error') errOf.set(x.id, { ...st.error, word: own[k] });
      });
    }
    let wordNo = 0;
    const rows = json.syllables.map((s, i) => {
      const region = s.kind === 'region';
      if (!region) wordNo++;
      const note = s.f0_hz > 0 ? formatNote(s.f0_hz, fl) : '';
      const noteInput = h('input.note-input', {
        type: 'text', value: note, placeholder: '—', spellcheck: false,
        class: `note-input${s.f0_manual ? ' manual' : ''}${s.f0_confident === false && s.f0_hz ? ' lowconf' : ''}`,
        title: s.f0_manual ? 'Typed by hand (clear the field to measure again)' : s.f0_hz ? (s.f0_confident ? 'Measured pitch; type a note (A3) or Hz to override' : 'Low confidence (octave-folded or unsteady); type a note to override') : 'Unvoiced: no pitch measured',
        dataset: { field: 'note', id: s.id, index: String(i), value: note },
        onchange: (e) => setNote(i, e.target.value),
      });
      const label = region
        ? h('input.region-label', { type: 'text', value: s.label, spellcheck: false, dataset: { field: 'label', id: s.id, index: String(i), value: s.label }, onchange: (e) => renameRegion(i, e.target.value) })
        : (s.label ? h('span.syl-label', null, s.label) : h('span.syl-label.warn-text', { title: 'More slices than syllables in the typed words (L opens the labeler)' }, '?'));
      const cf = region ? undefined : conf?.get(sliceKey(s));
      const low = isLowConf(cf);
      const confBadge = Number.isFinite(cf)
        ? h('span.conf', {
          class: `conf${low ? ' low' : ''}`, dataset: { conf: cf.toFixed(4) },
          title: `Aligner letter confidence ${(cf * 100).toFixed(1)}%: the model's probability for this syllable's letters.${low ? ' Low: the model barely heard them, so listen to this slice.' : ''} It does not measure the cut itself (correct cuts can score low); a moved cut drops it.`,
        }, `${cf < 0.005 ? '<1' : Math.round(cf * 100)}%${low ? ' !' : ''}`)
        : null;
      const st = transposeSt(s.transpose_st);
      const tickCell = h('td.tick-cell', null,
        h('button.btn.small.ghost.tick-down', { title: 'One semitone down for every placement of this syllable (Alt+↓)', disabled: st <= -TRANSPOSE_MAX_ST, onclick: () => tickSyllable(i, -1) }, '▼'),
        h('span.tick-val.num', { class: `tick-val num${st ? ' set' : ''}`, dataset: { st: String(st) }, title: st ? `${tickText(st)} st on top of the pitch target` : 'No ticks' }, tickText(st)),
        h('button.btn.small.ghost.tick-up', { title: 'One semitone up for every placement of this syllable (Alt+↑)', disabled: st >= TRANSPOSE_MAX_ST, onclick: () => tickSyllable(i, 1) }, '▲'));
      const anchorMs = Math.round((s.anchor - s.start) * 1000);
      const err = errOf.get(s.id);
      const errBadge = err ? h('button.link.small.seg-error', {
        title: `Word ${err.word + 1}: ${err.message} (click to fix it in the labeler)`, dataset: { word: String(err.word) },
        onclick: () => openLabeler(json.id, err.word),
      }, ' ⚠') : null;
      const tr = h('tr', {
        class: `${region ? 'region-row' : 'word-row'}${s.id === selId ? ' selected' : ''}${err ? ' seg-error-row' : ''}`,
        dataset: { id: s.id, index: String(i) },
        onclick: (e) => { if (e.target.closest('input, button')) return; select({ type: 'syl', id: s.id }); audition(i); },
      },
      h('td.num', null, region ? h('span.region-tag', null, 'R') : String(wordNo)),
      h('td.label-cell', null, label, confBadge, errBadge),
      h('td.num', null, fmt3(s.start)),
      h('td.num', null, fmt3(s.end)),
      h('td.num', null, `${Math.round((s.end - s.start) * 1000)} ms`),
      h('td.num.anchor-cell', null, `+${anchorMs} ms`, s.anchor_manual
        ? h('button.link.small.reset-anchor', { title: 'Back to the measured vowel onset', onclick: () => resetAnchor(i) }, ' ✎ reset') : null),
      h('td.note-cell', null, noteInput),
      h('td.num', null, s.f0_hz > 0 ? s.f0_hz.toFixed(1) : '–'),
      h('td.num', { class: `num${s.voiced < 0.2 ? ' warn-text' : ''}`, title: s.voiced < 0.2 ? 'Under 20% voiced: placed without a pitch shift' : '' }, `${Math.round((s.voiced || 0) * 100)}%`),
      h('td.num.level-cell', { title: 'RMS level of the slice (dBFS)' }, Number.isFinite(s.loudness_db) ? `${s.loudness_db.toFixed(1)} dB` : '–'),
      h('td.num', null, String((s.phrase ?? 0) + 1)),
      tickCell,
      h('td.row-actions', null,
        h('button.btn.small.ghost.play-row', { title: 'Audition', onclick: () => { select({ type: 'syl', id: s.id }); audition(i); } }, '▶'),
        region ? h('button.btn.small.ghost.del-row', { title: 'Delete region', onclick: () => deleteRegion(i) }, '✕') : null));
      return tr;
    });
    fill(tbody, rows);
    if (focus) {
      const inp = tbody.querySelector(`input[data-field="${focus.field}"][data-id="${focus.id}"]`);
      if (inp) { inp.focus(); try { inp.setSelectionRange(focus.a, focus.b); } catch { /* not a text field */ } }
    }
    const sel = tbody.querySelector('tr.selected');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
  }

  function select(sel) {
    selection = sel;
    for (const tr of tbody.children) tr.classList.toggle('selected', sel?.type === 'syl' && tr.dataset.id === sel.id);
    const tr = tbody.querySelector('tr.selected');
    if (tr) tr.scrollIntoView({ block: 'nearest' });
    view?.invalidateStatic();
  }

  // ---- timeline -----------------------------------------------------------------

  function readColors() {
    const cs = getComputedStyle(el);
    const v = (n, f) => cs.getPropertyValue(n).trim() || f;
    const idx = Math.max(0, state.clips.findIndex((c) => c.json.id === clipId));
    colors = {
      clip: v(`--clip-${(idx % 8) + 1}`, '#5aa9ff'), good: v('--good', '#5ad19a'), warn: v('--warn', '#ffb347'),
      bad: v('--bad', '#ff6b6b'), cursor: v('--cursor', '#ffe066'), text: v('--text', '#e6e9ef'), muted: v('--muted', '#8a93a6'),
      faint: v('--faint', '#5b6377'), panel2: v('--panel-2', '#1d212a'), line2: v('--line-2', '#323848'), accent: v('--accent', '#5aa9ff'),
      font: v('--font', 'system-ui, sans-serif'), mono: v('--mono', 'ui-monospace, Consolas, monospace'),
    };
  }

  function ensureView() {
    if (view) return;
    view = new TimelineView(host, {
      lanes: [{ id: 'slices', height: LANE_SLICES }, { id: 'regions', height: LANE_REGIONS }],
      header: 22, minWave: 90, dragPan: 'middle',
      onPointerDown, onPointerMove, onPointerUp, onPointerLeave,
      onDrawStatic: drawStatic, onDrawDynamic: drawDynamic,
    });
    view.setGrid(null);
  }

  /** Preview geometry (start/end/anchor per syllable) with any drag applied. */
  function previewGeometry() {
    const g = geometry();
    const syls = g.json?.syllables || [];
    for (let i = 0; i < syls.length; i++) { gs[i] = syls[i].start; ge[i] = syls[i].end; ga[i] = syls[i].anchor; }
    const dg = drag;
    if (dg?.moved) {
      if (dg.type === 'handle') {
        if (dg.handle.left >= 0) ge[g.wordIdx[dg.handle.left]] = dg.t;
        if (dg.handle.right >= 0) gs[g.wordIdx[dg.handle.right]] = dg.t;
      } else if (dg.type === 'anchor') ga[dg.index] = dg.t;
      else if (dg.type === 'redge') { if (dg.side === 'start') gs[dg.index] = dg.t; else ge[dg.index] = dg.t; }
    }
    return g;
  }

  function textWidth(ctx, s) {
    const key = `${ctx.font}|${s}`;
    let w = widths.get(key);
    if (w === undefined) { w = ctx.measureText(s).width; if (widths.size > 4000) widths.clear(); widths.set(key, w); }
    return w;
  }

  function drawStatic(ctx, v) {
    const c = current();
    // Detached (another screen is showing): the CSS tokens cannot be read.
    if (!c || !el.isConnected) return;
    if (!colors) readColors();
    const C = colors;
    const L = v.layout;
    const W = L.width, H = L.height;
    const g = previewGeometry();
    const syls = g.json.syllables;
    const wy = L.wave.y, wh = L.wave.h;
    const sl = L.lanes[0], rl = L.lanes[1];
    const selId = selection?.type === 'syl' ? selection.id : null;
    const labels = g.labels;
    const fl = flats();
    if (lab && lab.clipId === c.json.id) { drawWords(ctx, v, g); return; }

    // Word slice tints in the wave, and blocks in the slices lane.
    for (let k = 0; k < g.wordIdx.length; k++) {
      const i = g.wordIdx[k];
      const x0 = v.timeToX(gs[i]), x1 = v.timeToX(ge[i]);
      if (x1 < -2 || x0 > W + 2) continue;
      const s = syls[i];
      const unlabeled = !s.label;
      ctx.fillStyle = unlabeled ? C.warn : C.clip;
      ctx.globalAlpha = s.id === selId ? 0.2 : unlabeled ? 0.1 : k % 2 ? 0.05 : 0.1;
      ctx.fillRect(x0, wy, x1 - x0, wh);
      ctx.globalAlpha = 1;
      drawBlock(ctx, s, x0, x1, sl.y + 3, sl.h - 6, s.id === selId, unlabeled, fl);
    }
    // Labels the transcript has but no slice carries.
    if (labels.length > g.wordIdx.length && g.wordIdx.length) {
      const x = v.timeToX(ge[g.wordIdx[g.wordIdx.length - 1]]) + 6;
      const rest = labels.slice(g.wordIdx.length).map((l) => l.label).join(' ');
      ctx.font = `600 11px ${C.font}`;
      ctx.fillStyle = C.warn;
      ctx.textBaseline = 'middle';
      ctx.fillText(`+ ${rest}`, Math.min(x, W - textWidth(ctx, `+ ${rest}`) - 4), sl.y + sl.h / 2);
    }

    // Regions lane.
    for (const i of g.regionIdx) {
      const s = syls[i];
      const x0 = v.timeToX(gs[i]), x1 = v.timeToX(ge[i]);
      if (x1 < -2 || x0 > W + 2) continue;
      const sel = s.id === selId;
      ctx.fillStyle = C.panel2;
      ctx.fillRect(x0, rl.y + 2, Math.max(2, x1 - x0), rl.h - 4);
      ctx.strokeStyle = sel ? C.accent : C.muted;
      ctx.lineWidth = sel ? 1.5 : 1;
      ctx.setLineDash([3, 2]);
      ctx.strokeRect(x0 + 0.5, rl.y + 2.5, Math.max(1, x1 - x0 - 1), rl.h - 5);
      ctx.setLineDash([]);
      // A faint band over the wave so a region reads where it sits in the audio.
      ctx.fillStyle = C.muted;
      ctx.globalAlpha = 0.08;
      ctx.fillRect(x0, wy + wh - 6, x1 - x0, 6);
      ctx.globalAlpha = 1;
      ctx.font = `600 11px ${C.font}`;
      ctx.textBaseline = 'middle';
      ctx.fillStyle = C.text;
      const t = s.label || 'region';
      if (x1 - x0 > textWidth(ctx, t) + 16) ctx.fillText(t, x0 + 6, rl.y + rl.h / 2);
      diamond(ctx, v.timeToX(ga[i]), rl.y + rl.h / 2, 4, C.good);
    }

    // Phrase boundaries: a dashed line through everything and a tag in the ruler.
    let prevPhrase = null, phraseCount = 0;
    for (const i of g.wordIdx) if (syls[i].phrase !== prevPhrase) { phraseCount++; prevPhrase = syls[i].phrase; }
    if (phraseCount > 1) {
      prevPhrase = null;
      ctx.font = `600 10px ${C.font}`;
      ctx.textBaseline = 'middle';
      for (const i of g.wordIdx) {
        const ph = syls[i].phrase;
        if (ph === prevPhrase) continue;
        const first = prevPhrase === null;
        prevPhrase = ph;
        const x = v.timeToX(gs[i]);
        if (x < -40 || x > W + 2) continue;
        if (!first) {
          ctx.strokeStyle = C.warn;
          ctx.lineWidth = 1.5;
          ctx.setLineDash([5, 4]);
          ctx.beginPath(); ctx.moveTo(v.crisp(x, 1.5), L.header.y + 2); ctx.lineTo(v.crisp(x, 1.5), H); ctx.stroke();
          ctx.setLineDash([]);
        }
        const tag = `phrase ${ph + 1}`;
        const tw = textWidth(ctx, tag) + 8;
        // Opaque under the tint, so the ruler's numbers do not show through.
        ctx.fillStyle = C.panel2;
        ctx.fillRect(x + 3, L.header.y + 4, tw, 14);
        ctx.fillStyle = 'rgba(255, 179, 71, 0.2)';
        ctx.fillRect(x + 3, L.header.y + 4, tw, 14);
        ctx.fillStyle = C.warn;
        ctx.fillText(tag, x + 7, L.header.y + 11);
      }
    }

    // Anchors: dashed green lines, knobs at the bottom of the wave.
    ctx.strokeStyle = C.good;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    for (const i of g.wordIdx) {
      const x = v.crisp(v.timeToX(ga[i]), 1);
      if (x < -4 || x > W + 4) continue;
      ctx.moveTo(x, wy + KNOB + 6);
      ctx.lineTo(x, wy + wh - 12);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    for (const i of g.wordIdx) {
      const x = v.timeToX(ga[i]);
      if (x < -6 || x > W + 6) continue;
      diamond(ctx, x, wy + wh - 8, syls[i].anchor_manual ? 5.5 : 4.5, syls[i].anchor_manual ? C.cursor : C.good);
    }

    // Cut lines, outer edges, gap edges, and the × of each cut.
    const selCut = selection?.type === 'cut' ? nearestHandle(selection.t, 0.006) : null;
    for (let hi = 0; hi < g.handles.length; hi++) {
      const hd = g.handles[hi];
      let t = hd.t;
      if (drag?.type === 'handle' && drag.moved && drag.handle === hd) t = drag.t;
      const x = v.timeToX(t);
      if (x < -10 || x > W + 10) continue;
      const isSel = selCut === hd;
      const lw = isSel ? 2 : hd.kind === 'cut' ? 1.5 : 1;
      const cx = v.crisp(x, lw);
      ctx.fillStyle = isSel ? C.cursor : hd.kind === 'cut' ? C.text : C.muted;
      ctx.globalAlpha = isSel ? 1 : hd.kind === 'cut' ? 0.85 : 0.9;
      ctx.fillRect(cx - lw / 2, wy, lw, H - wy);
      ctx.globalAlpha = 1;
      if (hd.kind !== 'cut') {
        // Bracket ticks point into the slice they bound.
        const dir = hd.right >= 0 ? 1 : -1;
        ctx.fillRect(cx, wy, dir * 6, 1.5);
        ctx.fillRect(cx, wy + wh - 1.5, dir * 6, 1.5);
      } else if (knobRoom(g.handles, hi, v)) {
        const ky = wy + 3;
        ctx.fillStyle = C.panel2;
        ctx.fillRect(x - KNOB / 2, ky, KNOB, KNOB);
        ctx.strokeStyle = isSel ? C.cursor : C.line2;
        ctx.lineWidth = 1;
        ctx.strokeRect(x - KNOB / 2 + 0.5, ky + 0.5, KNOB - 1, KNOB - 1);
        ctx.strokeStyle = C.muted;
        ctx.beginPath();
        ctx.moveTo(x - 3, ky + 4); ctx.lineTo(x + 3, ky + KNOB - 4);
        ctx.moveTo(x + 3, ky + 4); ctx.lineTo(x - 3, ky + KNOB - 4);
        ctx.stroke();
      }
    }
  }

  /** The words being labelled (with any edge drag applied). */
  function labSegments() {
    const segs = segsOf(lab?.clipId) || [];
    const dg = drag;
    if (dg?.type === 'segedge' && dg.moved) return moveSegmentEdge(segs, dg.index, dg.side, dg.t, { duration: durationOf(current()) });
    return segs;
  }

  /** Labeler mode: a band per word over the wave, its text in the slices
   *  lane, the syllable cuts inside it, and the current word's edges. */
  function drawWords(ctx, v, g) {
    const C = colors;
    const L = v.layout;
    const W = L.width, H = L.height;
    const wy = L.wave.y, wh = L.wave.h;
    const sl = L.lanes[0];
    const cid = lab.clipId;
    const segs = labSegments();
    const cur = lab.index;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const x0 = v.timeToX(s.start), x1 = v.timeToX(s.end);
      if (x1 < -2 || x0 > W + 2) continue;
      const st = statusOfSeg(cid, s).status;
      const col = i === cur ? C.accent : st === 'error' ? C.bad : st === 'unlabeled' ? C.warn : st === 'skipped' ? C.muted : C.clip;
      ctx.fillStyle = col;
      ctx.globalAlpha = i === cur ? 0.2 : st === 'skipped' ? 0.05 : 0.1;
      ctx.fillRect(x0, wy, x1 - x0, wh);
      ctx.globalAlpha = 1;
      // The block in the slices lane: the typed word, else the guess (faint), else its number.
      const y = sl.y + 3, hh = sl.h - 6, w = x1 - x0;
      if (w < 2) continue;
      ctx.fillStyle = C.panel2;
      ctx.fillRect(x0 + 1, y, w - 2, hh);
      ctx.fillStyle = col;
      ctx.fillRect(x0 + 1, y, w - 2, i === cur ? 3 : 2);
      if (i === cur) { ctx.strokeStyle = C.accent; ctx.lineWidth = 1.5; ctx.strokeRect(x0 + 1.75, y + 0.75, w - 3.5, hh - 1.5); }
      const text = s.skip ? '–' : cleanBoxText(s.text);
      const label = text || (s.guess ? `${s.guess}?` : '');
      ctx.font = `${text ? 600 : 400} 12.5px ${C.font}`;
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = text ? (st === 'error' ? C.bad : C.text) : C.faint;
      const maxW = w - 10;
      if (maxW > 6) {
        if (textWidth(ctx, label) <= maxW) ctx.fillText(label, x0 + 6, y + 17);
        else ctx.fillText(label[0], x0 + 6, y + 17);
      }
      ctx.font = `10.5px ${C.mono}`;
      ctx.fillStyle = C.faint;
      const num = String(i + 1);
      if (maxW > textWidth(ctx, num) + 2) ctx.fillText(num, x0 + 6, y + hh - 7);
    }
    // Syllable cuts inside the words (the slices the boxes made).
    ctx.fillStyle = C.text;
    ctx.globalAlpha = 0.45;
    for (let k = 1; k < g.words.length; k++) {
      const a = g.words[k - 1], b = g.words[k];
      if (Math.abs(a.end - b.start) > 0.002) continue;
      if (segs.some((s) => Math.abs(s.start - b.start) < 0.004 || Math.abs(s.end - a.end) < 0.004)) continue;
      const x = v.crisp(v.timeToX(b.start), 1);
      if (x < -2 || x > W + 2) continue;
      ctx.fillRect(x - 0.5, wy + wh * 0.25, 1, wh * 0.5);
    }
    ctx.globalAlpha = 1;
    // Every word edge; the current word's in the cursor colour with grips.
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      for (const side of ['start', 'end']) {
        const x = v.timeToX(s[side]);
        if (x < -6 || x > W + 6) continue;
        const isCur = i === cur;
        const lw = isCur ? 2 : 1;
        ctx.fillStyle = isCur ? C.cursor : C.muted;
        ctx.globalAlpha = isCur ? 1 : 0.6;
        ctx.fillRect(v.crisp(x, lw) - lw / 2, wy, lw, H - wy);
        ctx.globalAlpha = 1;
        if (isCur) {
          const gx = side === 'start' ? x : x - 6;
          ctx.fillRect(gx, wy + wh / 2 - 9, 6, 18);
        }
      }
    }
  }

  function drawBlock(ctx, s, x0, x1, y, hh, selected, unlabeled, fl) {
    const C = colors;
    const w = x1 - x0;
    if (w < 2) return;
    ctx.fillStyle = C.panel2;
    ctx.fillRect(x0 + 1, y, w - 2, hh);
    ctx.fillStyle = unlabeled ? C.warn : C.clip;
    ctx.fillRect(x0 + 1, y, w - 2, 2);
    if (selected) {
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x0 + 1.75, y + 0.75, w - 3.5, hh - 1.5);
    }
    if (w < 14) return;
    const cx = x0 + 6, maxW = w - 10;
    ctx.textBaseline = 'alphabetic';
    ctx.font = `600 12.5px ${C.font}`;
    const label = s.label || '?';
    ctx.fillStyle = unlabeled ? C.warn : C.text;
    if (textWidth(ctx, label) <= maxW) ctx.fillText(label, cx, y + 17);
    else if (maxW > 8) ctx.fillText(label[0], cx, y + 17);
    ctx.font = `10.5px ${C.mono}`;
    const voiced = `${Math.round((s.voiced || 0) * 100)}%`;
    let note = s.f0_hz > 0 ? midiName(Math.round(hzToMidi(s.f0_hz)), { flats: fl }) : '—';
    if (s.f0_manual) note += '✎';
    else if (s.f0_hz > 0 && s.f0_confident === false) note += '?';
    const line = `${note} ${voiced}`;
    const lineFits = textWidth(ctx, line) <= maxW;
    const noteFits = textWidth(ctx, note) <= maxW;
    if (lineFits || noteFits) {
      ctx.fillStyle = s.f0_manual ? C.accent : s.f0_confident === false && s.f0_hz ? C.warn : C.muted;
      ctx.fillText(note, cx, y + hh - 7);
      if (lineFits) {
        ctx.fillStyle = s.voiced < 0.2 ? C.warn : C.faint;
        ctx.fillText(voiced, cx + textWidth(ctx, `${note} `), y + hh - 7);
      }
    }
  }

  function diamond(ctx, x, y, r, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(15, 17, 22, 0.9)';
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  function drawDynamic(ctx, v) {
    const c = current();
    if (!c || !colors || !el.isConnected) return;
    const C = colors;
    const L = v.layout;
    const H = L.height, W = L.width;
    // Hovered handle / knob.
    const hv = drag ? null : hover;
    if (hv && (hv.type === 'handle' || hv.type === 'x')) {
      const x = v.timeToX(hv.handle.t);
      ctx.fillStyle = hv.type === 'x' ? C.bad : C.text;
      if (hv.type === 'x') {
        ctx.globalAlpha = 0.35;
        ctx.fillRect(x - KNOB / 2, L.wave.y + 3, KNOB, KNOB);
        ctx.globalAlpha = 1;
      } else {
        ctx.globalAlpha = 0.5;
        ctx.fillRect(v.crisp(x, 3) - 1.5, L.wave.y, 3, H - L.wave.y);
        ctx.globalAlpha = 1;
      }
    } else if (hv?.type === 'anchor') {
      const s = c.json.syllables[hv.index];
      const lane = s?.kind === 'region' ? L.lanes[1] : null;
      if (s) diamond(ctx, v.timeToX(s.anchor), lane ? lane.y + lane.h / 2 : L.wave.y + L.wave.h - 8, 7, C.cursor);
    }
    // Taps of the running (or just finished) pass.
    if (tap?.taps.length) {
      ctx.fillStyle = C.warn;
      ctx.font = `600 10px ${C.mono}`;
      ctx.textBaseline = 'top';
      const taps = tap.taps;
      for (let k = 0; k < taps.length; k++) {
        const x = v.timeToX(taps[k]);
        if (x < -2 || x > W + 2) continue;
        ctx.fillRect(v.crisp(x, 2) - 1, L.header.y, 2, H - L.header.y);
        ctx.fillText(String(k + 1), x + 3, L.header.y + 3);
      }
    }
  }

  /** A cut's × knob is shown (and clickable) only with room beside it: on a
   *  zoomed-out long clip the knobs would overlap and a click would be a guess. */
  function knobRoom(handles, hi, v) {
    const x = v.timeToX(handles[hi].t), need = KNOB + 2;
    return (hi === 0 || x - v.timeToX(handles[hi - 1].t) >= need) && (hi === handles.length - 1 || v.timeToX(handles[hi + 1].t) - x >= need);
  }

  function nearestHandle(t, tolS) {
    let best = null, bd = tolS;
    for (const hd of geometry().handles) { const dd = Math.abs(hd.t - t); if (dd <= bd) { bd = dd; best = hd; } }
    return best;
  }

  /** What is under the pointer: a cut's ×, a cut/edge, an anchor knob, a slice, a region (edge), or empty wave. */
  function hitTest(p) {
    const c = current();
    if (!c || !view) return null;
    const v = view, L = v.layout;
    const g = geometry();
    const syls = c.json.syllables;
    if (lab && lab.clipId === c.json.id) {
      if (p.area !== 'wave' && !(p.area === 'lane' && p.lane === 'slices')) return null;
      const segs = segsOf(lab.clipId) || [];
      let best = null, bd = HIT_PX + 1;
      segs.forEach((s, i) => {
        for (const side of ['start', 'end']) {
          const dx = Math.abs(v.timeToX(s[side]) - p.x);
          // The current word's edges win a tie with a neighbour's.
          if (dx < bd || (dx === bd && i === lab.index)) { bd = dx; best = { type: 'segedge', index: i, side }; }
        }
      });
      if (best && p.area === 'wave') return best;
      const i = segs.findIndex((s) => p.time >= s.start && p.time < s.end);
      return i >= 0 ? { type: 'seg', index: i } : null;
    }
    if (p.area === 'wave') {
      const inKnobRow = p.y >= L.wave.y + 1 && p.y <= L.wave.y + KNOB + 5;
      let bestH = null, bh = HIT_PX + 1;
      for (let hi = 0; hi < g.handles.length; hi++) {
        const hd = g.handles[hi];
        const dx = Math.abs(v.timeToX(hd.t) - p.x);
        if (hd.kind === 'cut' && inKnobRow && dx <= KNOB / 2 + 1 && knobRoom(g.handles, hi, v)) return { type: 'x', handle: hd };
        if (dx < bh) { bh = dx; bestH = hd; }
      }
      let bestA = null, ba = HIT_PX + 1;
      for (const i of g.wordIdx) {
        const dx = Math.abs(v.timeToX(syls[i].anchor) - p.x);
        if (dx < ba) { ba = dx; bestA = i; }
      }
      // Anchors are grabbed by their knobs only, so a click near a dashed
      // anchor line still adds a cut.
      const inAnchorBand = p.y >= L.wave.y + L.wave.h - ANCHOR_BAND;
      if (bestA != null && inAnchorBand) return { type: 'anchor', index: bestA };
      if (bestH) return { type: 'handle', handle: bestH };
      return { type: 'wave' };
    }
    if (p.area === 'lane' && p.lane === 'slices') {
      for (const i of g.wordIdx) if (p.time >= syls[i].start && p.time < syls[i].end) return { type: 'slice', index: i };
      return null;
    }
    if (p.area === 'lane' && p.lane === 'regions') {
      let best = null, bd = HIT_PX + 1;
      for (const i of g.regionIdx) {
        const s = syls[i];
        const da = Math.abs(v.timeToX(s.anchor) - p.x);
        if (da < bd) { bd = da; best = { type: 'anchor', index: i }; }
        for (const side of ['start', 'end']) {
          const dx = Math.abs(v.timeToX(s[side]) - p.x);
          if (dx < bd) { bd = dx; best = { type: 'redge', index: i, side }; }
        }
      }
      if (best) return best;
      for (const i of g.regionIdx) if (p.time >= syls[i].start && p.time < syls[i].end) return { type: 'region', index: i };
    }
    return null;
  }

  const CURSORS = { x: 'pointer', handle: 'col-resize', anchor: 'ew-resize', redge: 'col-resize', wave: 'crosshair', slice: 'pointer', region: 'pointer', segedge: 'col-resize', seg: 'pointer' };

  function onPointerDown(p) {
    if (p.button !== 0) return false;
    const hit = hitTest(p);
    if (!hit) return false;
    const c = current();
    const syls = c.json.syllables;
    const dur = durationOf(c);
    const g = geometry();
    const t = p.time;
    if (hit.type === 'segedge') {
      const s = segsOf(lab.clipId)[hit.index];
      drag = { type: 'segedge', index: hit.index, side: hit.side, t: s[hit.side], t0: s[hit.side], grab: t - s[hit.side], moved: false };
      view.setCursorStyle('grabbing');
      return true;
    }
    if (hit.type === 'seg') { drag = { type: 'seg', index: hit.index }; view.setCursorStyle('pointer'); return true; }
    if (hit.type === 'x') drag = { type: 'x', handle: hit.handle };
    else if (hit.type === 'handle') {
      const hd = hit.handle;
      const L = hd.left >= 0 ? g.words[hd.left] : null, R = hd.right >= 0 ? g.words[hd.right] : null;
      const prev = !L && hd.right > 0 ? g.words[hd.right - 1].end : 0;
      const next = !R && hd.left >= 0 && hd.left + 1 < g.words.length ? g.words[hd.left + 1].start : dur;
      const min = L ? L.start + MIN_SLICE_S : prev;
      const max = R ? R.end - MIN_SLICE_S : next;
      drag = { type: 'handle', handle: hd, t: hd.t, t0: hd.t, grab: t - hd.t, min, max, moved: false };
      if (hd.kind === 'cut') select({ type: 'cut', t: hd.t });
    } else if (hit.type === 'anchor') {
      const s = syls[hit.index];
      drag = { type: 'anchor', index: hit.index, t: s.anchor, t0: s.anchor, grab: t - s.anchor, min: s.start, max: s.end - 1 / c.buffer.sampleRate, moved: false };
    } else if (hit.type === 'redge') {
      const s = syls[hit.index];
      const min = hit.side === 'start' ? 0 : s.start + MIN_SLICE_S, max = hit.side === 'start' ? s.end - MIN_SLICE_S : dur;
      drag = { type: 'redge', index: hit.index, side: hit.side, t: s[hit.side], t0: s[hit.side], grab: t - s[hit.side], min, max, moved: false };
    } else if (hit.type === 'wave') drag = { type: 'wave', t0: t, moved: false };
    else drag = { type: 'pick', index: hit.index };
    view.setCursorStyle(hit.type === 'wave' ? 'crosshair' : hit.type === 'x' || hit.type === 'slice' || hit.type === 'region' ? 'pointer' : 'grabbing');
    view.invalidateDynamic();
    return true;
  }

  function onPointerMove(p) {
    if (drag && p.dragging) {
      if (p.moved < 3 && !drag.moved) return;
      if (drag.type === 'wave') {
        drag.moved = true;
        const a = Math.max(0, Math.min(drag.t0, p.time)), b = Math.min(durationOf(current()), Math.max(drag.t0, p.time));
        range = b - a > 0.002 ? { t0: a, t1: b } : null;
        view.setSelection(range);
        readout.textContent = range ? `${range.t0.toFixed(3)}–${range.t1.toFixed(3)} s · ${Math.round((range.t1 - range.t0) * 1000)} ms` : '';
        updateTools();
        return;
      }
      if (drag.type === 'segedge') {
        drag.moved = true;
        const { lo, hi } = edgeLimits(segsOf(lab?.clipId) || [], drag.index, drag.side, { duration: durationOf(current()) });
        drag.t = Math.max(lo, Math.min(hi, p.time - drag.grab));
        readout.textContent = `word ${drag.index + 1} ${drag.side} ${drag.t.toFixed(3)} s`;
        view.invalidateStatic();
        return;
      }
      if (drag.type === 'handle' || drag.type === 'anchor' || drag.type === 'redge') {
        drag.moved = true;
        drag.t = Math.max(drag.min, Math.min(drag.max, p.time - drag.grab));
        readout.textContent = `${drag.type === 'anchor' ? 'anchor' : 'cut'} ${drag.t.toFixed(3)} s`;
        view.invalidateStatic();
      }
      return;
    }
    if (drag) return;
    const hit = hitTest(p);
    const key = hit ? `${hit.type}:${hit.handle?.t ?? hit.index ?? ''}:${hit.side ?? ''}` : '';
    if (key !== hover?.key) {
      hover = hit ? { ...hit, key } : null;
      view.setCursorStyle(hit ? CURSORS[hit.type] : 'default');
      view.invalidateDynamic();
    }
    readout.textContent = `${p.time.toFixed(3)} s`;
  }

  function onPointerUp(p) {
    const dg = drag;
    drag = null;
    if (!dg) return;
    view.setCursorStyle(hover ? CURSORS[hover.type] : 'default');
    if (p.cancelled) { view.invalidate(); return; }
    switch (dg.type) {
      case 'segedge':
        if (dg.moved && Math.abs(dg.t - dg.t0) > 1e-6) moveSegEdge(dg.index, dg.side, dg.t);
        else if (p.click) goTo(dg.index);
        focusBox();
        break;
      case 'seg': if (p.click) goTo(dg.index); focusBox(); break;
      case 'x': if (p.click) mergeAt(dg.handle); break;
      case 'handle': if (dg.moved && Math.abs(dg.t - dg.t0) > 1e-6) moveHandle(dg.handle, dg.t); break;
      // A knob clicked without moving is a click on its slice: a short
      // region's knob covers most of it, so otherwise the region could not
      // be clicked to audition.
      case 'anchor': if (dg.moved && Math.abs(dg.t - dg.t0) > 1e-6) setAnchor(dg.index, dg.t); else if (p.click) pickSyl(dg.index); break;
      case 'redge': if (dg.moved && Math.abs(dg.t - dg.t0) > 1e-6) moveRegionEdge(dg.index, dg.side, dg.t); else if (p.click) pickSyl(dg.index); break;
      case 'wave':
        if (!dg.moved && p.click) {
          // A click while a range is selected only clears it: dismissing a
          // selection must not cut the clip.
          if (range) { range = null; view.setSelection(null); updateTools(); } else addCut(p.time);
        }
        break;
      case 'pick': if (p.click) pickSyl(dg.index); break;
      default: break;
    }
    view.invalidate();
  }

  function pickSyl(index) {
    const s = current()?.json.syllables[index];
    if (!s) return;
    select({ type: 'syl', id: s.id });
    audition(index);
  }

  function onPointerLeave() {
    if (hover) { hover = null; view.invalidateDynamic(); }
    readout.textContent = '';
  }

  // ---- keyboard ---------------------------------------------------------------

  function selectedIndex() {
    if (selection?.type !== 'syl') return -1;
    return current()?.json.syllables.findIndex((s) => s.id === selection.id) ?? -1;
  }

  function deleteSelection() {
    const c = current();
    if (!c) return;
    if (selection?.type === 'cut') { mergeAt(nearestHandle(selection.t, 0.006)); return; }
    const i = selectedIndex();
    if (i >= 0 && c.json.syllables[i].kind === 'region') { deleteRegion(i); return; }
    toast('Select a cut (click its line) to merge its slices, or a region to delete it', 'warn');
  }

  function stepSelection(dir) {
    const g = geometry();
    if (!g.wordIdx.length) return;
    const syls = g.json.syllables;
    let k = g.wordIdx.findIndex((i) => syls[i].id === (selection?.type === 'syl' ? selection.id : null));
    k = k < 0 ? (dir > 0 ? 0 : g.wordIdx.length - 1) : Math.max(0, Math.min(g.wordIdx.length - 1, k + dir));
    pickSyl(g.wordIdx[k]);
  }

  function nudgeCut(dt) {
    const hd = nearestHandle(selection.t, 0.006);
    if (!hd) return;
    const g = geometry();
    const L = hd.left >= 0 ? g.words[hd.left] : null, R = hd.right >= 0 ? g.words[hd.right] : null;
    const min = L ? L.start + MIN_SLICE_S : 0, max = R ? R.end - MIN_SLICE_S : durationOf(current());
    const t = Math.max(min, Math.min(max, hd.t + dt));
    if (t !== hd.t) moveHandle(hd, t, { nudge: true });
  }

  function switchClip(dir) {
    const list = state.clips;
    if (list.length < 2) return;
    const i = list.findIndex((c) => c.json.id === clipId);
    selectClip(list[(i + dir + list.length) % list.length].json.id);
  }

  function onKey(e) {
    // Typed before the labeler opened (just after Add clip): the first word, not hotkeys.
    if (bufferKey(e)) return true;
    if (tap?.running) {
      if (e.key === 'Escape') { finishTap(); return true; }
      if (e.repeat || /^(Shift|Control|Alt|Meta|CapsLock|Tab|OS|Fn)$/.test(e.key) || e.ctrlKey || e.metaKey) return e.key === 'Tab';
      recordTap(e.timeStamp);
      return true;
    }
    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && !e.altKey) {
      if (k === 'z' || k === 'Z') { if (e.shiftKey) redo(); else undo(); return true; }
      if (k === 'y' || k === 'Y') { redo(); return true; }
      return false;
    }
    if (e.altKey && (k === 'ArrowUp' || k === 'ArrowDown')) {
      const i = selectedIndex();
      if (i >= 0) tickSyllable(i, k === 'ArrowUp' ? 1 : -1);
      else toast('Select a slice first (click it), then Alt+↑/↓ ticks it', 'warn');
      return true;
    }
    if (e.altKey && !ctrl && altLabelerKey(e)) return true;
    if (e.altKey) return false;
    // Labelling with the focus off the box (a click elsewhere, a toast): a
    // letter goes into the box, never to a hotkey (t, l, f, a...). Space
    // stays Replay; once a letter has refocused the box it types natively.
    if (lab && !e.isComposing && k.length === 1 && k !== ' ' && el.isConnected) {
      focusBox();
      const a = labBox.selectionStart ?? labBox.value.length, b = labBox.selectionEnd ?? a;
      labBox.setRangeText(k, a, b, 'end');
      return true;
    }
    // Enter / Space on a focused button of the add panel, the model's offer or
    // the words press it (the keyboard-only path: choose a file, Enter adds it).
    if ((k === 'Enter' || k === ' ') && e.target?.closest?.('.clips-screen .add-panel, .clips-screen .pending-bar, .clips-screen .word-strip, .clips-screen .labeler')) return false;
    if (lab && (k === 'Enter' || k === ' ')) { focusBox(); if (k === ' ') playSegment(lab.index); else labNextStep(); return true; }
    if (lab && (k === 'Delete' || k === 'Backspace' || k === 'ArrowLeft' || k === 'ArrowRight')) { focusBox(); return true; }
    switch (k) {
      case 'Delete': case 'Backspace': deleteSelection(); return true;
      case ' ': {
        if (playing) { stopPlayback(); return true; }
        const i = selectedIndex();
        if (i >= 0) audition(i); else togglePlayAll();
        return true;
      }
      case 'Enter': togglePlayAll(); return true;
      case 'ArrowLeft': case 'ArrowRight': {
        const dir = k === 'ArrowLeft' ? -1 : 1;
        if (selection?.type === 'cut') nudgeCut(dir * (e.shiftKey ? 0.001 : 0.005));
        else stepSelection(dir);
        return true;
      }
      case 't': case 'T': if (!lab) startTap(); return true;
      case 'a': case 'A': if (!lab) addRegion(); return true;
      case 'l': case 'L': labelOrDetect(); return true;
      case 'Tab': switchClip(e.shiftKey ? -1 : 1); return true;
      case 'z': case 'Z': case 'f': case 'F': {
        const c = current();
        if (c) view?.setTimeRange(0, durationOf(c), { animate: 160 });
        return true;
      }
      case 'Escape':
        // Only a detection the user is waiting for (Detect again). Behind the
        // envelope's words (a download, a new clip's words) the model goes
        // on: its Cancel button stops it.
        if (alignJob && alignJob.kind === 'detect' && !alignJob.behind) { cancelAlign(); return true; }
        if (lab) { closeLabeler(); return true; }
        if (playing) stopPlayback();
        selection = null; range = null;
        view?.setSelection(null);
        select(null);
        updateTools();
        return true;
      default: return false;
    }
  }

  // ---- wiring -------------------------------------------------------------------

  function onClips(detail) {
    const id = detail?.clipId;
    const c = id ? state.clipById(id) : null;
    // Someone else replaced this clip's json: the snapshots no longer apply.
    // Someone else replaced the json: its cuts are not the ones the
    // snapshots, hand cuts or cut-source note describe.
    if (historyInvalidated(detail, c?.json, ownJson)) { histories.delete(id); alignInfo.delete(id); wordState.delete(id); if (lab?.clipId === id) lab = null; }
    for (const k of [...wordState.keys()]) if (!state.clipById(k)) wordState.delete(k);
    if (!clipId || !state.clipById(clipId)) clipId = state.clips[0]?.json.id ?? null;
    colors = null;
    refreshSoon();
  }

  return {
    el,
    title: 'Clips',
    mount(opts = {}) {
      md = new Disposer();
      ensureView();
      md.add(state.subscribe('clips', onClips));
      md.add(state.subscribe('loaded', () => {
        if (alignJob) cancelAlign();
        histories.clear(); reviewedSlices.clear(); alignInfo.clear(); wordState.clear(); autoTried.clear(); detectQueue.length = 0; lab = null; ownJson = null; typeAhead = null;
        selectClip(state.clips[0]?.json.id ?? null);
      }));
      md.add(state.subscribe('events', () => updatePlaced()));
      // Escape in one of the screen's fields reverts it. Window capture runs
      // before the shell's document listener, which blurs (and so commits) it.
      md.on(window, 'keydown', (e) => {
        const t = e.target;
        if (e.key === 'Escape' && t?.matches?.('.clips-screen input.note-input, .clips-screen input.region-label')) t.value = t.dataset.value ?? t.value;
      }, true);
      const want = opts.clipId && state.clipById(opts.clipId) ? opts.clipId : clipId && state.clipById(clipId) ? clipId : state.clips[0]?.json.id ?? null;
      colors = null;
      selectClip(want, { keepView: want === clipId });
      if (!state.clips.length) toggleAddPanel(true);
      setSpeed(speed);
    },
    unmount() {
      if (lab) closeLabeler();
      typeAhead = null;
      if (tap?.running) { tap.running = false; tap = null; }
      stopPlayback();
      drag = null;
      md?.dispose();
      md = null;
    },
    destroy() {
      stopPlayback();
      view?.dispose();
      view = null;
      d.dispose();
      ownCtx?.close().catch(() => {});
      ownCtx = null;
    },
    onKey,
    /** Test and debug handle (tools/e2e/clips.mjs). */
    get debug() {
      return {
        view, clipId, selection, range, lastAudition, speed, lastTapLag,
        undoDepth: clipId ? hist().undo.length : 0,
        redoDepth: clipId ? hist().redo.length : 0,
        handles: geometry().handles.map((x) => ({ ...x })),
        tap: tap ? { running: tap.running, taps: tap.taps.slice(), t0: tap.t0, t1: tap.t1, from: tap.from, to: tap.to, rate: tap.rate } : null,
        playing: playing ? { kind: playing.kind, offset: playing.offset, end: playing.end, rate: playing.rate } : null,
        clock: () => clipTimeAt(),
        align: (() => {
          const info = clipId ? alignInfo.get(clipId) : null;
          return info ? { conf: Object.fromEntries(info.conf || []) } : null;
        })(),
        alignJob: alignJob ? { kind: alignJob.kind, clipId: alignJob.clipId, progress: alignJob.progress, behind: !!alignJob.behind } : null,
        alignLog: alignLog.slice(),
        detectQueue: detectQueue.slice(),
        labeler: lab ? { clipId: lab.clipId, index: lab.index, session: lab.session, box: labBox.value, focused: document.activeElement === labBox } : null,
        typeAhead: typeAhead ? { clipId: typeAhead.clipId, keys: typeAhead.keys.slice() } : null,
        segments: clipId ? (segsOf(clipId) || null)?.map((x) => ({ ...x, status: statusOfSeg(clipId, x).status, error: statusOfSeg(clipId, x).error })) ?? null : null,
        words: (() => {
          const w = clipId ? wordState.get(clipId) : null;
          return w ? {
            source: w.source, fallbackReason: w.fallbackReason, model: w.model, backend: w.backend, loading: w.loading,
            draft: !!w.draft, touched: w.touched, offer: w.offer ? w.offer.segments?.length ?? 0 : null,
            refining: w.refining, needsRefine: w.needsRefine.size, refineFailed: w.refineFailed ?? null,
            methods: Object.fromEntries([...w.status].map(([k, x]) => [k, x.method])),
          } : null;
        })(),
        refining,
        labLog: labLog.slice(),
        lastSegmentPlay,
      };
    },
    selectClip,
    parseNote,
    /** Test hook (tools/e2e/clips.mjs): treat the clip as one whose builds are slow, so labeler changes are staged. */
    _slowBuilds(id) { wordsOf(id).buildMs = 1e9; },
    /** Test hook: how long (ms) a loaded model gets before a new clip shows the envelope's words. */
    _raceMs(ms) { raceMs = ms; },
  };
}

function sameIdList(a, b) {
  const x = a?.syllables || [], y = b?.syllables || [];
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i].id !== y[i].id) return false;
  return true;
}

function pick(o, keys) {
  const out = {};
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
}
