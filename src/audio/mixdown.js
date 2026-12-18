// Offline mix of the fitted vocal line over the bed (pure JS, browser and Node).
//
// Signal flow (ARCHITECTURE "audio/*"):
//   entries (mono, × entry gain × vocal gain) ─sum─► vocal bus ─► lookahead limiter (−1 dBFS) ─┐
//   bed (× song gain × duck envelope) ──────────────────────────────────────────────────────────┴─► L/R
//
// The vocal bus is mono: every entry is mono and centred, so L and R of the
// bus are identical and the limiter runs once. Centre means the same samples
// at unity in both channels, so a lone entry keeps its own peak level in a
// vocal-only export.
//
// Timeline: output sample 0 is song time −offsetSec. offsetSec is the
// (non-negative, whole-sample) silence prepended when a lead-in starts before
// the song; song time t lands at output sample round(t·sr) + offsetSec·sr.
// The output runs to the later of the bed's end and the last entry's end.
// vocalOnly keeps exactly the same timeline and length as the full mix, so
// the two exports line up sample-for-sample in a DAW.
//
// The vocal bus limiter (−1 dBFS) is the one the contract names. It cannot
// stop the *sum* from clipping: the limited bus plus a bed that already
// peaks near full scale goes over (Hyrule Castle at song 0 dB reaches
// +1.2 dBFS with ducking off, +2 dBFS with a +6 dB vocal), and a fixed-point
// export would hard-clip those samples. The spec promises the limiter
// "prevents clipping", so by default a safety stage (masterLimiter: 'auto')
// runs the same lookahead limiter, stereo-linked, on the final sum, but only
// when that sum actually exceeds full scale. A mix that would not clip comes
// out bit-exact, so the default export still matches the contract's signal
// flow whenever the contract's flow is clean. Its ceiling is −0.1 dBFS, not
// −1: it is a guard against overs, not a loudness stage, and should touch as
// little of the song as possible. Every intervention is reported in
// `warnings` (the spec's "warns, never blocks").
//
// Non-finite input (a NaN gain, a NaN or ±Inf sample from a broken render
// or decode) is silenced at the source, never summed, so the output and the
// reported `peak` are always finite and honest.

const DEFAULT_LIMITER = Object.freeze({ ceilingDb: -1, lookaheadMs: 5, releaseMs: 100 });
const SAFETY_LIMITER = Object.freeze({ ceilingDb: -0.1, lookaheadMs: 5, releaseMs: 100 });
/**
 * An explicit master stage (masterLimiter true/options) is reported when it
 * holds more than MASTER_WARN_DB of reduction for MASTER_WARN_SEC or longer,
 * or reaches MASTER_WARN_PEAK_DB at all. A few milliseconds just over 1 dB on
 * a transient is the stage doing its job; seconds of it is the song squashed.
 */
export const MASTER_WARN_DB = 1;
export const MASTER_WARN_SEC = 0.5;
export const MASTER_WARN_PEAK_DB = 3;
/** limitInPlace counts output samples whose gain is below this (−1 dB) as `reduced`. */
const REDUCED_GAIN = 10 ** (-1 / 20);

/** dB → linear gain; −Infinity gives 0. */
export function dbToGain(db) {
  return db === -Infinity ? 0 : Math.pow(10, (+db || 0) / 20);
}

