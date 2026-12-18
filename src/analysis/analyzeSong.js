// Song analysis: an AudioBuffer-like -> song.json.
//
// Runs the vendored midio-pixel audioToTimeline (its pitch and structure
// passes already use their own workers in the browser), then the
// songprint-fable tuning estimate and the key's pitch-set confidence
// (keyConfidence.js), then fits the beat grid to the recording's onsets
// (refine.js: a whole-grid drift correction, then the spec's +/-30 ms
// per-beat refinement), then exports (songJson.js).
//
// In Node, the caller must install the OfflineAudioContext stand-in first
// (vendor/midio-pixel/tools/lib/offline-audio.mjs installOfflineAudio()):
// the band renders need it. This module never installs it itself.
import { audioToTimeline } from '../../vendor/midio-pixel/src/audio/AudioAdapter.js';
import {
  fingerprintBuffer, fingerprintSignals, fingerprintResult, FP_HOP, FP_WINDOW, FP_RATE,
} from '../../vendor/midio-pixel/src/audio/SongFingerprint.js';
import { createAnalysisYielder } from './yielder.js';
import { measureTuning, measureTuningAsync } from './tuning.js';
import { keyFeatures, keyFeaturesAsync, keyConfidences } from './keyConfidence.js';
import { relockBeats, relockBeatsAsync, refineBeats, refineBeatsAsync } from './refine.js';
import { beatsFromResult, exportSongJson } from './songJson.js';

const now = () => globalThis.performance?.now?.() ?? Date.now();

function abortError() {
  try { return new DOMException('The analysis was aborted.', 'AbortError'); } catch { return Object.assign(new Error('Aborted'), { name: 'AbortError' }); }
}
function checkAbort(signal) { if (signal?.aborted) throw signal.reason ?? abortError(); }

function channelsOf(buffer) {
  const out = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) out.push(buffer.getChannelData(c));
  return out;
}

/** Lower-case hex SHA-256 of the file bytes, or null where Web Crypto is
 *  unavailable (an insecure browser origin). */
export async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || !bytes) return null;
  const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const digest = await subtle.digest('SHA-256', view);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Frames per fingerprint piece in cooperative mode (~15 ms of work). */
const FP_PIECE_FRAMES = 512;

/**
 * The vendored SongFingerprint fingerprintInputs(buffer) (each channel
 * resampled to 8 kHz, channel RMS, stereo cross power), as steps. The
 * vendored generator behind it is private, and its async form waits on a
 * setTimeout(0) after each of ~1,000 steps; run whole it is one ~0.15 s
 * block. This is the same generator (without the worker-transfer copy):
 * the same loops in the same order, so every value is bit-identical, which
 * the cache key depends on (test/analysis/analyzeSong.test.js checks it
 * against the vendored function).
 */
function* fingerprintInputSteps(buffer) {
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  const signals = [];
  for (const channel of channels) signals.push(yield* resampleSteps(channel, buffer.sampleRate, FP_RATE));
  const channelRms = [];
  for (const channel of channels) {
    let power = 0;
    for (let i = 0; i < channel.length; i++) {
      const value = channel[i];
      power += value * value;
      if ((i + 1) % 65536 === 0) yield;
    }
    channelRms.push(Math.sqrt(power / Math.max(1, channel.length)));
  }
  let crossPower = 0;
  if (channels.length > 1) {
    for (let i = 0; i < buffer.length; i++) {
      crossPower += channels[0][i] * channels[1][i];
      if ((i + 1) % 65536 === 0) yield;
    }
  }
  const signal = { sampleRate: buffer.sampleRate, length: buffer.length, channelRms, crossPower: crossPower / Math.max(1, buffer.length) };
  return { signals, signal, durationMs: (buffer.duration || 0) * 1000 };
}

/** The vendored box-average resampler (SongFingerprint resampleSteps). */
function* resampleSteps(mono, fromRate, toRate) {
  if (!(fromRate > 0) || fromRate === toRate) return mono;
  const ratio = fromRate / toRate;
  const n = Math.floor(mono.length / ratio);
  const out = new Float32Array(Math.max(0, n));
  for (let i = 0; i < n; i++) {
    const start = i * ratio;
    const end = start + ratio;
    const i0 = Math.floor(start);
    const i1 = Math.min(mono.length, Math.ceil(end));
    let sum = 0, count = 0;
    for (let k = i0; k < i1; k++) { sum += mono[k]; count++; }
    out[i] = count > 0 ? sum / count : 0;
    if ((i + 1) % 8192 === 0) yield;
  }
  return out;
}

