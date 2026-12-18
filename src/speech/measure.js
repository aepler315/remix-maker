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
 *  voice is at ~433 Hz, not 217.
 *
 *  F0_FRAME_MAX_HZ is the per-frame tracker's ceiling, F0_MAX_HZ the range a
 *  slice can be measured in. The same voice goes above 500 Hz on single
 *  syllables: the "er" of "mother" sits at about 640 Hz (Praat, 1 kHz
 *  ceiling; narrowband harmonics 640 Hz apart, the odd multiples of 320 weak)
 *  and read 311 Hz, confident, which put its chord target an octave off.
 *  Raising the frame tracker's ceiling to 650-800 Hz measured it but made
 *  octave-up errors on the dev set (against Praat at a 1 kHz ceiling, 10 ms
 *  frames voiced in both: octave-up frames on the stem 29 at 500 Hz, 115 at
 *  650, 267 at 800; syllables within a semitone 40/50 -> 35 / 31). So the
 *  frames stay at 500 Hz and the octave above is decided per slice, from the
 *  voice band (slicePitch). */
export const F0_MIN_HZ = 65;
export const F0_MAX_HZ = 800;
export const F0_FRAME_MAX_HZ = 500;
/** Octave-up test (slicePitch): the voice band's normalized autocorrelation
 *  at half the frame period, over the same at the frame period, median over
 *  the slice's selected frames. A voice really at the higher pitch is
 *  periodic at the shorter lag too, and jitter favours the shorter lag (the
 *  example's "er": 1.13 stem, 1.12 raw; the dev set's "ther", the same word
 *  in the full take: 1.05 / 1.04). A voice at the frame pitch has odd
 *  harmonics there, which cancel at half the period (the dev set's other
 *  syllables with a testable octave: median 0.62, the highest 0.97 / 0.98,
 *  "in" and "hole"). At least OCTAVE_UP_FRAC of the selected frames must be
 *  testable (2 x f0 within F0_MAX_HZ). A ratio within OCTAVE_AMBIG_RATIO of
 *  1, either way, makes the pitch not confident, unless the shorter lag
 *  correlates at OCTAVE_CLEAR_CORR or better (a perfectly periodic tone
 *  reads 1.000 at 0.99, which is no doubt at all). */
export const OCTAVE_UP_RATIO = 0.99;
export const OCTAVE_AMBIG_RATIO = 0.05;
export const OCTAVE_CLEAR_CORR = 0.9;
export const OCTAVE_UP_FRAC = 0.5;
/** The voice band starts at 250 Hz, so for a low voice it holds no first
 *  harmonic, and a vowel whose F1 sits on the second harmonic (a male /i/ or
 *  /u/) is periodic at half the period there too: a 175 Hz voice with F1 at
 *  350 Hz read a confident 350 Hz, and 136 of 810 formant-shaped vowels at
 *  100-230 Hz lost confidence on a correct pitch (review, sweep.mjs). So the
 *  octave test also needs the frame pitch's odd harmonics to be missing:
 *  energy at the odd multiples of the frame f0 over that at the even ones,
 *  below OCTAVE_ODD_MAX_HZ in the pitch signal (which keeps the first
 *  harmonic), median over the tested frames (oddEvenDb). A voice really an
 *  octave above the frames has no odd multiples at all; one at the frame
 *  pitch keeps its first and third harmonics. Measured: the example's "er"
 *  -15.4 dB (stem) / -14.4 (raw); the dev set's "ther" -13.2 / -11.2. The
 *  formant sweep's slices that trip the voice-band ratio: median -0.8 dB,
 *  lowest -9.7 (F1 400 Hz on the second harmonic of 200 Hz with a 50 Hz
 *  bandwidth: H2 is 9.5 dB over H1 there, but the ratio stays at 0.98);
 *  every sweep slice whose ratio reached OCTAVE_UP_RATIO had -5 dB or more.
 *  The dev set's full-take "fuck" (Praat 414 Hz, frames a mix of 207 and
 *  414) reads -9.4 and is right only if doubled, hence -9 and not lower.
 *  The octave goes up only at OCTAVE_ODD_UP_DB or lower; between that and
 *  OCTAVE_ODD_AMBIG_DB the evidence conflicts and the pitch is not
 *  confident; above it the odd harmonics are plainly there and the frame
 *  pitch stands. Sweep: confident and wrong 1 -> 0, correct but not
 *  confident 136 -> 26; dev set and the example unchanged. */