/**
 * Mix the vocal entries over the bed.
 *
 * @param {object} opts
 * @param {{channels: Float32Array[], sampleRate: number}|null} [opts.bed]
 *   Mono or stereo (more channels: the first two are used). Resampled to
 *   `sampleRate` by linear interpolation when its rate differs, which is
 *   transparent for upsampling and for 44.1↔48 kHz on program material but
 *   does no anti-alias filtering. Stem beds must be pre-summed by the caller.
 * @param {Array<{startSec: number, samples: Float32Array, gain?: number, sampleRate?: number}>} [opts.entries]
 *   Mono vocal clips at song time startSec (may be negative). `gain` is
 *   linear (default 1; coerced with Number, and a non-finite result mutes the
 *   entry with a warning: it keeps its place on the timeline but adds no
 *   sound and no ducking). `sampleRate` (extension, default the mix rate) is
 *   resampled linearly when it differs.
 * @param {number} [opts.sampleRate] output rate (default: the bed's, else 44100)
 * @param {number} [opts.songGainDb=0] NaN counts as 0 dB; +Infinity mutes the bed with a warning
 * @param {number} [opts.vocalGainDb=0] same rules as songGainDb
 * @param {number} [opts.duckDb=0] bed reduction while any entry sounds, clamped to [0, 12]
 * @param {number} [opts.duckAttackMs=10] linear ramp to full depth in exactly this long
 * @param {number} [opts.duckReleaseMs=120] linear ramp back to unity in exactly this long
 * @param {boolean} [opts.vocalOnly=false] output the limited vocal bus alone
 * @param {boolean|{ceilingDb?: number, lookaheadMs?: number, releaseMs?: number}} [opts.limiter=true]
 * @param {'auto'|boolean|{ceilingDb?: number, lookaheadMs?: number, releaseMs?: number}} [opts.masterLimiter='auto']
 *   Extension (the contract names only the vocal bus limiter):
 *   'auto' — if the final sum exceeds full scale (peak > 1), limit it,
 *            stereo-linked, to −0.1 dBFS and add a warning; otherwise leave
 *            it bit-exact.
 *   true or options — always run a stereo-linked master limiter (−1 dBFS
 *            unless overridden); a warning reports it when it holds more
 *            than 1 dB for 0.5 s or more, or reaches 3 dB at all.
 *   false  — no master stage; a sum over full scale is returned as is, with
 *            a warning.
 * @returns {{ channels: [Float32Array, Float32Array], offsetSec: number, sampleRate: number,
 *             peak: number, vocalPeak: number, limiter: null|LimiterStats, master: null|LimiterStats,
 *             warnings: string[] }}
 *   peak: max |sample| of the output (> 1 means the file would clip).
 *   vocalPeak: max |sample| of the vocal bus before limiting.
 *   master: stats of the master stage when it ran (always with true/options;
 *     with 'auto' only when the sum went over), else null.
 *   warnings: human-readable notes for a badge; empty when nothing was off.
 *   LimiterStats: { minGain, prePeak, clamped, inputPeak, reduced } from limitInPlace;
 *     `master` adds gainReductionDb (20·log10 minGain, ≤ 0), reducedSec
 *     (output time with more than 1 dB of reduction) and ceilingDb.
 */
