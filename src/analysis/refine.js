// Beat-grid fitting against the recording's own onsets, in two steps.
//
// 1. relockBeats: a drift correction of the whole grid (an addition to the
//    contract, which only asks for step 2). midio-pixel's drift-aware bar
//    grid walks each 20 s window with that window's own beat period, and only
//    re-anchors its phase where the window's phase evidence is confident. On
//    real mastered music a few milliseconds of period bias per beat then
//    accumulates unchecked: on Hyrule Castle the grid is within ~30 ms of the
//    beats for 80 s and ~280 ms early by 150 s, which no +/-30 ms refinement
//    can repair. The re-lock keeps midio's beat count, tempo, downbeats and
//    phase choice; it only follows the beat's onset peak as it slides away
//    from the grid, so it corrects drift and nothing else. A louder onset
//    class elsewhere in the beat (swung off-beats, anticipations, a skank)
//    can never pull it: the grid may only move away from midio's phase in
//    small steps that each land on an onset peak. Through a stretch with no
//    onsets at all (a break, a held pad) it takes the line between the
//    locked windows either side, so midio's period bias does not keep
//    accumulating where nothing can correct it.
//
// 2. refineBeats: the spec's sub-beat refinement. Each beat moves to the
//    strongest onset-envelope peak within +/-30 ms when that peak is clear
//    against its neighbourhood, and stays put otherwise (a sustained pad has
//    no onset to move to).
//
// Why a new envelope: midio-pixel's onset envelope runs at ~86 Hz (11.6 ms
// frames), so a +/-30 ms search sees about five frames. Here a log-band
// spectral flux is computed at a ~2.9 ms hop. A rise in decibels is
// level-free, so a quiet intro's onsets count as much as a loud chorus's;
// the silence floor under it is one level for the whole song, so a faded
// passage's noise cannot pass for onsets. Channel powers are summed rather
// than samples, so an out-of-phase stereo source cannot cancel itself.
import { createFft } from '../../vendor/songprint-fable/src/dsp.js';

/** Envelope and gate defaults for the +/-30 ms refinement. */
export const REFINE_DEFAULTS = Object.freeze({
  windowMs: 30,
  /** Envelope hop; the contract asks for 2-5 ms. */
  hopMs: 2.9,
  /** Analysis window, rounded to a power of two in samples (512 at 44.1 and
   *  48 kHz): short enough not to smear an attack across the search window. */
  fftMs: 11.6,
  /** Difference lag in frames: the rise is measured against this far back. */
  lag: 2,
  /** The log flux peaks as an attack enters the window, a fixed fraction of
   *  the window early (calibrated on clicks, noise bursts, plucks and kicks:
   *  3.5-4.5 ms at 11.6 ms). Added back to every refined time. */
  biasFrac: 0.34,
  /** Neighbourhood (each side) the peak's prominence is judged against;
   *  shrinks to 0.45 beat at fast tempi. */
  contextMs: 150,
  /** Gate: the peak's mean band rise must reach this many dB... */
  minRiseDb: 1.0,
  /** ...stand this many MADs above the neighbourhood median (the contract's
   *  peak-against-median threshold)... */
  madK: 9,
  /** ...and be broadband: this fraction of bands rising by `supportDb`. A
   *  pad's partials beating inside a band swing a few bands only. */
  minSupport: 0.25,
  supportDb: 1.0,
  /** Band energies this far below the song's mean band energy count as
   *  silence, so noise in an empty band cannot fake a rise. */
  floorDb: -45,
  bandsPerOctave: 3,
  /** Bands narrower than this many FFT bins are merged upward: a one-bin band
   *  under two partials beats by 15-20 dB on a steady chord. */
  minBandBins: 2,
  loHz: 40,
  hiHz: 16000,
  /** Refined beats never come closer than this to their neighbours. */
  minGapMs: 40,
});

