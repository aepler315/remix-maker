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
//   And R3 fades out wherever its analysis windows run into the end of the
//   input: a body that simply ends there goes quiet well before the end of
//   its stretched length (on an earlier cut of clip1's "of", a 37 ms body at
//   19x was audible for 550 of 725 ms; a 100 ms body at 8x ended at 80-85%). So the body is always followed by
//   a tail extension of continuing signal (fillTail: a pitch period of its
//   end looped, or a mirror where it is unvoiced), at least TAIL_EXTEND long and
//   long enough that the stretched segment reaches TAIL_GUARD. The whole
//   segment, extension included, keeps one ratio, so the real body still
//   ends exactly at leadIn + bodyOut and the extra output is cut there.
//   (Zeros in place of the extension fix the length but not the fade; a
//   second key frame at the end makes R3 fail to reach large ratios inside
//   the segment.)
// - Cost follows the engine's output, extension included (41-65 ms of render
//   per second of output in the trial's app jobs), so it is capped on that, not on the
//   stretch ratio, and a held syllable fills its slot: the engine renders up
//   to MAX_TAIL_OVERHEAD x the requested output (at least ENGINE_FLOOR_SECONDS,
//   at most MAX_ENGINE_SECONDS), and at most MAX_SEGMENT_RATIO (R3's own
//   limit) times its input. Only a body under ~1,024 samples, a slot of tens
//   of seconds or a stretch of hundreds of times reaches the cap; such a
//   render stops there and is filled with silence after a short fade, so the
//   length stays exact.
// - rubberband_reset() clears the key-frame map, so every render sets ratio,
//   scale, expected duration, max process size and map again. A reset R3
//   stretcher renders bit-identically to a fresh one (72/72 in the trial); a
//   reset R2 stretcher does not (2026-12-18 trial: 17 of 72 renders matched a
//   fresh instance, 23 came out the wrong length and 8 threw; the counts move
//   between runs and cuts), so R2 stretchers are never reused.

import { RubberBandInterface, RubberBandOption } from '../../vendor/rubberband-wasm/index.esm.js';

const O = RubberBandOption;

/** Input block fed to study()/process(). See the header for why it is small. */
export const PROCESS_BLOCK = 1024;
/** Largest numerator and denominator of the snapped pitch scale (0 disables snapping). */
export const PITCH_MAX_TERM = 4096;
/** Smallest body the engine is asked for: a 0-1 sample body makes R3 log "outhop calculated as: 0". */
export const MIN_ENGINE_BODY = 4;
/** Samples retrieved per retrieve() call. */
const RETRIEVE_CHUNK = 16384;
/** A render whose engine output falls short by more than this is an engine fault. */
const SHORTFALL_TOLERANCE = 32;
/** Shortest stretched segment (samples at 48 kHz or below) R3 renders to full length; see the header. */
export const TAIL_GUARD = 4096;
/** Shortest tail extension (samples at 48 kHz or below). 1,024 recovers as much as 2,048 or 4,096 on 100-300 ms bodies at 3-19x (.smoke/engine/tail-extend.mjs). */
export const TAIL_EXTEND = 1024;
/** Shortest stretch of input the tail mirror reflects (ms); a shorter body borrows the end of its lead-in. */
const MIRROR_MIN_MS = 20;
/** Window (ms) at the end of the slice in which the tail loop looks for a pitch period. */
const LOOP_WINDOW_MS = 30;
/** Normalised autocorrelation a period needs before the tail loops it (else it is mirrored). */
const LOOP_MIN_CORR = 0.5;
/** Energy share of the loudest period a period needs to be looped (-3 dB; a period faded out linearly holds 1/3). */
const LOOP_FULL = 0.5;
/** Most engine output per render (seconds, extension included): ~4.5 s of render. */
export const MAX_ENGINE_SECONDS = 60;
/** Engine output always allowed (seconds): ~0.45 s of render, the old 64x cap on a 4,096-sample segment. */
export const ENGINE_FLOOR_SECONDS = 6;
/** Most engine output per sample of requested output, between the floor and MAX_ENGINE_SECONDS. */
export const MAX_TAIL_OVERHEAD = 4;
/**
 * Largest stretch of the segment after the anchor, divided by the pitch scale
 * when shifting up. R3's limits: its effective stretch (time ratio x pitch
 * scale) cannot pass 512, where its input hop would drop below one sample
 * ("Ratio yields ideal inhop < minimum, results may be suspect", seen at 450x
 * +2.5 st), and it refuses a max process size (1024 x ratio here) over
 * 524,288. So 500x unshifted, 250x at +12 st: a 37 ms body fills at most
 * 18.5 s. A longer request stops there, fades over CAP_FADE_MS and is silent
 * to its exact length; lastRender.capped and lastRender.segOut report it (the
 * renderer and UI must surface it: docs/engine-trial.md, "Stretch cap").
 * The cap keeps each render under 512, and so does the transition on a
 * reused stretcher: rubberband_reset() keeps the old ratio and scale, so a
 * reused stretcher is set back to time ratio 1 before the new pitch scale and
 * then the new ratio. Setting either one first would briefly pair it with the
 * old other one (after a capped +12 st render, time ratio ~352x x the old
 * pitch scale 2 = ~704x; after a capped 0 st render at ~500x, the new scale 2
 * x 500 = ~1000x) and R3 would log the inhop warning. The output was
 * bit-identical either way (.smoke/integ/engine-audio/hashes.mjs).
 */
