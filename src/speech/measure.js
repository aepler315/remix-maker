// Per-slice speech measurement: anchor (vowel onset), pitch, voiced fraction,
// loudness, the octave guard, zero-crossing trims and boundary fades
// (spec "Speech analysis" steps 4-6, ARCHITECTURE "speech/*").
//
// Everything expensive is computed once per clip and cached against the
// sample array (a WeakMap keyed by `mono`), so the slice editor can
// re-measure a dragged slice without redoing whole-clip filtering: a single
// measureSlice on an already-seen clip only reads cached envelopes and runs
// autocorrelation on the few pitch frames it has not seen yet.

/** Hop of the band envelope used for anchors, cut refinement and pauses. */
export const ENV_HOP_S = 0.001;
/** Speaking-range pitch limits (spec: "retuned to the speaking range").
 *  ARCHITECTURE says 65-400 Hz, but the example clip is shouted at about
 *  425 Hz (Praat median, 600 Hz ceiling). With a 400 Hz ceiling the true
 *  period is out of reach and the tracker reported an octave or a fifth low
 *  there (215-218 Hz and 285-292 Hz for syllables Praat puts at 417-439 Hz),
 *  which would send them to the wrong chord tone. Against Praat on 50
 *  dev-set syllables, agreement within a semitone (octave errors forgiven) was 40/50 at 400 Hz, 43/50 at 500 Hz
 *  and 39-40/50 at 600-800 Hz. That metric forgives octaves, so the octave
 *  was checked by FFT on steady vowels: at 1.30-1.40 s of the example the
 *  odd multiples of 217 Hz sit 20-44 dB under 433/867/1300 Hz, i.e. the
 *  voice is at ~433 Hz, not 217. */
export const F0_MIN_HZ = 65;
export const F0_MAX_HZ = 500;
/** Pitch frames: 40 ms windows every 10 ms. */
export const PITCH_HOP_S = 0.01;
export const PITCH_WIN_S = 0.04;
/** Normalized autocorrelation a frame must reach to count as voiced. */
export const VOICED_CORR = 0.5;
/** ...and the same measure in the voice band, at the same period, for the
 *  frame to count toward the voiced fraction (see voiceBandCorr). */
export const VOICE_BAND_CORR = 0.4;
/** Pitch is taken from voiced frames within this many dB of the slice's
 *  loudest voiced frame (see voicedFrames). */
export const PITCH_SELECT_DB = 12;
/** f0_confident needs the selected frames to agree: their interquartile
 *  range must be at most this many semitones. Frames that only just pass
 *  VOICED_CORR (breathy or creaky voice) jump by octaves and fifths between
 *  neighbours; the example's "a", which Praat calls unvoiced, reads 156-409 Hz
 *  frame to frame. On 50 dev-set syllables against Praat this flags 8 of the 9
 *  wrong medians (vs 2 of 9 for a median-autocorrelation bar of 0.7), at the
 *  cost of 7 right ones with wide glides. */
export const CONFIDENT_IQR_ST = 3;
/** Octave guard threshold in semitones (spec step 5). */
export const OCTAVE_GUARD_ST = 7;

// Anchor envelope: the 250-3500 Hz band carries vowel energy but little of
// the low thumps and fricative hiss around it; 6 ms Gaussian smoothing in
// dB is the setting the hand-tuned prior script used to refine vowel onsets.
const BAND_LO_HZ = 250;
const BAND_HI_HZ = 3500;
const ENV_SIGMA_S = 0.006;
const ENV_POWER_SIGMA_S = 0.002;
// A steep rise out of near-silence is huge in dB, so a candidate anchor must
// lead into sound within this many dB of the slice's loudest point.
const ANCHOR_GATE_DB = 20;
const ANCHOR_LOOKAHEAD_S = 0.02;
// Envelope floor relative to the clip's loudest instant: keeps the dB curve
// level-independent and stops digital-silence noise from looking like rises.
const ENV_FLOOR_DB = -60;
// Pitch: low-pass well above the speaking f0 but below the formants that
// confuse autocorrelation, then decimate to about 11 kHz.
const PITCH_LP_HZ = 1000;
const PITCH_HP_HZ = 50;
const PITCH_RATE_HZ = 11025;
// Frames quieter than this (relative to the clip's 95th-percentile frame)
// are unvoiced whatever their periodicity: hum and room tone correlate too.
const PITCH_GATE_DB = -35;