/** Defaults for the whole-grid drift correction. */
export const RELOCK_DEFAULTS = Object.freeze({
  /** Coarser and longer-lagged than the refinement envelope: the re-lock
   *  needs a robust beat-level read, not attack precision. */
  hopMs: 5.8,
  fftMs: 23,
  lag: 2,
  biasFrac: 0.34,
  /** Smoothing of the envelope before scoring (Hann, full width). Soft
   *  orchestral attacks spread their rise over tens of milliseconds. */
  smoothMs: 30,
  /** Beats per scoring window, and the hop between windows. */
  windowBeats: 8,
  hopBeats: 4,
  /** Offsets searched, in beats either side; under half a beat so no beat
   *  can be re-assigned to its neighbour (downbeats stay downbeats). */
  maxOffsetBeats: 0.45,
  offsetSteps: 72,
  /** Where the path may start: around midio's own phase, inside the
   *  smallest common subdivision (a 16th is 0.25 beat away). */
  startRadiusBeats: 0.12,
  /** Fastest drift followed, in beats per window hop (4 beats): 1.25% of a
   *  period per beat, several times Hyrule Castle's worst. */
  maxStepBeats: 0.05,
  /** An offset is on a peak when it holds the window's largest score within
   *  this many beats... */
  peakRadiusBeats: 0.06,
  /** ...and its score rises this share of the window's median-to-max range
   *  above the median (smaller rises count proportionally less). */
  peakProminence: 0.3,
  /** Sharpness of the on-peak weight on a peak's flanks. */
  peakPower: 4,
  /** Place each locked window's offset at the vertex of the onset peak its
   *  path state sits on (subStepOffsets) instead of on the offset grid. */
  subStep: true,
  /** Evidence (0-1) needed at the destination of any step away from midio's
   *  phase: the grid moves away only by riding an onset peak. */
  minMoveEvidence: 0.35,
  /** Windows with less evidence than this (next to none: the path there
   *  only carries its last offset on) take the line between the windows with
   *  evidence around them (bridgeGaps). 0 turns bridging off. */
  bridgeEvidence: 0.1,
  /** Cost per beat of offset change for steps up to maxStepBeats... */
  changeCost: 2,
  /** ...and of any larger change, which is only allowed back toward midio's
   *  phase (where its grid re-anchored after a drift). */
  jumpCost: 3,
  /** A move of midio's own grid against its steady beat between two windows
   *  (a re-anchor) of at least this many beats may be followed at no cost
   *  (reanchorSteps). 0 turns it off. */
  reanchorMinBeats: 0.05,
  /** Cost per beat of offset per window: where the evidence is equal, midio's
   *  phase wins. */
  zeroPrior: 0.1,
  floorDb: -45,
  bandsPerOctave: 2,
  minBandBins: 2,
  loHz: 40,
  hiHz: 16000,
});

function pow2Near(n) { return 2 ** Math.max(5, Math.round(Math.log2(Math.max(32, n)))); }

/** Log-spaced band edges in FFT bins. Edges closer than `minBandBins` are
 *  skipped, so low bands widen instead of collapsing to a single bin. */
export function bandBins(sampleRate, fftSize, { loHz, hiHz, bandsPerOctave, minBandBins = 1 }) {
  const binHz = sampleRate / fftSize;
  const top = Math.min(hiHz, sampleRate / 2 - binHz);
  const count = Math.max(1, Math.round(Math.log2(top / loHz) * bandsPerOctave));
  const edges = [];
  for (let i = 0; i <= count; i++) {
    const bin = Math.max(1, Math.round((loHz * 2 ** (i / bandsPerOctave)) / binHz));
    if (!edges.length || bin - edges[edges.length - 1] >= minBandBins) edges.push(bin);
  }
  const last = Math.min(fftSize / 2, Math.round(top / binHz));
  if (last > edges[edges.length - 1]) {
    if (last - edges[edges.length - 1] >= minBandBins || edges.length < 2) edges.push(last);
    else edges[edges.length - 1] = last;
  }
  if (edges.length < 2) edges.push(edges[0] + 1);
  return Int32Array.from(edges);
}

/**
 * Reusable analysis state for one buffer: FFT plan, window, band layout and
 * scratch arrays, so the per-frame loop allocates nothing.
 */
export function createOnsetAnalyzer(channels, sampleRate, opts = {}) {
  const o = { ...REFINE_DEFAULTS, ...opts };
  const N = pow2Near((o.fftMs / 1000) * sampleRate);
  const hop = Math.max(1, Math.round((o.hopMs / 1000) * sampleRate));
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / N);
  const edges = bandBins(sampleRate, N, o);
  const chans = channels.filter((c) => c && c.length);
  const length = chans.reduce((m, c) => Math.min(m, c.length), Infinity);
  return {
    o, N, hop, fft: createFft(N), win, edges, nb: edges.length - 1, sampleRate,
    chans, length: Number.isFinite(length) ? length : 0,
    re: new Float64Array(N), im: new Float64Array(N),
    hopSec: hop / sampleRate,
    lagSec: (o.lag * hop) / sampleRate,
    biasSec: (o.biasFrac * N) / sampleRate,
  };
}

/**
 * Band powers of the frame centred on sample `center`, into `out`. Channels
 * are paired into one complex FFT (left real, right imaginary) and separated
 * by symmetry, which halves the FFT count: |L_k|^2 + |R_k|^2 =
 * (|Z_k|^2 + |Z_{N-k}|^2) / 2. A lone channel gives |X_k|^2 the same way.
 */
