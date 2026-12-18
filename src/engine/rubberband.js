// Rubber Band (WebAssembly) wrapper: one fitted syllable per renderFit() call.
//
// Pure JavaScript over the vendored rubberband-wasm build, so it runs the same
// in Node (tests, CLI, trial) and in the fit worker. Everything here follows
// measurements recorded in docs/engine-trial.md; the non-obvious rules:
//
// - Offline mode, study + process, with a one-entry key-frame map
//   {leadIn -> leadIn}: the lead-in keeps its natural length and only the body
//   stretches, in one pass with no splice (spec "Engines").
// - Input is fed in 1024-sample blocks with the max process size raised to
//   1024 x the largest local stretch. Feeding the whole slice in one process()
//   call makes R3 silently drop output above ~1.4x (12,420 of 27,342 samples),
//   and a max process size equal to the block makes it log "Forced to increase
//   output buffer" from ~30x.
// - The pitch scale is snapped to the nearest p/q with p, q <= 4096. The
//   engine's resampler is 2-4x slower on ratios it cannot express as a small
//   fraction (2^(7/12): ~80 ms; 442/295, 0.002 cents away: ~29 ms). The snap
//   costs at most 0.21 cents over +-36 semitones.
// - R3 cannot fully stretch a short segment at the end of the input: with
//   segments of 2,048 samples or fewer the render stops at about n + 3,600
//   samples (+7 st) or n + 5,500 (-7 st) whatever the requested length (a
//   46 ms body at 3x came out 12,390 of 12,916 samples); 3,000+ was fine.
//   When the segment after the anchor is shorter than TAIL_GUARD (4096, a
//   margin), zeros are appended so it is TAIL_GUARD long; the whole
//   segment, zeros included, keeps one ratio, so the real body still ends
//   exactly at leadIn + bodyOut and the extra output is cut.
//   (Padding with a second key frame at the end does not work: R3 then fails
//   to reach large ratios inside the segment.)
// - A segment is stretched at most MAX_SEGMENT_RATIO times; longer requests
//   (only possible from a near-empty body) are rendered to that length and
//   filled with silence after a short fade, so the length stays exact.
// - rubberband_reset() clears the key-frame map, so every render sets ratio,
//   scale, expected duration, max process size and map again. A reset R3
//   stretcher renders bit-identically to a fresh one; a reset R2 stretcher
//   does not (of 72 trial renders, 15 came out the wrong length and 22
//   threw), so R2 stretchers are never reused.

import { RubberBandInterface, RubberBandOption } from '../../vendor/rubberband-wasm/index.esm.js';

const O = RubberBandOption;

/** Input block fed to study()/process(). See the header for why it is small. */
export const PROCESS_BLOCK = 1024;
/** Largest numerator and denominator of the snapped pitch scale (0 disables snapping). */
export const PITCH_MAX_TERM = 4096;
/** Smallest body the engine is asked for: a 0-1 sample body makes R3 log "outhop calculated as: 0". */
const MIN_ENGINE_BODY = 4;
/** Samples retrieved per retrieve() call. */
const RETRIEVE_CHUNK = 16384;
/** A render whose engine output falls short by more than this is an engine fault. */
const SHORTFALL_TOLERANCE = 32;
/** Shortest stretched segment (samples at 48 kHz or below) R3 renders to full length; see the header. */
const TAIL_GUARD = 4096;
/** Largest stretch of the segment after the anchor (64x: a 50 ms vowel held for 3.2 s). */
export const MAX_SEGMENT_RATIO = 64;
/** Fade (ms) before the silence that fills a capped stretch. */
const CAP_FADE_MS = 5;

/**
 * Engine settings per job quality. Both are R3 (EngineFiner): R2 (EngineFaster)
 * misplaces the anchor by up to 50 ms whenever it shifts pitch, which breaks
 * the anchor pin (docs/engine-trial.md, criterion 2), and R3 with a snapped
 * pitch scale already renders at 0.05-0.13 of real time. The pitch option has no
 * effect in offline mode (bit-identical output), so it is not a knob here.
 */
export const ENGINE_PRESETS = Object.freeze({
  preview: Object.freeze({ engine: 'finer', window: 'standard', reuse: true, pitchSnap: PITCH_MAX_TERM }),
  export: Object.freeze({ engine: 'finer', window: 'standard', reuse: true, pitchSnap: PITCH_MAX_TERM }),
});