const BUTTER4_Q = [0.5411961, 1.3065630];

// ---------------------------------------------------------------- filters

/** RBJ biquad coefficients, normalized so a0 = 1. */
function biquad(type, f0, Q, sampleRate) {
  const w = 2 * Math.PI * Math.min(f0, sampleRate * 0.49) / sampleRate;
  const cw = Math.cos(w), alpha = Math.sin(w) / (2 * Q);
  const a0 = 1 + alpha;
  const b1 = type === 'lp' ? (1 - cw) : -(1 + cw);
  const b0 = type === 'lp' ? (1 - cw) / 2 : (1 + cw) / 2;
  return { b0: b0 / a0, b1: b1 / a0, b2: b0 / a0, a1: (-2 * cw) / a0, a2: (1 - alpha) / a0 };
}

function butter4(type, f0, sampleRate) {
  return BUTTER4_Q.map((q) => biquad(type, f0, q, sampleRate));
}

/** In-place transposed direct form II over x[from..to) in the given direction. */
function runSections(x, sections, forward) {
  const n = x.length;
  for (const s of sections) {
    const { b0, b1, b2, a1, a2 } = s;
    let z1 = 0, z2 = 0;
    if (forward) {
      for (let i = 0; i < n; i++) {
        const v = x[i];
        const y = b0 * v + z1;
        z1 = b1 * v - a1 * y + z2;
        z2 = b2 * v - a2 * y;
        x[i] = y;
      }
    } else {
      for (let i = n - 1; i >= 0; i--) {
        const v = x[i];
        const y = b0 * v + z1;
        z1 = b1 * v - a1 * y + z2;
        z2 = b2 * v - a2 * y;
        x[i] = y;
      }
    }
  }
}

/**
 * Zero-phase filtering (forward then backward, like scipy's sosfiltfilt) with
 * odd-extension padding so a clip that starts mid-sound does not ring.
 * Zero phase matters here: a causal band-pass would delay every anchor.
 */
export function filtfilt(mono, sections, padSamples) {
  const n = mono.length;
  const pad = Math.max(0, Math.min(n - 1, padSamples | 0));
  const buf = new Float64Array(n + 2 * pad);
  const x0 = mono[0] || 0, xn = mono[n - 1] || 0;
  for (let i = 0; i < pad; i++) buf[i] = 2 * x0 - mono[pad - i];
  for (let i = 0; i < n; i++) buf[pad + i] = mono[i];
  for (let i = 0; i < pad; i++) buf[pad + n + i] = 2 * xn - mono[n - 2 - i];
  runSections(buf, sections, true);
  runSections(buf, sections, false);
  return Float32Array.from(buf.subarray(pad, pad + n));
}

/** Gaussian smoothing (sigma in samples, truncated at 4 sigma, edges clamped). */
export function gaussianSmooth(x, sigma) {
  const n = x.length;
  const out = new Float32Array(n);
  if (!(sigma > 0) || n === 0) { out.set(x); return out; }
  const r = Math.max(1, Math.ceil(4 * sigma));
  const k = new Float64Array(2 * r + 1);
  let ks = 0;
  for (let j = -r; j <= r; j++) { const v = Math.exp(-0.5 * (j / sigma) ** 2); k[j + r] = v; ks += v; }
  for (let j = 0; j < k.length; j++) k[j] /= ks;
  for (let i = 0; i < n; i++) {
    let acc = 0;
    if (i >= r && i + r < n) {
      for (let j = -r; j <= r; j++) acc += k[j + r] * x[i + j];
    } else {
      for (let j = -r; j <= r; j++) {
        const m = i + j < 0 ? 0 : (i + j >= n ? n - 1 : i + j);
        acc += k[j + r] * x[m];
      }
    }
    out[i] = acc;
  }
  return out;
}