export function mixdown({
  bed = null,
  entries = [],
  sampleRate,
  songGainDb = 0,
  vocalGainDb = 0,
  duckDb = 0,
  duckAttackMs = 10,
  duckReleaseMs = 120,
  vocalOnly = false,
  limiter = true,
  masterLimiter = 'auto',
} = {}) {
  const sr = sampleRate || bed?.sampleRate || 44100;
  const warnings = [];
  let vocalLin = dbToGain(vocalGainDb);
  if (!Number.isFinite(vocalLin)) {
    warnings.push(`vocal gain ${vocalGainDb} dB is not finite; vocal muted`);
    vocalLin = 0;
  }
  let songLin = dbToGain(songGainDb);
  if (!Number.isFinite(songLin)) {
    warnings.push(`song gain ${songGainDb} dB is not finite; song muted`);
    songLin = 0;
  }
  let scrubbed = 0; // non-finite sample values replaced with silence

  // Bed geometry.
  let bl = null;
  let br = null;
  let bedLen = 0;
  let bedOutLen = 0;
  let ratio = 1;
  if (bed && bed.channels && bed.channels.length) {
    bl = bed.channels[0];
    br = bed.channels.length > 1 ? bed.channels[1] : bl;
    bedLen = Math.min(bl.length, br.length);
    ratio = (bed.sampleRate || sr) / sr;
    bedOutLen = ratio === 1 ? bedLen : Math.round(bedLen / ratio);
  }

  // Entries: resample if needed, find the earliest start.
  const live = [];
  let earliest = 0;
  let badGains = 0;
  for (const e of entries || []) {
    if (!e || !e.samples || !e.samples.length || !Number.isFinite(e.startSec)) continue;
    let samples = e.samples;
    if (e.sampleRate && e.sampleRate !== sr) {
      // resampleLinear inlined so the scrub count is kept; same length rule.
      const r = e.sampleRate / sr;
      samples = new Float32Array(Math.round(e.samples.length / r));
      scrubbed += writeBed(samples, e.samples, 0, samples.length, r, 1);
    }
    // One place decides an entry's gain, and both the bus and the duck spans
    // read it, so a broken gain can neither poison the sum nor duck the bed
    // under a silent entry.
    let gain = Number(e.gain ?? 1) * vocalLin;
    if (!Number.isFinite(gain)) {
      if (vocalLin !== 0) badGains++;
      gain = 0;
    }
    live.push({ startSec: e.startSec, samples, gain });
    if (e.startSec < earliest) earliest = e.startSec;
  }
  if (badGains) warnings.push(`${badGains} vocal ${badGains === 1 ? 'entry has' : 'entries have'} a non-finite gain; muted`);
  // Whole samples, so the bed stays on its own sample grid; the epsilon keeps
  // float noise in startSec·sr from adding a spurious extra sample.
  const pad = earliest < 0 ? Math.ceil(-earliest * sr - 1e-6) : 0;
  const offsetSec = pad / sr;

  let outLen = bedOutLen > 0 ? pad + bedOutLen : 0;
  const starts = new Float64Array(live.length);
  for (let k = 0; k < live.length; k++) {
    const idx = Math.max(0, Math.round(live[k].startSec * sr) + pad);
    starts[k] = idx;
    outLen = Math.max(outLen, idx + live[k].samples.length);
  }

  const result = { channels: null, offsetSec, sampleRate: sr, peak: 0, vocalPeak: 0, limiter: null, master: null, warnings };
  if (outLen === 0) {
    result.channels = [new Float32Array(0), new Float32Array(0)];
    return result;
  }

  // Vocal bus.
  const bus = new Float32Array(outLen);
  let anyVocal = false;
  for (let k = 0; k < live.length; k++) {
    const { samples, gain } = live[k];
    if (gain === 0) continue;
    anyVocal = true;
    const idx = starts[k];
    const n = Math.min(samples.length, outLen - idx);
    for (let i = 0; i < n; i++) {
      const v = samples[i];
      // v − v is 0 only for a finite v: NaN and ±Inf from a broken render are dropped.
      if (v - v === 0) bus[idx + i] += v * gain;
      else scrubbed++;
    }
  }
  if (anyVocal) {
    if (limiter !== false) {
      const opts = { ...DEFAULT_LIMITER, ...(typeof limiter === 'object' ? limiter : {}) };
      result.limiter = limitInPlace(bus, sr, opts);
      result.vocalPeak = result.limiter.inputPeak;
    } else {
      result.vocalPeak = peakAbs(bus);
    }
  }

  let L;
  let R;
  if (vocalOnly || !bl) {
    L = bus;
    R = bus.slice();
  } else {
    L = new Float32Array(outLen);
    R = new Float32Array(outLen);
    scrubbed += writeBed(L, bl, pad, bedOutLen, ratio, songLin);
    if (br === bl) R.set(L);
    else scrubbed += writeBed(R, br, pad, bedOutLen, ratio, songLin);

    const depth = Math.min(12, Math.max(0, +duckDb || 0));
    if (depth > 0 && anyVocal) {
      const spans = mergeSpans(live, starts);
      applyDuck(L, R, spans, dbToGain(-depth), Math.max(1, Math.round(duckAttackMs * sr / 1000)),
        Math.max(1, Math.round(duckReleaseMs * sr / 1000)));
    }
    if (anyVocal) result.peak = addBus(L, R, bus);
  }
  result.channels = [L, R];
  if (scrubbed) warnings.push(`${scrubbed} non-finite audio sample${scrubbed === 1 ? '' : 's'} replaced with silence`);
  // addBus measured the peak on the way; every other path measures it here.
  if (result.peak === 0) result.peak = Math.max(peakAbs(L), peakAbs(R));

  const auto = masterLimiter === undefined || masterLimiter === 'auto';
  if (auto ? result.peak > 1 : masterLimiter) {
    const before = result.peak;
    const opts = auto ? SAFETY_LIMITER
      : { ...DEFAULT_LIMITER, ...(typeof masterLimiter === 'object' ? masterLimiter : {}) };
    result.master = limitInPlace([L, R], sr, opts);
    result.peak = Math.max(peakAbs(L), peakAbs(R));
    // How hard the master stage worked: the deepest gain reduction (dB, ≤ 0)
    // and how long it held more than 1 dB of it (seconds of output).
    result.master.gainReductionDb = result.master.minGain < 1 ? 20 * Math.log10(result.master.minGain) : 0;
    result.master.reducedSec = result.master.reduced / sr;
    result.master.ceilingDb = opts.ceilingDb;
    if (auto) warnings.push(`mix peaked at ${fmtDb(before)} dBFS; safety limiter held it to ${fmtDb(result.peak)} dBFS`);
    else if (result.master.gainReductionDb <= -MASTER_WARN_PEAK_DB
      || (result.master.gainReductionDb <= -MASTER_WARN_DB && result.master.reducedSec >= MASTER_WARN_SEC)) {
      // An always-on master stage is still an intervention: say how much it took.
      const gr = -result.master.gainReductionDb;
      const secs = result.master.reducedSec;
      const tot = outLen / sr;
      warnings.push(`master limiter reduced the mix by up to ${gr.toFixed(1)} dB`
        + (secs > 0 ? ` (more than 1 dB for ${fmtSec(secs)} of ${fmtSec(tot)})` : '')
        + `; lower the song or vocal level to avoid it`);
    }
  } else if (result.peak > 1) {
    warnings.push(`mix peaks at ${fmtDb(result.peak)} dBFS and will clip`);
  }
  return result;
}