export const OCTAVE_ODD_UP_DB = -9;
export const OCTAVE_ODD_AMBIG_DB = -5;
const OCTAVE_ODD_MAX_HZ = 900;
const OCTAVE_ODD_WIN_S = 0.08;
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
/** A pitch whose slice clearly read the octave above is exempt from the guard
 *  only below this many semitones over the median: half-way between the
 *  guard's threshold and a whole octave. The example's "er" sits 6.9 st over
 *  the median of the stem and 7.6 over that of the raw take. */
export const OCTAVE_EXEMPT_MAX_ST = (OCTAVE_GUARD_ST + 12) / 2;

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
    this._env = { db, dbs, slope, hop: ENV_HOP_S, peakDb: 10 * Math.log10(peak + floor), frames };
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
      lagMin: Math.max(2, Math.floor(rate / F0_FRAME_MAX_HZ)),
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
 * win an octave down), then parabolic refinement. Retuned: F0_MIN_HZ-F0_FRAME_MAX_HZ, 40 ms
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
  P.f0[k] = Math.max(F0_MIN_HZ, Math.min(F0_FRAME_MAX_HZ, rate / (lag + off)));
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
  return voiceBandPeak(band, sr, k, f0, 0).c;
}

/** voiceBandCorr's search, over whole lags within `spread` (a fraction) of
 *  the period (at least one lag either way). Returns the best correlation and
 *  its frequency, parabolically refined. */
function voiceBandPeak(band, sr, k, f0, spread) {
  const win = Math.round(PITCH_WIN_S * sr);
  const a = Math.max(0, Math.round(k * PITCH_HOP_S * sr - win / 2));
  const b = Math.min(band.length, a + win);
  const L = Math.round(sr / f0);
  const w = Math.max(1, Math.round(L * spread));
  const at = (lag) => {
    const end = b - lag;
    if (lag < 1 || end - a < lag) return null;
    let r = 0, e1 = 0, e2 = 0;
    for (let i = a; i < end; i++) {
      const u = band[i], v = band[i + lag];
      r += u * v; e1 += u * u; e2 += v * v;
    }
    const d = Math.sqrt(e1 * e2);
    return d > 1e-20 ? r / d : 0;
  };
  let best = 0, bestLag = 0;
  for (let lag = Math.max(1, L - w); lag <= L + w; lag++) {
    const c = at(lag);
    if (c == null) break;
    if (c > best) { best = c; bestLag = lag; }
  }
  if (!bestLag) return { c: 0, hz: f0 };
  const c0 = at(bestLag - 1), c2 = at(bestLag + 1), den = c0 - 2 * best + c2;
  const off = c0 != null && c2 != null && Math.abs(den) > 1e-12 ? Math.max(-0.5, Math.min(0.5, 0.5 * (c0 - c2) / den)) : 0;
  return { c: best, hz: sr / (bestLag + off) };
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
  const selectedHz = [], selectedK = [];
  for (const k of voiced) if (P.energyDb[k] >= loudest - PITCH_SELECT_DB) { selectedHz.push(P.f0[k]); selectedK.push(k); }
  return { total: Math.max(0, k1 - k0 + 1), voicedHz: voiced.map((k) => P.f0[k]), selectedHz, selectedK, voiceBand };
}

/**
 * A span's pitch frames with the octave above the frame tracker decided for
 * the span as a whole (see OCTAVE_UP_RATIO): voicedFrames, plus `hz` (the
 * selected frames' pitches, each doubled and refined in the voice band when
 * the span is judged an octave up), `octaveRatio` (null when fewer than
 * OCTAVE_UP_FRAC of the selected frames could be tested), `oddDb` (the
 * odd-harmonic check, null unless the ratio came within OCTAVE_AMBIG_RATIO
 * of 1 or above), `octaveUp` and `ambiguous`. Cached per span, so the clip median and the slice's own pitch
 * read the same numbers.
 */