// ---------------------------------------------------------- clip context

const contexts = new WeakMap();

/**
 * Cached whole-clip analysis for one sample array. Envelopes are built
 * lazily: cuts need only the band envelope, measureSlice adds pitch frames
 * on demand.
 * @param {Float32Array} mono
 * @param {number} sampleRate
 */
export function clipContext(mono, sampleRate) {
  if (!(mono instanceof Float32Array) && !(mono instanceof Float64Array)) {
    throw new TypeError('speech analysis needs a Float32Array (or Float64Array) of mono samples');
  }
  if (!(sampleRate > 0)) throw new RangeError('sampleRate must be positive');
  let bySr = contexts.get(mono);
  if (!bySr) { bySr = new Map(); contexts.set(mono, bySr); }
  let ctx = bySr.get(sampleRate);
  if (!ctx) { ctx = new ClipContext(mono, sampleRate); bySr.set(sampleRate, ctx); }
  return ctx;
}

class ClipContext {
  constructor(mono, sampleRate) {
    this.mono = mono;
    this.sr = sampleRate;
    this.duration = mono.length / sampleRate;
    this._band = null;
    this._env = null;
    this._pitch = null;
  }

  /** 250-3500 Hz zero-phase band signal (shared with proposeCuts). */
  get band() {
    if (!this._band) {
      const sec = [...butter4('hp', BAND_LO_HZ, this.sr), ...butter4('lp', BAND_HI_HZ, this.sr)];
      this._band = filtfilt(this.mono, sec, Math.round(0.01 * this.sr));
    }
    return this._band;
  }

  /**
   * Band envelope at a 1 ms hop: `db` is 10*log10 of the 6 ms-smoothed band
   * power, `slope` the dB-per-ms derivative of `db` smoothed again by 6 ms
   * (the prior script's exact pipeline, decimated so it stays cheap).
   */
  get env() {
    if (this._env) return this._env;
    const s = this.band, sr = this.sr, n = s.length;
    const hop = sr * ENV_HOP_S;
    const frames = Math.max(1, Math.ceil(n / hop));
    const p = new Float32Array(frames);
    for (let k = 0; k < frames; k++) {
      const a = Math.round(k * hop), b = Math.min(n, Math.round((k + 1) * hop));
      let acc = 0;
      for (let i = a; i < b; i++) acc += s[i] * s[i];
      p[k] = b > a ? acc / (b - a) : 0;
    }
    const sigma = ENV_SIGMA_S / ENV_HOP_S;
    // Light power smoothing (2 ms) only bridges the 1 ms blocks; the 6 ms
    // smoothing happens in dB. Smoothing power by 6 ms as well spread every
    // onset's log tail backwards: clean synthetic attacks anchored 10-18 ms
    // early (now -4.5 to +7.5 ms). Against the 50 hand-placed dev-set vowel
    // onsets the change is neutral: within 25 ms 23 -> 24, within 50 ms
    // 40 -> 39, p90 84 ms both, signed median -8.6 -> -9.0 ms.
    const g = gaussianSmooth(p, ENV_POWER_SIGMA_S / ENV_HOP_S);
    let peak = 0;
    for (let k = 0; k < frames; k++) if (g[k] > peak) peak = g[k];
    const floor = Math.max(peak * 10 ** (ENV_FLOOR_DB / 10), 1e-20);
    const db = new Float32Array(frames);
    for (let k = 0; k < frames; k++) db[k] = 10 * Math.log10(g[k] + floor);
    const dbs = gaussianSmooth(db, sigma);
    const slope = new Float32Array(frames);
    for (let k = 1; k < frames - 1; k++) slope[k] = (dbs[k + 1] - dbs[k - 1]) / 2;
    this._env = { db, slope, hop: ENV_HOP_S, peakDb: 10 * Math.log10(peak + floor), frames };
    return this._env;
  }

