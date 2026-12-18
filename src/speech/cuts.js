// Proposed syllable cuts and phrase splits for a speech clip (spec "Speech
// analysis" steps 2-3 and "Phrases are split at pauses longer than 250 ms").
//
// The cuts are a head start, never an answer: speech rarely dips between
// syllables ("son of a" runs together), so the slice editor always shows the
// count against the transcript and the user fixes what is wrong.
//
// Candidate nuclei come from midio-pixel's StemAlign (vocalActivity +
// syllableOnsets, vendored read-only), fed two things the raw clip lacks:
//  - the 250-3500 Hz voice band, so low thumps and fricative hiss do not
//    read as syllables;
//  - a dB-compressed envelope, so syllableOnsets' adaptive floor (mean plus a
//    quarter of the range) passes the quieter syllables of a phrase instead
//    of only its two or three loudest vowels.
// syllableOnsets returns envelope peaks (syllable nuclei), and a long shouted
// vowel throws up several of them, so neighbouring nuclei are then merged,
// weakest boundary first. A boundary is stronger the deeper the dip between
// the two nuclei and the further apart they sit. A cut goes at the deepest
// point of each boundary that survives.
//
// Tuned on a dev set of 44 hand-placed vowel onsets in 10 phrases of the same
// speaker (vox_full's phrases, outside fixtures/), on the separated stem / the
// raw source: with the expected count given, 7 / 8 cut edits fix all 10
// phrases and 32 / 29 of 50 vowel onsets land in their own slice; without it,
// 11 / 15 edits. ARCHITECTURE's rule (keep the `expected` most prominent
// onsets, no merging otherwise) needed 11 / 11 edits with the count, put
// 26 / 23 onsets in their own slice, and 28 / 32 edits without it. On the
// example clip each rule drops one of the two nuclei inside "fuck" (merge
// 1.39 s, prominence 1.27 s); with the count both give the same cuts, and
// with or without it one slice is within 40 ms of a hand slice at both
// edges, none at its own index (without the count ARCHITECTURE's rule keeps
// all 9 nuclei, the merge 7). The misses there are nuclei syllableOnsets
// never finds ("er" of fucker, "a"), which neither rule can add.
// A cut is the 1 ms envelope's minimum near the deepest dip of a boundary,
// moved to just before the next onset when a pause lies between them.
import { vocalActivity, syllableOnsets } from '../../vendor/midio-pixel/src/lyrics/StemAlign.js';
import { clipContext, ENV_HOP_S, filtfilt } from './measure.js';

/** Floor of the dB-compressed onset envelope, relative to its peak. */
const ONSET_FLOOR_DB = -45;
/** Extra candidate nuclei (when fewer than expected were detected) need this
 *  much dip on both sides. */
const MIN_ADDED_PROMINENCE_DB = 1;
/** Boundary strength: dip depth in dB plus this many dB per second between the two nuclei. */
const GAP_DB_PER_S = 20;
/** Without an expected count, boundaries weaker than this merge. */
const MERGE_BELOW_DB = 5;
/** Speech extent: walk out from the outermost nuclei until the activity
 *  envelope drops this far below that nucleus, but no further than the caps. */
const EXTENT_DROP_DB = 30;
const LEAD_CAP_S = 0.2;
const EXTENT_MIN_SLACK_DB = 1;
const TAIL_CAP_S = 0.5;
/** A fricative before a stop closure ("sp", "st", "sk" at the start of a
 *  clip): above FRIC_HZ, a run of at least FRIC_MIN_S standing FRIC_DB over
 *  the level at the lead-in minimum and ending at most FRIC_GAP_S before it
 *  keeps the lead-in from that run on (see speechExtent). */
const FRIC_HZ = 3000;
const FRIC_DB = 12;
const FRIC_MIN_S = 0.03;
const FRIC_GAP_S = 0.15;
const FRIC_WIN_S = 0.01;
/** Cut refinement: search the 1 ms envelope this far either side of the coarse dip. */
const CUT_REFINE_S = 0.02;
/** A cut with a silent run at least this long between it and the next
 *  syllable moves to PAUSE_PREROLL_S before the run's end. */
