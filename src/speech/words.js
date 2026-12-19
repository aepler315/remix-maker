// Word segments for the audio-first Clips flow (owner decision 2026-12-18:
// "Make it just detect words, and have an interface for the user to quickly
// type the word, click to next, type the word, click to next").
//
// The flow is: DETECT word segments in the audio with no transcript (the CTC
// model's letters and word separators in speech/align/words.js, or the
// envelope detector here when the model is unavailable), LABEL them (the user
// types each segment's word or words), then SYLLABLES: each box's tokens are
// its units ("fuck in" is two, "son of a" three, "mother" two by the
// syllabifier) and the boundaries inside a box come from aligning that box's
// text against that segment alone, so one wrong box cannot move the others.
// The segment edges are the outer cuts.
//
// This module is pure (no model, no DOM): the shared edge rules both
// detectors use (finishSegments), the envelope detector, the per-segment
// syllable assembly with an injected aligner (syllablesFromSegments) and the
// small helpers the Clips screen needs (derived transcript, prefill by time
// or in order, a box's problems, merging a new detection with the user's
// work: reconcileSegments).
//
// Edge convention. Segments do not tile the clip: a pause between two words
// belongs to neither, so a segment auditions without dead air and a skipped
// segment leaves a gap. A segment that follows a pause starts PREROLL_S
// before the sound resumes (the cuts' convention: the slice keeps a short
// lead-in, never the silence). A segment followed by a pause ends where its
// own level has fallen DROP_DB below its loudest instant (so the decay of a
// word stays with it; speechExtent's rule), or has reached the clip's noise
// floor (FLOOR_MARGIN_DB), but never after the next segment starts. Two words
// with no pause between them share one cut: the band envelope's minimum
// between them, pulled towards the model's word boundary.
//
// Steady background noise (review 2026-12-18, measured 2026-12-19 on clip1
// with white noise about 20 dB under the speech, .smoke/words/detect/):
// with the floor the last word ends 78 ms early (was 100 ms late, at the
// clip's end) and, with 1 s of noise before and after, 43 ms early (was
// 159 ms late for the model's segments, 408 ms for the envelope's). Still
// open: in the padded noise activityEnvelope's quiet threshold sits just
// above the noise (its margin follows the noise's tiny spread), under the
// level of clip1's short gaps between words, so it finds no pause between
// words; the model's word splits then come from the separator alone
// ("mother" in three pieces, 3 of 7 edges within 40 ms) and the envelope's
// islands run on. Noise closer than about 23 dB to the speech hides every
// pause (its SILENCE_MAX_DB cap). Not tuned further: activityEnvelope also
// drives proposeCuts, and these are synthetic signals with no held-out data.
import { activityEnvelope, proposeCuts, cutsFromAlignment } from './cuts.js';
import { clipContext, measureSlice } from './measure.js';
import { syllabify } from './syllabify.js';
import { numberMessage } from './align/normalize.js';

/** A quiet run (activityEnvelope().quiet) at least this long is a pause
 *  between words. Shorter ones are stop closures inside a word. */
export const PAUSE_MIN_S = 0.04;
/** A segment after a pause starts this far before the sound resumes
 *  (PAUSE_PREROLL_S in cuts.js). */
export const PREROLL_S = 0.03;
/** A segment's start or end walks out over sound until the level has fallen
 *  this far below the segment's loudest instant (EXTENT_DROP_DB in cuts.js). */
export const DROP_DB = 30;
/** ...but no further than this before its first letter (model letters sit
 *  late in their sounds: "mother"'s first letter is 195 ms in on clip1) */
export const LEAD_S = 0.3;
/** ...or after its last (cuts.js TAIL_CAP_S). */
export const TAIL_S = 0.5;
/** A shared cut between two words is the band envelope's minimum, pulled
 *  towards the model's boundary by this many dB per 10 ms (cuts.js
 *  ALIGN_PULL_DB_PER_10MS). */
export const PULL_DB_PER_10MS = 0.5;
/** ...and never below the clip's noise floor (the level of its quietest
 *  FLOOR_PCT of milliseconds) plus this: in steady background noise a word's
 *  level never falls DROP_DB under its peak, so without this floor every end
 *  ran the whole TAIL_S into the noise (review 2026-12-18: clip1 with white
 *  noise 20 dB under the speech ended 159 ms late, the envelope's 408 ms).
 *  On clean audio the floor lies far below every DROP_DB stop. */
export const FLOOR_MARGIN_DB = 1;
const FLOOR_PCT = 0.02;
/** Envelope detector: a syllable cut (proposeCuts) inside a sound island
 *  splits it into words when the 1 ms band envelope there lies at least this
 *  far below the quieter of the peaks on its two sides. */
export const ENVELOPE_DIP_DB = 10;
/** Envelope detector: sound islands shorter than this are clicks, not words. */
export const ISLAND_MIN_S = 0.06;
/** Envelope detector: an island whose loudest millisecond (1 ms activity
 *  envelope) is less than this above the clip's noise floor (noiseFloor) is
 *  the floor itself: a clip of steady noise is one island with no pause
 *  anywhere and came out as one word as long as the clip (review
 *  2026-12-18). Measured 2026-12-19 (.smoke/words/detect/islands.mjs): white
 *  noise alone 0.6 dB; the quietest island of clip1 (the tail of the
 *  previous phrase) 24.1 dB, of vox_full 27.9 dB, of clip1 with white noise
 *  20 dB under the speech 13.2 dB, a synthetic vowel 55.2 dB. A gate on
 *  flatness inside the island instead dropped real words (clip1's quiet
 *  first island) and every steady synthetic vowel. A clip with no quiet in it
 *  at all (a held note cropped tight) is its own floor, so such an island is
 *  dropped only when it is also unvoiced (ISLAND_VOICED_MIN). */