/** fingerprintInputSteps run whole (tests compare it with the vendored one). */
export function fingerprintInputsStepped(buffer) {
  const it = fingerprintInputSteps(buffer);
  let step = it.next();
  while (!step.done) step = it.next();
  return step.value;
}

/**
 * The vendored SongFingerprint key for a decoded buffer: the cache key
 * (cache.js). null for audio with nothing to distinguish it (silence).
 *
 * Cooperative mode computes the same key in pieces. It does not use the
 * vendored async helpers, which wait on a setTimeout(0) after every step
 * (about 1,100 timer waits on a 4-minute song, several seconds of idle time
 * in a browser and far more in a background tab): the inputs come from
 * fingerprintInputSteps, the frames in pieces of the signals. Each fingerprint frame
 * compares frame f's band energies with frame f-1's only, so pieces of the
 * resampled signals that overlap by one frame give exactly the whole-signal
 * frames.
 */
export async function songFingerprint(buffer, { cooperative = false, signal = null, maybeYield = null } = {}) {
  if (!cooperative) return fingerprintBuffer(buffer).key;
  const pause = maybeYield ?? createAnalysisYielder(8);
  const steps = fingerprintInputSteps(buffer);
  let step = steps.next();
  while (!step.done) {
    checkAbort(signal);
    await pause();
    step = steps.next();
  }
  const inputs = step.value;
  checkAbort(signal);
  const count = inputs.signals.length ? Math.max(0, Math.floor((inputs.signals[0].length - FP_WINDOW) / FP_HOP) + 1) : 0;
  if (count < 2) return fingerprintResult(fingerprintSignals(inputs.signals), inputs.signal, inputs.durationMs).key;
  const frames = new Uint32Array(count - 1);
  let frameHz = 0;
  for (let f0 = 0; f0 < count - 1; f0 += FP_PIECE_FRAMES) {
    await pause();
    checkAbort(signal);
    // Frames f0 .. f1-1 give the bits of frames f0+1 .. f1-1, stored from f0.
    const f1 = Math.min(count, f0 + FP_PIECE_FRAMES + 1);
    const a = f0 * FP_HOP, b = (f1 - 1) * FP_HOP + FP_WINDOW;
    const part = fingerprintSignals(inputs.signals.map((s) => s.subarray(a, b)));
    frames.set(part.frames, f0);
    frameHz = part.frameHz;
  }
  return fingerprintResult({ frames, frameHz }, inputs.signal, inputs.durationMs).key;
}

/**
 * Analyse a song and return song.json together with a report of what each
 * stage did (timings, grid-fit statistics), for the CLI and the setup screen.
 * @param {{sampleRate: number, length: number, numberOfChannels: number, getChannelData(c: number): Float32Array}} buffer
 * @param {object} [opts]
 * @param {string} [opts.fileName] stored as song.json `audio`
 * @param {Uint8Array|ArrayBuffer} [opts.fileBytes] hashed for song.json `hash`
 * @param {string} [opts.hash] precomputed hex hash (skips hashing)
 * @param {string|null} [opts.fingerprint] precomputed fingerprint key (skips it)
 * @param {(p: {phase: string, progress: number}) => void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @param {boolean} [opts.cooperative] yield to the browser between work units
 * @param {boolean} [opts.relock] drift correction of the grid (refine.js relockBeats; default true)
 * @param {boolean} [opts.refine] +/-30 ms per-beat refinement (default true)
 * @returns {Promise<{song: object, report: object}>}
 */
