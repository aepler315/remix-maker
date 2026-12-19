// clip_<id>.json: building it from confirmed slices, and validating it
// (ARCHITECTURE "clip_<id>.json" and "speech/*").
//
// buildClip is what runs when the user confirms the slice editor: it trims
// every slice to zero crossings, measures it on the trimmed bounds (so the
// anchor always lies inside), applies the octave guard against the clip's
// median pitch, sets boundary fades and splits phrases. Anything the user set
// by hand (a typed pitch, a dragged anchor, a label) is kept.
import { syllabify } from './syllabify.js';
import { splitPhrases } from './cuts.js';
import {
  measureSlice, octaveGuard, trimToZeroCrossings, sliceFades, clipMedianHz,
} from './measure.js';
import { transposeSt, TRANSPOSE_MAX_ST } from '../core/project.js';
import { transcriptFromSegments, cleanBoxText, boxProblem, MIN_SYLLABLE_S } from './words.js';

export const CLIP_VERSION = 1;

const r6 = (x) => Math.round(x * 1e6) / 1e6; // keeps times sample-exact at any common rate
const r2 = (x) => Math.round(x * 100) / 100;
const r3 = (x) => Math.round(x * 1000) / 1000;
const r1 = (x) => Math.round(x * 10) / 10;

/**
 * @typedef {Object} SliceInput
 * @property {number} start seconds
 * @property {number} end seconds
 * @property {'word'|'region'} [kind] default 'word'
 * @property {string} [label] overrides the transcript label (required in practice for a region)
 * @property {number|null} [word] overrides the word index
 * @property {number} [anchor] with anchor_manual, kept (clamped into the trimmed slice)
 * @property {boolean} [anchor_manual]
 * @property {number|null} [f0_hz] with f0_manual, kept and exempt from the octave guard
 * @property {boolean} [f0_manual]
 * @property {number} [transpose_st] the syllable's default semitone ticks, kept (see below)
 */

/**
 * `syllables[i].transpose_st` (optional, a whole number of semitones within
 * ±TRANSPOSE_MAX_ST, default 0; owner decision 2026-12-18): the syllable's
 * default up/down ticks. Every placement of the syllable is shifted by it on
 * top of its pitch target, plus the placement's own `transpose_st` in
 * project.json. Written only when non-zero, so older files read as 0.
 * AppState.setSyllableTranspose sets it; buildClip keeps it from its slice
 * input.
 * @param {object} syl a clip syllable
 * @returns {number} its ticks (0 when absent or invalid)
 */
export function syllableTranspose(syl) {
  return transposeSt(syl?.transpose_st);
}

/**
 * `word_segments` (optional; owner decision 2026-12-18, the audio-first
 * Clips flow): the detected word segments and what the user typed in each.
 * Written only when given, so older files re-serialize byte for byte.
 *   { start, end, text, skip?, start_manual?, end_manual?, guess?, confidence? }
 *   start / end: seconds, the segment's edges (also the outer cuts of its slices);
 *   text: the typed box ('' until labelled), whitespace collapsed;
 *   skip: true when the user marked it "not a word" (no slices, not in the transcript);
 *   start_manual / end_manual: true when that edge was dragged by hand (a new
 *   detection keeps the segment as it is: reconcileSegments in speech/words.js);
 *   guess / confidence: the detector's spelling and letter probability, display only.
 * In time order. `word_source` (optional): 'aligner' | 'envelope', the detector that
 * made them. The transcript is transcriptFromSegments(word_segments) whenever
 * buildClip is given segments and no transcript. A box's problems (boxProblem:
 * a number typed as digits, no letters, more syllables than fit) are not
 * stored, they follow from the text and edges: validateClip warns about each
 * one, so a reopened clip shows them again.
 */
export const WORD_SOURCES = ['aligner', 'envelope'];

/**
 * Word segments as stored: invalid entries dropped (each reported to `warn`),
 * clamped to [0, duration] when the duration is known, fields normalized, in
 * time order. Never throws.
 * @param {Array<Object>} list
 * @param {number} [duration] seconds; 0 or missing = no clamp
 * @param {(msg: string) => void} [warn]
 * @returns {Array<Object>}
 */