export const MAX_SEGMENT_RATIO = 500;
/** Fade (ms) before the silence that fills a capped stretch. */
const CAP_FADE_MS = 5;

/**
 * Engine settings per job quality. Both are R3 (EngineFiner): R2 (EngineFaster)
 * misplaces the anchor whenever it shifts pitch (probe max 82.4 ms at -7 st and
 * 39.3 ms at +7 st, against 1.7 ms unshifted, in the 2026-12-18 trial), which
 * breaks the anchor pin (docs/engine-trial.md, criterion 2), and R3 with a
 * snapped pitch scale already renders at a median 0.055-0.136 of real time in
 * the Chrome worker (worst single render 0.31). The pitch option has no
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
 * The segment arithmetic of renderFit for a job, without rendering: which
 * part of the input stretches, how much of it the engine renders and whether
 * that hits the stretch cap (lastRender.capped). renderFit uses exactly these
 * numbers, so a caller can predict the cap (renderer fitCapOf) with no
 * mirrored constants. Pure; never touches the engine.
 *
 * @param {object} job a renderFit job (samples only need a length)
 * @returns {{ engine: boolean, capped: boolean, segStart: number, segIn: number, segOut: number, keep: number,
 *   outLen: number, leadIn: number, semitones: number, cfg?: object, scale?: number, pin?: boolean, extend?: boolean,
 *   ext?: number, total?: number, want?: number, engineLen?: number, ratio?: number, maxProcess?: number, block?: number }|null}
 *   engine: false for the fast paths (empty, identity copy), where nothing
 *   stretches. segStart: first input sample of the stretched segment (the
 *   anchor when pinned, else 0); segIn / segOut: its input / rendered length;
 *   keep: engine samples copied to the output (the rest is silence when capped).
 *   null when the job has no sample length or sample rate.
 */
