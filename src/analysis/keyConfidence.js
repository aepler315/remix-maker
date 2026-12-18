// How sure the analysis is of a key's PITCH SET, for Key-snap.
//
// Key-snap (core/pitchTarget.js) snaps to the scale's pitch classes, so what
// matters to it is whether the seven notes are right, not whether the music
// sits in the major key or its relative minor (same notes). The vendored
// Harmony confidence answers a different question: a key region's confidence
// is its key's margin over the best key outside its own signature (the key
// and its relative minor), so a region whose key ties its PARALLEL mode (a
// different pitch set) reads 0, and so does one that ties a neighbour key;
// a one-region song's is also capped by its margin over the runner-up among
// all 24 keys, usually the relative key (the same notes). On Hyrule Castle
// the second region, D major, scores exactly level with D minor: vendored 0,
// and pitch-set margin 0 as well, because D minor's notes are F major's.
//
// So song.json `confidence` is computed here with the vendored keyScores
// over the same bars and chords the vendored analyzeKey used: the margin of
// the key's pitch set (the better of the key and its relative) over the best
// key with a different pitch set (scalePcs, the sets Key-snap uses), on the
// vendored 0.08-score scale, clamped to 0..1. The vendored number is kept
// beside it as `mode_confidence` (songJson.js).
//
// Scores need the per-bar chroma, which audioToTimeline does not return. The
// pitch features are recomputed from the tuning step's songprint-fable
// signal (mono, 22.05 kHz) with midio's 93 ms window (2048 samples, so the
// same 10.8 Hz bins) at twice midio's hop: bar chroma averages ~30 frames
// either way. That is about a ninth of the cost of repeating midio's 44.1 kHz
// stereo pass (0.13 s against 1.17 s on Hyrule Castle), and its key scores
// come within 0.005 of midio's own there.
import { computePitchFeatures, computePitchFeaturesAsync } from '../../vendor/midio-pixel/src/audio/PitchTracker.js';
import { intervalChroma, keyScores } from '../../vendor/midio-pixel/src/audio/Harmony.js';
import { scalePcs } from '../core/music.js';

/** Window and hop at songprint-fable's 22.05 kHz (midio: 4096 / 2048 at 44.1 kHz). */
export const KEY_FEATURE_OPTIONS = Object.freeze({ win: 2048, hop: 2048 });
/** The vendored margin scale (Harmony bestKey and region confidences). */
const MARGIN_SCALE = 0.08;

// Pitch-set bit masks of the 24 keys in keyScores order (major 0-11, minor 0-11).
const MASKS = Int32Array.from({ length: 24 }, (_, k) => scalePcs(k % 12, k < 12 ? 'major' : 'minor').reduce((m, pc) => m | (1 << pc), 0));

const clamp01 = (x) => (x > 0 ? (x < 1 ? x : 1) : 0);
const r3 = (x) => Math.round(x * 1000) / 1000;
const keyIndex = (tonic, mode) => (((tonic % 12) + 12) % 12) + (mode === 'minor' ? 12 : 0);

/** Pitch features for the key evidence from songprint-fable's prepared
 *  signal (tuning.js), or null when there is too little audio. */
export function keyFeatures(signal, rate) {
  if (!signal || signal.length < KEY_FEATURE_OPTIONS.win) return null;
  return computePitchFeatures(signal, rate, KEY_FEATURE_OPTIONS);
}

/** Frames per piece in keyFeaturesAsync with a caller's `maybeYield`. */
const KEY_PIECE_FRAMES = 16;

/**
 * keyFeatures, yielding to the browser by time budget. Without `maybeYield`
 * it is the vendored computePitchFeaturesAsync. With one (analyzeSong's
 * cooperative yielder, which also lets timers run: yielder.js) the frames
 * are computed in pieces of the signal instead, since the vendored async
 * form builds its own yielder: each frame reads only its own `win` samples
 * at `f * hop`, so pieces starting on a frame boundary give exactly the
 * whole-signal frames (test/analysis/keyConfidence.test.js checks it).
 */