const ENGINE_BITS = { finer: O.RubberBandOptionEngineFiner, faster: O.RubberBandOptionEngineFaster };
const WINDOW_BITS = { standard: O.RubberBandOptionWindowStandard, short: O.RubberBandOptionWindowShort, long: O.RubberBandOptionWindowLong };
const PITCH_BITS = { speed: O.RubberBandOptionPitchHighSpeed, quality: O.RubberBandOptionPitchHighQuality, consistency: O.RubberBandOptionPitchHighConsistency };

/**
 * Engine config for a job: the preset for `job.quality` ('preview' by
 * default) with `job.engineConfig` merged over it. engineConfig exists for the
 * engine trial's speed matrix; app code should only set `quality`.
 * @returns {{engine: 'finer'|'faster', window: string, pitch?: string, reuse: boolean, pitchSnap: number}}
 */
export function resolveEngineConfig(job) {
  const base = ENGINE_PRESETS[job.quality] || ENGINE_PRESETS.preview;
  return job.engineConfig ? { ...base, ...job.engineConfig } : base;
}

/** Rubber Band option bits for a resolved engine config. */
export function engineOptions(cfg, formantPreserve = true) {
  let o = O.RubberBandOptionProcessOffline | O.RubberBandOptionThreadingNever;
  o |= ENGINE_BITS[cfg.engine] ?? O.RubberBandOptionEngineFiner;
  o |= WINDOW_BITS[cfg.window] ?? 0;
  o |= PITCH_BITS[cfg.pitch] ?? O.RubberBandOptionPitchHighQuality;
  if (formantPreserve) o |= O.RubberBandOptionFormantPreserved;
  return o;
}

/** Semitones rounded to 1e-3, the resolution of fitJobKey, so the key fully determines the render. */
export function roundSemitones(semitones) {
  const r = Math.round((+semitones || 0) * 1000) / 1000;
  return r === 0 ? 0 : r; // folds -0
}

/**
 * Best rational approximation p/q of x > 0 with p <= maxTerm and q <= maxTerm
 * (continued fractions plus the last semiconvergent). Bounding both terms keeps
 * the relative error the same for a scale and its inverse.
 * @returns {[number, number]}
 */
export function rationalApprox(x, maxTerm = PITCH_MAX_TERM) {
  if (!(x > 0) || !Number.isFinite(x)) throw new RangeError(`rationalApprox: bad value ${x}`);
  let p0 = 0, q0 = 1, p1 = 1, q1 = 0;
  let v = x;
  for (let i = 0; i < 64; i++) {
    const a = Math.floor(v);
    const p2 = a * p1 + p0, q2 = a * q1 + q0;
    if (q2 > maxTerm || p2 > maxTerm) {
      // Largest k keeping the semiconvergent (k*p1+p0)/(k*q1+q0) inside the bounds.
      const kq = q1 > 0 ? Math.floor((maxTerm - q0) / q1) : Infinity;
      const kp = p1 > 0 ? Math.floor((maxTerm - p0) / p1) : Infinity;
      const k = Math.min(kq, kp, a);
      if (k >= 1) {
        const ps = k * p1 + p0, qs = k * q1 + q0;
        if (q1 === 0 || Math.abs(ps / qs - x) < Math.abs(p1 / q1 - x)) return [ps, qs];
      }
      return q1 === 0 ? [Math.min(maxTerm, Math.max(1, Math.round(x))), 1] : [p1, q1];
    }
    p0 = p1; q0 = q1; p1 = p2; q1 = q2;
    const frac = v - a;
    if (frac < 1e-12) break;
    v = 1 / frac;
  }
  return [p1, q1];
}

/** Pitch scale sent to the engine for a shift: 2^(st/12) snapped to p/q with p, q <= maxTerm (0: exact). */
export function pitchScaleFor(semitones, maxTerm = PITCH_MAX_TERM) {
  const exact = 2 ** (roundSemitones(semitones) / 12);
  if (!maxTerm) return exact;
  const [p, q] = rationalApprox(exact, maxTerm);
  return p / q;
}

/**
 * Loads the engine. `wasmSource` is a WebAssembly.Module, an ArrayBuffer or a
 * Uint8Array. Compiles with WebAssembly.compile (never compileStreaming) so a
 * host serving .wasm with the wrong MIME type still works.
 * @returns {Promise<RubberBandEngine>}
 */
