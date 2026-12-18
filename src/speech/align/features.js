// Audio -> model input for the wav2vec2-family CTC models, and the frame
// arithmetic that maps their output back to clip time.
//
// The models take 16 kHz mono floats, zero-mean and unit-variance over the
// input (Wav2Vec2FeatureExtractor do_normalize). Their convolutional front
// end (kernels 10,3,3,3,3,2,2; strides 5,2,2,2,2,2,2) turns n samples into
// floor((n - 400) / 320) + 1 frames, frame i covering samples
// [320 i, 320 i + 400): 20 ms per frame, as torchaudio's alignment tutorial
// assumes (frame i starts at i * 20 ms).

import { logSoftmaxRows } from './ctc.js';

export const MODEL_SR = 16000;
export const FRAME_HOP = 320;
export const FRAME_WIN = 400;
export const FRAME_S = FRAME_HOP / MODEL_SR;

/** Output frames for n input samples. */
export function framesFor(n) {
  return n < FRAME_WIN ? 0 : Math.floor((n - FRAME_WIN) / FRAME_HOP) + 1;
}

const gcd = (a, b) => (b ? gcd(b, a % b) : a);

/**
 * Band-limited resampling, the same windowed-sinc kernel as
 * torchaudio.functional.resample (sinc_interp_hann, lowpass_filter_width 6,
 * rolloff 0.99), so the model sees what the reference aligner fed it.
 * @param {Float32Array} x
 * @param {number} from
 * @param {number} to
 * @returns {Float32Array}
 */
export function resample(x, from, to) {
  from = Math.round(from); to = Math.round(to);
  if (from === to) return Float32Array.from(x);
  const g = gcd(from, to);
  const orig = from / g, nw = to / g;
  const lpw = 6, rolloff = 0.99;
  const base = Math.min(orig, nw) * rolloff;
  const width = Math.ceil(lpw * orig / base);
  const K = 2 * width + orig;
  const scale = base / orig;
  const kern = new Float64Array(nw * K);
  for (let j = 0; j < nw; j++) {
    for (let i = 0; i < K; i++) {
      let t = (-j / nw + (i - width) / orig) * base;
      t = Math.max(-lpw, Math.min(lpw, t));
      const w = Math.cos(t * Math.PI / lpw / 2) ** 2;
      const a = t * Math.PI;
      kern[j * K + i] = (a === 0 ? 1 : Math.sin(a) / a) * w * scale;
    }
  }
  const n = x.length;
  const outLen = Math.ceil(nw * n / orig);
  const out = new Float32Array(outLen);
  for (let o = 0; o < outLen; o++) {
    const k = Math.floor(o / nw), j = o - k * nw;
    const s0 = k * orig - width;
    const kr = j * K;
    let acc = 0;
    const i0 = Math.max(0, -s0), i1 = Math.min(K, n - s0);
    for (let i = i0; i < i1; i++) acc += kern[kr + i] * x[s0 + i];
    out[o] = acc;
  }
  return out;
}

/** Zero mean, unit variance (variance + 1e-7), as Wav2Vec2FeatureExtractor. */
export function normalizeWave(x) {
  const n = x.length;
  let m = 0;
  for (let i = 0; i < n; i++) m += x[i];
  m = n ? m / n : 0;
  let v = 0;
  for (let i = 0; i < n; i++) v += (x[i] - m) ** 2;
  v = n ? v / n : 0;
  const k = 1 / Math.sqrt(v + 1e-7);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = (x[i] - m) * k;
  return out;
}

/**
 * Clip samples at any rate -> the model's input.
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {{ normalize?: boolean }} [opts]
 * @returns {Float32Array} 16 kHz
 */
export function modelInput(mono, sampleRate, { normalize = true } = {}) {
  const x = resample(mono, sampleRate, MODEL_SR);
  return normalize ? normalizeWave(x) : x;
}

/**
 * Overlapping windows for long audio. Self-attention over a whole rant costs
 * memory quadratic in its length, so audio longer than `chunkS` runs as
 * windows that overlap by 2 * `overlapS`; each window keeps only the frames
 * at least `overlapS` from its inner edges, so every kept frame saw
 * `overlapS` of context on both sides, and the kept ranges tile the frames
 * exactly. Window starts are whole frames apart, so window frame i is global
 * frame start/320 + i. One Viterbi then runs over the stitched log-probs:
 * words never have to be assigned to chunks.
 * @param {number} n samples at 16 kHz
 * @param {{ chunkS?: number, overlapS?: number }} [opts]
 * @returns {Array<{ start: number, end: number, frame0: number, keepFrom: number, keepTo: number }>}
 *   samples [start, end); global frames [keepFrom, keepTo) come from this
 *   window, whose own frame 0 is global frame frame0.
 */
export function planChunks(n, { chunkS = 30, overlapS = 2 } = {}) {
  const total = framesFor(n);
  const chunkF = Math.floor(chunkS / FRAME_S), ovF = Math.ceil(overlapS / FRAME_S);
  if (total <= chunkF || chunkF <= 2 * ovF + 1) {
    return [{ start: 0, end: n, frame0: 0, keepFrom: 0, keepTo: total }];
  }
  const step = chunkF - 2 * ovF;
  const out = [];
  for (let keepFrom = 0; keepFrom < total; keepFrom += step) {
    const keepTo = Math.min(total, keepFrom + step);
    let f0 = Math.max(0, keepFrom - ovF);
    let f1 = Math.min(total, keepTo + ovF);
    // The last window: pull it back so it is full length (more context).
    if (f1 === total) f0 = Math.max(0, Math.min(f0, total - chunkF));
    const start = f0 * FRAME_HOP;
    const end = Math.min(n, (f1 - 1) * FRAME_HOP + FRAME_WIN);
    out.push({ start, end, frame0: f0, keepFrom, keepTo });
  }
  return out;
}

/**
 * Runs `run(samples) -> Promise<{ data: Float32Array, frames: number, vocab: number }>`
 * (raw model logits for one window) over the plan, and stitches the kept
 * frames into one [T x V] array of log-probabilities.
 * @param {Float32Array} x 16 kHz model input
 * @param {(samples: Float32Array, i: number, count: number) => Promise<{data: Float32Array, frames: number, vocab: number}>} run
 * @param {{ chunkS?: number, overlapS?: number, onChunk?: (done: number, count: number) => void }} [opts]
 * @returns {Promise<{ logp: Float32Array, T: number, V: number }>}
 */
export async function emissions(x, run, { chunkS, overlapS, onChunk } = {}) {
  const plan = planChunks(x.length, { chunkS, overlapS });
  const T = plan.length ? plan[plan.length - 1].keepTo : 0;
  let logp = null, V = 0;
  for (let c = 0; c < plan.length; c++) {
    const p = plan[c];
    const r = await run(x.subarray(p.start, p.end), c, plan.length);
    if (!logp) { V = r.vocab; logp = new Float32Array(T * V); }
    logSoftmaxRows(r.data, r.frames, V);
    for (let g = p.keepFrom; g < p.keepTo; g++) {
      const i = Math.min(r.frames - 1, g - p.frame0);
      logp.set(r.data.subarray(i * V, i * V + V), g * V);
    }
    onChunk?.(c + 1, plan.length);
  }
  return { logp: logp ?? new Float32Array(0), T, V };
}