export async function keyFeaturesAsync(signal, rate, { abortSignal = null, maybeYield = null } = {}) {
  const { win, hop } = KEY_FEATURE_OPTIONS;
  if (!signal || signal.length < win) return null;
  if (!maybeYield) return computePitchFeaturesAsync(signal, rate, { ...KEY_FEATURE_OPTIONS, signal: abortSignal });
  const count = Math.floor((signal.length - win) / hop) + 1;
  const frames = new Array(count);
  const brightness = new Float32Array(count);
  let featureRate = rate / hop;
  for (let f0 = 0; f0 < count; f0 += KEY_PIECE_FRAMES) {
    if (abortSignal?.aborted) throw abortSignal.reason ?? new Error('Aborted');
    await maybeYield();
    const f1 = Math.min(count, f0 + KEY_PIECE_FRAMES);
    const part = computePitchFeatures(signal.subarray(f0 * hop, (f1 - 1) * hop + win), rate, KEY_FEATURE_OPTIONS);
    for (let i = 0; i < part.frames.length; i++) frames[f0 + i] = part.frames[i];
    brightness.set(part.brightness, f0);
    featureRate = part.rate;
  }
  if (abortSignal?.aborted) throw abortSignal.reason ?? new Error('Aborted');
  return { rate: featureRate, frames, brightness };
}

/** The chord windows audioToTimeline scored: a pickup window when the first
 *  bar starts more than 1.5 beats in, then one per bar, or 2 s steps. */
function analysisWindows(result) {
  const bars = result.barGrid || [];
  const dur = result.durationMs > 0 ? result.durationMs : 0;
  const out = [];
  if (bars.length) {
    if (bars[0].ms > (result.beatPeriodMs || 0) * 1.5) out.push([0, bars[0].ms]);
    for (let i = 0; i < bars.length; i++) out.push([bars[i].ms, i + 1 < bars.length ? bars[i + 1].ms : dur]);
  } else {
    for (let t = 0; t < dur; t += 2000) out.push([t, Math.min(dur, t + 2000)]);
  }
  return out;
}

/** How far key `k`'s pitch set leads every other pitch set under `scores`
 *  (keyScores order), 0..1. */
export function pitchSetMargin(scores, k) {
  let set = -Infinity, rival = -Infinity;
  for (let j = 0; j < 24; j++) {
    if (MASKS[j] === MASKS[k]) { if (scores[j] > set) set = scores[j]; } else if (scores[j] > rival) rival = scores[j];
  }
  return clamp01((set - rival) / MARGIN_SCALE);
}

/**
 * Pitch-set confidences for the song key and each key region of an
 * audioToTimeline result.
 * @param {{rate: number, frames: Float32Array[]}|null} features keyFeatures()
 * @param {object} result audioToTimeline result
 * @returns {{key: {confidence: number}, regions: Array<{confidence: number}>}|null}
 *   regions aligned with result.harmony.regions; null without features
 */
export function keyConfidences(features, result) {
  const harmony = result?.harmony;
  if (!features?.frames?.length || !harmony?.key) return null;
  const windows = analysisWindows(result);
  if (!windows.length) return null;
  const chords = (harmony.chords || []).filter(Boolean);
  const perBar = windows.map(([a, b]) => intervalChroma(features, a, b).chroma);
  const sumOver = (from, to) => {
    const sum = new Float64Array(12);
    for (let j = from; j <= to; j++) for (let pc = 0; pc < 12; pc++) sum[pc] += perBar[j][pc];
    return sum;
  };
  const chordsIn = (a, b) => chords.filter((c) => c.tMs >= a - 1e-6 && c.tMs < b - 1e-6);

  // Each region spans whole analysis windows (Harmony analyzeKey).
  const regions = (harmony.regions || []).map((r) => {
    let from = windows.findIndex((w) => w[0] >= r.tMs - 1e-6);
    if (from < 0) from = 0;
    let to = from;
    while (to + 1 < windows.length && windows[to + 1][1] <= r.endMs + 1e-6) to++;
    const scores = keyScores(sumOver(from, to), chordsIn(windows[from][0], windows[to][1]));
    return pitchSetMargin(scores, keyIndex(r.tonic, r.mode));
  });

  // The song key as the vendored analyzeKey reads it: its home region's (the
  // first region in that key); a one-region song's is also checked against
  // the whole-song reading.
  const k = keyIndex(harmony.key.tonic, harmony.key.mode);
  const song = pitchSetMargin(keyScores(sumOver(0, windows.length - 1), chords), k);
  const home = (harmony.regions || []).findIndex((r) => keyIndex(r.tonic, r.mode) === k);
  let key = song;
  if (home >= 0) key = regions.length === 1 ? Math.min(song, regions[home]) : regions[home];
  return { key: { confidence: r3(key) }, regions: regions.map((c) => ({ confidence: r3(c) })) };
}