  /** Low-passed, decimated signal and per-frame pitch storage. */
  get pitch() {
    if (this._pitch) return this._pitch;
    const sr = this.sr;
    const stride = Math.max(1, Math.floor(sr / PITCH_RATE_HZ));
    const rate = sr / stride;
    const sec = [biquad('hp', PITCH_HP_HZ, Math.SQRT1_2, sr), ...butter4('lp', PITCH_LP_HZ, sr)];
    const lp = filtfilt(this.mono, sec, Math.round(0.01 * sr));
    const m = Math.floor((lp.length - 1) / stride) + 1;
    const x = new Float32Array(m);
    for (let i = 0; i < m; i++) x[i] = lp[i * stride];
    const cum = new Float64Array(m + 1);
    for (let i = 0; i < m; i++) cum[i + 1] = cum[i] + x[i] * x[i];
    const win = Math.round(PITCH_WIN_S * rate);
    const frames = Math.max(1, Math.floor(this.duration / PITCH_HOP_S) + 1);
    const energyDb = new Float32Array(frames);
    for (let k = 0; k < frames; k++) {
      const [a, b] = frameSpan(k, rate, win, m);
      const e = b > a ? (cum[b] - cum[a]) / (b - a) : 0;
      energyDb[k] = 10 * Math.log10(e + 1e-20);
    }
    const sorted = Float32Array.from(energyDb).sort();
    const ref = sorted[Math.min(sorted.length - 1, Math.floor(0.95 * sorted.length))];
    this._pitch = {
      x, cum, rate, win, frames, energyDb,
      gateDb: ref + PITCH_GATE_DB,
      lagMin: Math.max(2, Math.floor(rate / F0_MAX_HZ)),
      lagMax: Math.min(win - 2, Math.ceil(rate / F0_MIN_HZ)),
      f0: new Float32Array(frames),   // Hz, 0 when no periodicity found
      corr: new Float32Array(frames), // normalized autocorrelation at the chosen lag
      bandCorr: new Float32Array(frames), // the same in the voice band (frames with corr >= VOICED_CORR)
      band: this.band, sr,
      done: new Uint8Array(frames),
      corrBuf: new Float64Array(win + 2),
    };
    return this._pitch;
  }
}

function frameSpan(k, rate, win, m) {
  const center = k * PITCH_HOP_S * rate;
  const a = Math.max(0, Math.round(center - win / 2));
  const b = Math.min(m, a + win);
  return [a, b];
}

// ------------------------------------------------------------------ pitch

/**
 * One frame of normalized autocorrelation, after midio-pixel's
 * estimateBassPitchAt: correlation of the window with itself shifted by each
 * lag, normalized by the energies of the two overlapping parts, then the
 * first strong peak rather than the global maximum (later multiples of the
 * period are often microscopically higher in a finite window and must not
 * win an octave down), then parabolic refinement. Retuned: F0_MIN_HZ-F0_MAX_HZ, 40 ms
 * frames, and only interior peaks count (a maximum pinned at the lag limit
 * is the edge of the search range, not a period).
 */
function pitchFrame(P, k) {
  if (P.done[k]) return;
  P.done[k] = 1;
  const { x, cum, rate, win, lagMin, lagMax, corrBuf: c } = P;
  const [a, b] = frameSpan(k, rate, win, x.length);
  const W = b - a;
  if (W < win || P.energyDb[k] < P.gateDb) return;
  const hi = Math.min(lagMax, W - 2);
  let best = 0, bestLag = 0;
  for (let lag = lagMin - 1; lag <= hi + 1; lag++) {
    let r = 0;
    const end = b - lag;
    for (let i = a; i < end; i++) r += x[i] * x[i + lag];
    const left = cum[end] - cum[a], right = cum[b] - cum[a + lag];
    const d = Math.sqrt(left * right);
    const v = d > 1e-12 ? r / d : 0;
    c[lag] = v;
    if (lag >= lagMin && lag <= hi && v > best) { best = v; bestLag = lag; }
  }
  if (bestLag === 0 || best < 0.25) return;
  let lag = 0;
  for (let l = lagMin; l <= hi; l++) {
    if (c[l] >= Math.max(VOICED_CORR, best * 0.9) && c[l] >= c[l - 1] && c[l] >= c[l + 1]) { lag = l; break; }
  }
  if (!lag) {
    // No strong peak: keep the global maximum only if it is a true interior peak.
    if (c[bestLag] >= c[bestLag - 1] && c[bestLag] >= c[bestLag + 1]) lag = bestLag; else return;
  }
  const l0 = c[lag - 1], l1 = c[lag], l2 = c[lag + 1];
  const den = l0 - 2 * l1 + l2;
  const off = Math.abs(den) > 1e-12 ? Math.max(-0.5, Math.min(0.5, 0.5 * (l0 - l2) / den)) : 0;
  P.f0[k] = Math.max(F0_MIN_HZ, Math.min(F0_MAX_HZ, rate / (lag + off)));
  P.corr[k] = l1;
  if (l1 >= VOICED_CORR) P.bandCorr[k] = voiceBandCorr(P.band, P.sr, k, rate / (lag + off));
}