export const ISLAND_ABOVE_FLOOR_DB = 6;
/** ...voiced fraction (measureSlice) under which that island is noise: white
 *  noise 0.00, a 60 Hz buzz 0.00, a held vowel cropped to fill the clip 0.99
 *  (it came out as no word before this second condition). */
export const ISLAND_VOICED_MIN = 0.3;
/** Envelope detector: an island whose loudest instant is this far under the
 *  clip's is the floor itself (digital silence reads -90 dB). */
const ISLAND_FLOOR_DB = -60;
/** Per-segment alignment looks this far past each segment edge, so letters
 *  the model hears just outside a hand-placed edge still count; the garbage
 *  edges of the Viterbi absorb the neighbours' audio. */
export const SEGMENT_MARGIN_S = 0.1;
/** No slice syllablesFromSegments cuts is shorter than this, counted in
 *  whole microseconds (the precision of the slice times): the inner cuts of
 *  a box of several syllables are moved apart to it (holdApart), and such a
 *  box whose segment cannot hold this much per syllable makes no slices at
 *  all (segmentHolds, boxProblem 'fit'). Review 2026-12-19: per-segment
 *  alignment wrote 10-29 ms slices ("twenty-two" ending in a 10 ms "two";
 *  moth 29, the 25, a 20, of 20 ms on the rant) and a crowded box 20 ms
 *  equal parts. A one-syllable box is not cut: its slice is its segment as
 *  detected or drawn (detected words are at least this long where the next
 *  word leaves room, finishSegments; the Clips screen's edge drags keep 30 ms
 *  but its slice editor allows 20 ms), and the screen keeps such a slice, so
 *  the engine does too (review 2026-12-19: refusing it deleted a hand-cut
 *  25 ms "moth" on the next unrelated edit). */
export const MIN_SYLLABLE_S = 0.03;
const MIN_US = Math.round(MIN_SYLLABLE_S * 1e6);
/** A segment of this length or less is empty (boxProblem 'empty'). */
const EMPTY_US = 100;
/** No detected segment is shorter than this where the next word leaves room
 *  (the Clips screen's edge drags keep the same minimum, its MIN_SEGMENT_S),
 *  so a detected one-syllable word's slice is not shorter either. */
const MIN_SEGMENT_S = MIN_SYLLABLE_S;

const r6 = (x) => Math.round(x * 1e6) / 1e6;
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const toUs = (x) => Math.round((Number.isFinite(x) ? x : 0) * 1e6);

/** Quiet runs closer than this are one pause (activityEnvelope widens each
 *  run by half its window, so runs split by one loud millisecond overlap). */
const PAUSE_JOIN_S = 0.01;

/** The level (dB, fine activity envelope) of the clip's quietest FLOOR_PCT of milliseconds. */
function noiseFloor(db) {
  if (!db.length) return -Infinity;
  const s = Float32Array.from(db).sort();
  return s[Math.min(s.length - 1, Math.floor(FLOOR_PCT * s.length))];
}

/** Pauses between words: the clip's quiet runs, joined where they overlap or
 *  nearly touch, of at least PAUSE_MIN_S, in time order. */
export function wordPauses(mono, sampleRate) {
  const joined = [];
  for (const q of activityEnvelope(mono, sampleRate).quiet) {
    const last = joined[joined.length - 1];
    if (last && q.start <= last.end + PAUSE_JOIN_S) last.end = Math.max(last.end, q.end);
    else joined.push({ start: q.start, end: q.end });
  }
  return joined.filter((q) => q.end - q.start >= PAUSE_MIN_S);
}

/**
 * Word edges from word cores (the shared rules of both detectors; see the
 * edge convention above).
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {Array<{ first: number, last: number }>} cores time order, non-overlapping: the
 *   stretch each word is known to cover (its first and last letter, or an envelope piece).
 *   Other fields are copied to the output.
 * @param {Array<{ pause: { start: number, end: number }|null, at?: number|null }>} links
 *   links[i] joins cores i and i + 1: the pause between them, or null and the preferred
 *   cut time `at` (a word separator; null = halfway between the cores)
 * @returns {Array<Object>} one segment per core: { start, end, ...core fields minus first/last, level_db }
 *   level_db: the loudest instant of the core, dB re the clip's loudest (activity envelope)
 */