function framePowers(A, center, out, offset) {
  const { N, win, re, im, fft, edges, nb, chans, length } = A;
  for (let band = 0; band < nb; band++) out[offset + band] = 0;
  const start = center - (N >> 1);
  const i0 = Math.max(0, -start), i1 = Math.min(N, length - start);
  for (let c = 0; c < chans.length; c += 2) {
    const a = chans[c], b = chans[c + 1];
    re.fill(0); im.fill(0);
    for (let i = i0; i < i1; i++) re[i] = a[start + i] * win[i];
    if (b) for (let i = i0; i < i1; i++) im[i] = b[start + i] * win[i];
    fft(re, im);
    for (let band = 0; band < nb; band++) {
      let sum = 0;
      for (let k = edges[band], e = edges[band + 1]; k < e; k++) {
        const j = N - k;
        sum += re[k] * re[k] + im[k] * im[k] + re[j] * re[j] + im[j] * im[j];
      }
      out[offset + band] += 0.5 * sum;
    }
  }
}

/** Band powers of frames `f0 .. f0 + count - 1` of an envelope whose first
 *  difference frame describes time `t0` (see onsetEnvelope), into `out`,
 *  which holds (frames + lag) x nb values for the whole envelope. */
function fillPowers(A, t0, f0, count, out) {
  const { nb, sampleRate, o, hopSec } = A;
  // Frame f's difference spans centres (c - lag*hop, c); its peak sits at the
  // lag midpoint, biasSec early.
  const firstCenter = t0 + A.lagSec / 2 - A.biasSec - o.lag * hopSec;
  for (let f = f0, e = f0 + count; f < e; f++) {
    framePowers(A, Math.round((firstCenter + f * hopSec) * sampleRate), out, f * nb);
  }
}

function meanOf(x) {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i];
  return x.length ? s / x.length : 0;
}

/** Band powers -> envelope (in place: `powers` becomes decibels). */
function fluxFromPowers(A, powers, frames, refPower, support) {
  const { nb, o } = A;
  const floor = Math.max(1e-20, refPower * 10 ** (o.floorDb / 10));
  for (let i = 0; i < powers.length; i++) powers[i] = 10 * Math.log10(powers[i] + floor);
  const env = new Float64Array(frames);
  const sDb = o.supportDb ?? 1;
  for (let f = 0; f < frames; f++) {
    const cur = (f + o.lag) * nb, prev = f * nb;
    let s = 0, n = 0;
    for (let b = 0; b < nb; b++) {
      const d = powers[cur + b] - powers[prev + b];
      if (d > 0) { s += d; if (d >= sDb) n++; }
    }
    env[f] = s / nb;
    if (support) support[f] = n / nb;
  }
  return env;
}

/**
 * The song's mean band power, the reference the silence floor hangs from,
 * estimated from up to `maxFrames` frames spread evenly over the audio (one
 * level for the whole song, so a fade-out does not lower its own floor).
 */
export function referencePower(A, maxFrames = 2048) {
  if (!A.length) return 0;
  const count = Math.max(1, Math.min(maxFrames, Math.floor(A.length / A.hop)));
  const step = A.length / count;
  const out = new Float64Array(A.nb);
  let sum = 0;
  for (let i = 0; i < count; i++) {
    framePowers(A, Math.round((i + 0.5) * step), out, 0);
    for (let b = 0; b < A.nb; b++) sum += out[b];
  }
  return sum / (count * A.nb);
}

/**
 * Onset envelope over `frames` frames: the mean over bands of the positive
 * rise in band level (dB) against the frame `lag` hops earlier. Frame f
 * describes the moment t0 + f*hop (the bias and the lag midpoint are folded
 * in, so a click at time T peaks at the frame nearest T).
 * @param {object} [into] optional `{ support: Float64Array(frames) }` that
 *   receives the fraction of bands rising by `supportDb` at each frame, and
 *   `refPower`, the band power the silence floor is relative to (default: the
 *   mean over these frames; pass referencePower(A) for a song-wide floor)
 * @returns {Float64Array}
 */
export function onsetEnvelope(A, t0, frames, into = null) {
  const powers = new Float64Array((frames + A.o.lag) * A.nb);
  fillPowers(A, t0, 0, frames + A.o.lag, powers);
  const ref = into?.refPower > 0 ? into.refPower : meanOf(powers);
  return fluxFromPowers(A, powers, frames, ref, into?.support || null);
}

function median(arr) {
  const s = Float64Array.from(arr).sort();
  const n = s.length;
  return n ? (n & 1 ? s[n >> 1] : 0.5 * (s[(n >> 1) - 1] + s[n >> 1])) : 0;
}

/**
 * Where the onset nearest to the beat is, if there is a clear one.
 * @returns {{deltaSec: number, peak: number, clear: boolean, reason: string}}
 */