/**
 * Normalized autocorrelation of the 250-3500 Hz voice band over frame k's
 * window, at the period the pitch signal found (best of the nearest three
 * whole lags at the full sample rate).
 *
 * Periodicity below 1 kHz is not proof of voice: music or hum left in a
 * separated stem is periodic too, and under an unvoiced fricative it made
 * the example's /ch/ (2.96-3.20 s) read 25% voiced at 117 Hz, over the 20%
 * under which pitch shifting is skipped (Praat: 0%). A voice's harmonics are
 * periodic at the same period up through its formants; a bass note's or a
 * hum's are not, and the fricative noise around them is not periodic at all.
 * Against Praat's voicing (to_pitch_ac, 65-600 Hz) on every 10 ms frame of
 * the dev set's phrases and the example clip, stem and raw source each
 * (4,966 frames), frame agreement is 79.7% without this check and 83.6 /
 * 84.3 / 84.4 / 84.7% with VOICE_BAND_CORR at 0.35 / 0.4 / 0.45 / 0.5; the
 * /s/ of "son" stays voiced, as Praat has it. The /ch/ reads 8% at 0.3 and
 * 0% from 0.35 up, and above 0.4 real vowels start to drop out: the raw
 * take's "bitch" (Praat 23% voiced) reads 25% at 0.4, 20% at 0.45 and 13% at
 * 0.5.
 */
function voiceBandCorr(band, sr, k, f0) {
  const win = Math.round(PITCH_WIN_S * sr);
  const a = Math.max(0, Math.round(k * PITCH_HOP_S * sr - win / 2));
  const b = Math.min(band.length, a + win);
  const L = Math.round(sr / f0);
  let best = 0;
  for (let lag = Math.max(1, L - 1); lag <= L + 1; lag++) {
    const end = b - lag;
    if (end - a < lag) break;
    let r = 0, e1 = 0, e2 = 0;
    for (let i = a; i < end; i++) {
      const u = band[i], v = band[i + lag];
      r += u * v; e1 += u * u; e2 += v * v;
    }
    const d = Math.sqrt(e1 * e2);
    const c = d > 1e-20 ? r / d : 0;
    if (c > best) best = c;
  }
  return best;
}

/** Frame indices whose centres lie in [start, end). */
function frameRange(P, start, end) {
  const k0 = Math.max(0, Math.ceil(start / PITCH_HOP_S - 1e-9));
  const k1 = Math.min(P.frames - 1, Math.ceil(end / PITCH_HOP_S - 1e-9) - 1);
  return [k0, k1];
}