const PAUSE_HUG_MIN_S = 0.1;
const PAUSE_PREROLL_S = 0.03;
/** Silence: this far below the clip's speech level (its 95th-percentile 20 ms
 *  frame), power-summed with its noise floor (10th percentile), or just over
 *  that floor if that is higher (see NOISE_MARGIN_MIN_DB below).
 *  The speech term must be the one that usually binds. A word's decay tail
 *  into a pause sits at the same level re the speech in every rendering of a
 *  take, but the noise floor does not: a separated stem's floor is 7 dB under
 *  the raw source's (vox_vocals vs vox_full), and with a 35 dB speech term the
 *  threshold followed it down into the tails, so the stem's pauses read
 *  80-150 ms shorter than the same pauses in the raw source and 5 of its 8
 *  phrase breaks over 250 ms were lost. 27-28.5 dB give the same phrase
 *  breaks on both renderings (all 8 on the raw source, where the noise floor
 *  still binds; 7 on the stem, where the pause before "why", 257 ms raw,
 *  measures 229 ms) and leave the dev-set cut edits unchanged (8 / 15 raw,
 *  7 / 11 stem, with / without the count). At 26 dB the raw source splits at
 *  its 238 ms near miss before "stupid"; at 29 dB the stem loses "bitch"
 *  (258 ms raw, 247 ms stem). The price: speech more than 28 dB under the
 *  clip's loud frames (a whisper after a shout) reads as a pause. */
const SILENCE_BELOW_SPEECH_DB = 28;
/** ...but never closer than this to the clip's loudest frames (its 99th
 *  percentile 20 ms frame, which a crop that keeps the words barely moves).
 *  The noise-floor estimate (10th percentile) is speech itself when a clip is
 *  trimmed tight to its words, and a threshold derived from it then rises
 *  into the speech: on the example clip cropped to 0.46-3.15 s it reached
 *  -17.6 dB re peak and the decaying "er" of "mother" read as a 280 ms pause.
 *  With the cap, crops 0.44-3.3, 0.46-3.15 and 0.47-2.95 s get -23.5, -23.5
 *  and -23.1 dB against -23.5 uncropped. It only engages when the quietest
 *  tenth of a clip sits within 29 dB of its loudest frames, and caps from -20
 *  to -28 dB left the dev-set cut scores unchanged. The price is noise: once
 *  a steady noise floor comes within about 22 dB of the loudest frames it
 *  reads as sound, and pauses stop splitting phrases or pulling cuts (white
 *  noise on the synthetic train: fine at 23.5 dB, lost at 21.6 dB; a -20 cap
 *  holds to 21.6 but leaves a tight crop of the dev set's "go in the fucking
 *  hole" 33 ms short of a false 250 ms pause, against 64 ms at -23). */
const SILENCE_MAX_DB = -23;
/** Noise robustness. Added noise used to move every pause: the noise-floor
 *  term (q10 + 6) rose with it, so word tails counted as silence and pauses
 *  read 50-115 ms long (white noise 40 dB under vox_full's loudest frame
 *  turned its 238 ms near miss before "stupid" into a phrase break, 35 dB
 *  added the 191 ms one before "go").
 *  Now the speech term is (q95 - 28 dB) power-summed with the noise floor:
 *  quiet means "the speech part is 28 dB down", which no noise floor shifts;
 *  the noise term only needs to clear the noise's own wander, estimated as
 *  q10 - q2 and held to 1-6 dB. On vox_full with white noise (seeds 3/7/11)
 *  the clean split list now holds down to 30 dB under the loudest frame (was
 *  45); clean vox_full, the stem, the dev-set cut edits and clip1 crops are
 *  unchanged. Still open: from 27 dB the SILENCE_MAX_DB cap binds and splits
 *  are lost (all from 25 dB). Relaxing the cap for a steady floor (spread
 *  under 2 dB) kept 7 of 8 splits to 19 dB, but a tight crop of a steady
 *  soft vowel also reads as steady and split there (cuts.test.js, "trimmed
 *  tight"). Level-wandering noise (+-4 dB) still tips the 238 ms near miss
 *  at 35-45 dB, as before. */
const NOISE_MARGIN_MIN_DB = 1;
const NOISE_MARGIN_MAX_DB = 6;
/** Pause measurement: a 20 ms RMS window (vocalActivity's frame length) slid
 *  at 1 ms, so a pause's length no longer depends on where it falls against
 *  the 20 ms frame grid. */
const FINE_HOP_S = 0.001;
const FINE_WIN_S = 0.02;
/** The zero-phase 250 Hz high-pass rings past a hard edge, so a run of quiet
 *  centres reads short of the gap it stands for. How far depends on how deep
 *  the threshold sits under the voice: about 1 ms each way 28 dB down (3 ms
 *  at the former 35). Widening each run by this much makes hard-edged
 *  synthetic gaps measure within 1 ms at every phase, sample rate (16, 44.1,
 *  48 kHz) and noise floor tried; real speech decays far more slowly. */
const HP_SPREAD_S = 0.001;

// ------------------------------------------------------------- envelopes

function toDb(values, floorDb, ref = null) {
  let peak = ref ?? 0;
  if (ref == null) for (let i = 0; i < values.length; i++) if (values[i] > peak) peak = values[i];
  const out = new Float32Array(values.length);
  if (!(peak > 0)) { out.fill(floorDb); return out; }
  for (let i = 0; i < values.length; i++) {
    const v = values[i] > 0 ? 20 * Math.log10(values[i] / peak) : floorDb;
    out[i] = v < floorDb ? floorDb : v;
  }
  return out;
}