export function normalizeWordSegments(list, duration = 0, warn = () => {}) {
  if (!Array.isArray(list)) return [];
  const out = [];
  list.forEach((w, i) => {
    if (!w || typeof w !== 'object' || !Number.isFinite(w.start) || !Number.isFinite(w.end)) {
      warn(`word segment ${i + 1} has no numeric start and end and was dropped`);
      return;
    }
    const start = Math.max(0, w.start), end = duration > 0 ? Math.min(duration, w.end) : w.end;
    if (!(end > start)) { warn(`word segment ${i + 1} [${w.start}, ${w.end}] is empty inside the clip and was dropped`); return; }
    const seg = { start: r6(start), end: r6(end), text: cleanBoxText(w.text) };
    if (w.skip) seg.skip = true;
    if (w.start_manual) seg.start_manual = true;
    if (w.end_manual) seg.end_manual = true;
    if (typeof w.guess === 'string' && w.guess) seg.guess = w.guess;
    if (Number.isFinite(w.confidence)) seg.confidence = Math.round(Math.max(0, Math.min(1, w.confidence)) * 1000) / 1000;
    out.push(seg);
  });
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Letters of a label or word as compared for word matching: case and punctuation (dots included) ignored. */
const spelling = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

/**
 * Word-slice labels as {label, word}. Plain string labels carry no word
 * index, so it is recovered from the transcript: first by spelling (labels
 * that join up, in order, into the transcript's words belong to those
 * words, whatever the split), then, when the spelling differs but the count
 * matches the transcript's syllables, by position. Labels past the first
 * spelling mismatch get null when neither works.
 * @param {Array<{label: string, word: number|null}|string>|null} labels
 * @param {{words: string[], syllables: Array<{label: string, word: number}>}} parsed
 */
function resolveLabels(labels, parsed) {
  if (!labels) return parsed.syllables;
  const out = labels.map((l) => (typeof l === 'string' ? { label: l, word: null } : l));
  const loose = [];
  labels.forEach((l, i) => { if (typeof l === 'string') loose.push(i); });
  if (!loose.length) return out;
  const words = parsed.words.map(spelling);
  const byWord = new Array(labels.length).fill(null);
  let w = 0, acc = '', pending = [], matched = 0, spelled = true;
  for (let i = 0; i < labels.length; i++) {
    const piece = spelling(typeof labels[i] === 'string' ? labels[i] : labels[i]?.label ?? '');
    if (w >= words.length || !piece || !words[w].startsWith(acc + piece)) { spelled = false; break; }
    acc += piece;
    pending.push(i);
    if (acc === words[w]) {
      for (const j of pending) byWord[j] = w;
      matched += pending.length;
      w++; acc = ''; pending = [];
    }
  }
  spelled = spelled && matched === labels.length && w === words.length;
  const byPos = labels.length === parsed.syllables.length;
  for (const i of loose) {
    out[i].word = spelled || !byPos ? byWord[i] : parsed.syllables[i].word;
  }
  return out;
}

/**
 * buildClip's slice edges: each slice that has audio inside [0, durationS]
 * (clamped to it), its edges moved to the nearest zero crossing
 * (trimToZeroCrossings, 5 ms search) when there are samples. An edge never
 * moves inward when that leaves a word slice that was at least
 * MIN_SYLLABLE_S long shorter than that (counted in whole microseconds):
 * the edge stays where it was, and so does that edge of every slice that
 * shared it (found by the edge's time, to the microsecond, not by sort
 * order: a region can sort between two words), so they all still meet.
 * Review 2026-12-19: syllablesFromSegments' 30 ms slices were stored up to
 * 0.34 ms shorter on the eval clips (moth 29.66 ms on the rant); the 5 ms
 * search could take up to 10 ms off. A neighbour found by sort order left
 * two words overlapping by 3 ms when a region sorted between them.
 * @returns {Map<number, { start: number, end: number }>} by input index
 */
function zeroCrossingEdges(slices, order, mono, sampleRate, durationS) {
  const items = [];
  for (const i of order) {
    const src = slices[i];
    const lo = Math.max(0, src.start);
    const hi = durationS > 0 ? Math.min(durationS, src.end) : src.end;
    if (!(hi > lo)) continue;
    let b = mono ? trimToZeroCrossings(mono, sampleRate, lo, hi) : { start: lo, end: hi };
    // Sub-sample slices can round to an empty span; keep the clamped bounds then.
    if (!(b.end > b.start)) b = { start: lo, end: hi };
    items.push({ i, lo, hi, start: b.start, end: b.end, word: src.kind !== 'region' });
  }
  const minUs = Math.round(MIN_SYLLABLE_S * 1e6);
  const toUs = (t) => Math.round(t * 1e6);
  const us = (a, b) => toUs(b) - toUs(a);
  const shortened = (x) => x.word && us(x.lo, x.hi) >= minUs && us(x.start, x.end) < minUs;
  // Slices by the microsecond of their original start and end: the slices that share an edge.
  const startsAt = new Map(), endsAt = new Map();
  const add = (m, t, x) => { const k = toUs(t); if (m.has(k)) m.get(k).push(x); else m.set(k, [x]); };
  for (const x of items) { add(startsAt, x.lo, x); add(endsAt, x.hi, x); }
  // Putting an edge back puts back the same edge of every slice that shared it. Each edge is put
  // back at most once, so this ends. A slice whose other edge then lies on the wrong side gets
  // both back (its original span is not empty).
  const restoreStart = (x) => {
    if (x.start === x.lo) return;
    x.start = x.lo;
    for (const p of endsAt.get(toUs(x.lo)) || []) if (p !== x) restoreEnd(p);
    if (!(x.end > x.start)) restoreEnd(x);
  };
  const restoreEnd = (x) => {
    if (x.end === x.hi) return;
    x.end = x.hi;
    for (const q of startsAt.get(toUs(x.hi)) || []) if (q !== x) restoreStart(q);
    if (!(x.end > x.start)) restoreStart(x);
  };
  for (let again = true; again;) {
    again = false;
    for (const x of items) {
      if (!shortened(x)) continue;
      if (x.start > x.lo) { restoreStart(x); again = true; }
      if (x.end < x.hi) { restoreEnd(x); again = true; }
    }
  }
  return new Map(items.map((x) => [x.i, { start: x.start, end: x.end }]));
}

/**
 * Builds clip json from confirmed slices.
 * @param {Object} p
 * @param {string} p.id clip id, e.g. 'c1'
 * @param {string} p.audio audio file name
 * @param {number} p.sampleRate
 * @param {number} [p.duration] seconds; defaults to mono.length / sampleRate
 * @param {string} p.transcript the typed transcript (dots kept)
 * @param {SliceInput[]} p.slices any order; ids follow clip order
 * @param {Array<{label: string, word: number}>|string[]} [p.labels] word-slice labels in order;
 *   defaults to syllabify(transcript)
 * @param {Float32Array} [p.mono] the clip samples. Without them nothing is measured or trimmed:
 *   measurements already on the slices are carried over (a label-only rebuild).
 * @param {string[]} [p.warnings] if given, receives a message for each slice that was dropped
 *   because nothing of it lies inside [0, duration]. Not part of the clip json.
 * @param {Array<Object>|null} [p.wordSegments] the labelled word segments (see `word_segments`
 *   above); stored normalized as `word_segments` when given (an array, even empty), never
 *   otherwise. With segments and no `transcript`, the transcript is derived from them.
 * @param {'aligner'|'envelope'|null} [p.wordSource] stored as `word_source` when valid
 * @returns {Object} clip json
 */
export function buildClip({
  id, audio, sampleRate, duration, transcript, slices = [], labels = null, mono = null, warnings = null,
  wordSegments = null, wordSource = null,
}) {
  const durationS0 = duration ?? (mono ? mono.length / sampleRate : 0);
  const segs = Array.isArray(wordSegments)
    ? normalizeWordSegments(wordSegments, durationS0, (m) => { if (Array.isArray(warnings)) warnings.push(m); })
    : null;
  if (transcript === undefined) transcript = segs ? transcriptFromSegments(segs) : '';
  const parsed = syllabify(transcript);
  const labelList = resolveLabels(labels, parsed);
  const durationS = duration ?? (mono ? mono.length / sampleRate : 0);
  const warn = (msg) => { if (Array.isArray(warnings)) warnings.push(msg); };
  const order = slices.map((s, i) => i).filter((i) => {
    const ok = slices[i] && Number.isFinite(slices[i].start) && Number.isFinite(slices[i].end);
    if (!ok) warn(`slice ${i + 1} has no numeric start and end and was dropped`);
    return ok;
  }).sort((a, b) => slices[a].start - slices[b].start || slices[a].end - slices[b].end);

  const edges = zeroCrossingEdges(slices, order, mono, sampleRate, durationS);
  let nextLabel = 0;
  const syllables = [];
  // measureSlice's octave_up per syllable, for the octave guard (not serialized).
  const clearUp = [];
  const bounds = [];
  for (const i of order) {
    const src = slices[i];
    const kind = src.kind === 'region' ? 'region' : 'word';
    // A dropped word slice still uses up its label, so the slices after it
    // keep the labels the user paired them with.
    const assigned = kind === 'word' ? labelList[nextLabel++] : null;
    // Clamp before deciding a slice is empty: a slice wholly outside the clip
    // has no audio to measure, and dropping it with a warning beats failing
    // the whole build (warn, never block).
    const lo = Math.max(0, src.start);
    const hi = durationS > 0 ? Math.min(durationS, src.end) : src.end;
    if (!(hi > lo)) {
      warn(`slice ${i + 1} [${src.start}, ${src.end}] has no audio inside the clip (0-${durationS} s) and was dropped`);
      continue;
    }
    const b = edges.get(i);
    bounds.push(b);
    const syl = {
      id: `${id}s${syllables.length + 1}`,
      label: String(src.label ?? assigned?.label ?? (kind === 'region' ? 'region' : '')),
      word: kind === 'region' ? null : (src.word !== undefined ? src.word : (assigned?.word ?? null)),
      phrase: 0,
      kind,
      start: r6(b.start),
      end: r6(b.end),
      anchor: r6(b.start),
      f0_hz: null,
      f0_confident: false,
      f0_manual: !!src.f0_manual,
      voiced: 0,
      loudness_db: null,
      fade_in_ms: 3,
      fade_out_ms: 3,
    };
    if (mono) {
      const m = measureSlice(mono, sampleRate, b);
      syl.anchor = m.anchor;
      syl.f0_hz = m.f0_hz;
      syl.f0_confident = m.f0_confident;
      clearUp[syllables.length] = m.octave_up;
      syl.voiced = m.voiced;
      syl.loudness_db = Number.isFinite(m.loudness_db) ? m.loudness_db : null;
      const f = sliceFades(mono, sampleRate, b);
      syl.fade_in_ms = f.fade_in_ms;
      syl.fade_out_ms = f.fade_out_ms;
    } else {
      if (Number.isFinite(src.anchor)) syl.anchor = src.anchor;
      if (src.f0_hz != null) syl.f0_hz = src.f0_hz;
      if (typeof src.f0_confident === 'boolean') syl.f0_confident = src.f0_confident;
      if (Number.isFinite(src.voiced)) syl.voiced = src.voiced;
      if (Number.isFinite(src.loudness_db)) syl.loudness_db = src.loudness_db;
      if (Number.isFinite(src.fade_in_ms)) syl.fade_in_ms = src.fade_in_ms;
      if (Number.isFinite(src.fade_out_ms)) syl.fade_out_ms = src.fade_out_ms;
      if (Number.isInteger(src.phrase)) syl.phrase = src.phrase;
    }
    if (src.anchor_manual && Number.isFinite(src.anchor)) {
      syl.anchor = src.anchor;
      syl.anchor_manual = true;
    }
    syl.anchor = r6(Math.max(syl.start, Math.min(syl.anchor, syl.end - 1 / (sampleRate || 44100))));
    if (src.f0_manual) {
      syl.f0_hz = src.f0_hz > 0 ? src.f0_hz : null;
      syl.f0_confident = syl.f0_hz != null;
    }
    const tick = transposeSt(src.transpose_st);
    if (tick !== 0) syl.transpose_st = tick;
    syllables.push(syl);
  }

  // The guard compares against the clip's own voice: the median over every
  // voiced frame of its word slices (regions such as laughs can sit far off).
  let medianHz = null;
  if (mono) {
    const wordBounds = bounds.filter((_, k) => syllables[k].kind === 'word');
    medianHz = clipMedianHz(mono, sampleRate, wordBounds.length ? wordBounds : bounds);
    octaveGuard(syllables, medianHz, clearUp);
    const phraseOf = splitPhrases(bounds, mono, sampleRate);
    syllables.forEach((s, k) => { s.phrase = phraseOf[k]; });
  } else {
    const hz = syllables.filter((s) => s.f0_hz > 0 && s.kind === 'word').map((s) => s.f0_hz).sort((a, b) => a - b);
    if (hz.length) medianHz = hz.length & 1 ? hz[hz.length >> 1] : (hz[hz.length / 2 - 1] + hz[hz.length / 2]) / 2;
  }

  for (const s of syllables) {
    if (s.f0_hz != null) s.f0_hz = r2(s.f0_hz);
    s.voiced = r3(s.voiced);
    if (s.loudness_db != null) s.loudness_db = r1(s.loudness_db);
  }

  const phrases = [];
  for (const s of syllables) {
    const p = phrases[s.phrase] ?? (phrases[s.phrase] = { index: s.phrase, start: s.start, end: s.end });
    p.start = Math.min(p.start, s.start);
    p.end = Math.max(p.end, s.end);
  }

  return {
    version: CLIP_VERSION,
    id,
    audio,
    sample_rate: sampleRate,
    duration_s: r6(durationS),
    transcript,
    words: parsed.words,
    f0_median_hz: medianHz != null ? r2(medianHz) : null,
    phrases: phrases.filter(Boolean),
    syllables,
    ...(segs ? { word_segments: segs } : {}),
    ...(segs && WORD_SOURCES.includes(wordSource) ? { word_source: wordSource } : {}),
  };
}

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

/**
 * Validates clip json. Errors are things other modules cannot work with;
 * warnings are things the editor should show (warn, never block).
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
export function validateClip(json) {
  const errors = [], warnings = [];
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false, errors: ['clip is not an object'], warnings };
  if (json.version == null) warnings.push('version missing (assumed 1)');
  else if (json.version !== CLIP_VERSION) errors.push(`unsupported version ${json.version}`);
  if (typeof json.id !== 'string' || !json.id) errors.push('id must be a non-empty string');
  if (json.sample_rate != null && !(isNum(json.sample_rate) && json.sample_rate > 0)) errors.push('sample_rate must be a positive number');
  if (json.f0_median_hz != null && !(isNum(json.f0_median_hz) && json.f0_median_hz > 0)) errors.push('f0_median_hz must be null or a positive number');
  const words = Array.isArray(json.words) ? json.words : null;
  if (json.words != null && !words) errors.push('words must be an array');
  if (!Array.isArray(json.syllables)) {
    errors.push('syllables must be an array');
    return { ok: false, errors, warnings };
  }
  const dur = isNum(json.duration_s) ? json.duration_s : Infinity;
  const ids = new Set();
  let prevStart = -Infinity, prevEnd = -Infinity, prevPhrase = 0, wordSlices = 0;
  json.syllables.forEach((s, i) => {
    const at = `syllable ${i + 1}`;
    if (!s || typeof s !== 'object') { errors.push(`${at} is not an object`); return; }
    if (typeof s.id !== 'string' || !s.id) errors.push(`${at}: id missing`);
    else {
      if (ids.has(s.id)) errors.push(`${at}: duplicate id ${s.id}`);
      ids.add(s.id);
      if (typeof json.id === 'string' && s.id !== `${json.id}s${i + 1}`) warnings.push(`${at}: id ${s.id} is not ${json.id}s${i + 1}`);
    }
    if (typeof s.label !== 'string') errors.push(`${at}: label must be a string`);
    else if (!s.label) warnings.push(`${at}: no label`);
    const kind = s.kind ?? 'word';
    if (kind !== 'word' && kind !== 'region') errors.push(`${at}: kind must be "word" or "region"`);
    if (kind === 'word') {
      wordSlices++;
      if (s.word != null && !(Number.isInteger(s.word) && s.word >= 0 && (!words || s.word < words.length))) errors.push(`${at}: word index ${s.word} out of range`);
    } else if (s.word != null) warnings.push(`${at}: a region slice should have word null`);
    if (!isNum(s.start) || !isNum(s.end)) errors.push(`${at}: start and end must be numbers`);
    else {
      if (!(s.end > s.start)) errors.push(`${at}: end ${s.end} is not after start ${s.start}`);
      if (s.start < 0 || s.end > dur + 1e-6) errors.push(`${at}: [${s.start}, ${s.end}] is outside the clip`);
      if (!isNum(s.anchor) || s.anchor < s.start || s.anchor >= s.end) errors.push(`${at}: anchor must lie in [start, end)`);
      if (s.start < prevStart) warnings.push(`${at}: not in clip order`);
      else if (s.start < prevEnd - 1e-6) warnings.push(`${at}: overlaps the slice before`);
      prevStart = s.start; prevEnd = s.end;
    }
    if (s.f0_hz != null && !(isNum(s.f0_hz) && s.f0_hz > 0)) errors.push(`${at}: f0_hz must be null or positive`);
    if (s.f0_confident != null && typeof s.f0_confident !== 'boolean') errors.push(`${at}: f0_confident must be boolean`);
    if (s.f0_manual != null && typeof s.f0_manual !== 'boolean') errors.push(`${at}: f0_manual must be boolean`);
    if (s.transpose_st != null && !(Number.isInteger(s.transpose_st) && Math.abs(s.transpose_st) <= TRANSPOSE_MAX_ST)) {
      warnings.push(`${at}: transpose_st ${JSON.stringify(s.transpose_st)} is not a whole number of semitones within ±${TRANSPOSE_MAX_ST}: ${transposeSt(s.transpose_st)} is used`);
    }
    if (s.voiced != null && !(isNum(s.voiced) && s.voiced >= 0 && s.voiced <= 1)) errors.push(`${at}: voiced must be in [0, 1]`);
    if (s.loudness_db != null && !isNum(s.loudness_db)) errors.push(`${at}: loudness_db must be a number or null`);
    for (const k of ['fade_in_ms', 'fade_out_ms']) {
      if (s[k] == null) continue;
      if (!isNum(s[k]) || s[k] < 0) errors.push(`${at}: ${k} must be a non-negative number`);
      else if (s[k] < 3 || s[k] > 5) warnings.push(`${at}: ${k} ${s[k]} is outside 3-5 ms`);
    }
    if (s.phrase != null) {
      if (!(Number.isInteger(s.phrase) && s.phrase >= 0)) errors.push(`${at}: phrase must be a non-negative integer`);
      else if (s.phrase < prevPhrase) warnings.push(`${at}: phrase index goes backwards`);
      else prevPhrase = s.phrase;
    }
  });
  if (typeof json.transcript === 'string' && json.transcript.trim()) {
    const expected = syllabify(json.transcript).syllables.length;
    if (expected !== wordSlices) warnings.push(`${wordSlices} word slices for ${expected} transcript syllables`);
  }
  validateWordSegments(json, dur, errors, warnings);
  return { ok: errors.length === 0, errors, warnings };
}

/** validateClip's checks of the optional word_segments / word_source fields. */
function validateWordSegments(json, dur, errors, warnings) {
  if (json.word_source != null && !WORD_SOURCES.includes(json.word_source)) warnings.push(`word_source ${JSON.stringify(json.word_source)} is not one of ${WORD_SOURCES.join(', ')}`);
  if (json.word_segments == null) return;
  if (!Array.isArray(json.word_segments)) { errors.push('word_segments must be an array'); return; }
  let prevStart = -Infinity, prevEnd = -Infinity, bad = false;
  json.word_segments.forEach((w, i) => {
    const at = `word segment ${i + 1}`;
    if (!w || typeof w !== 'object') { errors.push(`${at} is not an object`); bad = true; return; }
    if (!isNum(w.start) || !isNum(w.end)) { errors.push(`${at}: start and end must be numbers`); bad = true; return; }
    if (!(w.end > w.start)) errors.push(`${at}: end ${w.end} is not after start ${w.start}`);
    if (w.start < 0 || w.end > dur + 1e-6) errors.push(`${at}: [${w.start}, ${w.end}] is outside the clip`);
    if (w.text != null && typeof w.text !== 'string') { errors.push(`${at}: text must be a string`); bad = true; }
    for (const k of ['skip', 'start_manual', 'end_manual']) if (w[k] != null && typeof w[k] !== 'boolean') errors.push(`${at}: ${k} must be boolean`);
    if (w.guess != null && typeof w.guess !== 'string') warnings.push(`${at}: guess should be a string`);
    if (w.confidence != null && !(isNum(w.confidence) && w.confidence >= 0 && w.confidence <= 1)) warnings.push(`${at}: confidence should be in [0, 1]`);
    if (w.start < prevStart) warnings.push(`${at}: not in time order`);
    else if (w.start < prevEnd - 1e-6) warnings.push(`${at}: overlaps the segment before`);
    prevStart = w.start; prevEnd = Math.max(prevEnd, w.end);
    // The box's own problems (no letters, a number typed as digits, an empty segment, more
    // syllables than fit). The Clips screen makes no slices for such a box and leaves it out
    // of the transcript (wordsWithSlices), and syllablesFromSegments / transcriptFromSegments
    // do the same for an empty or crowded one (a number box that fits still gets slices
    // there). The problem is kept only in word_segments, so this warning is how a reopened
    // clip shows it again.
    const p = (w.text == null || typeof w.text === 'string') ? boxProblem(w) : null;
    if (p) warnings.push(`${at} "${cleanBoxText(w.text)}": ${p.message}`);
  });
  if (!bad && typeof json.transcript === 'string') {
    const derived = transcriptFromSegments(json.word_segments);
    const same = (a, b) => a.length === b.length && a.every((w, i) => w === b[i]);
    if (derived && !same(syllabify(derived).words, syllabify(json.transcript).words)) warnings.push(`the transcript is not the typed words ("${derived}")`);
  }
}