/**
 * Voiced pitch frames of a span. A frame is voiced when it clears the energy
 * gate, its normalized autocorrelation reaches VOICED_CORR at an interior
 * peak, and a neighbouring frame is voiced too (isolated periodic frames are
 * noise far more often than speech).
 *
 * `voiceBand` counts the voiced frames whose voice band is periodic at the
 * same period as well (voiceBandCorr >= VOICE_BAND_CORR, with a neighbour
 * that also is): the voiced fraction's numerator. The pitch keeps using every
 * voiced frame. Thinned out by the band check, the frames left in a weak
 * syllable can agree on a wrong pitch and pass as confident: the example's
 * "a", unvoiced to Praat, read a confident 307 Hz at 0.4.
 *
 * `selected` are the voiced frames within PITCH_SELECT_DB of the span's
 * loudest voiced frame: the part of the syllable whose pitch is heard. A
 * nasal or murmured onset is voiced but 15-20 dB under its vowel, and its
 * estimates wander (the example's /m/ reads 132-306 Hz where the vowel sits at
 * 428 Hz); left in, it outnumbered the vowel and pulled the auto-cut "moth"
 * median 6 semitones flat.
 * @returns {{ total: number, voicedHz: number[], selectedHz: number[], voiceBand: number }}
 */
export function voicedFrames(mono, sampleRate, start, end) {
  const P = clipContext(mono, sampleRate).pitch;
  const [k0, k1] = frameRange(P, start, end);
  const lo = Math.max(0, k0 - 1), hi = Math.min(P.frames - 1, k1 + 1);
  for (let k = lo; k <= hi; k++) pitchFrame(P, k);
  const isV = (k) => k >= 0 && k < P.frames && P.f0[k] > 0 && P.corr[k] >= VOICED_CORR;
  const isB = (k) => isV(k) && P.bandCorr[k] >= VOICE_BAND_CORR;
  const voiced = [];
  let loudest = -Infinity, voiceBand = 0;
  for (let k = k0; k <= k1; k++) {
    if (isV(k) && (isV(k - 1) || isV(k + 1))) {
      voiced.push(k);
      if (P.energyDb[k] > loudest) loudest = P.energyDb[k];
      if (isB(k) && (isB(k - 1) || isB(k + 1))) voiceBand++;
    }
  }
  const selectedHz = [];
  for (const k of voiced) if (P.energyDb[k] >= loudest - PITCH_SELECT_DB) selectedHz.push(P.f0[k]);
  return { total: Math.max(0, k1 - k0 + 1), voicedHz: voiced.map((k) => P.f0[k]), selectedHz, voiceBand };
}

/** Interquartile range of frequencies, in semitones. */
function spreadSt(hz) {
  const s = Float64Array.from(hz).sort();
  const at = (f) => s[Math.round(f * (s.length - 1))];
  return 12 * Math.log2(at(0.75) / at(0.25));
}