export async function analyzeSongWithReport(buffer, {
  fileName = null, fileBytes = null, hash = null, fingerprint, onProgress = null, signal = null,
  cooperative = false, relock = true, refine = true,
} = {}) {
  const timings = {};
  const progress = (phase, p) => { try { onProgress?.({ phase, progress: p }); } catch { /* a UI callback never breaks analysis */ } };
  const maybeYield = cooperative ? createAnalysisYielder(8) : null;
  const channels = channelsOf(buffer);
  const durationS = buffer.length / buffer.sampleRate;
  let t = now();
  const lap = (name) => { const n = now(); timings[name] = Math.round(n - t); t = n; };

  checkAbort(signal);
  const hashHex = hash ? String(hash).replace(/^sha256:/, '') : await sha256Hex(fileBytes);
  lap('hash');
  progress('fingerprint', 0);
  const fp = fingerprint !== undefined ? fingerprint : await songFingerprint(buffer, { cooperative, signal, maybeYield });
  lap('fingerprint');

  checkAbort(signal);
  progress('timeline', 0);
  // The vendored phases pass through the same guard. Its own 'done' is only
  // the timeline's end, with tuning and the grid fit still to come.
  const timelineProgress = onProgress
    ? (p) => (p?.phase === 'done' ? progress('timeline', 1) : progress(p?.phase, p?.progress))
    : null;
  const result = await audioToTimeline(buffer, { onProgress: timelineProgress, signal, cooperative });
  lap('timeline');

  checkAbort(signal);
  progress('tuning', 0);
  const tuning = cooperative
    ? await measureTuningAsync(channels, buffer.sampleRate, { maybeYield, signal })
    : measureTuning(channels, buffer.sampleRate);
  const tuningCents = tuning.cents;
  lap('tuning');

  // Pitch-set confidence of the key (keyConfidence.js), from the signal the
  // tuning estimate already prepared.
  checkAbort(signal);
  progress('key', 0);
  const features = cooperative
    ? await keyFeaturesAsync(tuning.signal, tuning.rate, { abortSignal: signal, maybeYield })
    : keyFeatures(tuning.signal, tuning.rate);
  const keyConfidence = keyConfidences(features, result);
  lap('key');

  const analysed = beatsFromResult(result, durationS);
  let times = analysed.times;
  let relockInfo = null, refineInfo = null;
  if (relock && !analysed.freeTime) {
    progress('relock', 0);
    const r = cooperative
      ? await relockBeatsAsync(times, channels, buffer.sampleRate, {}, { maybeYield, signal })
      : relockBeats(times, channels, buffer.sampleRate);
    times = r.times;
    relockInfo = {
      max_offset_beats: Math.round(r.stats.maxAbsOffsetBeats * 1000) / 1000,
      median_offset_ms: medianOffsetMs(analysed.times, r.times),
      offsets_beats: r.offsetsBeats,
      times: r.times,
    };
  }
  lap('relock');
  checkAbort(signal);
  if (refine) {
    progress('refine', 0);
    const r = cooperative
      ? await refineBeatsAsync(times, channels, buffer.sampleRate, {}, { maybeYield, signal })
      : refineBeats(times, channels, buffer.sampleRate);
    times = r.times;
    refineInfo = { ...r.stats, moved_ms: r.moved };
  }
  lap('refine');

  checkAbort(signal);
  progress('export', 0);
  const gridFit = {
    relocked: !!relockInfo,
    relock_max_offset_beats: relockInfo?.max_offset_beats ?? 0,
    refined_beats: refineInfo?.moved ?? 0,
    refine_median_abs_ms: refineInfo ? Math.round(refineInfo.medianAbsMs * 10) / 10 : 0,
  };
  const song = exportSongJson(result, {
    audio: fileName, hash: hashHex, fingerprint: fp ?? null, sampleRate: buffer.sampleRate, durationS, tuningCents,
    refinedBeatTimes: relockInfo || refineInfo ? times : null, gridFit, keyConfidence,
  });
  lap('export');
  progress('done', 1);
  return { song, report: { timings, result, analysedBeats: analysed, relock: relockInfo, refine: refineInfo } };
}

function medianOffsetMs(a, b) {
  const d = a.map((t, i) => (b[i] - t) * 1000).sort((x, y) => x - y);
  return d.length ? Math.round(d[d.length >> 1] * 10) / 10 : 0;
}

/**
 * AudioBuffer-like -> song.json (ARCHITECTURE "analysis/*").
 * @see analyzeSongWithReport for the options
 */
export async function analyzeSong(buffer, opts = {}) {
  return (await analyzeSongWithReport(buffer, opts)).song;
}