export function finishSegments(mono, sampleRate, cores, links = []) {
  if (!cores.length) return [];
  const dur = mono.length / sampleRate;
  const act = activityEnvelope(mono, sampleRate);
  const { db, hop } = act.fine;
  const n = db.length;
  const dbAt = (t) => db[clamp(Math.round(t / hop), 0, n - 1)];
  const E = clipContext(mono, sampleRate).env;
  const pauses = wordPauses(mono, sampleRate);
  const floor = noiseFloor(db) + FLOOR_MARGIN_DB;
  const segs = cores.map((c) => {
    let peak = -Infinity;
    const k0 = clamp(Math.floor(c.first / hop), 0, n - 1), k1 = clamp(Math.ceil(c.last / hop), k0, n - 1);
    for (let k = k0; k <= k1; k++) if (db[k] > peak) peak = db[k];
    return { core: c, start: null, end: null, cap: dur, peak };
  });
  for (let i = 0; i + 1 < segs.length; i++) {
    const A = segs[i], B = segs[i + 1], L = links[i] ?? { pause: null };
    const a = A.core.last, b = Math.max(a, B.core.first);
    if (L.pause) {
      B.start = clamp(L.pause.end - PREROLL_S, a, b);
      A.cap = B.start;
    } else {
      const at = Number.isFinite(L.at) ? clamp(L.at, a, b) : (a + b) / 2;
      const j0 = clamp(Math.round(a / E.hop), 0, E.frames - 1), j1 = clamp(Math.round(b / E.hop), j0, E.frames - 1);
      let cut = at, best = Infinity;
      for (let j = j0; j <= j1; j++) {
        const v = E.db[j] + PULL_DB_PER_10MS * Math.abs(j * E.hop - at) / 0.01;
        if (v < best) { best = v; cut = j * E.hop; }
      }
      A.end = cut; B.start = cut; A.cap = cut;
    }
  }
  // The first word: from the pause before it, else walk back over its sound.
  const S = segs[0];
  if (S.start == null) {
    const first = S.core.first;
    let pe = null;
    for (const q of pauses) if (q.end <= first + 0.02 && q.end >= first - LEAD_S) pe = q;
    if (pe) S.start = clamp(pe.end - PREROLL_S, 0, first);
    else {
      const stop = Math.max(S.peak - DROP_DB, floor), lo = Math.max(0, first - LEAD_S);
      let t = first;
      while (t - hop >= lo && dbAt(t - hop) > stop) t -= hop;
      S.start = clamp(t, 0, first);
    }
  }
  // Ends not fixed by a shared cut: walk forward over the decay.
  for (const g of segs) {
    if (g.end != null) continue;
    const last = Math.min(g.core.last, g.cap);
    const stop = Math.max(g.peak - DROP_DB, floor), hi = Math.min(g.cap, g.core.last + TAIL_S, dur);
    let t = last;
    while (t + hop <= hi && dbAt(t + hop) > stop) t += hop;
    g.end = clamp(t, last, g.cap);
  }
  return segs.map((g) => {
    const { first, last, ...rest } = g.core;
    let start = clamp(g.start, 0, dur), end = clamp(g.end, start, dur);
    if (end - start < MIN_SEGMENT_S) end = Math.min(dur, Math.max(end, Math.min(g.cap, start + MIN_SEGMENT_S)));
    return { ...rest, start: r6(start), end: r6(end), level_db: Number.isFinite(g.peak) ? Math.round(g.peak * 10) / 10 : null };
  });
}

/**
 * Word segments from the loudness envelope alone: the fallback when the
 * speech model is not loaded, failed or hears nothing. Sound islands between
 * pauses, each split at proposeCuts' syllable cuts whose dip is at least
 * `dipDb` deep, so the pieces are words more often than syllables.
 * Measured (tools/eval-words.mjs, 2026-12-18): see the header of src/speech/align/words.js.
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {{ dipDb?: number }} [opts]
 * @returns {{ segments: Array<{ start: number, end: number, confidence: null, guess: '', level_db: number|null }>,
 *   source: 'envelope' }}
 */
export function detectWordsEnvelope(mono, sampleRate, { dipDb = ENVELOPE_DIP_DB } = {}) {
  const dur = mono.length / sampleRate;
  if (!(dur > 0)) return { segments: [], source: 'envelope' };
  const pauses = wordPauses(mono, sampleRate);
  const islands = [];
  let s = 0, before = null;
  for (const q of pauses) {
    if (q.start - s >= ISLAND_MIN_S) islands.push({ start: s, end: q.start, before });
    s = q.end; before = q;
  }
  if (dur - s >= ISLAND_MIN_S) islands.push({ start: s, end: dur, before });
  const fine = activityEnvelope(mono, sampleRate).fine;
  const floor = noiseFloor(fine.db);
  const isFloor = (I) => {
    let m = -Infinity;
    for (let k = clamp(Math.floor(I.start / fine.hop), 0, fine.db.length), k1 = clamp(Math.ceil(I.end / fine.hop), k, fine.db.length); k < k1; k++) if (fine.db[k] > m) m = fine.db[k];
    if (!(m - floor < ISLAND_ABOVE_FLOOR_DB)) return false;
    let voiced = 0;
    try { voiced = measureSlice(mono, sampleRate, { start: I.start, end: I.end }).voiced; } catch { voiced = 0; }
    return !(voiced >= ISLAND_VOICED_MIN);
  };
  // An unvoiced island no louder than the floor is noise, not a word (the island after it keeps the pause before it).
  for (let k = islands.length - 1; k >= 0; k--) if (isFloor(islands[k])) islands.splice(k, 1);
  if (!islands.length) return { segments: [], source: 'envelope' };
  const E = clipContext(mono, sampleRate).env;
  const peakIn = (a, b) => {
    let m = -Infinity;
    for (let k = clamp(Math.round(a / E.hop), 0, E.frames - 1), k1 = clamp(Math.round(b / E.hop), 0, E.frames - 1); k <= k1; k++) if (E.db[k] > m) m = E.db[k];
    return m;
  };
  let cand = [];
  try { cand = proposeCuts(mono, sampleRate, {}).cuts; } catch { cand = []; }
  const cores = [], links = [];
  for (const I of islands) {
    let a = I.start;
    const cuts = [];
    for (const c of cand) {
      if (c <= a + ISLAND_MIN_S || c >= I.end - ISLAND_MIN_S) continue;
      const v = E.db[clamp(Math.round(c / E.hop), 0, E.frames - 1)];
      if (Math.min(peakIn(a, c), peakIn(c, I.end)) - v >= dipDb) { cuts.push(c); a = c; }
    }
    const edges = [I.start, ...cuts, I.end];
    for (let k = 0; k + 1 < edges.length; k++) {
      // Islands are separated by pauses, so I.before is set for every island after the first.
      if (cores.length) links.push(k === 0 ? { pause: I.before } : { pause: null, at: edges[k] });
      cores.push({ first: edges[k], last: edges[k + 1], confidence: null, guess: '' });
    }
  }
  const segments = finishSegments(mono, sampleRate, cores, links).filter((g) => g.level_db != null && g.level_db > ISLAND_FLOOR_DB);
  return { segments, source: 'envelope' };
}