function fmtSec(t) {
  return t >= 10 ? `${t.toFixed(0)} s` : t >= 1 ? `${t.toFixed(1)} s` : `${t.toFixed(2)} s`;
}

function fmtDb(v) {
  const db = 20 * Math.log10(v);
  return `${db > 0 ? '+' : ''}${db.toFixed(1)}`;
}

/** L += bus, R += bus; returns max |L|, |R| (a Float32Array store rounds, so measure what was stored). */
function addBus(L, R, bus) {
  let p = 0;
  for (let i = 0; i < bus.length; i++) {
    const v = bus[i];
    const l = (L[i] += v);
    const r = (R[i] += v);
    const al = l < 0 ? -l : l;
    const ar = r < 0 ? -r : r;
    if (al > p) p = al;
    if (ar > p) p = ar;
  }
  return p;
}

/**
 * out[pad + m] = src at position m·ratio (linear interpolation) × gain, for m
 * in [0, outBedLen). A non-finite result (NaN or ±Inf in the source, which
 * interpolation also smears onto its neighbour) is replaced with 0 and
 * counted. `gain` must be finite.
 *
 * The copy loop only accumulates v − v (0 for every finite v, NaN once any
 * is not) and stays branch-free, which keeps it within ~15% of a bare copy;
 * a per-sample test costs 2.5×. The fix-up pass runs only for a broken bed.
 * @returns {number} samples replaced because they were not finite
 */