/** The 20 ms voice-band envelope in dB of its peak (cached per clip). */
function onsetEnvelope(ctx) {
  if (!ctx._onsetEnv) {
    const env = vocalActivity(ctx.band, ctx.sr);
    ctx._onsetEnv = { db: toDb(env.values, ONSET_FLOOR_DB), hop: env.hopMs / 1000, hopMs: env.hopMs };
  }
  return ctx._onsetEnv;
}

/**
 * The activity envelope: StemAlign's 20 ms vocalActivity on the clip
 * high-passed at 250 Hz (so fricatives count but thumps and rumble do not),
 * in dB of its peak, with the clip's silence threshold. Cached per clip.
 *
 * `fine` is the same 20 ms RMS slid at a 1 ms hop (frame k is centred on
 * k ms), and `quiet` lists its runs at or under the threshold as silent
 * intervals in seconds. A centre is quiet only when its whole window is, so a
 * run of quiet centres k0..k1 stands for the silence [k0 - 11 ms, k1 + 11 ms]
 * (half the window plus the high-pass's spread): on hard-edged synthetic gaps
 * that is the gap to within a millisecond whatever its phase (see
 * test/speech/cuts.test.js).
 * @returns {{db: Float32Array, hop: number, threshold: number,
 *   fine: {db: Float32Array, hop: number, win: number},
 *   quiet: Array<{start: number, end: number}>}}
 */
export function activityEnvelope(mono, sampleRate) {
  const ctx = clipContext(mono, sampleRate);
  if (!ctx._activityEnv) {
    const w = 2 * Math.PI * 250 / sampleRate, cw = Math.cos(w);
    const sections = [0.5411961, 1.306563].map((Q) => {
      const alpha = Math.sin(w) / (2 * Q), a0 = 1 + alpha;
      return { b0: (1 + cw) / 2 / a0, b1: -(1 + cw) / a0, b2: (1 + cw) / 2 / a0, a1: -2 * cw / a0, a2: (1 - alpha) / a0 };
    });
    const hp = filtfilt(mono, sections, Math.round(0.01 * sampleRate));
    const env = vocalActivity(hp, sampleRate);
    let peak = 0;
    for (let i = 0; i < env.values.length; i++) if (env.values[i] > peak) peak = env.values[i];
    const db = toDb(env.values, -90, peak);
    // Between the noise floor and the speech level, so it adapts to a clean
    // separated stem as well as a raw room recording; capped so a clip with
    // no silence in it cannot pull the threshold into its own speech.
    const s = Float32Array.from(db).sort();
    const q = (f) => s[Math.min(s.length - 1, Math.floor(f * s.length))];
    let threshold = 0;
    if (s.length) {
      const noise = q(0.1), spread = noise - q(0.02);
      const margin = Math.min(NOISE_MARGIN_MAX_DB, Math.max(NOISE_MARGIN_MIN_DB, spread));
      const speechTerm = 10 * Math.log10(10 ** ((q(0.95) - SILENCE_BELOW_SPEECH_DB) / 10) + 10 ** (noise / 10));
      threshold = Math.min(Math.max(noise + margin, speechTerm), q(0.99) + SILENCE_MAX_DB);
    }
    const fine = fineEnvelope(hp, sampleRate, peak);
    ctx._activityEnv = { db, hop: env.hopMs / 1000, threshold, fine, quiet: quietRuns(fine, threshold, mono.length / sampleRate) };
  }
  return ctx._activityEnv;
}

/** 20 ms RMS of `x` centred on every millisecond, in dB of `ref`. Window
 *  starts are rounded from k * sampleRate / 1000 (not k times a rounded hop),
 *  so frame k stays on k ms however long the clip is. */
function fineEnvelope(x, sampleRate, ref) {
  const n = x.length;
  const cum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + x[i] * x[i];
  const half = Math.round(FINE_WIN_S * sampleRate / 2);
  const frames = n ? Math.floor((n - 1) / (sampleRate * FINE_HOP_S)) + 1 : 0;
  const out = new Float32Array(frames);
  const refPow = ref > 0 ? ref * ref : 0;
  for (let k = 0; k < frames; k++) {
    const c = Math.round(k * FINE_HOP_S * sampleRate);
    const a = c - half < 0 ? 0 : c - half, b = c + half > n ? n : c + half;
    const p = b > a ? (cum[b] - cum[a]) / (b - a) : 0;
    const v = refPow > 0 && p > 0 ? 10 * Math.log10(p / refPow) : -90;
    out[k] = v < -90 ? -90 : v;
  }
  return { db: out, hop: FINE_HOP_S, win: FINE_WIN_S };
}