export function slicePitch(mono, sampleRate, start, end) {
  const ctx = clipContext(mono, sampleRate);
  const key = `${start}:${end}`;
  const cache = (ctx._slicePitch ??= new Map());
  const hit = cache.get(key);
  if (hit) return hit;
  const v = voicedFrames(mono, sampleRate, start, end);
  const P = ctx.pitch;
  const ratios = [], his = [], up = new Map();
  for (const k of v.selectedK) {
    if (2 * P.f0[k] > F0_MAX_HZ || !(P.bandCorr[k] > 0)) continue;
    const pk = voiceBandPeak(P.band, P.sr, k, 2 * P.f0[k], 0.05);
    ratios.push(pk.c / P.bandCorr[k]);
    his.push(pk.c);
    up.set(k, pk.hz);
  }
  const testable = v.selectedK.length && ratios.length >= OCTAVE_UP_FRAC * v.selectedK.length;
  const octaveRatio = testable ? median(ratios) : null;
  // The odd-harmonic check costs a few Goertzel sums per frame, so it runs
  // only when the voice band suggests the octave above.
  const close = octaveRatio != null && octaveRatio >= 1 - OCTAVE_AMBIG_RATIO;
  const oddDb = close ? median([...up.keys()].map((k) => oddEvenDb(P, k, P.f0[k]))) : null;
  const octaveUp = close && octaveRatio >= OCTAVE_UP_RATIO && oddDb <= OCTAVE_ODD_UP_DB;
  // A voice periodic at the shorter lag almost to the sample (a synthetic or
  // very steady tone: ratio 1.000, correlation 0.99) is not in doubt. Nor is
  // one whose odd harmonics are plainly there (the frame pitch is right).
  const ambiguous = close && oddDb <= OCTAVE_ODD_AMBIG_DB
    && (octaveUp ? octaveRatio - 1 <= OCTAVE_AMBIG_RATIO && median(his) < OCTAVE_CLEAR_CORR
      : true);
  const hz = octaveUp ? v.selectedK.map((k) => up.get(k) ?? P.f0[k]) : v.selectedHz;
  const out = { ...v, hz, octaveRatio, oddDb, octaveUp, ambiguous };
  if (cache.size > 512) cache.clear();
  cache.set(key, out);
  return out;
}

/** Energy at the odd multiples of f0 over that at the even ones (dB), up
 *  to OCTAVE_ODD_MAX_HZ, in the pitch signal over an 80 ms Hann window
 *  centred on frame k (Goertzel at each multiple). */
function oddEvenDb(P, k, f0) {
  const { x, rate } = P;
  const W = Math.round(OCTAVE_ODD_WIN_S * rate);
  const a = Math.max(0, Math.round(k * PITCH_HOP_S * rate - W / 2));
  const n = Math.min(x.length, a + W) - a;
  if (n < 8 || !(f0 > 0)) return 0;
  const xs = (P._oddBuf && P._oddBuf.length >= n) ? P._oddBuf : (P._oddBuf = new Float64Array(n));
  for (let i = 0; i < n; i++) xs[i] = x[a + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)));
  let odd = 0, even = 0;
  for (let h = 1; h * f0 <= OCTAVE_ODD_MAX_HZ; h++) {
    const cw = 2 * Math.cos(2 * Math.PI * h * f0 / rate);
    let s1 = 0, s2 = 0;
    for (let i = 0; i < n; i++) { const s = xs[i] + cw * s1 - s2; s2 = s1; s1 = s; }
    const p = s1 * s1 + s2 * s2 - cw * s1 * s2;
    if (h & 1) odd += p; else even += p;
  }
  return 10 * Math.log10((odd + 1e-30) / (even + 1e-30));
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

// Vowel candidates (clipVowels). Tuned on the dev set (vox_full, the vox
// stem) and checked against the example clip's acoustic reference; see the
// findAnchor comment for the rule they implement.
const VOICE_RANGE_ST = 9;
const VOWEL_JUMP_ST = 5;
const VOWEL_DIP_DB = 3;
const VOWEL_DIP_REACH_S = 0.02;
const VOWEL_LEVEL_DB = 10;
const VOWEL_BEFORE_S = 0.03;
const VOWEL_AFTER_S = 0.02;
const VOWEL_CLOSE_DB = 10;
const VOWEL_EDGE_S = 0.015;
const VOWEL_LOOKBACK_S = 0.12;
const VOWEL_REACH_S = 0.02;
const VOWEL_REACH_DB = 3;
const VOWEL_MISS_DB = 10;
const VOWEL_MIN_FRAMES = 2; // pitch frames (10 ms) in a vowel