export async function loadRubberBand(wasmSource) {
  let module = wasmSource;
  let compileMs = 0;
  if (!(wasmSource instanceof WebAssembly.Module)) {
    const bytes = wasmSource instanceof ArrayBuffer || ArrayBuffer.isView(wasmSource) ? wasmSource : null;
    if (!bytes) throw new TypeError('loadRubberBand: expected a WebAssembly.Module, ArrayBuffer or Uint8Array');
    const t0 = performance.now();
    module = await WebAssembly.compile(bytes);
    compileMs = performance.now() - t0;
  }
  const t1 = performance.now();
  const api = await RubberBandInterface.initialize(module);
  const instantiateMs = performance.now() - t1;
  api.rubberband_set_default_debug_level(0);
  return new RubberBandEngine(api, module, { compileMs, instantiateMs });
}

/**
 * A loaded engine: the wasm interface plus one idle stretcher per
 * (sample rate, option bits) for reuse. Not thread-safe; one per worker.
 */
export class RubberBandEngine {
  constructor(api, module, timings) {
    this.api = api;
    this.module = module;
    this.timings = timings;
    /** @type {Map<string, number>} idle stretcher per config key */
    this._idle = new Map();
    /** Details of the most recent engine render (null for fast paths). */
    this.lastRender = null;
    this.counters = { renders: 0, identity: 0, created: 0, reused: 0 };
  }

  /** Bytes of wasm linear memory, for leak checks. */
  get memoryBytes() {
    return this.api.wasm.exports.memory.buffer.byteLength;
  }

  _acquire(sampleRate, options, reuse) {
    const key = `${sampleRate}|${options}`;
    const api = this.api;
    if (reuse) {
      const state = this._idle.get(key);
      if (state) {
        this._idle.delete(key);
        api.rubberband_reset(state);
        this.counters.reused++;
        return { key, state, fresh: false };
      }
    }
    const state = api.rubberband_new(sampleRate, 1, options, 1, 1);
    if (!state) throw new Error('rubberband_new failed');
    api.rubberband_set_debug_level(state, 0);
    this.counters.created++;
    return { key, state, fresh: true };
  }

  _release(slot, keep) {
    if (keep && !this._idle.has(slot.key)) this._idle.set(slot.key, slot.state);
    else this.api.rubberband_delete(slot.state);
  }

  /** Deletes every idle stretcher. The engine stays usable. */
  dispose() {
    for (const state of this._idle.values()) this.api.rubberband_delete(state);
    this._idle.clear();
  }
}

function checkJob(job) {
  if (!job || !(job.samples instanceof Float32Array)) throw new TypeError('renderFit: job.samples must be a Float32Array');
  if (!(job.sampleRate > 0) || !Number.isFinite(job.sampleRate)) throw new TypeError(`renderFit: bad sampleRate ${job.sampleRate}`);
  if (!Number.isFinite(+job.leadIn) || !Number.isFinite(+job.bodyOut)) throw new TypeError('renderFit: leadIn and bodyOut must be numbers of samples');
}

/**
 * Fits one syllable: pitch shift by `semitones` (formants preserved unless
 * `formantPreserve === false`) and stretch so the output is exactly
 * `leadIn + bodyOut` samples long, with input sample `leadIn` (the anchor)
 * landing on output sample `leadIn`.
 *
 * @param {RubberBandEngine} rb
 * @param {{samples: Float32Array, sampleRate: number, leadIn: number, bodyOut: number,
 *          semitones?: number, formantPreserve?: boolean, quality?: 'preview'|'export',
 *          engineConfig?: object}} job  leadIn and bodyOut are in samples
 * @returns {Float32Array} a new array, never a view of job.samples
 */