/** Silent intervals (seconds) of the fine envelope, in time order. */
function quietRuns(fine, threshold, duration) {
  const { db, hop, win } = fine;
  const runs = [];
  let k0 = -1;
  for (let k = 0; k <= db.length; k++) {
    if (k < db.length && db[k] <= threshold) { if (k0 < 0) k0 = k; continue; }
    if (k0 >= 0) {
      runs.push({
        start: Math.max(0, k0 * hop - win / 2 - HP_SPREAD_S),
        end: Math.min(duration, (k - 1) * hop + win / 2 + HP_SPREAD_S),
      });
      k0 = -1;
    }
  }
  return runs;
}

/** Topographic prominence of the peak at p: its height above the higher of
 *  the lowest points met walking out each way to something taller (or an edge). */
function prominence(db, p) {
  const h = db[p];
  let leftMin = h, rightMin = h;
  for (let i = p - 1; i >= 0 && db[i] <= h; i--) if (db[i] < leftMin) leftMin = db[i];
  for (let i = p + 1; i < db.length && db[i] <= h; i++) if (db[i] < rightMin) rightMin = db[i];
  return h - Math.max(leftMin, rightMin);
}

// ----------------------------------------------------------- segmentation

/**
 * Agglomerative grouping of candidate nuclei into syllables: the weakest
 * boundary between neighbours merges first, until `target` groups remain
 * (or, with no target, until every boundary is at least MERGE_BELOW_DB).
 * @returns {Array<{first: number, last: number, peak: number}>} frames
 */
function mergeNuclei(db, frames, hop, target) {
  const groups = frames.map((f) => ({ first: f, last: f, peak: f }));
  const strength = (G, H) => {
    let dip = G.last;
    for (let f = G.last; f <= H.first; f++) if (db[f] < db[dip]) dip = f;
    return Math.min(db[G.peak], db[H.peak]) - db[dip] + GAP_DB_PER_S * (H.first - G.last) * hop;
  };
  const bounds = [];
  for (let i = 0; i + 1 < groups.length; i++) bounds.push(strength(groups[i], groups[i + 1]));
  while (bounds.length && (target == null || groups.length > target)) {
    let m = 0;
    for (let i = 1; i < bounds.length; i++) if (bounds[i] < bounds[m]) m = i;
    if (target == null && bounds[m] >= MERGE_BELOW_DB) break;
    const G = groups[m], H = groups[m + 1];
    const merged = { first: G.first, last: H.last, peak: db[H.peak] > db[G.peak] ? H.peak : G.peak };
    groups.splice(m, 2, merged);
    bounds.splice(m, 1);
    if (m > 0) bounds[m - 1] = strength(groups[m - 1], merged);
    if (m < bounds.length) bounds[m] = strength(merged, groups[m + 1]);
  }
  return groups;
}

/**
 * Proposes syllable cuts.
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {{expected?: number|null}} [opts] number of syllable labels, when known
 * @returns {{
 *   cuts: number[], speech: {start: number, end: number}, onsets: number[], mismatch: number,
 *   detected: number[], added: number[], merged: number[], slices: Array<{start: number, end: number}>
 * }} all times in seconds.
 *   `onsets`: one nucleus (envelope peak) per proposed slice.
 *   `detected`: what syllableOnsets found on its own.
 *   `added`: weaker envelope peaks promoted because fewer than `expected` were detected.
 *   `merged`: detected or added nuclei folded into a neighbouring syllable.
 *   `slices`: [speech.start, cuts[0]], [cuts[0], cuts[1]], ..., [cuts[n-1], speech.end].
 *   `mismatch`: slices - expected for any expected >= 0 (0 when expected is not given).
 */