/**
 * The 1 ms steepest rise in [kA, kB] (frames of the band envelope) that leads
 * into sound within ANCHOR_GATE_DB of `peak`, or -1. With `localMax`, only
 * true maxima of the slope count (not a window edge on a longer rise).
 * `anyFallback` returns the steepest rise of any level when none is gated.
 */
function steepestRise(E, kA, kB, kE, peak, anyFallback, localMax = false) {
  const { db, slope } = E;
  const gate = peak - ANCHOR_GATE_DB;
  const look = Math.round(ANCHOR_LOOKAHEAD_S / ENV_HOP_S);
  let bestK = -1, best = 0, anyK = -1, any = 0;
  for (let k = Math.max(1, kA); k <= Math.min(E.frames - 2, kB); k++) {
    const v = slope[k];
    if (v <= 0) continue;
    if (localMax && (v < slope[k - 1] || v < slope[k + 1])) continue;
    if (v > any) { any = v; anyK = k; }
    if (v <= best) continue;
    const kl = Math.min(kE, k + look);
    for (let j = k; j <= kl; j++) if (db[j] >= gate) { best = v; bestK = k; break; }
  }
  return bestK >= 0 ? bestK : anyFallback ? anyK : -1;
}

function maxDb(E, a, b) {
  let m = -Infinity;
  for (let k = Math.max(0, a); k <= Math.min(E.frames - 1, b); k++) if (E.db[k] > m) m = E.db[k];
  return m;
}

/** Sub-frame time of the slope peak at envelope frame k. */
function risePeakTime(E, k) {
  const { slope } = E;
  const s0 = slope[k - 1], s1 = slope[k], s2 = slope[k + 1];
  const den = s0 - 2 * s1 + s2;
  const off = Math.abs(den) > 1e-12 ? Math.max(-0.5, Math.min(0.5, 0.5 * (s0 - s2) / den)) : 0;
  return (k + off) * ENV_HOP_S;
}

/**
 * The clip's vowels, found once per clip so that a slice only chooses among
 * them (a dragged cut cannot move a vowel, only take it in or leave it out).
 *
 * A voice frame is a pitch frame voiced in the voice band (as for the voiced
 * fraction), with such a neighbour, whose pitch lies within VOICE_RANGE_ST of
 * the clip's voice register (voiceRefHz): bleed under a fricative or a burst
 * is often periodic too, but far from the voice (140-190 Hz under the
 * example's /f/, /s/ and /b/ in a 430 Hz voice). Consecutive voice frames
 * form a vowel unless the pitch jumps by VOWEL_JUMP_ST or more between them
 * or the band level dips by VOWEL_DIP_DB under both sides between them
 * (connected syllables stay voiced: "fuck|er", "son of a"). Each vowel's
 * onset is the steepest rise (a true slope maximum) from VOWEL_BEFORE_S
 * before to VOWEL_AFTER_S after its first frame within VOWEL_LEVEL_DB of its
 * peak, or that frame's centre when the level only drifts up there. A pitch
 * frame's 40 ms window is periodic only once the vowel fills a good part of
 * it, so the frame trails the onset; the rise places it to the millisecond.
 * A steeper-than-nothing rise up to VOWEL_LOOKBACK_S earlier (after the
 * previous vowel) that reaches within VOWEL_REACH_DB of the vowel's peak in
 * VOWEL_REACH_S is the onset instead: the voicing registered late, as when
 * music over the voice in a raw mix masks the first periods.
 * @returns {Array<{onset: number, peakDb: number, first: number, last: number}>}
 */