export function refineOne(A, beatSec, { periodSec = null, refPower = 0 } = {}) {
  const { o, hopSec } = A;
  // The prominence context shrinks at fast tempi so it never reaches far
  // into a neighbouring beat's own onset.
  const ctxSec = Math.max(o.windowMs / 1000 + 4 * hopSec,
    Math.min(o.contextMs / 1000, periodSec ? 0.45 * periodSec : Infinity));
  const half = Math.ceil(ctxSec / hopSec);
  const frames = 2 * half + 1;
  const support = new Float64Array(frames);
  const env = onsetEnvelope(A, beatSec - half * hopSec, frames, { support, refPower });
  const reach = Math.floor(o.windowMs / 1000 / hopSec + 1e-9);
  let best = -1, peak = 0;
  for (let f = Math.max(1, half - reach); f <= Math.min(frames - 2, half + reach); f++) {
    const v = env[f];
    // An interior local maximum only: a value at the window's edge that is
    // still climbing belongs to an onset outside the window.
    if (v > env[f - 1] && v >= env[f + 1] && v > peak) { peak = v; best = f; }
  }
  if (best < 0) return { deltaSec: 0, peak: 0, clear: false, reason: 'no-peak' };
  if (peak < o.minRiseDb) return { deltaSec: 0, peak, clear: false, reason: 'weak' };
  // The neighbourhood only supplies the statistic the peak must stand out
  // from; a louder onset outside the +/-windowMs span does not stop the move.
  const med = median(env);
  const dev = new Float64Array(frames);
  for (let f = 0; f < frames; f++) dev[f] = Math.abs(env[f] - med);
  const mad = median(dev);
  if (peak < med + o.madK * Math.max(mad, 0.05)) return { deltaSec: 0, peak, clear: false, reason: 'not-prominent' };
  if (support[best] < o.minSupport) return { deltaSec: 0, peak, clear: false, reason: 'narrowband' };
  // Parabolic interpolation puts the peak between frames.
  const a = env[best - 1], b = env[best], c = env[best + 1];
  const den = a - 2 * b + c;
  const frac = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
  const lim = o.windowMs / 1000;
  const deltaSec = Math.max(-lim, Math.min(lim, (best + frac - half) * hopSec));
  return { deltaSec, peak, clear: true, reason: 'clear' };
}

function* refineSteps(beatTimesSec, channels, sampleRate, opts) {
  const n = beatTimesSec.length;
  const times = new Float64Array(n);
  const clear = new Uint8Array(n);
  const peaks = new Float64Array(n);
  const reasons = {};
  for (let i = 0; i < n; i++) times[i] = beatTimesSec[i];
  const A = createOnsetAnalyzer(channels, sampleRate, opts);
  const hopMs = (A.hop / sampleRate) * 1000;
  if (A.length && A.chans.length && n) {
    const refPower = referencePower(A);
    yield;
    for (let i = 0; i < n; i++) {
      const t = beatTimesSec[i];
      const prev = i > 0 ? t - beatTimesSec[i - 1] : Infinity;
      const next = i + 1 < n ? beatTimesSec[i + 1] - t : Infinity;
      const period = Math.min(prev, next);
      const r = refineOne(A, t, { periodSec: Number.isFinite(period) ? period : null, refPower });
      peaks[i] = r.peak;
      reasons[r.reason] = (reasons[r.reason] || 0) + 1;
      if (r.clear) { clear[i] = 1; times[i] = t + r.deltaSec; }
      if ((i & 7) === 7) yield;
    }
    // The grid must stay strictly increasing (BeatGrid refuses otherwise).
    // With +/-30 ms moves that only matters for a grid denser than ~16 beats
    // a second, but a move that would cross or crowd a neighbour is undone.
    const minGap = A.o.minGapMs / 1000;
    for (let i = 1; i < n; i++) {
      if (times[i] - times[i - 1] < minGap) {
        times[i] = beatTimesSec[i]; clear[i] = 0;
        if (times[i] - times[i - 1] < minGap) { times[i - 1] = beatTimesSec[i - 1]; clear[i - 1] = 0; }
      }
    }
  }
  return { times, clear, peaks, reasons, hopMs, original: beatTimesSec };
}

function finishRefine(res) {
  const n = res.times.length;
  const moved = new Array(n);
  const deltas = [];
  for (let i = 0; i < n; i++) {
    moved[i] = Math.round((res.times[i] - res.original[i]) * 1e5) / 100;
    if (res.clear[i]) deltas.push(Math.abs(moved[i]));
  }
  deltas.sort((a, b) => a - b);
  return {
    times: Array.from(res.times),
    moved,
    clear: Array.from(res.clear, (v) => v === 1),
    peaks: Array.from(res.peaks, (v) => Math.round(v * 100) / 100),
    stats: {
      beats: n,
      moved: deltas.length,
      medianAbsMs: median(deltas),
      p90AbsMs: deltas.length ? deltas[Math.min(deltas.length - 1, Math.floor(0.9 * deltas.length))] : 0,
      hopMs: res.hopMs,
      reasons: res.reasons,
    },
  };
}

