// Global tuning offset of a recording from A440, in cents, via
// songprint-fable's circular-mean estimator (vendor/songprint-fable).
//
// Pitch targets are equal-tempered notes plus this offset (ARCHITECTURE
// "song.json": a target's frequency is midiToHz(target + tuning_cents/100)),
// so a syllable lands on the song's own pitch when the recording sits off
// concert pitch.
import { prepare, estimateTuning, WINDOW, HOP, RATE } from '../../vendor/songprint-fable/src/analyze.js';
import { createFft, hann, resample } from '../../vendor/songprint-fable/src/dsp.js';

/**
 * Wrap a cents value into the contracted range [-50, 50). The estimator's
 * atan2 can return exactly +0.5 semitone, which is the same tuning as -0.5.
 */
export function wrapCents(cents) {
  if (!Number.isFinite(cents)) return 0;
  // In-range values pass untouched, so no modulo float noise is added.
  if (cents >= -50 && cents < 50) return cents;
  let c = ((cents + 50) % 100 + 100) % 100 - 50;
  if (c >= 50) c -= 100;
  return c;
}

/**
 * Tuning offset in cents in [-50, 50). Positive means the recording is sharp
 * of A440. Audio too short or silent to measure gives 0.
 * @param {Float32Array[]} channels decoded audio, one array per channel
 * @param {number} sampleRate
 * @returns {number}
 */
export function measureTuningCents(channels, sampleRate) {
  return measureTuning(channels, sampleRate).cents;
}

/**
 * measureTuningCents plus the signal it was measured on (songprint-fable's
 * mono mix at `rate`), which the key evidence reuses (keyConfidence.js).
 * @returns {{cents: number, signal: Float32Array|null, rate: number}}
 */
export function measureTuning(channels, sampleRate) {
  const signal = prepare(channels, sampleRate)?.signal ?? null;
  return { cents: centsOf(signal), signal, rate: RATE };
}

function centsOf(signal) {
  if (!signal || signal.length < WINDOW) return 0;
  return toCents(estimateTuning(signal, createFft(WINDOW), hann(WINDOW)));
}

// 0.01-cent precision is far below anything audible and keeps song.json
// tidy. Round first, then wrap, so 49.996 becomes -50 rather than 50.
const toCents = (semitones) => wrapCents(Math.round(10000 * semitones) / 100);

/**
 * songprint-fable estimateTuning(signal, fft, win), a few frames per step.
 * The vendored function is one ~0.15 s block on a 4-minute song and returns
 * only the final angle, so its frames cannot be summed in separate calls;
 * this is its loop, unchanged, with yields between frames. The sums run in
 * the same order with the same operations, so the angle is bit-identical
 * (test/analysis/tuning.test.js checks it against the vendored function).
 * @returns {Generator<void, number>} semitones, as estimateTuning
 */
export function* estimateTuningSteps(signal, fft, win, { framesPerStep = 32 } = {}) {
  const re = new Float64Array(WINDOW), im = new Float64Array(WINDOW);
  const binHz = RATE / WINDOW;
  const k0 = Math.ceil(100 / binHz), k1 = Math.floor(2000 / binHz);
  const mag = new Float64Array(k1 + 2);
  let sx = 0, sy = 0;
  const frames = Math.floor((signal.length - WINDOW) / HOP) + 1;
  for (let f = 0, done = 0; f < frames; f += 4) {
    const off = f * HOP;
    for (let i = 0; i < WINDOW; i++) { re[i] = signal[off + i] * win[i]; im[i] = 0; }
    fft(re, im);
    for (let k = k0 - 1; k <= k1 + 1; k++) mag[k] = re[k] * re[k] + im[k] * im[k];
    for (let k = k0; k <= k1; k++) {
      const b = mag[k];
      if (b <= mag[k - 1] || b < mag[k + 1] || b <= 0) continue;
      const la = Math.log(mag[k - 1] + 1e-30), lb = Math.log(b), lc = Math.log(mag[k + 1] + 1e-30);
      const denom = la - 2 * lb + lc;
      const delta = denom < 0 ? (0.5 * (la - lc)) / denom : 0;
      const pitch = 12 * Math.log2(((k + delta) * binHz) / 440);
      const dev = pitch - Math.round(pitch);
      sx += b * Math.cos(2 * Math.PI * dev);
      sy += b * Math.sin(2 * Math.PI * dev);
    }
    if (++done % framesPerStep === 0) yield;
  }
  return Math.atan2(sy, sx) / (2 * Math.PI);
}