export function fitSegmentOf(job) {
  const n = job?.samples?.length;
  const sr = job?.sampleRate;
  if (!Number.isInteger(n) || !(sr > 0) || !Number.isFinite(sr)) return null;
  const leadIn = Math.min(n, Math.max(0, Math.round(+job.leadIn || 0)));
  const bodyOut = Math.max(0, Math.round(+job.bodyOut || 0));
  const outLen = leadIn + bodyOut;
  const semitones = roundSemitones(job.semitones);
  if (outLen === 0 || n === 0 || (outLen === n && semitones === 0)) {
    return { engine: false, capped: false, segStart: 0, segIn: n, segOut: outLen, keep: outLen, outLen, leadIn, semitones };
  }
  const cfg = resolveEngineConfig(job);
  const scale = pitchScaleFor(semitones, cfg.pitchSnap ?? PITCH_MAX_TERM);
  const bodyIn = n - leadIn;
  // Pin only when there is both a lead-in and a body to keep apart; otherwise
  // the even stretch is already the right map. (`pin: false` exists so the
  // trial can show what the map prevents.)
  const pin = cfg.pin !== false && leadIn > 0 && bodyIn > 0;
  // The stretched segment: the body when pinned, else the whole clip. It and
  // its tail extension render at one ratio; the engine is asked for at least
  // MIN_ENGINE_BODY samples of it and at most the budget (header); the result
  // is trimmed or filled to exactly outLen.
  const segStart = pin ? leadIn : 0;
  const segIn = n - segStart;
  const srScale = Math.max(1, sr / 48000);
  // tail: 'zero' (the old zero guard, no extension past it) exists only so the
  // trial can show what the extension prevents.
  const extend = cfg.tail !== 'zero';
  const guard = Math.ceil(TAIL_GUARD * srScale);
  const ext = extend ? Math.max(guard - segIn, Math.ceil((cfg.tailExtend ?? TAIL_EXTEND) * srScale)) : Math.max(0, guard - segIn);
  const total = n + ext;
  const want = Math.max(outLen - segStart, MIN_ENGINE_BODY);
  const budget = Math.max(segIn + ext, Math.min(MAX_ENGINE_SECONDS * sr, Math.max(ENGINE_FLOOR_SECONDS * sr, MAX_TAIL_OVERHEAD * want)));
  const segOut = Math.min(want, Math.floor((segIn * MAX_SEGMENT_RATIO) / Math.max(1, scale)), Math.floor((budget * segIn) / (segIn + ext)));
  const capped = outLen - segStart > segOut;
  const segRatio = segOut / segIn;
  const engineLen = segStart + Math.round((segIn + ext) * segRatio);
  const ratio = engineLen / total;
  const localRatio = Math.max(1, ratio, segRatio);
  const block = Math.min(PROCESS_BLOCK, total);
  const maxProcess = Math.ceil(block * localRatio);
  const keep = Math.min(outLen, segStart + segOut); // engine samples copied out
  return {
    engine: true, capped, segStart, segIn, segOut, keep, outLen, leadIn, semitones,
    cfg, scale, pin, extend, ext, total, want, engineLen, ratio, maxProcess, block,
  };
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
  const seg = fitSegmentOf(job);
  const { outLen, leadIn } = seg;
  rb.counters.renders++;
  rb.lastRender = null;

  const out = new Float32Array(outLen);
  if (outLen === 0 || n === 0) return out;
  // Identity: natural length, no shift. A copy, so callers may own the result.
  if (!seg.engine) {
    out.set(samples);
    rb.counters.identity++;
    return out;
  }

  const { cfg, scale, pin, extend, segStart, ext, total, capped, segOut, engineLen, ratio, block, maxProcess, keep } = seg;
  const options = engineOptions(cfg, job.formantPreserve !== false);
  const sr = job.sampleRate;
  let tail = 'zero';

  // R2 keeps offline state across rubberband_reset(); 'always' exists only so
  // the trial can demonstrate that.
  const reuse = cfg.reuse === 'always' || (cfg.reuse !== false && cfg.engine !== 'faster');
  const api = rb.api;
  const slot = rb._acquire(sr, options, reuse);
  const state = slot.state;
  let ok = false;
  let inPtr = 0, inChan = 0, outPtr = 0, outChan = 0, fromPtr = 0, toPtr = 0;
  let produced = 0, written = 0;
  try {
    // A reused stretcher still holds the last job's ratio and scale; going
    // through ratio 1 keeps ratio x scale inside R3's limit at every step
    // (MAX_SEGMENT_RATIO). A fresh one starts at 1 and 1.
    if (!slot.fresh) api.rubberband_set_time_ratio(state, 1);
    api.rubberband_set_pitch_scale(state, scale);
    api.rubberband_set_time_ratio(state, ratio);
    api.rubberband_set_expected_input_duration(state, total);
    api.rubberband_set_max_process_size(state, maxProcess);

    inPtr = api.malloc(total * 4);
    inChan = api.malloc(4);
    outPtr = api.malloc(RETRIEVE_CHUNK * 4);
    outChan = api.malloc(4);
    if (!inPtr || !inChan || !outPtr || !outChan) throw new Error('renderFit: wasm malloc failed');
    // Written straight into the heap (no staging copy); the view is valid
    // until the next call into the engine, which may grow its memory.
    const heapIn = api.memReadF32(inPtr, total);
    heapIn.set(samples);
    if (ext && extend) tail = fillTail(heapIn, n, Math.min(segStart, Math.max(0, n - Math.round((MIRROR_MIN_MS * sr) / 1000))), ext, sr);
    else if (ext) heapIn.fill(0, n);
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
      const fade = Math.min(written, Math.round((CAP_FADE_MS * sr) / 1000));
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
    block, maxProcess, engine: cfg.engine, window: cfg.window, pad: ext, tail, capped, segOut,
  };
  return out;
}

/**
 * Pitch period (samples, fractional) of the last LOOP_WINDOW_MS of
 * x[0 .. n): the shortest lag between 2 and 15 ms (500-65 Hz, the speech
 * pitch range) whose normalised autocorrelation is a local peak within 10 %
 * of the best, or 0 when nothing reaches LOOP_MIN_CORR (unvoiced or too
 * short). No allocation.
 */
