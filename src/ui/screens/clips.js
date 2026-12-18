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

import { h, fill, Disposer, toast, loadCss, modal, fileDrop, fmtBytes } from '../dom.js';
import { TimelineView } from '../canvas/timeline.js';
import { peaksOf } from '../canvas/peaks.js';
import { monoOf } from '../state.js';
import { syllabify } from '../../speech/syllabify.js';
import { proposeCuts, activityEnvelope } from '../../speech/cuts.js';
import { buildClip } from '../../speech/clip.js';
import { F0_MIN_HZ, F0_MAX_HZ } from '../../speech/measure.js';
import { hzToMidi, midiToHz, midiName, nameToPc, keyPrefersFlats } from '../../core/music.js';
import { clipIdOf, findEvent, putEvent, removeEvent } from '../../core/project.js';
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

/** Manual pitch and anchors survive a re-cut: each goes to the new slice
 *  holding the old slice's middle (pitch) or the anchor itself. */
export function carryManual(oldWords, newWords) {
  const at = (t) => newWords.find((w) => t >= w.start && t < w.end);
  for (const o of oldWords) {
    if (o.f0_manual) {
      const w = at((o.start + o.end) / 2);
      if (w && !w.f0_manual) { w.f0_manual = true; w.f0_hz = o.f0_hz; }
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
    if (e.type !== 'place' || !map.has(e.syllable)) continue;
    const to = map.get(e.syllable);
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
 * The count chip. It compares the transcript's syllables with the word
 * slices; matching counts alone say nothing about where the cuts are, so
 * they read neutral. The check mark appears only when the user has also
 * heard or edited every slice (reviewed = how many of the current slices).
 * @returns {{text: string, cls: ''|'good'|'warn', title: string}}
 */
export function countChipState(labels, slices, reviewed = 0) {
  const L = plural(labels, 'label'), S = plural(slices, 'slice');
  if (!labels) return { text: `${S} · no transcript`, cls: 'warn', title: 'Type the transcript to label the slices' };
  const diff = slices - labels;
  if (diff > 0) return { text: `${L} · ${S}: ${diff} unlabeled`, cls: 'warn', title: 'More slices than transcript syllables: merge a cut or extend the transcript' };
  if (diff < 0) return { text: `${L} · ${S}: ${plural(-diff, 'label')} left over`, cls: 'warn', title: 'Fewer slices than transcript syllables: add a cut where one is missing' };
  const done = Math.min(reviewed, slices);
  if (slices && done >= slices) return { text: `${L} · ${S} ✓`, cls: 'good', title: 'Counts match and every slice has been heard or edited' };
  return {
    text: `${L} · ${S}`, cls: '',
    title: `Counts match, which does not mean the cuts are right. ${done} of ${slices} slices heard or edited: click each slice to hear it (the chip gets a ✓ when all are)`,
  };
}

// ---- screen -----------------------------------------------------------------

export default function create(state, app) {
  const d = new Disposer(); // lives as long as the screen
  let md = null; // per mount

  // DOM ----------------------------------------------------------------------
  const picker = h('div.clip-picker', { role: 'tablist', 'aria-label': 'Clips' });
  const addBtn = h('button.btn.small.add-clip-btn', { onclick: () => toggleAddPanel(), title: 'Add a speech clip to the project' }, '+ Add clip');
  const placedChip = h('span.chip.placed-chip.hidden');
  const transcript = h('input.transcript', {
    type: 'text', spellcheck: false, placeholder: 'Transcript (a dot inside a word splits it by hand: moth.er)',
    'aria-label': 'Transcript',
  });
  const countChip = h('span.chip.count-chip');
  const reproposeBtn = h('button.btn.small.repropose-btn', { onclick: () => repropose(), title: 'Propose cuts again from the loudness envelope, for the transcript\'s syllable count' }, 'Re-propose cuts');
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
      h('th.num', null, 'Voiced'), h('th.num', { title: 'Loudness: RMS level of the slice in dBFS' }, 'Level'), h('th.num', null, 'Phrase'), h('th', null, ''))),
    tbody);
  const tableWrap = h('div.slices-table-wrap', null, table);
  const empty = h('div.clips-empty.hidden', null, h('p.muted', null, 'This project has no speech clip yet.'));

  // Add-clip panel: a file and its transcript.
  const addZone = h('div.add-zone', null, h('div.add-zone-text', null, 'Drop a speech clip here or click to choose (WAV, FLAC, MP3, Ogg, M4A)'));
  const addTranscript = h('input.add-transcript', { type: 'text', spellcheck: false, placeholder: 'Transcript, e.g. moth.er fuck.er son of a bitch', 'aria-label': 'Transcript of the new clip' });
  const addGo = h('button.btn.primary.small.add-go', { disabled: true, onclick: () => addClipNow() }, 'Add clip');
  const addStatus = h('span.muted.small.add-status');
  const addPanel = h('div.add-panel.hidden', null, addZone,
    h('div.row', null, addTranscript, addGo, h('button.btn.small.ghost', { onclick: () => toggleAddPanel(false) }, 'Cancel'), addStatus));
  let addFile = null;
  d.add(fileDrop(addZone, {
    accept: '.wav,.flac,.mp3,.ogg,.oga,.opus,.m4a,.aac,.webm,audio/*', id: 'clip-file-input',
    onFiles: (files) => {
      addFile = files[0];
      addZone.classList.add('filled');
      addZone.querySelector('.add-zone-text').textContent = `${addFile.name} · ${fmtBytes(addFile.size)}`;
      addGo.disabled = false;
      addTranscript.focus();
    },
  }).dispose);

  // The next step of the journey (UI.md tabs: Song · Clips · Setup · Editor), as the Song screen's 'Next: Clips →'.
  const nextBtn = h('button.btn.primary.small.next-btn', { onclick: () => app.show('setup'), title: 'Choose the pitch and length defaults next (the Setup tab)' }, 'Next: Setup →');

  const el = h('section.screen.clips-screen', null,
    h('div.clips-bar', null, picker, addBtn, h('span.spacer'), placedChip, nextBtn),
    addPanel,
    empty,
    h('div.clips-tools', null,
      h('label.transcript-field', null, h('span.muted.small', null, 'Transcript'), transcript),
      countChip,
      h('span.tool-sep'),
      reproposeBtn,
      h('span.tap-group', null, tapBtn, ...speedBtns, h('label.snap-label.small.muted', { title: 'Move each tap to the quietest point just before it' }, snapBox, 'snap')),
      regionBtn,
      playBtn,
      h('span.tool-sep'),
      undoBtn, redoBtn),
    tapBanner,
    host,
    tableWrap,
    h('div.clips-hints.small.muted', null,
      h('div.hint-list', null,
        hint('Click wave', 'add cut'), hint('Drag line', 'move'), hint('× / Del', 'merge'),
        hint('Drag green knob', 'anchor', 'Drag knob'), hint('Drag empty wave', 'select', 'Drag wave'), hint('A', 'region'),
        hint('Click label strip', 'play slice', 'Click label'), hint('Space', 'play'), hint('T', 'tap to split'),
        hint('Ctrl+Z / Ctrl+Y', 'undo / redo', 'Ctrl+Z / Y'), hint('Tab', 'next clip')),
      readout));

  // `short`: the key as shown on narrow screens (clips.css swaps it in under
  // 1500 px so the hints stay on one line at 1366x768); the full one stays the
  // tooltip.
  function hint(k, what, short = null) {
    const key = short
      ? h('kbd', { title: k }, h('span.hint-long', null, k), h('span.hint-short', null, short))
      : h('kbd', null, k);
    return h('span.hint', null, key, ` ${what}`);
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
   * (clip order) and may return { transcript } or false (no change).
   */
  function commit(label, fn, { coalesce = null, review = true } = {}) {
    const c = current();
    if (!c) return null;
    const before = c.json;
    const items = before.syllables.map(sliceInput);
    let text = before.transcript ?? '';
    const r = fn(items, c);
    if (r === false) return null;
    if (r && typeof r.transcript === 'string') text = r.transcript;
    const warnings = [];
    const built = buildClip({
      id: before.id, audio: before.audio, sampleRate: c.buffer.sampleRate, duration: durationOf(c),
      transcript: text, slices: items, mono: c.mono, warnings,
    });
    // Unknown top-level fields written by other tools survive the rebuild.
    const after = { ...before, ...built };
    if (sameClip(before, after)) return null;
    for (const w of warnings) toast(w, 'warn', 5000);
    // Word slices this hand edit made (new edges) count as looked at. Proposals
    // (Re-propose, a tap pass) make slices nobody has checked yet.
    if (review) {
      const old = new Set((before.syllables || []).filter((x) => (x.kind ?? 'word') === 'word').map(sliceKey));
      const seen = reviewedOf(before.id);
      for (const x of after.syllables) if ((x.kind ?? 'word') === 'word' && !old.has(sliceKey(x))) seen.add(sliceKey(x));
    }
    const hx = hist(before.id);
    const last = hx.undo[hx.undo.length - 1];
    const now = performance.now();
    const { moves } = install(after, before);
    if (coalesce && last && last.coalesce === coalesce && now - last.at < COALESCE_MS) {
      last.at = now;
      if (moves.length) last.moves = (last.moves || []).concat(moves);
    } else hx.undo.push({ json: before, label, coalesce, at: now, moves, restore: [] });
    hx.redo.length = 0;
    return after;
  }

  function sameClip(a, b) {
    return a.transcript === b.transcript && JSON.stringify(a.syllables) === JSON.stringify(b.syllables);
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
    if (selection?.type === 'syl' && map.has(selection.id)) {
      const id = map.get(selection.id);
      selection = id ? { type: 'syl', id } : null;
    }
    ownJson = next;
    state.setClipJson(next);
    return { moves: replay ? [] : moves, removed: replay ? removed : [] };
  }

  function undo() {
    const c = current();
    const hx = c && hist();
    const e = hx?.undo.pop();
    if (!e) { toast('Nothing to undo'); return; }
    const moves = e.moves || [];
    const was = c.json; // install replaces c.json
    const { removed } = install(e.json, was, { moves, dir: -1, restore: e.restore || [] });
    hx.redo.push({ json: was, label: e.label, at: 0, moves, restore: removed });
    flash(`Undo: ${e.label}`);
  }

  function redo() {
    const c = current();
    const hx = c && hist();
    const e = hx?.redo.pop();
    if (!e) { toast('Nothing to redo'); return; }
    const moves = e.moves || [];
    const was = c.json; // install replaces c.json
    const { removed } = install(e.json, was, { moves, dir: 1, restore: e.restore || [] });
    hx.undo.push({ json: was, label: e.label, at: 0, moves, restore: removed });
    flash(`Redo: ${e.label}`);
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
        Object.assign(right, pick(it, ['anchor', 'anchor_manual', 'f0_hz', 'f0_manual']));
        for (const k of ['anchor', 'anchor_manual', 'f0_hz', 'f0_manual']) delete it[k];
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
      // The left slice's manual fields win; the right one only fills a gap in pitch.
      if (!a.f0_manual && b.f0_manual) { a.f0_manual = true; a.f0_hz = b.f0_hz; }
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

  function editTranscript(text) {
    commit('Edit transcript', () => ({ transcript: text }), { coalesce: 'transcript' });
  }

  function repropose() {
    const c = current();
    if (!c) return;
    const labels = syllabify(c.json.transcript || '').syllables.length;
    let prop = null;
    const after = commit('Re-propose cuts', (items) => {
      prop = proposeCuts(c.mono, c.buffer.sampleRate, { expected: labels || null });
      const old = wordList(items);
      const fresh = carryManual(old, prop.slices.map((s) => ({ start: s.start, end: s.end, kind: 'word' })));
      const regions = items.filter((s) => s.kind === 'region');
      items.length = 0;
      items.push(...fresh, ...regions);
    }, { review: false });
    if (!prop) return;
    const n = prop.slices.length;
    if (!after) toast('The proposal matches the current cuts');
    else if (labels && n !== labels) toast(`Proposed ${n} slices for ${labels} syllables: fix the cuts by hand`, 'warn', 4000);
    else toast(`Proposed ${n} slices`);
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
    startPlayback(s.start, s.end, { kind: 'slice', buffer });
    lastAudition = { id: s.id, start: s.start, end: s.end, via: 'local', duration: buffer.duration, at: performance.now() };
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

  async function addClipNow() {
    if (!addFile || !state.isOpen) return;
    const file = addFile;
    const text = addTranscript.value.trim();
    addGo.disabled = true;
    addStatus.textContent = 'Decoding…';
    try {
      const buffer = await decodeAudio(file);
      addStatus.textContent = 'Cutting…';
      const mono = monoOf(buffer);
      const labels = syllabify(text).syllables;
      const prop = proposeCuts(mono, buffer.sampleRate, { expected: labels.length || null });
      const id = nextClipId();
      const fileName = uniqueFileName(file.name);
      const json = buildClip({ id, audio: fileName, sampleRate: buffer.sampleRate, transcript: text, slices: prop.slices, labels, mono });
      state.addClip({ json, buffer, file, fileName });
      addFile = null;
      addTranscript.value = '';
      addZone.classList.remove('filled');
      addZone.querySelector('.add-zone-text').textContent = 'Drop a speech clip here or click to choose (WAV, FLAC, MP3, Ogg, M4A)';
      addStatus.textContent = '';
      toggleAddPanel(false);
      selectClip(id);
      const words = json.syllables.length;
      if (labels.length && words !== labels.length) toast(`${words} slices proposed for ${labels.length} syllables: fix the cuts`, 'warn', 5000);
      else toast(`Added ${fileName}: ${words} slices`);
    } catch (e) {
      console.warn('add clip failed:', e);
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
    empty.classList.toggle('hidden', !!c);
    el.classList.toggle('no-clip', !c);
    if (c && document.activeElement !== transcript) transcript.value = c.json.transcript || '';
    if (!c) transcript.value = '';
    updateCount();
    updatePlaced();
    updateTools();
    refreshTable();
    view?.invalidate();
  };
  const refreshSoon = (() => { let q = false; return () => { if (q) return; q = true; requestAnimationFrame(() => { q = false; refreshAll(); }); }; })();

  function labelsOf(json) { return syllabify(json?.transcript || '').syllables; }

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
    for (const b of [reproposeBtn, tapBtn, playBtn, transcript]) b.disabled = !c;
    regionBtn.disabled = !c || !range;
    const running = !!tap?.running;
    tapBtn.textContent = running ? '■ Stop (Esc)' : 'Tap to split';
    tapBtn.classList.toggle('active', running);
    playBtn.textContent = playing && !running ? '■ Stop' : '▶ Play';
    tapBanner.classList.toggle('hidden', !running);
    if (running && !tapBanner.firstChild) {
      fill(tapBanner, h('strong', null, 'Tapping'), ' · press any key on each syllable · ', h('span.tap-count.num', null, '0'), ' taps · Esc stops');
    }
    if (running) tapBanner.querySelector('.tap-count').textContent = String(tap.taps.length);
    for (const b of speedBtns) b.classList.toggle('active', Number(b.dataset.rate) === speed);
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
        : (s.label ? h('span.syl-label', null, s.label) : h('span.syl-label.warn-text', { title: 'More slices than transcript syllables' }, '?'));
      const anchorMs = Math.round((s.anchor - s.start) * 1000);
      const tr = h('tr', {
        class: `${region ? 'region-row' : 'word-row'}${s.id === selId ? ' selected' : ''}`,
        dataset: { id: s.id, index: String(i) },
        onclick: (e) => { if (e.target.closest('input, button')) return; select({ type: 'syl', id: s.id }); audition(i); },
      },
      h('td.num', null, region ? h('span.region-tag', null, 'R') : String(wordNo)),
      h('td.label-cell', null, label),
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

  const CURSORS = { x: 'pointer', handle: 'col-resize', anchor: 'ew-resize', redge: 'col-resize', wave: 'crosshair', slice: 'pointer', region: 'pointer' };

  function onPointerDown(p) {
    if (p.button !== 0) return false;
    const hit = hitTest(p);
    if (!hit) return false;
    const c = current();
    const syls = c.json.syllables;
    const dur = durationOf(c);
    const g = geometry();
    const t = p.time;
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
    if (e.altKey) return false;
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
      case 't': case 'T': startTap(); return true;
      case 'a': case 'A': addRegion(); return true;
      case 'Tab': switchClip(e.shiftKey ? -1 : 1); return true;
      case 'z': case 'Z': case 'f': case 'F': {
        const c = current();
        if (c) view?.setTimeRange(0, durationOf(c), { animate: 160 });
        return true;
      }
      case 'Escape':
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

  transcript.addEventListener('input', () => editTranscript(transcript.value));

  function onClips(detail) {
    const id = detail?.clipId;
    const c = id ? state.clipById(id) : null;
    // Someone else replaced this clip's json: the snapshots no longer apply.
    if (c && c.json !== ownJson) histories.delete(id);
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
      md.add(state.subscribe('loaded', () => { histories.clear(); reviewedSlices.clear(); ownJson = null; selectClip(state.clips[0]?.json.id ?? null); }));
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
      };
    },
    selectClip,
    parseNote,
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