/**
 * Refine beats to their onset peaks within +/-`windowMs`.
 * @param {ArrayLike<number>} beatTimesSec ascending beat times
 * @param {Float32Array[]} channels decoded audio
 * @param {number} sampleRate
 * @param {object} [opts] REFINE_DEFAULTS overrides (`windowMs` is the contract's)
 * @returns {{times: number[], moved: number[], clear: boolean[], peaks: number[], stats: object}}
 *   aligned with the input: `moved[i]` is beat i's shift in ms (0 when it had
 *   no clear onset and stayed), `clear[i]` whether a clear onset was found.
 */
export function refineBeats(beatTimesSec, channels, sampleRate, opts = {}) {
  return finishRefine(drain(refineSteps(beatTimesSec, channels, sampleRate, opts)));
}

/** refineBeats, yielding through `maybeYield()` between groups of beats so a
 *  browser main thread keeps drawing. */
export async function refineBeatsAsync(beatTimesSec, channels, sampleRate, opts = {}, { maybeYield = null, signal = null } = {}) {
  return finishRefine(await drainAsync(refineSteps(beatTimesSec, channels, sampleRate, opts), maybeYield, signal));
}

function drain(it) {
  let step = it.next();
  while (!step.done) step = it.next();
  return step.value;
}

async function drainAsync(it, maybeYield, signal) {
  let step = it.next();
  while (!step.done) {
    if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
    if (maybeYield) await maybeYield();
    step = it.next();
  }
  return step.value;
}