function writeBed(out, src, pad, outBedLen, ratio, gain) {
  let acc = 0;
  if (ratio === 1) {
    for (let m = 0; m < outBedLen; m++) {
      const v = src[m] * gain;
      out[pad + m] = v;
      acc += v - v;
    }
  } else {
    const last = src.length - 1;
    for (let m = 0; m < outBedLen; m++) {
      const p = m * ratio;
      const i = Math.floor(p);
      const v = i >= last ? src[last] * gain : (src[i] + (src[i + 1] - src[i]) * (p - i)) * gain;
      out[pad + m] = v;
      acc += v - v;
    }
  }
  if (acc === 0) return 0;
  let bad = 0;
  for (let m = pad, end = pad + outBedLen; m < end; m++) {
    const v = out[m];
    if (v - v !== 0) {
      out[m] = 0;
      bad++;
    }
  }
  return bad;
}

/** Sounding spans [start, end) in output samples, sorted and merged. */
function mergeSpans(live, starts) {
  const order = [];
  for (let k = 0; k < live.length; k++) if (live[k].gain !== 0) order.push(k);
  order.sort((a, b) => starts[a] - starts[b]);
  const s = [];
  const e = [];
  for (const k of order) {
    const a = starts[k];
    const b = a + live[k].samples.length;
    if (s.length && a <= e[e.length - 1]) {
      if (b > e[e.length - 1]) e[e.length - 1] = b;
    } else {
      s.push(a);
      e.push(b);
    }
  }
  return { s, e };
}

/**
 * Slew-limited bed gain: falls linearly from 1 to `floor` in `attackN`
 * samples once an entry starts, and climbs back in `releaseN` samples after
 * the last one ends. Linear ramps arrive in a known time (a one-pole never
 * does) and match Web Audio's linearRampToValueAtTime for the preview.
 * Samples where the gain is 1 are never touched.
 */
function applyDuck(L, R, { s, e }, floor, attackN, releaseN) {
  const n = L.length;
  const aStep = (1 - floor) / attackN;
  const rStep = (1 - floor) / releaseN;
  let g = 1;
  let i = 0;
  for (let k = 0; k < s.length; k++) {
    const start = Math.min(s[k], n);
    for (; i < start && g < 1; i++) {
      g += rStep;
      if (g > 1) g = 1;
      L[i] *= g;
      R[i] *= g;
    }
    if (i < start) i = start;
    const end = Math.min(e[k], n);
    for (; i < end; i++) {
      g -= aStep;
      if (g < floor) g = floor;
      L[i] *= g;
      R[i] *= g;
    }
  }
  for (; i < n && g < 1; i++) {
    g += rStep;
    if (g > 1) g = 1;
    L[i] *= g;
    R[i] *= g;
  }
}

/**
 * Lookahead peak limiter, offline and zero-latency, applied in place.
 *
 * gainReq[n] = min(1, ceiling/|x[n]|). A forward running minimum over the
 * lookahead window L gives hold[n] = min(gainReq[n .. n+L−1]); the envelope
 * drops to hold instantly and rises with a one-pole release (so env ≤ hold);
 * the applied gain is the mean of env over [n−L+1, n]. Every one of those L
 * windows contains n, so gain[n] ≤ gainReq[n] by construction: the output
 * can only exceed the ceiling by float rounding, which a final clamp (counted
 * in `clamped` only when it exceeds the ceiling itself) removes. Before the
 * first sample the pipeline is primed over virtual indices −(L−1)..−1, so a
 * peak at sample 0 is still caught. If nothing exceeds the ceiling the input
 * is returned bit-exact. NaN comes out as 0 wherever the limiter processes,
 * but a NaN in a stretch it leaves untouched (or in an input that never
 * exceeds the ceiling) stays: the limiter is not a scrubber. mixdown()
 * silences non-finite values in the entries and the bed before anything is
 * summed, so nothing it passes here carries one.
 *
 * @param {Float32Array|Float32Array[]} x one channel, or two channels limited
 *   with one linked gain (detection on max |L|, |R|, so the image never shifts)
 * @param {number} sampleRate
 * @param {{ceilingDb?: number, lookaheadMs?: number, releaseMs?: number}} [opts]
 * @returns {{ minGain: number, prePeak: number, clamped: number, inputPeak: number, reduced: number }}
 *   reduced: output samples (per channel) with more than 1 dB of gain reduction.
 *   inputPeak: max |sample| before limiting. prePeak: the largest |output| before the safety clamp, over the samples
 *   the limiter processed (idle stretches are skipped untouched, and are
 *   below the ceiling by definition). clamped: samples the clamp had to fix.
 */