function loopPeriod(x, n, sr) {
  const win = Math.min(n, Math.round((LOOP_WINDOW_MS * sr) / 1000));
  const minLag = Math.max(2, Math.floor(sr / 500));
  const maxLag = Math.min(Math.ceil(sr / 65), (win >> 1) - 1);
  if (maxLag <= minLag) return 0;
  if (loopCorr.length < maxLag + 2) loopCorr = new Float64Array(maxLag + 2);
  const r = loopCorr;
  const a = n - win;
  // Lags scale with the rate and so does the window: above 48 kHz the sums
  // skip samples, so the cost stays that of 48 kHz (~1 ms) per render.
  const step = Math.max(1, Math.floor(sr / 48000));
  let best = 0;
  for (let k = minLag - 1; k <= maxLag + 1; k++) {
    let acc = 0, e0 = 0, e1 = 0;
    for (let i = a + k; i < n; i += step) {
      const u = x[i], v = x[i - k];
      acc += u * v; e0 += u * u; e1 += v * v;
    }
    r[k] = e0 > 0 && e1 > 0 ? acc / Math.sqrt(e0 * e1) : 0;
    if (k >= minLag && k <= maxLag && r[k] > best) best = r[k];
  }
  if (best < LOOP_MIN_CORR) return 0;
  // The shortest qualifying peak: a multiple of the period would loop as
  // well, but the shortest stays closest to the body's final waveform. The
  // peak is refined to a fraction of a sample (parabola through it and its
  // neighbours): looping a whole number of samples of a 220.5-sample period
  // drifts by a sample every few periods.
  for (let k = minLag; k <= maxLag; k++) {
    if (r[k] >= 0.9 * best && r[k] >= r[k - 1] && r[k] >= r[k + 1]) {
      const den = r[k - 1] - 2 * r[k] + r[k + 1];
      return den < 0 ? k + (0.5 * (r[k - 1] - r[k + 1])) / den : k;
    }
  }
  return 0;
}
/** Scratch for loopPeriod's correlations (grows to the largest lag seen). */
let loopCorr = new Float64Array(1024);

/**
 * Fills x[n .. n + ext) with continuing signal for the engine's analysis
 * windows to run into.
 * - Voiced: the body continued as a forward loop of one pitch period at the
 *   fractional period, so the phase keeps advancing as in the body (each
 *   wrap jumps back a whole number of periods, rounded per wrap, so the
 *   error never exceeds half a sample). A sample mirror instead reverses the
 *   phase advance, and R3 then detunes the end of the body (100 ms body at
 *   +7 st, 3-19x: the last 40 % off by 16-19 cents, worst 46; looped: about
 *   as close as an unpadded render). The looped period is the one nearest
 *   the end at no less than LOOP_FULL of the loudest in the window, so the
 *   faded last periods of a body cut with an end ramp are not frozen, and
 *   the first looped period rises from the body's final level, so the
 *   extension starts without a step.
 * - Unvoiced (no clear period) or too short: a back-and-forth mirror of
 *   x[from .. n) (x[n-1], x[n-2], ..., x[from], x[from], x[from+1], ...),
 *   which never jumps; noise has no phase to keep.
 * @returns {'loop'|'mirror'|'zero'} what was written
 */
function fillTail(x, n, from, ext, sr) {
  const Pf = loopPeriod(x, n, sr);
  if (Pf) {
    const P = Math.ceil(Pf);
    const win = Math.min(n, Math.round((LOOP_WINDOW_MS * sr) / 1000));
    const blocks = Math.min(loopEnergy.length, Math.max(1, Math.floor(win / P)));
    let eMax = 0;
    for (let b = 0; b < blocks; b++) {
      let e = 0;
      for (let i = n - (b + 1) * P; i < n - b * P; i++) e += x[i] * x[i];
      loopEnergy[b] = e;
      if (e > eMax) eMax = e;
    }
    let lo = 0;
    while (loopEnergy[lo] < LOOP_FULL * eMax) lo++;
    const q = Math.max(1, P >> 2);
    let eEnd = 0;
    for (let i = n - q; i < n; i++) eEnd += x[i] * x[i];
    const g0 = Math.min(1, Math.sqrt((eEnd * P) / (q * loopEnergy[lo] + 1e-30)));
    // Output sample n + k reads n + k - round(M * Pf), M whole periods back;
    // M steps up whenever the read reaches the end of the looped period.
    const limit = n - Math.round(lo * Pf);
    let M = lo + 1, off = Math.round(M * Pf);
    for (let k = 0; k < ext; k++) {
      let src = n + k - off;
      while (src >= limit) { M++; off = Math.round(M * Pf); src = n + k - off; }
      const v = x[src < 0 ? 0 : src];
      x[n + k] = k < P ? v * (g0 + ((1 - g0) * (k + 0.5)) / P) : v;
    }
    return 'loop';
  }
  const len = n - from;
  if (len <= 0) { x.fill(0, n, n + ext); return 'zero'; }
  for (let k = 0, j = 0, back = true; k < ext; k++) {
    x[n + k] = back ? x[n - 1 - j] : x[from + j];
    if (++j === len) { j = 0; back = !back; }
  }
  return 'mirror';
}
/** Per-period energies for fillTail (a 30 ms window holds at most 15 periods of >= 2 ms). */
const loopEnergy = new Float64Array(16);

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