// ------------------------------------------------------------ labels

/** A box's text as stored and joined: trimmed, inner whitespace collapsed. */
export function cleanBoxText(text) {
  return String(text ?? '').trim().replace(/\s+/g, ' ');
}

const byStart = (segments) => segments.map((s, i) => i).sort((a, b) => (segments[a].start - segments[b].start) || (a - b));

/**
 * True when the segment [start, end] has room for `n` syllables: it is not
 * empty (longer than 0.1 ms), and for two syllables or more it gives each at
 * least MIN_SYLLABLE_S, counted in whole microseconds like the slice times,
 * so no slice cut from it is shorter. One syllable fits any segment that is
 * not empty: its slice is the segment itself, which the user drew (the Clips
 * screen's slice editor allows 20 ms word slices and keeps them; refusing
 * them here deleted them, review 2026-12-19). The one rule behind
 * boxProblem's 'empty' and 'fit', boxNeedsAlignment, and the boxes
 * syllablesFromSegments and transcriptFromSegments leave out.
 * @param {number} start seconds
 * @param {number} end seconds
 * @param {number} n syllables
 * @returns {boolean}
 */
export function segmentHolds(start, end, n) {
  const us = toUs(end) - toUs(start);
  return us > EMPTY_US && (n <= 1 || us >= n * MIN_US);
}

/**
 * What is wrong with a labelled box before any model sees it, in the order
 * syllablesFromSegments checks (the Clips screen and validateClip show the
 * same words): no letters, a number typed as digits, an empty segment, more
 * syllables than fit in the segment (two or more at MIN_SYLLABLE_S each:
 * segmentHolds; one syllable fits any segment that is not empty). The
 * aligner adds one more later: a letter the model cannot spell.
 * @param {{ start: number, end: number, text?: string, skip?: boolean }} seg
 * @returns {{ name: 'TranscriptError'|'AlignmentError', message: string, token: string|null,
 *   kind: 'letters'|'number'|'empty'|'fit' }|null} null for a box with no problem, an
 *   unlabelled box and a skipped one
 */
export function boxProblem(seg) {
  if (!seg || seg.skip) return null;
  const text = cleanBoxText(seg.text);
  if (!text) return null;
  const syl = syllabify(text);
  const n = syl.syllables.length;
  if (!n) return { name: 'TranscriptError', message: `"${text}" has no letters to label`, token: text, kind: 'letters' };
  const digit = syl.words.find((w) => /[0-9]/.test(w));
  if (digit) return { name: 'TranscriptError', message: numberMessage(digit), token: digit, kind: 'number' };
  const us = toUs(seg.end) - toUs(seg.start);
  if (!(us > EMPTY_US)) return { name: 'AlignmentError', message: 'the segment is empty: drag its edges apart', token: null, kind: 'empty' };
  if (!segmentHolds(seg.start, seg.end, n)) {
    return { name: 'AlignmentError', message: `${n} syllables do not fit in ${Math.round(us / 1000)} ms: split the box, widen the segment or merge it with the next`, token: null, kind: 'fit' };
  }
  return null;
}

/**
 * The boxes in time order with syllablesFromSegments' edge rules: a start
 * before the end of an earlier box that is not skipped is raised to it, the
 * end is at least the start, and both lie in [0, dur].
 * @returns {Generator<{ i: number, seg: Object, s: number, e: number }>}
 */
function* boxesInOrder(list, dur = Infinity) {
  let floor = 0;
  for (const i of byStart(list)) {
    const seg = list[i] ?? {};
    const s0 = Number.isFinite(seg.start) ? seg.start : 0, e0 = Number.isFinite(seg.end) ? seg.end : s0;
    const s = clamp(s0, Math.min(floor, dur), dur), e = clamp(e0, s, dur);
    if (!seg.skip) floor = Math.max(floor, e);
    yield { i, seg, s, e };
  }
}