export function limitInPlace(x, sampleRate, { ceilingDb = -1, lookaheadMs = 5, releaseMs = 100 } = {}) {
  const chans = Array.isArray(x) ? x : [x];
  if (chans.length < 1 || chans.length > 2) throw new Error('limitInPlace: one or two channels');
  const a0 = chans[0];
  const a1 = chans.length === 2 ? chans[1] : null;
  if (a1 && a1.length !== a0.length) throw new Error('limitInPlace: channels differ in length');
  const ceil = dbToGain(ceilingDb);
  const ceil32 = float32AtOrBelow(ceil);
  const N = a0.length;
  const peak = a1 ? Math.max(peakAbs(a0), peakAbs(a1)) : peakAbs(a0);
  const stats = { minGain: 1, prePeak: 0, clamped: 0, inputPeak: peak, reduced: 0 };
  if (peak <= ceil32) {
    stats.prePeak = peak;
    return stats;
  }
  const L = Math.max(1, Math.round((lookaheadMs * sampleRate) / 1000));
  const kRel = 1 - Math.exp(-1 / Math.max(1, (releaseMs * sampleRate) / 1000));

  // The pipeline runs over steps j = 0 … N+L−2. Step j reads gainReq[j]
  // (unity past the end) and produces the gain for output k = j − L + 1.
  // It is processed in blocks of L steps with one simple loop per stage,
  // which V8 compiles about 3× faster than a single loop doing everything.
  //   hold:  trailing minimum of gainReq over [j−L+1, j] by van Herk/Gil-Werman
  //          (suffix-min of the previous block, prefix-min of this one)
  //   env:   min(hold, one-pole rise toward hold)
  //   gain:  box mean of env over the last L steps
  const L1 = L - 1;
  const cur = new Float64Array(L);
  const suf = new Float64Array(L + 1).fill(1); // before the start everything is unity; suf[L] = 1
  const gbuf = new Float64Array(L);
  const ring = new Float64Array(L);
  let rp = 0;
  let sum = 0;
  let env = 1;
  let ones = 0; // consecutive steps with env === 1; ≥ L means the box is all ones
  const st = new Float64Array(4); // minGain, prePeak, clamped, reduced
  st[0] = 1;
  const invL = 1 / L;
  const overshoot = ceil * (1 + 1e-9);
  const total = N + L1;
  for (let b = 0; b < total;) {
    if (ones >= L && b < N) {
      // Idle: unity gain and no over in the window, so every output up to a
      // lookahead before the next over (or NaN) is untouched. Jump there with
      // the state reset to steady unity; the cost then follows the time
      // actually spent limiting.
      let m = b;
      if (a1 === null) {
        while (m < N && (a0[m] <= ceil && a0[m] >= -ceil)) m++;
      } else {
        while (m < N && (a0[m] <= ceil && a0[m] >= -ceil) && (a1[m] <= ceil && a1[m] >= -ceil)) m++;
      }
      if (m === N) break;
      if (m > b) {
        b = m;
        suf.fill(1);
        sum = L;
      }
    }
    const len = Math.min(L, total - b);

    if (b + len <= N) {
      if (a1 === null) {
        for (let i = 0; i < len; i++) {
          const v = a0[b + i];
          const a = v < 0 ? -v : v;
          cur[i] = a > ceil ? ceil / a : 1;
        }
      } else {
        for (let i = 0; i < len; i++) {
          const v = a0[b + i];
          const w = a1[b + i];
          const av = v < 0 ? -v : v;
          const aw = w < 0 ? -w : w;
          const a = av > aw ? av : aw;
          cur[i] = a > ceil ? ceil / a : 1;
        }
      }
    } else {
      for (let i = 0; i < len; i++) {
        const j = b + i;
        let a = 0;
        if (j < N) {
          a = a0[j] < 0 ? -a0[j] : a0[j];
          if (a1 !== null) {
            const w = a1[j] < 0 ? -a1[j] : a1[j];
            if (w > a) a = w;
          }
        }
        cur[i] = a > ceil ? ceil / a : 1;
      }
    }

    let prefix = 1;
    for (let i = 0; i < len; i++) {
      const r = cur[i];
      if (r < prefix) prefix = r;
      const sp = suf[i + 1];
      const hold = sp < prefix ? sp : prefix;
      const rel = env + (hold - env) * kRel;
      env = hold < rel ? hold : rel;
      // A one-pole never arrives; snapping makes the far tail bit-exact again.
      if (env > 0.9999999 && hold === 1) env = 1;
      ones = env === 1 ? ones + 1 : 0;
      sum += env - ring[rp];
      ring[rp] = env;
      rp = rp + 1 === L ? 0 : rp + 1;
      gbuf[i] = sum * invL;
    }

    let mn = 1;
    for (let i = len - 1; i >= 0; i--) {
      const v = cur[i];
      if (v < mn) mn = v;
      suf[i] = mn;
    }
    for (let i = len; i < L; i++) suf[i] = 1; // a short final block

    // Apply: step b+i drives output b+i−L+1.
    const i0 = b >= L1 ? 0 : L1 - b;
    applyGain(a0, gbuf, b - L1, i0, len, ceil32, overshoot, st, true);
    if (a1 !== null) applyGain(a1, gbuf, b - L1, i0, len, ceil32, overshoot, st, false);
    b += len;
  }
  stats.minGain = st[0];
  stats.prePeak = st[1];
  stats.clamped = st[2];
  stats.reduced = st[3];
  return stats;
}