function gcd(a, b) { while (b) { [a, b] = [b, a % b]; } return a; }

/**
 * songprint-fable prepare(channels, sampleRate).signal, computed in pieces
 * so a browser main thread can draw between them (prepare is ~0.4 s of
 * blocking work on a 4-minute song, nearly all of it the resampler). The
 * result is bit-identical: the mono mix is per sample, and the vendored
 * resampler's output sample i reads only the input around i*down/up through
 * a fixed table, so a piece whose output starts on a multiple of `up` and
 * whose input carries a multiple of `down` of padding on each side
 * reproduces the whole-signal samples exactly.
 * @returns {Generator<void, Float32Array|null>}
 */
export function* prepareSignalSteps(channels, sampleRate, { outChunk = 1 << 18 } = {}) {
  if (!channels?.length || !channels[0]?.length || !(sampleRate > 0)) return null;
  const n = channels[0].length;
  let mono;
  if (channels.length === 1) mono = channels[0];
  else {
    const a = channels[0], b = channels[1];
    mono = new Float32Array(n);
    for (let i0 = 0; i0 < n; i0 += 1 << 20) {
      for (let i = i0, e = Math.min(n, i0 + (1 << 20)); i < e; i++) mono[i] = 0.5 * (a[i] + b[i]);
      yield;
    }
  }
  if (sampleRate === RATE) return mono;
  const g = gcd(Math.round(sampleRate), Math.round(RATE));
  const up = Math.round(RATE) / g, down = Math.round(sampleRate) / g;
  const half = Math.ceil(16 / Math.min(1, RATE / sampleRate));
  const outLen = Math.floor(n / (sampleRate / RATE));
  const out = new Float32Array(outLen);
  const pad = Math.ceil((half + 2) / down) * down;
  const step = Math.max(up, Math.floor(outChunk / up) * up);
  for (let i0 = 0; i0 < outLen; i0 += step) {
    const i1 = Math.min(outLen, i0 + step);
    const a = Math.max(0, (i0 / up) * down - pad);
    // One extra `down` past the last tap keeps the piece's own output length
    // (a float floor) from ever ending short of i1.
    const b = Math.min(n, Math.floor(((i1 - 1) * down) / up) + half + 2 + down);
    const piece = resample(mono.subarray(a, b), sampleRate, RATE);
    const shift = (a / down) * up;
    out.set(piece.subarray(i0 - shift, i1 - shift), i0);
    yield;
  }
  return out;
}

/**
 * measureTuningCents for a browser main thread: the same number, with the
 * preparation and the estimate done in pieces through `maybeYield()`.
 */
export async function measureTuningCentsAsync(channels, sampleRate, opts = {}) {
  return (await measureTuningAsync(channels, sampleRate, opts)).cents;
}

/** measureTuning for a browser main thread (see measureTuningCentsAsync). */
export async function measureTuningAsync(channels, sampleRate, { maybeYield = null, signal = null } = {}) {
  const it = prepareSignalSteps(channels, sampleRate);
  let step = it.next();
  while (!step.done) {
    if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
    if (maybeYield) await maybeYield();
    step = it.next();
  }
  const prepared = step.value ?? null;
  let cents = 0;
  if (prepared && prepared.length >= WINDOW) {
    const est = estimateTuningSteps(prepared, createFft(WINDOW), hann(WINDOW));
    let e = est.next();
    while (!e.done) {
      if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
      if (maybeYield) await maybeYield();
      e = est.next();
    }
    cents = toCents(e.value);
  }
  return { cents, signal: prepared, rate: RATE };
}