function clipVowels(ctx) {
  if (ctx._vowels) return ctx._vowels;
  const P = ctx.pitch, E = ctx.env;
  const ref = voiceRefHz(ctx);
  const isB = (k) => k >= 0 && k < P.frames && P.f0[k] > 0 && P.corr[k] >= VOICED_CORR && P.bandCorr[k] >= VOICE_BAND_CORR
    && (ref == null || Math.abs(12 * Math.log2(P.f0[k] / ref)) <= VOICE_RANGE_ST);
  const voice = (k) => isB(k) && (isB(k - 1) || isB(k + 1));
  const tE = (k) => Math.max(0, Math.min(E.frames - 1, Math.round(k * PITCH_HOP_S / ENV_HOP_S)));
  const maxIn = (a, b) => { let m = -Infinity; for (let j = Math.max(0, a); j <= Math.min(E.frames - 1, b); j++) if (E.dbs[j] > m) m = E.dbs[j]; return m; };
  const reach = Math.round(VOWEL_DIP_REACH_S / ENV_HOP_S);
  const split = (a, b) => {
    if (Math.abs(12 * Math.log2(P.f0[a] / P.f0[b])) >= VOWEL_JUMP_ST) return true;
    let m = Infinity;
    for (let j = tE(a); j <= tE(b); j++) if (E.dbs[j] < m) m = E.dbs[j];
    return m < Math.min(maxIn(tE(a) - reach, tE(a)), maxIn(tE(b), tE(b) + reach)) - VOWEL_DIP_DB;
  };
  const lvl = (k) => maxIn(tE(k) - 5, tE(k) + 5);
  const runs = [];
  let cur = null;
  for (let k = 0; k < P.frames; k++) {
    if (!voice(k)) { cur = null; continue; }
    if (cur && cur.last === k - 1 && !split(k - 1, k)) cur.last = k;
    else runs.push(cur = { first: k, last: k });
  }
  const out = [];
  let prevLast = -Infinity;
  for (const r of runs) {
    if (r.last - r.first + 1 < VOWEL_MIN_FRAMES) continue;
    let peakDb = -Infinity;
    for (let k = r.first; k <= r.last; k++) peakDb = Math.max(peakDb, lvl(k));
    let kv = r.first;
    while (kv < r.last && lvl(kv) < peakDb - VOWEL_LEVEL_DB) kv++;
    const tv = kv * PITCH_HOP_S;
    const kA = Math.round((tv - VOWEL_BEFORE_S) / ENV_HOP_S), kB = Math.round((tv + VOWEL_AFTER_S) / ENV_HOP_S);
    let kr = steepestRise(E, kA, kB, E.frames - 1, peakDb, false, true);
    // A rise shortly before, straight into the vowel's own level, is its
    // onset: the voicing registered late (music over the voice in a raw mix).
    const kL = Math.max(Math.round((tv - VOWEL_LOOKBACK_S) / ENV_HOP_S), tE(prevLast) + 1);
    const ke = kA - 1 >= kL ? steepestRise(E, kL, kA - 1, E.frames - 1, peakDb, false, true) : -1;
    if (ke >= 0 && maxDb(E, ke, ke + Math.round(VOWEL_REACH_S / ENV_HOP_S)) >= peakDb - VOWEL_REACH_DB) kr = ke;
    out.push({ onset: kr >= 0 ? risePeakTime(E, kr) : tv, peakDb, first: r.first * PITCH_HOP_S, last: r.last * PITCH_HOP_S });
    prevLast = r.last;
  }
  ctx._vowels = out;
  return out;
}

/** The clip's voice register: median pitch of its voice-band voiced frames
 *  (cached). */
function voiceRefHz(ctx) {
  if (ctx._voiceRef !== undefined) return ctx._voiceRef;
  const P = ctx.pitch;
  const hz = [];
  for (let k = 0; k < P.frames; k++) {
    pitchFrame(P, k);
    if (P.f0[k] > 0 && P.corr[k] >= VOICED_CORR && P.bandCorr[k] >= VOICE_BAND_CORR) hz.push(P.f0[k]);
  }
  ctx._voiceRef = hz.length >= 5 ? median(hz) : null;
  return ctx._voiceRef;
}