export function proposeCuts(mono, sampleRate, { expected = null } = {}) {
  const ctx = clipContext(mono, sampleRate);
  const duration = mono.length / sampleRate;
  const { db, hop, hopMs } = onsetEnvelope(ctx);
  const n = db.length;
  // An empty transcript (expected 0) is still a count to report the mismatch
  // against; it just cannot steer the merge.
  const given = expected != null && expected !== '' && Number.isFinite(Number(expected)) && Number(expected) >= 0
    ? Math.floor(Number(expected)) : null;
  const want = given != null && given >= 1 ? given : null;

  const shifted = new Float32Array(n);
  for (let i = 0; i < n; i++) shifted[i] = db[i] - ONSET_FLOOR_DB;
  const detected = [...new Set(syllableOnsets({ values: shifted, hopMs }).map((ms) => Math.round(ms / hopMs)))];

  let pool = detected;
  const added = [];
  if (want != null && pool.length && pool.length < want) {
    // Too few nuclei: promote the other local maxima around the detected
    // speech that show at least a small dip on both sides, then let the
    // merge pick the strongest boundaries among all of them.
    const set = new Set(pool);
    const lo = Math.max(1, pool[0] - Math.round(LEAD_CAP_S / hop));
    const hi = Math.min(n - 2, pool[pool.length - 1] + Math.round(TAIL_CAP_S / hop));
    for (let i = lo; i <= hi; i++) {
      if (set.has(i) || db[i] <= ONSET_FLOOR_DB + 5 || db[i] < db[i - 1] || db[i] < db[i + 1]) continue;
      if (prominence(db, i) >= MIN_ADDED_PROMINENCE_DB) { set.add(i); added.push(i); }
    }
    pool = [...set].sort((a, b) => a - b);
  }
  const groups = pool.length ? mergeNuclei(db, pool, hop, want) : [];
  const nuclei = groups.map((g) => g.peak);
  const kept = new Set(nuclei);

  // One cut per surviving boundary: the coarse dip, refined to the 1 ms
  // envelope's minimum, strictly between the two syllables' nuclei.
  const E = ctx.env;
  const fineK = (t) => Math.max(0, Math.min(E.frames - 1, Math.round(t / ENV_HOP_S)));
  const cuts = [];
  for (let i = 0; i + 1 < groups.length; i++) {
    const G = groups[i], H = groups[i + 1];
    let dip = G.last;
    for (let f = G.last; f <= H.first; f++) if (db[f] < db[dip]) dip = f;
    const tA = (G.last + 1) * hop, tB = H.first * hop, tc = (dip + 0.5) * hop;
    const k0 = fineK(Math.max(tA, tc - CUT_REFINE_S)), k1 = fineK(Math.min(tB, tc + CUT_REFINE_S));
    let best = k0;
    for (let k = k0; k <= k1; k++) if (E.db[k] < E.db[best]) best = k;
    cuts.push(hugNextOnset(mono, sampleRate, best * ENV_HOP_S, tA, tB));
  }

  const speech = groups.length
    ? speechExtent(mono, sampleRate, groups[0].first, groups[groups.length - 1].last, hop, duration)
    : { start: 0, end: duration };
  if (cuts.length) {
    // Keep every slice non-empty even if the extent walk stopped short.
    speech.start = Math.min(speech.start, cuts[0] - 0.01);
    speech.end = Math.max(speech.end, cuts[cuts.length - 1] + 0.01);
  }
  const slices = [];
  let s = speech.start;
  for (const c of cuts) { slices.push({ start: s, end: c }); s = c; }
  slices.push({ start: s, end: speech.end });
  const toSec = (f) => (f + 0.5) * hop;
  return {
    cuts,
    speech,
    onsets: nuclei.map(toSec),
    mismatch: given != null ? slices.length - given : 0,
    detected: detected.map(toSec),
    added: added.map(toSec),
    merged: pool.filter((f) => !kept.has(f)).map(toSec),
    slices,
  };
}

/** Aligner cuts: the band envelope's minimum between two syllables' nuclei,
 *  pulled towards the aligner's own boundary by this many dB per 10 ms away
 *  from it. 0 = the deepest dip between the nuclei wherever it is; large =
 *  the aligner's boundary as is. Measured on clip1 (truth.json) and the dev
 *  set (tools/eval-align.mjs): 0.5. */
const ALIGN_PULL_DB_PER_10MS = 0.5;
/** ...searched no closer than this to either nucleus. */
const ALIGN_NUCLEUS_PAD_S = 0.02;
/** The first and last aligned letters extend the speech extent by at most this. */
const ALIGN_EDGE_REACH_S = 0.1;

/**
 * Syllable cuts from a forced alignment of the transcript (speech/align):
 * the aligner-driven counterpart of proposeCuts, with one slice per
 * transcript syllable by construction.
 *
 * The aligner times letters to a 20 ms frame and its letter spikes sit late
 * in their sounds, so its boundaries are a guide, not the cut: each cut goes
 * to the 1 ms band envelope's minimum between the two syllables' nuclei
 * (their vowel letters), pulled towards the aligner's boundary (the midpoint
 * between the last letter of one syllable and the first of the next), then
 * moves to just before the next syllable when a pause lies between them,
 * as proposeCuts' cuts do. The speech extent walks out from the first and
 * last nuclei as in proposeCuts.
 *
 * Pure and synchronous: the alignment itself (a model in a Worker) happens
 * elsewhere, so a caller without one falls back to proposeCuts.
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {{ syllables: Array<{ label?: string, start: number, end: number, nucleus: number, confidence?: number }> }} aligned
 *   per transcript syllable, in clip seconds: its first letter's start, last
 *   letter's end and its vowel's time (alignTranscript() in speech/align).
 * @param {{ pullDbPer10ms?: number, refine?: boolean }} [opts] refine: false
 *   keeps the aligner's boundaries (no acoustic refinement).
 * @returns {{ cuts: number[], speech: {start: number, end: number}, onsets: number[], mismatch: number,
 *   detected: number[], added: number[], merged: number[], slices: Array<{start: number, end: number}>,
 *   labels: string[], confidence: number[], aligned: number[], source: 'aligner' }}
 *   proposeCuts' shape (detected/added/merged empty, mismatch 0) plus
 *   `labels` and `confidence` (0..1, the aligner's mean letter probability)
 *   per slice, and `aligned`: the unrefined aligner boundary behind each cut.
 */