function* relockSteps(beatTimesSec, channels, sampleRate, opts) {
  const o = { ...RELOCK_DEFAULTS, ...opts };
  const n = beatTimesSec.length;
  const B = Float64Array.from(beatTimesSec);
  const identity = { times: Array.from(B), offsetsBeats: new Array(n).fill(0), windows: [], hopMs: o.hopMs };
  if (n < Math.max(4, o.windowBeats)) return identity;
  const A = createOnsetAnalyzer(channels, sampleRate, o);
  if (!A.length || !A.chans.length) return identity;

  // One envelope over the span the offsets can reach. Band powers are filled
  // in chunks (a cooperative caller yields between them), then the song-wide
  // mean sets one silence floor for every frame.
  const period = (i) => (i + 1 < n ? B[i + 1] - B[i] : B[i] - B[i - 1]);
  const t0 = Math.max(0, B[0] - o.maxOffsetBeats * period(0) - 0.1);
  const t1 = B[n - 1] + o.maxOffsetBeats * period(n - 1) + 0.1;
  const frames = Math.max(1, Math.ceil((t1 - t0) / A.hopSec) + 1);
  const total = frames + A.o.lag;
  const powers = new Float64Array(total * A.nb);
  // ~10 ms of FFTs per piece.
  const CHUNK = 512;
  for (let f = 0; f < total; f += CHUNK) {
    fillPowers(A, t0, f, Math.min(CHUNK, total - f), powers);
    yield;
  }
  const env = fluxFromPowers(A, powers, frames, meanOf(powers), null);
  const smooth = smoothHann(env, Math.max(1, Math.round(o.smoothMs / 1000 / A.hopSec)));
  const at = (t) => {
    const x = (t - t0) / A.hopSec;
    if (x <= 0) return smooth[0];
    if (x >= frames - 1) return smooth[frames - 1];
    const i = Math.floor(x), fr = x - i;
    return smooth[i] + fr * (smooth[i + 1] - smooth[i]);
  };

  // Raw scores per window and offset: the smoothed envelope summed over the
  // window's beats, each shifted by the offset times its own period.
  const S = o.offsetSteps;
  const K = 2 * S + 1;
  const offsets = new Float64Array(K);
  for (let s = -S; s <= S; s++) offsets[s + S] = (s / S) * o.maxOffsetBeats;
  const starts = [];
  for (let w = 0; w + o.windowBeats <= n || (w < n && !starts.length); w += o.hopBeats) starts.push(w);
  if (starts.at(-1) + o.windowBeats < n) starts.push(Math.max(0, n - o.windowBeats));
  const W = starts.length;
  const raw = new Float64Array(W * K);
  for (let w = 0; w < W; w++) {
    const a = starts[w], b = Math.min(n, a + o.windowBeats);
    for (let k = 0; k < K; k++) {
      let s = 0;
      for (let i = a; i < b; i++) s += at(B[i] + offsets[k] * period(i));
      raw[w * K + k] = s;
    }
    if ((w & 15) === 15) yield;
  }
  const ev = peakEvidence(raw, W, K, o);

  // Constrained Viterbi over windows. Steps toward offset 0 (midio's phase)
  // are always allowed; a step away from it must be small and land on an
  // onset peak, so the path can follow a peak that slides away from the grid
  // but can never walk through a valley to a different onset. A window with
  // no onset to speak of (a break, a pad) has no valley to cross: there the
  // path may drift by small steps either way, so midio's period bias through
  // a long gap does not leave the grid stranded, more than one step from the
  // onsets, when they return.
  const blank = new Uint8Array(W);
  for (let w = 0; w < W; w++) {
    let top = 0;
    for (let k = 0; k < K; k++) if (ev[w * K + k] > top) top = ev[w * K + k];
    blank[w] = top < o.bridgeEvidence ? 1 : 0;
  }
  const step = o.maxOffsetBeats / S;
  const maxStep = Math.max(1, Math.round(o.maxStepBeats / step));
  const centres = starts.map((a) => a + (Math.min(n, a + o.windowBeats) - 1 - a) / 2);
  const follow = reanchorSteps(B, centres, step, o.reanchorMinBeats);
  const startMax = Math.round(o.startRadiusBeats / step);
  const prior = (k) => o.zeroPrior * Math.abs(offsets[k]);
  let cost = new Float64Array(K), next = new Float64Array(K);
  const farther = new Float64Array(S + 2); // best cost among states with |s| >= m
  const farArg = new Int32Array(S + 2);
  const back = new Int32Array(W * K);
  for (let k = 0; k < K; k++) cost[k] = Math.abs(k - S) <= startMax ? ev[k] - prior(k) : -Infinity;
  for (let w = 1; w < W; w++) {
    farther[S + 1] = -Infinity; farArg[S + 1] = S;
    for (let m = S; m >= 0; m--) {
      let v = farther[m + 1], arg = farArg[m + 1];
      if (cost[S + m] > v) { v = cost[S + m]; arg = S + m; }
      if (cost[S - m] > v) { v = cost[S - m]; arg = S - m; }
      farther[m] = v; farArg[m] = arg;
    }
    const e = w * K;
    for (let k = 0; k < K; k++) {
      const mk = Math.abs(k - S);
      const canMoveAway = blank[w] === 1 || ev[e + k] >= o.minMoveEvidence;
      let best = -Infinity, arg = k;
      for (let j = Math.max(0, k - maxStep), j1 = Math.min(K - 1, k + maxStep); j <= j1; j++) {
        if (cost[j] === -Infinity) continue;
        if (mk > Math.abs(j - S) && !canMoveAway) continue;
        const v = cost[j] - o.changeCost * Math.abs(k - j) * step;
        if (v > best) { best = v; arg = j; }
      }
      // Where midio's own grid re-anchored between the two windows, the
      // offset that keeps the same audio position moved by `d` steps: the
      // path may follow that move as cheaply as standing still. Moving away
      // from midio's phase beyond it still needs evidence.
      const d = follow[w];
      if (d !== 0) {
        for (let j = Math.max(0, k - d - maxStep), j1 = Math.min(K - 1, k - d + maxStep); j <= j1; j++) {
          if (cost[j] === -Infinity) continue;
          if (mk > Math.abs(j + d - S) && !canMoveAway) continue;
          const v = cost[j] - o.changeCost * Math.abs(k - j - d) * step;
          if (v > best) { best = v; arg = j; }
        }
      }
      // A jump of any size back toward midio's phase.
      if (mk < S && farther[mk + 1] - o.jumpCost > best) { best = farther[mk + 1] - o.jumpCost; arg = farArg[mk + 1]; }
      next[k] = best + ev[e + k] - prior(k);
      back[e + k] = arg;
    }
    [cost, next] = [next, cost];
    if ((w & 63) === 63) yield;
  }
  let k = S;
  for (let j = 0; j < K; j++) if (cost[j] > cost[k] + 1e-9) k = j;
  const path = new Int32Array(W);
  for (let w = W - 1; w >= 0; w--) { path[w] = k; if (w > 0) k = back[w * K + k]; }

  // Each window's offset belongs to its centre; beats interpolate between
  // window centres and hold the end values beyond them.
  const pathOff = Float64Array.from(path, (p) => offsets[p]);
  if (o.subStep) subStepOffsets(pathOff, path, raw, ev, K, step, o.bridgeEvidence);
  const pathEv = Float64Array.from(path, (p, i) => ev[i * K + p]);
  const off = o.bridgeEvidence > 0 ? bridgeGaps(pathOff, pathEv, centres, o.bridgeEvidence) : pathOff;
  const offsetsBeats = new Array(n);
  let w = 0;
  for (let i = 0; i < n; i++) {
    while (w + 1 < W && centres[w + 1] <= i) w++;
    let d;
    if (i <= centres[0]) d = off[0];
    else if (w + 1 >= W) d = off[W - 1];
    else {
      const f = (i - centres[w]) / (centres[w + 1] - centres[w]);
      d = off[w] + f * (off[w + 1] - off[w]);
    }
    offsetsBeats[i] = d;
  }
  const times = new Array(n);
  for (let i = 0; i < n; i++) times[i] = B[i] + offsetsBeats[i] * period(i);
  // Offsets interpolate smoothly, so the order can only break on a grid far
  // denser than any music; keep the original beat there.
  for (let i = 1; i < n; i++) if (!(times[i] > times[i - 1])) times[i] = Math.max(B[i], times[i - 1] + 1e-3);
  const windows = starts.map((a, i) => ({ startBeat: a, offsetBeats: off[i], pathOffsetBeats: pathOff[i], evidence: pathEv[i] }));
  return { times, offsetsBeats, windows, hopMs: (A.hop / sampleRate) * 1000 };
}