/**
 * The clip transcript derived from labelled segments: the typed text of
 * every box that makes slices, in time order, joined by spaces. Left out:
 * skipped boxes, a box with no syllable in it ("!!!", "..."), and a box whose
 * segment cannot hold its syllables (segmentHolds: boxProblem 'empty' or
 * 'fit'), so the transcript's syllables stay one per slice.
 *
 * Each box is judged on its own edges, as boxProblem judges it: the Clips
 * screen makes slices for every box with no problem (wordsWithSlices) and
 * takes the transcript from here, so a box judged on other edges here would
 * shift every label after it. syllablesFromSegments gives the same
 * transcript for segments that do not overlap and lie inside the clip. Where
 * segments overlap (only an old or hand-edited file: detection, the edge
 * drags and reconcileSegments never make overlaps) it raises a box's start
 * to the end of the box before, and a box of several syllables left too
 * little room makes no slices there but is still counted here (the screen
 * then gives it equal parts of its own segment).
 * @param {Array<{ start: number, end: number, text?: string, skip?: boolean }>} segments
 * @returns {string}
 */
export function transcriptFromSegments(segments) {
  if (!Array.isArray(segments)) return '';
  const out = [];
  for (const i of byStart(segments)) {
    const seg = segments[i];
    if (!seg || seg.skip) continue;
    const t = cleanBoxText(seg.text);
    const n = t ? syllabify(t).syllables.length : 0;
    if (n && segmentHolds(seg.start, seg.end, n)) out.push(t);
  }
  return out.join(' ');
}

/**
 * Prefills empty boxes from what an old clip already says. Boxes that hold
 * text, and skipped segments, are never touched.
 *  - By time (method 'time'), when `syllables` (the clip's labelled word
 *    slices) are given: each slice's syllable goes to the segment it overlaps
 *    most, and a segment's box is its syllables in order, the syllables of one
 *    word joined back into the word (with dots when the syllabifier would split
 *    the joined word otherwise), so the box makes the same slices. A word whose
 *    syllables fall in two segments is typed as its parts ("fuck" | "er").
 *    Segments that get nothing stay empty. This is the Clips screen's
 *    prefillFromSlices, and gives the same boxes.
 *  - In order (method 'order'), with no timing at all (a transcript and no
 *    slices): word k goes to the k-th segment that is not skipped, and only
 *    when the counts match. Nothing better exists without timing, and a
 *    matching count can still be a coincidence (review 2026-12-18: clip1's
 *    detected segments start with the previous phrase's tail, so every word
 *    lands one box late), so the screen should ask the user to check each box.
 * @param {Array<Object>} segments
 * @param {string} transcript
 * @param {{ syllables?: Array<{ start: number, end: number, label: string, word?: number|null,
 *   kind?: 'word'|'region' }>|null }} [opts] syllables: clip.syllables (regions and unlabelled
 *   slices are ignored)
 * @returns {{ segments: Array<Object>, applied: boolean, method: 'time'|'order'|null,
 *   placed: number, lost: number }} new segment objects when applied; placed: syllables (time)
 *   or words (order) put in boxes; lost: labelled slices that overlap no segment
 */
export function prefillSegmentText(segments, transcript, { syllables = null } = {}) {
  const none = { segments, applied: false, method: null, placed: 0, lost: 0 };
  if (!Array.isArray(segments) || !segments.length) return none;
  const timed = (Array.isArray(syllables) ? syllables : [])
    .filter((x) => x && (x.kind ?? 'word') === 'word' && x.label && Number.isFinite(x.start) && Number.isFinite(x.end) && x.end > x.start)
    .sort((a, b) => a.start - b.start);
  if (timed.length) return prefillByTime(segments, timed);
  const words = syllabify(transcript || '').words;
  if (!words.length) return none;
  const order = byStart(segments).filter((i) => !segments[i].skip);
  if (order.length !== words.length) return none;
  const out = segments.map((s) => ({ ...s }));
  let placed = 0;
  order.forEach((i, k) => { if (!cleanBoxText(out[i].text)) { out[i].text = words[k]; placed++; } });
  return { segments: out, applied: true, method: 'order', placed, lost: 0 };
}

function prefillByTime(segments, syl) {
  const own = syl.map((x) => {
    let best = -1, bo = 0;
    segments.forEach((s, j) => {
      if (!s || s.skip) return;
      const o = Math.min(x.end, s.end) - Math.max(x.start, s.start);
      if (o > bo) { bo = o; best = j; }
    });
    return best;
  });
  const out = segments.map((s) => ({ ...s }));
  let placed = 0, applied = false;
  out.forEach((s, j) => {
    if (s.skip || cleanBoxText(s.text)) return;
    const mine = syl.filter((_, k) => own[k] === j);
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
    placed += mine.length;
    applied = true;
  });
  const lost = own.filter((j) => j < 0).length;
  return { segments: applied ? out : segments, applied, method: applied ? 'time' : null, placed, lost };
}

/**
 * A new detection merged with the segments the user has already worked on,
 * so detecting again (the model's words after the envelope's, or a retry)
 * loses nothing: every previous segment that is typed, skipped or has an edge
 * moved by hand (start_manual / end_manual) is kept exactly as it is (edges,
 * text, flags), and the new segments fill the time between them, each
 * trimmed off the kept ones; a piece shorter than `minS` is dropped.
 * Previous segments that are none of these are replaced. Kept segments keep
 * their edges even when the new detection disagrees: the screen keeps a
 * word's slices (inner cuts, anchors, ticks) only while its edges and text
 * are unchanged.
 * @param {Array<Object>|null} previous the clip's segments (any order)
 * @param {Array<Object>} detected the new detection's segments
 * @param {{ minS?: number }} [opts] default ISLAND_MIN_S
 * @returns {{ segments: Array<Object>, kept: number, added: number, trimmed: number, dropped: number }}
 *   segments: new objects in time order, never overlapping (when `previous` did not);
 *   kept: previous segments kept; added: new segments (or pieces) added; trimmed: new segments
 *   cut short by a kept one; dropped: new segments wholly inside kept ones
 */