export function renderFit(rb, job) {
  checkJob(job);
  const samples = job.samples;
  const n = samples.length;
  const leadIn = Math.min(n, Math.max(0, Math.round(+job.leadIn)));
  const bodyOut = Math.max(0, Math.round(+job.bodyOut));
  const outLen = leadIn + bodyOut;
  const semitones = roundSemitones(job.semitones);
  rb.counters.renders++;
  rb.lastRender = null;

  const out = new Float32Array(outLen);
  if (outLen === 0 || n === 0) return out;
  // Identity: natural length, no shift. A copy, so callers may own the result.
  if (outLen === n && semitones === 0) {
    out.set(samples);
    rb.counters.identity++;
    return out;
  }

  const cfg = resolveEngineConfig(job);
  const options = engineOptions(cfg, job.formantPreserve !== false);
  const scale = pitchScaleFor(semitones, cfg.pitchSnap ?? PITCH_MAX_TERM);
  const bodyIn = n - leadIn;
  // Pin only when there is both a lead-in and a body to keep apart; otherwise
  // the even stretch is already the right map. (`pin: false` exists so the
  // trial can show what the map prevents.)
  const pin = cfg.pin !== false && leadIn > 0 && bodyIn > 0;
  // The stretched segment: the body when pinned, else the whole clip. The
  // engine renders at least MIN_ENGINE_BODY samples of it and at most
  // MAX_SEGMENT_RATIO times its input; the result is trimmed or filled to
  // exactly outLen below.
  const segStart = pin ? leadIn : 0;
  const segIn = n - segStart;
  const segOut = Math.min(Math.max(outLen - segStart, MIN_ENGINE_BODY), segIn * MAX_SEGMENT_RATIO);
  const capped = outLen - segStart > segOut;
  const guard = Math.ceil(TAIL_GUARD * Math.max(1, job.sampleRate / 48000));
  const pad = segIn < guard ? guard - segIn : 0;
  const total = n + pad;
  const segRatio = segOut / segIn;
  const engineLen = segStart + Math.round((segIn + pad) * segRatio);
  const ratio = engineLen / total;
  const localRatio = Math.max(1, ratio, segRatio);
  const block = Math.min(PROCESS_BLOCK, total);
  const maxProcess = Math.ceil(block * localRatio);
  const keep = Math.min(outLen, segStart + segOut); // engine samples copied out

  // R2 keeps offline state across rubberband_reset(); 'always' exists only so
  // the trial can demonstrate that.
  const reuse = cfg.reuse === 'always' || (cfg.reuse !== false && cfg.engine !== 'faster');
  const api = rb.api;
  const slot = rb._acquire(job.sampleRate, options, reuse);
  const state = slot.state;
  let ok = false;
  let inPtr = 0, inChan = 0, outPtr = 0, outChan = 0, fromPtr = 0, toPtr = 0;
  let produced = 0, written = 0;
  try {
    api.rubberband_set_time_ratio(state, ratio);
    api.rubberband_set_pitch_scale(state, scale);
    api.rubberband_set_expected_input_duration(state, total);
    api.rubberband_set_max_process_size(state, maxProcess);

    inPtr = api.malloc(total * 4);
    inChan = api.malloc(4);
    outPtr = api.malloc(RETRIEVE_CHUNK * 4);
    outChan = api.malloc(4);
    if (!inPtr || !inChan || !outPtr || !outChan) throw new Error('renderFit: wasm malloc failed');
    api.memWrite(inPtr, samples);
    if (pad) api.memWrite(inPtr + n * 4, new Float32Array(pad));
    api.memWritePtr(outChan, outPtr);

    for (let off = 0; off < total; off += block) {
      const len = Math.min(block, total - off);
      api.memWritePtr(inChan, inPtr + off * 4);
      api.rubberband_study(state, inChan, len, off + len >= total ? 1 : 0);
    }

    // Always set the map, even empty: a reused stretcher must not keep an old one.
    if (pin) {
      fromPtr = api.malloc(4);
      toPtr = api.malloc(4);
      api.memWrite(fromPtr, new Uint32Array([leadIn]));
      api.memWrite(toPtr, new Uint32Array([leadIn]));
      api.rubberband_set_key_frame_map(state, 1, fromPtr, toPtr);
    } else {
      api.rubberband_set_key_frame_map(state, 0, 0, 0);
    }

    const drain = () => {
      let avail;
      while ((avail = api.rubberband_available(state)) > 0) {
        const got = api.rubberband_retrieve(state, outChan, Math.min(avail, RETRIEVE_CHUNK));
        if (got <= 0) break;
        const room = keep - written;
        if (room > 0) {
          // Re-read the heap view every time: process() may grow wasm memory.
          const view = api.memReadF32(outPtr, Math.min(got, room));
          out.set(view, written);
          written += view.length;
        }
        produced += got;
      }
      return avail;
    };

    for (let off = 0; off < total; off += block) {
      const len = Math.min(block, total - off);
      api.memWritePtr(inChan, inPtr + off * 4);
      api.rubberband_process(state, inChan, len, off + len >= total ? 1 : 0);
      drain();
    }
    // Offline mode finishes inside the final process() call; one more drain
    // collects what is left, and available() then reports -1.
    drain();

    if (produced < engineLen - SHORTFALL_TOLERANCE) {
      throw new Error(`renderFit: engine returned ${produced} of ${engineLen} samples`);
    }
    if (capped) {
      // Silence after the capped stretch; fade the last rendered samples into it.
      const fade = Math.min(written, Math.round((CAP_FADE_MS * job.sampleRate) / 1000));
      for (let k = 0; k < fade; k++) out[written - fade + k] *= Math.cos((Math.PI / 2) * ((k + 0.5) / fade));
    }
    ok = true;
  } finally {
    for (const p of [inPtr, inChan, outPtr, outChan, fromPtr, toPtr]) if (p) api.free(p);
    // A stretcher that threw mid-render is never reused.
    rb._release(slot, ok && reuse);
  }
  rb.lastRender = {
    expected: engineLen, produced, fresh: slot.fresh, options, scale, pinned: pin,
    block, maxProcess, engine: cfg.engine, window: cfg.window, pad, capped,
  };
  return out;
}