/**
 * Per window transition (index w: from window w-1 to w), in offset steps,
 * how far midio's own grid moved against a locally steady beat between the
 * two window centres; 0 below `minBeats`. midio re-anchors a drifted grid by
 * stretching or squeezing a bar (Hyrule Castle as Chrome decodes it: four
 * beats at 808 ms among 759-770 ms ones, a 150 ms correction just before
 * the end). The relock offset is relative to midio's grid, so to stay on
 * the same onsets it has to move back by the same amount; without this it
 * could only do so by a jump that the few windows left at the end of a song
 * never pay for, and the corrected tail ended up 80-100 ms late. The steady
 * beat is the running median period over +/-6 beats: a tempo change is a
 * step the median keeps, a one-bar excursion is not.
 */
function reanchorSteps(B, centres, step, minBeats) {
  const W = centres.length, out = new Int32Array(W);
  const n = B.length;
  if (!(minBeats > 0) || n < 3 || W < 2) return out;
  const P = n - 1, R = 6;
  const per = new Float64Array(P);
  for (let i = 0; i < P; i++) per[i] = B[i + 1] - B[i];
  // E[i]: midio's accumulated excess over the steady beat up to beat i.
  const E = new Float64Array(n);
  const win = new Float64Array(2 * R + 1);
  for (let i = 0; i < P; i++) {
    const a = Math.max(0, i - R), b = Math.min(P, i + R + 1);
    for (let k = a; k < b; k++) win[k - a] = per[k];
    const m = b - a;
    const sorted = win.subarray(0, m).sort();
    E[i + 1] = E[i] + per[i] - (m & 1 ? sorted[m >> 1] : 0.5 * (sorted[(m >> 1) - 1] + sorted[m >> 1]));
  }
  const at = (c) => {
    const i = Math.min(n - 2, Math.max(0, Math.floor(c))), f = c - i;
    return E[i] + f * (E[i + 1] - E[i]);
  };
  for (let w = 1; w < W; w++) {
    const i = Math.min(P - 1, Math.max(0, Math.round(centres[w])));
    const d = -(at(centres[w]) - at(centres[w - 1])) / per[i];
    if (Math.abs(d) >= minBeats) out[w] = Math.round(d / step);
  }
  return out;
}

/**
 * Offsets between the grid points. The Viterbi state is a grid point, one
 * 0.00625-beat step apart (4.8 ms at 78 BPM), and where two neighbouring
 * states score about the same the path takes either: a 0.02 ms difference in
 * midio's grid (Chrome's audio graph against Node's stand-in) moved one
 * Hyrule Castle window a whole step. A window with evidence moves to the top
 * of the peak its state is on, at most one step away (a state still climbing
 * after that is lagging a moving peak on purpose and stays), and then to the
 * parabola vertex through the top and its neighbours, at most half a step
 * either way. Both neighbours of a tie climb to the same top, so the offset
 * now changes smoothly with its input; it is also finer than the grid.
 * `off` is updated in place.
 */
function subStepOffsets(off, path, raw, ev, K, step, minEvidence) {
  for (let w = 0; w < path.length; w++) {
    const e = w * K;
    let q = path[w];
    if (!(ev[e + q] >= minEvidence)) continue;
    if (q + 1 < K && raw[e + q + 1] > raw[e + q]) q++;
    else if (q > 0 && raw[e + q - 1] > raw[e + q]) q--;
    if ((q + 1 < K && raw[e + q + 1] > raw[e + q]) || (q > 0 && raw[e + q - 1] > raw[e + q])) continue;
    let d = 0;
    if (q > 0 && q + 1 < K) {
      const a = raw[e + q - 1], b = raw[e + q], c = raw[e + q + 1];
      const den = a - 2 * b + c;
      if (den < 0) d = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
    }
    off[w] = off[w] + (q - path[w] + d) * step;
  }
}