export function reconcileSegments(previous, detected, { minS = ISLAND_MIN_S } = {}) {
  const valid = (s) => s && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start;
  const keep = (Array.isArray(previous) ? previous : [])
    .filter((s) => valid(s) && (s.skip || cleanBoxText(s.text) || s.start_manual || s.end_manual))
    .map((s) => ({ ...s }));
  const out = [...keep];
  let added = 0, trimmed = 0, dropped = 0;
  for (const f of (Array.isArray(detected) ? detected : []).filter(valid)) {
    let pieces = [[f.start, f.end]];
    for (const k of keep) {
      pieces = pieces.flatMap(([a, b]) => {
        if (k.end <= a || k.start >= b) return [[a, b]];
        const r = [];
        if (k.start > a) r.push([a, k.start]);
        if (k.end < b) r.push([k.end, b]);
        return r;
      });
    }
    const cut = pieces.length !== 1 || pieces[0][0] !== f.start || pieces[0][1] !== f.end;
    pieces = pieces.filter(([a, b]) => b - a >= minS);
    if (!pieces.length) { dropped++; continue; }
    if (cut) trimmed++;
    for (const [a, b] of pieces) { out.push({ ...f, start: r6(a), end: r6(b) }); added++; }
  }
  out.sort((a, b) => a.start - b.start || a.end - b.end);
  return { segments: out, kept: keep.length, added, trimmed, dropped };
}

// ------------------------------------------------------------ syllables

/**
 * `want` inner cuts inside (s, e) that keep every slice at least
 * MIN_SYLLABLE_S long, each as close to its given cut as that allows: the
 * least-squares projection of the cuts onto that constraint (pool adjacent
 * violators on c_k - k * gap, clamped to the segment), in whole
 * microseconds, so the r6'd slices are never shorter. A lone cut too close
 * to an edge moves to MIN_SYLLABLE_S from it and the others stay put; two
 * cuts too close together move apart symmetrically. A segment too short for
 * want + 1 slices of MIN_SYLLABLE_S (syllablesFromSegments never asks for
 * one: segmentHolds) keeps every slice at least its (want + 1)-th part.
 * @param {number[]} cuts exactly `want` cut times (seconds, any order)
 * @param {number} s segment start (seconds)
 * @param {number} e segment end (seconds)
 * @param {number} want how many inner cuts
 * @returns {number[]} the cuts in order, seconds (whole microseconds)
 */
export function holdApart(cuts, s, e, want) {
  if (want <= 0) return [];
  const S = toUs(s), E = toUs(e);
  const gap = Math.max(0, Math.min(MIN_US, Math.floor((E - S) / (want + 1))));
  const c = [...cuts].sort((x, y) => x - y);
  // d_k = c_k - (k + 1) * gap must be non-decreasing and inside [S, E - (want + 1) * gap].
  const blocks = [];
  c.forEach((x, k) => {
    blocks.push({ sum: x * 1e6 - (k + 1) * gap, n: 1 });
    for (let m = blocks.length; m > 1 && blocks[m - 2].sum * blocks[m - 1].n > blocks[m - 1].sum * blocks[m - 2].n; m--) {
      const b = blocks.pop();
      blocks[m - 2].sum += b.sum;
      blocks[m - 2].n += b.n;
    }
  });
  const lo = S, hi = Math.max(S, E - (want + 1) * gap);
  const out = [];
  for (const b of blocks) {
    const d = clamp(Math.round(b.sum / b.n), lo, hi);
    for (let q = 0; q < b.n; q++) out.push((d + (out.length + 1) * gap) / 1e6);
  }
  return out;
}

/** Exactly `want` inner cuts: extra ones dropped (closest pair first), missing
 *  ones added at the middle of the longest piece; none at all = equal parts. */
function fitCuts(cuts, s, e, want) {
  let c = [...new Set(cuts.filter((x) => x > s && x < e))].sort((x, y) => x - y);
  if (want <= 0) return [];
  if (!c.length) return Array.from({ length: want }, (_, k) => s + ((e - s) * (k + 1)) / (want + 1));
  while (c.length > want) {
    const edges = [s, ...c, e];
    let m = 1, best = Infinity;
    for (let k = 1; k < edges.length - 1; k++) {
      const w = Math.min(edges[k] - edges[k - 1], edges[k + 1] - edges[k]);
      if (w < best) { best = w; m = k; }
    }
    c.splice(m - 1, 1);
  }
  while (c.length < want) {
    const edges = [s, ...c, e];
    let m = 0;
    for (let k = 1; k + 1 < edges.length; k++) if (edges[k + 1] - edges[k] > edges[m + 1] - edges[m]) m = k;
    c.push((edges[m] + edges[m + 1]) / 2);
    c.sort((x, y) => x - y);
  }
  return c;
}

/** Envelope split of one segment into n slices (the no-model path, and the
 *  fallback when a box cannot be aligned): proposeCuts on the segment alone,
 *  fitted to n - 1 cuts and held MIN_SYLLABLE_S apart (holdApart). */