/**
 * Applies boundary fades and an optional hard cut. Equal-power fades
 * (sin/cos quarter waves sampled at bin centres, so a fade-out and a fade-in
 * of the same length sum to constant power). The fade-out always ends the
 * returned array, including after a truncation. Fades longer than the clip
 * are shrunk proportionally. Pure; returns a new array.
 *
 * @param {Float32Array} samples
 * @param {{fadeInMs?: number, fadeOutMs?: number, truncateAtSample?: number|null, sampleRate: number}} opts
 */
export function shapeClip(samples, { fadeInMs = 0, fadeOutMs = 0, truncateAtSample = null, sampleRate } = {}) {
  if (!(sampleRate > 0)) throw new TypeError('shapeClip: sampleRate is required');
  let n = samples.length;
  if (truncateAtSample != null && Number.isFinite(+truncateAtSample)) {
    n = Math.min(n, Math.max(0, Math.round(+truncateAtSample)));
  }
  const out = samples.slice(0, n);
  let fi = Math.max(0, Math.round((fadeInMs * sampleRate) / 1000));
  let fo = Math.max(0, Math.round((fadeOutMs * sampleRate) / 1000));
  if (fi + fo > n) {
    const k = n / (fi + fo);
    fi = Math.floor(fi * k);
    fo = Math.floor(fo * k);
  }
  const half = Math.PI / 2;
  for (let i = 0; i < fi; i++) out[i] *= Math.sin((half * (i + 0.5)) / fi);
  for (let k = 0, j = n - fo; k < fo; k++, j++) out[j] *= Math.cos((half * (k + 0.5)) / fo);
  return out;
}

/**
 * 64-bit content hash of a Float32Array as 16 hex digits (two independent
 * 32-bit FNV-1a style lanes over the IEEE bit patterns). ~0.1 ms per 10k samples.
 */
export function hashSamples(samples) {
  const words = new Uint32Array(samples.buffer, samples.byteOffset, samples.length);
  let h1 = 0x811c9dc5 | 0;
  let h2 = 0x9747b28c | 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    h1 = Math.imul(h1 ^ w, 0x01000193);
    h2 = Math.imul(h2 ^ ((w >>> 16) | (w << 16)), 0x5bd1e995);
    h2 ^= h2 >>> 13;
  }
  h1 = Math.imul(h1 ^ (h1 >>> 15), 0x2c1b3c6d);
  h2 = Math.imul(h2 ^ (h2 >>> 15), 0x297a2d39);
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

/**
 * Stable cache key of a fit job. Semitones are rounded to 1e-3 and lengths to
 * whole samples, the same rounding renderFit applies, so equal keys always mean
 * identical renders. The job carries no syllable id, so the source is
 * identified by `job.sourceKey` when given, else by a content hash of
 * `job.samples` (plus its length and sample rate).
 */
export function fitJobKey(job) {
  const n = job.samples ? job.samples.length : 0;
  const src = job.sourceKey != null ? `s:${job.sourceKey}` : `h:${hashSamples(job.samples)}`;
  const leadIn = Math.min(n, Math.max(0, Math.round(+job.leadIn || 0)));
  const bodyOut = Math.max(0, Math.round(+job.bodyOut || 0));
  const semis = roundSemitones(job.semitones).toFixed(3);
  const cfg = job.engineConfig ? `|${Object.keys(job.engineConfig).sort().map((k) => `${k}=${job.engineConfig[k]}`).join(',')}` : '';
  return `${src}|n${n}|sr${job.sampleRate}|l${leadIn}|b${bodyOut}|st${semis}|f${job.formantPreserve !== false ? 1 : 0}|q${job.quality || 'preview'}${cfg}`;
}