/**
 * The path through windows with no onset to lock to (path evidence under
 * `bridgeEvidence`: a sustained pad, a break, a fade). Nothing there says
 * where the beat is, so the path only carries its last offset on while
 * midio's period bias keeps accumulating (Hyrule Castle at 99-108 s slides
 * 45 ms that way). Such a run takes the line between the confident windows
 * either side of it, which carries their drift rate across; at the start or
 * end of the song it holds the nearest confident offset. Confident windows
 * keep their own offsets, so this can only interpolate between positions the
 * path already locked to, never find a new one.
 */
function bridgeGaps(off, ev, centres, minEvidence) {
  const W = off.length;
  const out = Float64Array.from(off);
  let prev = -1;
  for (let w = 0; w <= W; w++) {
    if (w < W && !(ev[w] >= minEvidence)) continue;
    if (w - prev > 1 && (prev >= 0 || w < W)) {
      for (let i = prev + 1; i < w; i++) {
        if (prev < 0) out[i] = off[w];
        else if (w >= W) out[i] = off[prev];
        else out[i] = off[prev] + ((centres[i] - centres[prev]) / (centres[w] - centres[prev])) * (off[w] - off[prev]);
      }
    }
    prev = w;
  }
  return out;
}

/**
 * Per window and offset, how much the offset sits on an onset peak (0-1):
 * (on-peak weight) x (prominence, saturating) x (window confidence). It is
 * deliberately not proportional to loudness: a quieter on-beat onset is as
 * much "a peak" as a louder off-beat one, so the path has no reason to leave
 * the one it is on. Window confidence scales by the window's own contrast
 * against the song's typical one, so quiet or featureless stretches count
 * for little and the path carries through them.
 */
function peakEvidence(raw, W, K, o) {
  const step = o.maxOffsetBeats / o.offsetSteps;
  const R = Math.max(1, Math.round(o.peakRadiusBeats / step));
  const ev = new Float64Array(W * K);
  const range = new Float64Array(W), base = new Float64Array(W);
  const tmp = new Float64Array(K);
  for (let w = 0; w < W; w++) {
    let top = -Infinity;
    for (let k = 0; k < K; k++) { tmp[k] = raw[w * K + k]; if (tmp[k] > top) top = tmp[k]; }
    base[w] = median(tmp);
    range[w] = Math.max(0, top - base[w]);
  }
  const typical = median(Array.from(range).filter((x) => x > 0)) || 1;
  for (let w = 0; w < W; w++) {
    if (!(range[w] > 0)) continue;
    const conf = Math.min(1, range[w] / typical);
    const e = w * K;
    for (let k = 0; k < K; k++) {
      const v = raw[e + k];
      let local = v;
      for (let j = Math.max(0, k - R), j1 = Math.min(K - 1, k + R); j <= j1; j++) if (raw[e + j] > local) local = raw[e + j];
      const prom = Math.min(1, Math.max(0, (v - base[w]) / range[w]) / o.peakProminence);
      const onPeak = local > 0 ? (v / local) ** o.peakPower : 0;
      ev[e + k] = conf * prom * onPeak;
    }
  }
  return ev;
}

function smoothHann(x, width) {
  if (width <= 1) return x;
  const h = new Float64Array(width);
  let sum = 0;
  for (let i = 0; i < width; i++) { h[i] = Math.sin((Math.PI * (i + 0.5)) / width) ** 2; sum += h[i]; }
  for (let i = 0; i < width; i++) h[i] /= sum;
  const half = (width - 1) / 2;
  const out = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) {
    let s = 0;
    for (let j = 0; j < width; j++) {
      const idx = Math.round(i + j - half);
      s += h[j] * x[idx < 0 ? 0 : idx >= x.length ? x.length - 1 : idx];
    }
    out[i] = s;
  }
  return out;
}

function finishRelock(res) {
  const abs = res.offsetsBeats.map(Math.abs);
  return {
    times: res.times,
    offsetsBeats: res.offsetsBeats,
    windows: res.windows,
    stats: {
      maxAbsOffsetBeats: abs.length ? Math.max(...abs) : 0,
      hopMs: res.hopMs,
    },
  };
}

/**
 * Smooth whole-grid phase correction (see the module comment). Keeps the
 * beat count; every beat moves by under `maxOffsetBeats` of its own period.
 * @returns {{times: number[], offsetsBeats: number[], windows: object[], stats: object}}
 */
export function relockBeats(beatTimesSec, channels, sampleRate, opts = {}) {
  return finishRelock(drain(relockSteps(beatTimesSec, channels, sampleRate, opts)));
}

/** relockBeats, yielding through `maybeYield()` between chunks. */
export async function relockBeatsAsync(beatTimesSec, channels, sampleRate, opts = {}, { maybeYield = null, signal = null } = {}) {
  return finishRelock(await drainAsync(relockSteps(beatTimesSec, channels, sampleRate, opts), maybeYield, signal));
}