export function median(values) {
  if (!values.length) return null;
  const s = Float64Array.from(values).sort();
  const m = s.length >> 1;
  return s.length & 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ----------------------------------------------------------------- anchor

/**
 * Anchor: the steepest rise of the 250-3500 Hz band envelope (6 ms
 * smoothing, dB), searched in [start, start + 0.6 * (end - start)], among
 * rises that lead into sound within ANCHOR_GATE_DB of the slice's loudest
 * point. Falls back to the steepest rise anywhere in the window, then to the
 * start. Sub-millisecond by parabolic interpolation of the slope peak.
 *
 * Deliberately the plain rule (spec step 4, ARCHITECTURE speech/*). A plosive
 * burst or a noise hit can out-rise the vowel behind it (the example's "son"
 * and "bitch" anchor 56 and 44 ms early); the slice editor's draggable anchor
 * is the fix for those. A vowel-onset refinement (skip rises not followed by
 * voicing at the slice's median pitch) fixed both on hand slices but lost on
 * the dev set's other slice constructions (dip cuts, proposeCuts slices,
 * tight and wide lead-ins: worse in 8 of 12 file x construction cells), and,
 * by depending on the slice median pitch and the window edge, made the anchor
 * jump by up to 117 ms while the far cut was dragged.
 */
export function findAnchor(mono, sampleRate, start, end) {
  const { db, slope, frames } = clipContext(mono, sampleRate).env;
  const toK = (t) => Math.max(1, Math.min(frames - 2, Math.round(t / ENV_HOP_S)));
  const kS = toK(start), kE = Math.max(kS, toK(end) - 1);
  const kW = Math.max(kS, Math.min(kE, toK(start + 0.6 * (end - start))));
  let peak = -Infinity;
  for (let k = kS; k <= kE; k++) if (db[k] > peak) peak = db[k];
  const gate = peak - ANCHOR_GATE_DB;
  const look = Math.round(ANCHOR_LOOKAHEAD_S / ENV_HOP_S);
  let bestK = -1, best = 0, anyK = -1, any = 0;
  for (let k = kS; k <= kW; k++) {
    const v = slope[k];
    if (v <= 0) continue;
    if (v > any) { any = v; anyK = k; }
    if (v <= best) continue;
    const kl = Math.min(kE, k + look);
    for (let j = k; j <= kl; j++) if (db[j] >= gate) { best = v; bestK = k; break; }
  }
  const k = bestK >= 0 ? bestK : anyK;
  if (k < 0) return start;
  const s0 = slope[k - 1], s1 = slope[k], s2 = slope[k + 1];
  const den = s0 - 2 * s1 + s2;
  const off = Math.abs(den) > 1e-12 ? Math.max(-0.5, Math.min(0.5, 0.5 * (s0 - s2) / den)) : 0;
  const t = (k + off) * ENV_HOP_S;
  // Millisecond rounding and the parabolic offset can each step up to half a
  // frame past the search window; the contract's window is exact.
  return Math.max(start, Math.min(t, start + 0.6 * (end - start), end - 1 / sampleRate));
}

// ---------------------------------------------------------------- measure

/** RMS level of [start, end) in dBFS. */
export function loudnessDb(mono, sampleRate, start, end) {
  const a = Math.max(0, Math.round(start * sampleRate));
  const b = Math.min(mono.length, Math.round(end * sampleRate));
  if (b <= a) return -Infinity;
  let acc = 0;
  for (let i = a; i < b; i++) acc += mono[i] * mono[i];
  return 10 * Math.log10(acc / (b - a) + 1e-20);
}

/**
 * Measures one slice.
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {{start: number, end: number}} slice seconds
 * @returns {{anchor: number, f0_hz: number|null, f0_confident: boolean, voiced: number, loudness_db: number}}
 */
export function measureSlice(mono, sampleRate, { start, end }) {
  if (!(end > start)) throw new RangeError(`slice end (${end}) must be after start (${start})`);
  const anchor = findAnchor(mono, sampleRate, start, end);
  const { total, selectedHz, voiceBand } = voicedFrames(mono, sampleRate, start, end);
  const voiced = total ? voiceBand / total : 0;
  // No frame periodic in the voice band means no voice to take a pitch from
  // (the stem's /ch/ read a confident 117 Hz off the bleed under it).
  const f0 = voiceBand ? median(selectedHz) : null;
  return {
    anchor,
    f0_hz: f0,
    // A median of one or two frames is a guess, and frames that disagree by
    // more than a few semitones mean the median is picking between guesses.
    // The octave guard may revoke this later.
    f0_confident: f0 != null && selectedHz.length >= 3 && spreadSt(selectedHz) <= CONFIDENT_IQR_ST,
    voiced,
    loudness_db: loudnessDb(mono, sampleRate, start, end),
  };
}

/**
 * Clip pitch median: the median over the selected voiced frames (see
 * voicedFrames) of every given span, the same frames each slice's own f0
 * comes from, so the octave guard compares like with like. Steadier than a
 * median of per-slice medians on short clips. A span with no frame voiced in
 * the voice band has no f0 of its own (measureSlice), so its frames (bleed
 * under a fricative) stay out of the median too.
 * @param {Array<{start: number, end: number}>} spans
 * @returns {number|null}
 */
export function clipMedianHz(mono, sampleRate, spans) {
  const all = [];
  for (const s of spans) {
    const v = voicedFrames(mono, sampleRate, s.start, s.end);
    if (v.voiceBand) for (const hz of v.selectedHz) all.push(hz);
  }
  return median(all);
}

/**
 * Octave guard (spec step 5): a measured pitch more than 7 semitones from the
 * clip median is folded by whole octaves to the octave nearest the median and
 * marked low-confidence. Typed pitches (f0_manual) are left alone.
 * Mutates the syllables in place and returns the same array.
 * @param {Array<{f0_hz: number|null, f0_confident?: boolean, f0_manual?: boolean}>} syllables
 * @param {number} medianHz
 */
export function octaveGuard(syllables, medianHz) {
  if (!(medianHz > 0)) return syllables;
  for (const s of syllables) {
    if (!s || s.f0_manual || !(s.f0_hz > 0)) continue;
    const d = 12 * Math.log2(s.f0_hz / medianHz);
    if (Math.abs(d) <= OCTAVE_GUARD_ST) continue;
    s.f0_hz /= 2 ** Math.round(d / 12);
    s.f0_confident = false;
  }
  return syllables;
}

// ------------------------------------------------------------ boundaries

function nearestZeroCrossing(mono, idx, radius) {
  const n = mono.length;
  if (idx <= 0 || idx >= n) return Math.max(0, Math.min(n, idx));
  const signAt = (i) => (mono[i] > 0 ? 1 : mono[i] < 0 ? -1 : 0);
  for (let d = 0; d <= radius; d++) {
    // Check the crossing just after and just before idx at distance d; a
    // crossing between i-1 and i resolves to whichever sample is quieter.
    for (const i of d === 0 ? [idx] : [idx + d, idx - d]) {
      if (i < 1 || i >= n) continue;
      const s0 = signAt(i - 1), s1 = signAt(i);
      if (s1 === 0) return i;
      if (s0 !== 0 && s0 !== s1) return Math.abs(mono[i - 1]) < Math.abs(mono[i]) ? i - 1 : i;
    }
  }
  return idx;
}

/**
 * Moves both boundaries to the nearest zero crossing within searchMs, so a
 * slice starts and ends on a near-silent sample (spec step 6). A shared cut
 * between two slices moves identically for both, leaving no gap.
 * @returns {{start: number, end: number}}
 */
export function trimToZeroCrossings(mono, sampleRate, start, end, { searchMs = 5 } = {}) {
  const radius = Math.max(0, Math.round(searchMs * sampleRate / 1000));
  const a = nearestZeroCrossing(mono, Math.round(start * sampleRate), radius);
  const b = nearestZeroCrossing(mono, Math.round(end * sampleRate), radius);
  if (b <= a) return { start, end };
  return { start: a / sampleRate, end: b / sampleRate };
}

/**
 * Fade length for a slice's boundaries, 3-5 ms: the full 5 ms once the slice
 * is long enough that a fade costs it nothing audible, shorter for very short
 * slices so the fades never eat the syllable.
 * @param {{start: number, end: number}} slice
 */
export function fadeMs(slice) {
  const durMs = (slice.end - slice.start) * 1000;
  return Math.max(3, Math.min(5, Math.round(durMs / 25)));
}

/**
 * Per-edge fades: an edge that already sits in near-silence (30 dB under the
 * slice's loudest 5 ms) needs only the 3 ms minimum; an edge cut through
 * sound gets the slice's full fadeMs.
 * @returns {{fade_in_ms: number, fade_out_ms: number}}
 */
export function sliceFades(mono, sampleRate, slice) {
  const full = fadeMs(slice);
  const w = Math.max(1, Math.round(0.005 * sampleRate));
  const a = Math.max(0, Math.round(slice.start * sampleRate));
  const b = Math.min(mono.length, Math.round(slice.end * sampleRate));
  if (b - a < 2 * w) return { fade_in_ms: 3, fade_out_ms: 3 };
  const rms = (i0) => { let s = 0; for (let i = i0; i < i0 + w; i++) s += mono[i] * mono[i]; return s / w; };
  let peak = 0;
  for (let i = a; i + w <= b; i += w) peak = Math.max(peak, rms(i));
  const quiet = peak * 1e-3;
  return {
    fade_in_ms: rms(a) <= quiet ? 3 : full,
    fade_out_ms: rms(b - w) <= quiet ? 3 : full,
  };
}