/** One block of limiter output: ch[off+i] ×= g[i] for i in [i0, len), with the safety clamp. */
function applyGain(ch, g, off, i0, len, ceil32, overshoot, st, count) {
  let minGain = st[0];
  let prePeak = st[1];
  let clamped = st[2];
  let reduced = st[3];
  for (let i = i0; i < len; i++) {
    const gi = g[i];
    if (gi < minGain) minGain = gi;
    if (count && gi < REDUCED_GAIN) reduced++;
    const k = off + i;
    let y = ch[k] * gi;
    if (y !== y) y = 0;
    const ay = y < 0 ? -y : y;
    if (ay > prePeak) prePeak = ay;
    if (ay > ceil32) {
      // ceil/a·a can land an ulp above ceil; only a real overshoot counts.
      if (ay > overshoot) clamped++;
      y = y < 0 ? -ceil32 : ceil32;
    }
    ch[k] = y;
  }
  st[0] = minGain;
  st[1] = prePeak;
  st[2] = clamped;
  st[3] = reduced;
}

/**
 * Linear-interpolation resampler (no anti-alias filter). Output length is
 * round(length × to/from), so durations are preserved. Non-finite samples
 * come out as 0.
 * @param {Float32Array} x
 * @param {number} fromRate
 * @param {number} toRate
 * @returns {Float32Array}
 */
export function resampleLinear(x, fromRate, toRate) {
  if (fromRate === toRate) return x.slice();
  const ratio = fromRate / toRate;
  const out = new Float32Array(Math.round(x.length / ratio));
  if (x.length) writeBed(out, x, 0, out.length, ratio, 1);
  return out;
}

function peakAbs(x) {
  let p = 0;
  for (let i = 0; i < x.length; i++) {
    const a = x[i] < 0 ? -x[i] : x[i];
    if (a > p) p = a;
  }
  return p;
}

/** Largest float32 value ≤ v (v > 0), so a stored sample can never round above the ceiling. */
function float32AtOrBelow(v) {
  const f = new Float32Array([v]);
  if (f[0] > v) new Uint32Array(f.buffer)[0] -= 1;
  return f[0];
}