export function cutsFromAlignment(mono, sampleRate, aligned, { pullDbPer10ms = ALIGN_PULL_DB_PER_10MS, refine = true } = {}) {
  const ctx = clipContext(mono, sampleRate);
  const duration = mono.length / sampleRate;
  const syl = (aligned?.syllables ?? []).filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end));
  const base = { detected: [], added: [], merged: [], mismatch: 0, source: 'aligner' };
  if (!syl.length) {
    return { ...base, cuts: [], speech: { start: 0, end: duration }, onsets: [], slices: [{ start: 0, end: duration }], labels: [], confidence: [], aligned: [] };
  }
  const E = ctx.env;
  const nu = syl.map((s) => Math.max(s.start, Math.min(s.end, Number.isFinite(s.nucleus) ? s.nucleus : (s.start + s.end) / 2)));
  const coarse = [];
  for (let i = 0; i + 1 < syl.length; i++) coarse.push((syl[i].end + syl[i + 1].start) / 2);
  const cuts = [];
  for (let i = 0; i < coarse.length; i++) {
    const c = coarse[i];
    let cut = c;
    const lo = nu[i] + ALIGN_NUCLEUS_PAD_S, hi = nu[i + 1] - ALIGN_NUCLEUS_PAD_S;
    if (refine && hi > lo) {
      const k0 = Math.max(0, Math.round(lo / E.hop)), k1 = Math.min(E.frames - 1, Math.round(hi / E.hop));
      let best = -1, bv = Infinity;
      for (let k = k0; k <= k1; k++) {
        const v = E.db[k] + pullDbPer10ms * Math.abs(k * E.hop - c) / 0.01;
        if (v < bv) { bv = v; best = k; }
      }
      if (best >= 0) cut = hugNextOnset(mono, sampleRate, best * E.hop, nu[i], nu[i + 1]);
    }
    // Cuts stay in order and leave every slice at least 10 ms.
    const prev = cuts.length ? cuts[cuts.length - 1] : -Infinity;
    cuts.push(Math.min(duration, Math.max(cut, prev + 0.01)));
  }
  const { hop } = onsetEnvelope(ctx);
  const n = onsetEnvelope(ctx).db.length;
  const frameOf = (t) => Math.max(0, Math.min(n - 1, Math.floor(t / hop)));
  const speech = speechExtent(mono, sampleRate, frameOf(nu[0]), frameOf(nu[nu.length - 1]), hop, duration);
  // The first and last letters may reach a little past the walk (a weak
  // onset consonant), never far: a letter far outside it is a misalignment.
  speech.start = Math.min(speech.start, Math.max(syl[0].start, speech.start - ALIGN_EDGE_REACH_S));
  speech.end = Math.max(speech.end, Math.min(syl[syl.length - 1].end, speech.end + ALIGN_EDGE_REACH_S));
  if (cuts.length) {
    speech.start = Math.min(speech.start, cuts[0] - 0.01);
    speech.end = Math.max(speech.end, cuts[cuts.length - 1] + 0.01);
  }
  speech.start = Math.max(0, speech.start);
  speech.end = Math.min(duration, speech.end);
  const slices = [];
  let s = speech.start;
  for (const c of cuts) { slices.push({ start: s, end: c }); s = c; }
  slices.push({ start: s, end: speech.end });
  return {
    ...base,
    cuts,
    speech,
    onsets: nu,
    slices,
    labels: syl.map((x) => x.label ?? ''),
    confidence: syl.map((x) => x.confidence ?? null),
    aligned: coarse,
  };
}

/** A cut with a pause after it moves to just before the sound resumes. Any
 *  minimum inside silence is as deep as any other, but where it lands
 *  matters downstream: everything between a slice's start and its anchor is
 *  lead-in, which always plays at natural length and starts the syllable's
 *  audio early (spec "Length"), so silence belongs at the end of the slice
 *  before, not the start of the next. The pause may start after the cut (a
 *  cut in the previous word's fading tail) as long as it starts before the
 *  next syllable's nucleus (tB). */
function hugNextOnset(mono, sampleRate, cut, tA, tB) {
  const { quiet } = activityEnvelope(mono, sampleRate);
  const from = Math.max(cut, tA);
  let hug = null;
  for (let i = firstRunEndingAfter(quiet, from); i < quiet.length && quiet[i].start < tB; i++) {
    if (quiet[i].end - quiet[i].start >= PAUSE_HUG_MIN_S) hug = quiet[i];
  }
  if (!hug) return cut;
  return Math.max(cut, Math.min(tB, hug.end - PAUSE_PREROLL_S));
}