export function envelopeSplit(mono, sampleRate, s, e, n) {
  if (n <= 1) return [s, e];
  let cuts = [];
  const a = Math.max(0, Math.round(s * sampleRate)), b = Math.min(mono.length, Math.round(e * sampleRate));
  if (b - a >= Math.round(0.05 * sampleRate)) {
    try {
      const pc = proposeCuts(mono.slice(a, b), sampleRate, { expected: n });
      cuts = pc.cuts.map((c) => c + a / sampleRate);
    } catch { cuts = []; }
  }
  return [s, ...holdApart(fitCuts(cuts, s, e, n - 1), s, e, n - 1), e];
}

/** Inner cuts from a box's aligned syllables (clip seconds), refined by
 *  cutsFromAlignment, held inside the segment and MIN_SYLLABLE_S apart
 *  (holdApart: each moves no further from the refined cut than that needs). */
function alignedSplit(mono, sampleRate, aligned, s, e, n) {
  const syl = aligned.map((x) => {
    const st = clamp(x.start, s, e), en = clamp(x.end, st, e);
    return { ...x, start: st, end: en, nucleus: clamp(Number.isFinite(x.nucleus) ? x.nucleus : (st + en) / 2, st, en) };
  });
  const r = cutsFromAlignment(mono, sampleRate, { syllables: syl });
  if (r.cuts.length !== n - 1) return null;
  return [s, ...holdApart(r.cuts, s, e, n - 1), e];
}

const errorOf = (e) => ({ name: e?.name || 'Error', message: String(e?.message || e), token: e?.token ?? null });

/**
 * @typedef {Object} WordSegment
 * @property {number} start seconds
 * @property {number} end seconds
 * @property {string} [text] the box: space-separated tokens, each one unit (syllabify rules)
 * @property {boolean} [skip] not a word: no slices, not in the transcript
 */

/**
 * Syllable slices from labelled word segments. Each box's tokens are its
 * units (syllabify: "fuck in" is two, "mother" two, "son of a" three). A box
 * of one syllable is its segment, with no alignment. A box of several is
 * split by `alignSegment` (the CTC aligner on that segment's emissions
 * alone, speech/align/words.js segmentAligner), else by the envelope inside
 * the segment. A box that cannot be aligned keeps an envelope split with the
 * right syllable count and reports the error on its own segment entry; the
 * other segments are untouched (each is computed from its own audio only).
 *
 * No slice cut from a box of several syllables is shorter than
 * MIN_SYLLABLE_S (to the microsecond): its inner cuts are moved apart inside
 * its segment, each as little as that needs (holdApart). Such a box whose
 * segment cannot hold its syllables at that length (segmentHolds: boxProblem
 * 'fit'), and any box on an empty segment, makes no slices (also behind a
 * 'number' problem reported first): status 'error', count 0, method null,
 * and it is left out of the transcript, as the Clips screen does. Before
 * 2026-12-19 a crowded box got equal parts (39 syllables in 793 ms: 20 ms
 * slices) and an empty one zero-length slices. A one-syllable box is not
 * cut: its slice is its segment, however short (not empty), as the screen
 * keeps it; detected words are at least MIN_SYLLABLE_S long where the next
 * word leaves room (finishSegments).
 *
 * Measured 2026-12-18 (tools/eval-words.mjs, Chrome WebGPU), each segment
 * typed by a simulated user from the reference syllables:
 *  - clip1, truth word segments: moth|er -12 ms, fuck|er -5 ms (the only
 *    two aligned edges). Detected segments (skip | mother | fuck | er |
 *    son of a | bitch): 1 -12 11 -5 21 -6 36 4 -35 ms against truth, 7 of 9
 *    within 30 ms; the old whole-clip alignment gave 15 -12 -37 -5 21 -6 36
 *    4 -20 (the end, -35, is the detected segment's edge).
 *  - vox_full with the typed words (including "God damn it"): dev onsets in
 *    their own slice 46 of 50 (20 of the 24 in boxes of several syllables),
 *    anchors median 32 ms, 38 within 50 ms; the whole-clip alignment of the
 *    same words on the same emissions: 39 of 50 (17 of those 24), 41 ms,
 *    32, and it lost the whole tail (stew pid son of a bitch fuck); per
 *    segment only "of" of the tail misses.
 *  - The envelope split inside the same segments (no alignSegment) scored
 *    as well or better on own-slice: clip1 "a" -3 ms instead of 36, vox 50
 *    of 50 (24 of 24), anchors 33 ms / 36 within 50 ms. The aligner's four
 *    vox misses are boxes where it is unsure ("go" 0.03, "of" 0.00: see
 *    `confidence`); a confidence gate tuned on these two clips was not
 *    adopted (no held-out data; anchors got worse).
 *  - Re-measured 2026-12-19 with the MIN_SYLLABLE_S floor (holdApart): every
 *    number above is unchanged (none of those slices was under 30 ms). The
 *    rant as the review typed it in the labeler (eval-words REVIEW_RANT):
 *    moth 29, the 25, a 20, of 20 ms are now 30 ms each, own-slice 34 of 50
 *    either way, anchors median 41.8 -> 42.1 ms and 30 -> 29 within 50 ms
 *    (the vowel onset of "nail" moved from -32 to +52 ms when its slice
 *    starts 10 ms later). clip1's "twenty-two" box: two 10 -> 30 ms, ty 56
 *    -> 36 ms.
 *
 * The result is in time order and matches buildClip: `transcript` is the
 * text of the boxes that made slices, in time order (transcriptFromSegments(
 * segments) for segments that do not overlap and lie inside the clip: it
 * leaves out the same boxes), and `syllables` (one per
 * slice) equals syllabify(transcript).syllables, so buildClip({ transcript,
 * slices }) labels every slice with its own box's syllable.
 *
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {WordSegment[]} segments any order; overlaps are clamped (a later start is raised to the earlier end)
 * @param {{ alignSegment?: ((seg: { start: number, end: number }, text: string) =>
 *   Array<{ label: string, start: number, end: number, nucleus: number, confidence?: number }>)|null }} [opts]
 *   alignSegment: the box's syllables timed in clip seconds (it may throw: TranscriptError,
 *   AlignmentError); null = envelope splits only
 * @returns {{ slices: Array<{ start: number, end: number }>, labels: string[],
 *   syllables: Array<{ label: string, word: number }>, confidence: Array<number|null>,
 *   segmentOf: number[], transcript: string, words: string[],
 *   segments: Array<{ index: number, start: number, end: number, text: string, skip: boolean,
 *     status: 'ok'|'skipped'|'unlabeled'|'error', error: { name: string, message: string, token: string|null }|null,
 *     first: number, count: number, method: 'single'|'aligner'|'envelope'|null }>,
 *   source: 'aligner'|'envelope'|'none' }}
 *   segments[] follows the input order (index = input index); first/count: its slices
 *   (count 0 for a box that makes none).
 *   source: 'aligner' when every box of several syllables was aligned, 'envelope' when
 *   any was split by the envelope instead, 'none' when no box needed a split.
 */