/**
 * Anchor: the vowel onset (spec "Anchor", owner's decision 2026-12-18),
 * searched in [start, start + 0.6 * (end - start)].
 *
 * The anchor is the onset of the first of the clip's vowels (clipVowels)
 * whose onset lies in that window and whose peak is within VOWEL_CLOSE_DB of
 * the loudest such vowel's (a murmured /m/ before "moth" is a quiet vowel of
 * its own; "bitch" breaks into several loud pieces, the first of which is its
 * vowel). An onset up to VOWEL_EDGE_S before the start counts, clamped to the
 * start: a cut placed just inside a connected vowel ("of", "a"). A vowel more
 * than VOWEL_MISS_DB under the window's loudest band level is not what is
 * heard there (in a raw mix the music can hide the voicing of the loud
 * vowel), and the rise rule below decides. With no vowel onset in the window
 * but a cut inside a vowel that is still within VOWEL_LEVEL_DB of its peak at
 * the cut, the anchor is the start (the syllable's vowel begins at the cut).
 * With no vowel in the window (whispered or unvoiced slices, or a raw mix whose music
 * masks the voice) it falls back to the steepest rise of the 250-3500 Hz
 * band envelope (6 ms smoothing, dB) that leads into sound within
 * ANCHOR_GATE_DB of the slice's loudest point, then the steepest rise of
 * any level, then the start.
 *
 * Why not the plain steepest rise (spec step 4's wording): a fricative, a
 * stop burst or a noise hit can out-rise the vowel behind it, and connected
 * syllables have no rise at their vowel. Against the acoustic reference for
 * the example clip (.smoke/accept/m2-truth/truth.json) the steepest rise was
 * 62 ms early on "son" (Demucs residue of a hammer hit), 42 ms early on
 * "bitch" (its /b/ burst) and 33 / 43 ms late on "of" / "a"; the vowel onset
 * is within 11 ms on all eight.
 *
 * The vowels are fixed per clip, so a dragged cut moves the anchor only when
 * a vowel onset enters or leaves the window (or, rarely, a louder vowel
 * entering the window disqualifies a quiet one).
 */