/** Index of the first run whose end is after t (runs are in time order). */
function firstRunEndingAfter(runs, t) {
  let lo = 0, hi = runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (runs[mid].end > t) hi = mid; else lo = mid + 1;
  }
  return lo;
}

/** From the first nucleus back to where the activity envelope has dropped
 *  EXTENT_DROP_DB below it (at most LEAD_CAP_S), and the same forward from the
 *  last (at most TAIL_CAP_S). Walking out from the nuclei, rather than
 *  thresholding the whole clip, keeps a breath or a thump well before the
 *  first syllable out of its lead-in. */
function speechExtent(mono, sampleRate, firstFrame, lastFrame, hop, duration) {
  const { db: a, fine } = activityEnvelope(mono, sampleRate);
  const n = a.length;
  const first = Math.min(n - 1, firstFrame), last = Math.min(n - 1, lastFrame);
  let i = first;
  const stopA = a[first] - EXTENT_DROP_DB, capA = Math.max(0, first - Math.round(LEAD_CAP_S / hop));
  while (i > capA && a[i - 1] > stopA) i--;
  // The walk can stop on bleed or room tone that sits within EXTENT_DROP_DB
  // of the first syllable (the example's ~250 Hz bleed, -31 to -17 dB re the
  // clip's peak before "moth"), and then the lead-in is the cap. The voice
  // starts where the sound last stands at its lowest before the first
  // nucleus: the latest 1 ms frame within EXTENT_MIN_SLACK_DB of the minimum
  // of the fine envelope between the walk's stop and the nucleus.
  const f0k = Math.round(i * hop / fine.hop), f1k = Math.min(fine.db.length - 1, Math.round(first * hop / fine.hop));
  let mn = Infinity;
  for (let k = f0k; k <= f1k; k++) if (fine.db[k] < mn) mn = fine.db[k];
  let kMin = -1;
  for (let k = f1k; k >= f0k; k--) if (fine.db[k] <= mn + EXTENT_MIN_SLACK_DB) { kMin = k; break; }
  // The minimum can also be a stop closure after a fricative ("st..."): the
  // fricative is speech, and its hiss stands well over the closure's above
  // 3 kHz, where low bleed has nothing. Such a run moves the start back to
  // it (never past the walk's stop).
  let startS = kMin > f0k ? kMin * fine.hop : i * hop;
  if (kMin > f0k) startS = fricativeLeadIn(mono, sampleRate, i * hop, startS) ?? startS;
  let j = last;
  const stopB = a[last] - EXTENT_DROP_DB, capB = Math.min(n - 1, last + Math.round(TAIL_CAP_S / hop));
  while (j < capB && a[j + 1] > stopB) j++;
  return { start: Math.max(0, startS), end: Math.min(duration, (j + 1) * hop) };
}

/** Start of the high-frequency run that a lead-in minimum at `to` follows
 *  (FRIC_* above), or null. Filters only [from, to], so it costs a few ms. */
function fricativeLeadIn(mono, sampleRate, from, to) {
  const pad = Math.round(0.02 * sampleRate);
  const a0 = Math.max(0, Math.round(from * sampleRate) - pad), b0 = Math.min(mono.length, Math.round(to * sampleRate) + pad);
  if (b0 - a0 < 4 * pad) return null;
  const w = 2 * Math.PI * FRIC_HZ / sampleRate, cw = Math.cos(w);
  const sections = [0.5411961, 1.306563].map((Q) => {
    const alpha = Math.sin(w) / (2 * Q), a = 1 + alpha;
    return { b0: (1 + cw) / 2 / a, b1: -(1 + cw) / a, b2: (1 + cw) / 2 / a, a1: -2 * cw / a, a2: (1 - alpha) / a };
  });
  const hf = filtfilt(mono.subarray(a0, b0), sections, pad);
  const cum = new Float64Array(hf.length + 1);
  for (let i = 0; i < hf.length; i++) cum[i + 1] = cum[i] + hf[i] * hf[i];
  const half = Math.round(FRIC_WIN_S * sampleRate / 2);
  const dbAt = (t) => {
    const c = Math.round(t * sampleRate) - a0;
    const a = Math.max(0, c - half), b = Math.min(hf.length, c + half);
    return 10 * Math.log10((cum[b] - cum[a]) / Math.max(1, b - a) + 1e-20);
  };
  const ref = dbAt(to) + FRIC_DB;
  const minRun = Math.round(FRIC_MIN_S / FINE_HOP_S);
  // Walk back from the minimum: skip the closure (at most FRIC_GAP_S), then
  // the run of hiss, if any.
  let t = to, gapEnd = to - FRIC_GAP_S;
  while (t > from && t > gapEnd && dbAt(t) < ref) t -= FINE_HOP_S;
  if (t <= from || t <= gapEnd) return null;
  let n = 0;
  while (t > from && dbAt(t) >= ref) { t -= FINE_HOP_S; n++; }
  return n >= minRun ? Math.max(from, t) : null;
}