export function syllablesFromSegments(mono, sampleRate, segments, { alignSegment = null } = {}) {
  const dur = mono.length / sampleRate;
  const list = Array.isArray(segments) ? segments : [];
  const out = {
    slices: [], labels: [], syllables: [], confidence: [], segmentOf: [], transcript: '', words: [],
    segments: new Array(list.length), source: 'none',
  };
  const made = [];
  let wordBase = 0, anyEnvelope = false, anyAligned = false;
  for (const { i, seg, s, e } of boxesInOrder(list, dur)) {
    const text = cleanBoxText(seg.text);
    const info = { index: i, start: s, end: e, text, skip: !!seg.skip, status: 'ok', error: null, first: out.slices.length, count: 0, method: null };
    out.segments[i] = info;
    if (info.skip) { info.status = 'skipped'; continue; }
    if (!text) { info.status = 'unlabeled'; continue; }
    const syl = syllabify(text);
    const n = syl.syllables.length;
    const problem = boxProblem({ start: s, end: e, text });
    if (problem) { info.status = 'error'; info.error = { name: problem.name, message: problem.message, token: problem.token }; }
    if (!n) continue; // no letters: no slice, and not in the transcript
    if (!segmentHolds(s, e, n)) continue; // empty or crowded: no slices, not in the transcript
    let bounds = null, conf = null;
    if (n === 1) { bounds = [s, e]; info.method = 'single'; }
    else if (alignSegment) {
      try {
        const aligned = alignSegment({ start: s, end: e }, text);
        bounds = aligned?.length === n ? alignedSplit(mono, sampleRate, aligned, s, e, n) : null;
        if (bounds) { conf = aligned.map((x) => (Number.isFinite(x.confidence) ? x.confidence : null)); info.method = 'aligner'; }
        else throw new Error('the aligner returned the wrong number of syllables');
      } catch (err) {
        info.status = 'error';
        info.error = errorOf(err);
      }
    }
    if (!bounds) { bounds = envelopeSplit(mono, sampleRate, s, e, n); info.method = 'envelope'; }
    if (info.method === 'envelope') anyEnvelope = true;
    if (info.method === 'aligner') anyAligned = true;
    for (let k = 0; k < n; k++) {
      out.slices.push({ start: r6(bounds[k]), end: r6(bounds[k + 1]) });
      out.labels.push(syl.syllables[k].label);
      out.syllables.push({ label: syl.syllables[k].label, word: wordBase + syl.syllables[k].word });
      out.confidence.push(conf ? conf[k] : null);
      out.segmentOf.push(i);
    }
    info.count = n;
    wordBase += syl.words.length;
    made.push(text);
  }
  for (const g of out.segments) if (g) { g.start = r6(g.start); g.end = r6(g.end); }
  out.transcript = made.join(' ');
  out.words = syllabify(out.transcript).words;
  out.source = anyEnvelope ? 'envelope' : anyAligned ? 'aligner' : 'none';
  return out;
}

/** True when this box needs a split the aligner can make: labelled, not skipped, more
 *  than one syllable, and room for them (segmentHolds; not boxProblem 'empty' or 'fit':
 *  those make no slices). */
export function boxNeedsAlignment(seg) {
  if (!seg || seg.skip) return false;
  const text = cleanBoxText(seg.text);
  const n = syllabify(text).syllables.length;
  if (!text || n < 2) return false;
  return segmentHolds(seg.start, seg.end, n);
}

/** True when some box needs a split (more than one syllable): only then is the aligner useful. */
export function segmentsNeedAlignment(segments) {
  return Array.isArray(segments) && segments.some((s) => s && !s.skip && syllabify(cleanBoxText(s.text)).syllables.length > 1);
}