export function findAnchor(mono, sampleRate, start, end) {
  const ctx = clipContext(mono, sampleRate);
  const E = ctx.env;
  const { db, frames } = E;
  const toK = (t) => Math.max(1, Math.min(frames - 2, Math.round(t / ENV_HOP_S)));
  const wEnd = start + 0.6 * (end - start);
  const clamp = (t) => Math.max(start, Math.min(t, wEnd, end - 1 / sampleRate));
  const kS = toK(start), kE = Math.max(kS, toK(end) - 1);
  const kW = Math.max(kS, Math.min(kE, toK(wEnd)));
  let peak = -Infinity;
  for (let k = kS; k <= kE; k++) if (db[k] > peak) peak = db[k];
  const vowels = clipVowels(ctx);
  const inWin = vowels.filter((v) => v.onset >= start - VOWEL_EDGE_S && v.onset <= wEnd);
  // The window's own loudness: a vowel far quieter than the sound in the
  // window is not what is heard there (a murmur before a masked vowel).
  const winDb = maxDb(E, kS, kW);
  if (inWin.length) {
    const top = Math.max(...inWin.map((v) => v.peakDb));
    const v = inWin.find((x) => x.peakDb >= top - VOWEL_CLOSE_DB);
    if (v.peakDb >= winDb - VOWEL_MISS_DB) return clamp(v.onset);
  } else {
    // A cut inside a connected vowel ("son|of", "of|a" stay voiced and loud
    // across the cut): the syllable's vowel starts at the cut. A vowel onset
    // in the window wins over this (above): on the dev set's dip cuts that
    // fall in a loud connected vowel ("nail|go", "the|hole", "you're|a",
    // "fuck|ing") the later onset is the syllable's, 31-197 ms after the cut.
    // The example's proposed "of a" slice is the exception (anchored on "a",
    // 93 ms after "of"), and no level cue separates it from those.
    const at = vowels.find((v) => v.onset < start && v.last >= start);
    if (at && maxDb(E, kS, Math.min(kE, kS + 10)) >= at.peakDb - VOWEL_LEVEL_DB) return start;
  }
  // A vowel that starts just after the window and is the loudest sound in
  // the slice is its vowel; the window cannot reach it, so the anchor is
  // the window's end, as close as the contract allows (a shortened "son"
  // keeps its anchor next to its vowel rather than jumping 65 ms back to the
  // burst before it).
  const after = vowels.find((v) => v.onset > wEnd && v.onset < end);
  if (after && !inWin.length && after.peakDb >= peak - VOWEL_CLOSE_DB) return clamp(wEnd);
  const k = steepestRise(E, kS, kW, kE, peak, true);
  if (k < 0) return start;
  // Millisecond rounding and the parabolic offset can each step up to half a
  // frame past the search window; the contract's window is exact.
  return clamp(risePeakTime(E, k));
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
 * `octave_up` is true when the slice's own octave test clearly put its pitch
 * an octave above the frame tracker's reading (see slicePitch); the octave
 * guard does not fold such a pitch back down (pass it as the guard's
 * `clearUp`).
 * @returns {{anchor: number, f0_hz: number|null, f0_confident: boolean, voiced: number, loudness_db: number, octave_up: boolean}}
 */
export function measureSlice(mono, sampleRate, { start, end }) {
  if (!(end > start)) throw new RangeError(`slice end (${end}) must be after start (${start})`);
  const anchor = findAnchor(mono, sampleRate, start, end);
  const { total, hz, voiceBand, ambiguous, octaveUp } = slicePitch(mono, sampleRate, start, end);
  const voiced = total ? voiceBand / total : 0;
  // No frame periodic in the voice band means no voice to take a pitch from
  // (the stem's /ch/ read a confident 117 Hz off the bleed under it).
  const f0 = voiceBand ? median(hz) : null;
  return {
    anchor,
    f0_hz: f0,
    // A median of one or two frames is a guess, and frames that disagree by
    // more than a few semitones mean the median is picking between guesses.
    // A close octave-up test means the octave itself is a guess.
    // The octave guard may revoke this later.
    f0_confident: f0 != null && hz.length >= 3 && spreadSt(hz) <= CONFIDENT_IQR_ST && !ambiguous,
    voiced,
    loudness_db: loudnessDb(mono, sampleRate, start, end),
    octave_up: !!(f0 != null && octaveUp && !ambiguous),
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
    const v = slicePitch(mono, sampleRate, s.start, s.end);
    if (v.voiceBand) for (const hz of v.hz) all.push(hz);
  }
  return median(all);
}

/**
 * Octave guard (spec step 5): a measured pitch more than 7 semitones from the
 * clip median is folded by whole octaves to the octave nearest the median and
 * marked low-confidence. Typed pitches (f0_manual) are left alone, and so
 * is a pitch above the median whose slice's own octave test clearly read the
 * upper octave (`clearUp[i]`, measureSlice's `octave_up`): that test is the
 * stronger evidence. The example's "er" of "mother" is a 640 Hz yelp in a
 * 430 Hz voice (Praat agrees with a 1 kHz ceiling), 7 semitones above the
 * median; folding it would put it at 320 Hz, the very octave error the slice
 * test rejected. The exemption stops at OCTAVE_EXEMPT_MAX_ST (9.5 st): a
 * clear octave-up reading a whole octave over the median folds like any other.
 * Mutates the syllables in place and returns the same array.
 * @param {Array<{f0_hz: number|null, f0_confident?: boolean, f0_manual?: boolean}>} syllables
 * @param {number} medianHz
 * @param {ArrayLike<boolean>} [clearUp] per syllable, from measureSlice's `octave_up`
 */
export function octaveGuard(syllables, medianHz, clearUp = null) {
  if (!(medianHz > 0)) return syllables;
  for (let i = 0; i < syllables.length; i++) {
    const s = syllables[i];
    if (!s || s.f0_manual || !(s.f0_hz > 0)) continue;
    const d = 12 * Math.log2(s.f0_hz / medianHz);
    if (Math.abs(d) <= OCTAVE_GUARD_ST) continue;
    // Nearer the guard's threshold than a whole octave: a clear octave-up
    // reading 12 semitones over the median is the classic octave error, and
    // the guard still folds it.
    if (d > 0 && d < OCTAVE_EXEMPT_MAX_ST && clearUp?.[i]) continue;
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