/**
 * Phrase index for each slice. A new phrase starts wherever a silence longer
 * than pauseMs lies between two consecutive slices' loudest instants (the
 * 1 ms activity envelope's maximum inside each slice). Measuring between the
 * loudest instants, not between slice edges, makes the result independent of
 * where the cut sits: a cut in the previous word's fading tail, one in the
 * middle of the pause, or one just into the next word all see the same
 * silence. A stop closure (the "b" of "bitch", about 0.1 s) is far too short
 * to split.
 *
 * A slice can lie wholly inside a pause (a silent region, or a breath quieter
 * than the silence threshold); its loudest instant is then inside the quiet
 * run, which both of its boundaries reach. Each run counts only at the first
 * boundary that reaches it, so one pause is one split and the region joins
 * the phrase after it. Silent slices before the first sound or after the
 * last join the phrase next to them rather than making one of their own. A
 * breath loud enough to break the pause into two runs makes two pauses, each
 * judged on its own length.
 * @param {Array<{start: number, end: number}>} slices
 * @returns {number[]} phrase index per slice, in the order given
 */
export function splitPhrases(slices, mono, sampleRate, { pauseMs = 250 } = {}) {
  const out = new Array(slices.length).fill(0);
  if (slices.length < 2) return out;
  const { fine, quiet } = activityEnvelope(mono, sampleRate);
  const { db, hop } = fine;
  const n = db.length;
  const order = slices.map((_, i) => i).sort((x, y) => slices[x].start - slices[y].start || slices[x].end - slices[y].end);
  const clampK = (k) => (k < 0 ? 0 : k >= n ? n - 1 : k);
  const peakOf = ({ start, end }) => {
    const k0 = clampK(Math.ceil(start / hop - 1e-9)), k1 = clampK(Math.ceil(end / hop - 1e-9) - 1);
    if (k1 < k0) return clampK(Math.round((start + end) / 2 / hop)) * hop;
    let best = k0;
    for (let k = k0 + 1; k <= k1; k++) if (db[k] > db[best]) best = k;
    return best * hop;
  };
  const pauseS = pauseMs / 1000;
  let phrase = 0;
  let from = peakOf(slices[order[0]]);
  let claimed = -Infinity; // end of the last quiet run a boundary has measured
  for (let q = 1; q < order.length; q++) {
    // Overlapping slices can put a peak before the previous one; the max keeps
    // the measured stretches disjoint.
    const to = Math.max(from, peakOf(slices[order[q]]));
    let longest = 0;
    for (let i = firstRunEndingAfter(quiet, Math.max(from, claimed)); i < quiet.length && quiet[i].start < to; i++) {
      const len = quiet[i].end - quiet[i].start;
      if (len > longest) longest = len;
      claimed = quiet[i].end;
    }
    if (longest > pauseS) phrase++;
    out[order[q]] = phrase;
    from = to;
  }
  // A phrase of nothing but silent slices (a region over the silence before
  // the first word or after the last) joins the nearest phrase with sound,
  // the next one first.
  const silent = order.map((i) => inQuiet(quiet, peakOf(slices[i])));
  const firstQ = [];
  for (let q = 0; q < order.length; q++) if (!q || out[order[q]] !== out[order[q - 1]]) firstQ.push(q);
  firstQ.push(order.length);
  const groups = firstQ.length - 1;
  const quietOnly = new Array(groups);
  for (let g = 0; g < groups; g++) {
    quietOnly[g] = true;
    for (let q = firstQ[g]; q < firstQ[g + 1]; q++) if (!silent[q]) { quietOnly[g] = false; break; }
  }
  if (groups > 1 && quietOnly.includes(true) && quietOnly.includes(false)) {
    const into = new Array(groups);
    for (let g = 0; g < groups; g++) {
      if (!quietOnly[g]) { into[g] = g; continue; }
      let h = g + 1;
      while (h < groups && quietOnly[h]) h++;
      if (h === groups) { h = g - 1; while (quietOnly[h]) h--; }
      into[g] = h;
    }
    const rank = new Array(groups);
    let next = 0;
    for (let g = 0; g < groups; g++) if (!quietOnly[g]) rank[g] = next++;
    for (let g = 0; g < groups; g++) for (let q = firstQ[g]; q < firstQ[g + 1]; q++) out[order[q]] = rank[into[g]];
  }
  return out;
}

/** True when t lies inside one of the (time-ordered) quiet runs. */
function inQuiet(runs, t) {
  const i = firstRunEndingAfter(runs, t);
  return i < runs.length && runs[i].start <= t;
}
