#!/usr/bin/env node
// Engine trial (spec "Engines"; results in docs/engine-trial.md).
//
//   node tools/engine-trial.mjs                Node: criteria 2, 3 and 4 (Node half)
//   node tools/engine-trial.mjs --browser      also criterion 1 and the Chrome worker matrix
//   node tools/engine-trial.mjs --boundaries   only print the syllable-boundary evidence
//   node tools/engine-trial.mjs --sheet        only the listening renders, app jobs and sheet
//   options: --quick (fewer timing reps), --reps N, --port N (default 8131), --headed
//
// Syllables: fixtures/clip_c1.json (the app's hand-checked cuts) when present,
// else the trial's own table CLIP1_SYLLABLES. "App jobs" are the fit jobs the
// app sends for that clip placed one syllable per beat on the Hyrule Castle
// grid (core/renderPlan + renderLengths, as ARCHITECTURE "Settled decisions"),
// plus "of" held for a bar: stretches of 1-3.4x, and 9x / 36x for the 85 ms
// "of" of the current cut (no lead-in), which the 0.5-3x grid never reaches.
//
// Writes everything under out/engine/: one WAV per syllable x shift x stretch,
// the app-job WAVs (app_*.wav), the listening sheet (WAV + MP3 + index),
// trial-results.json (or listening-results.json with --sheet),
// browser-results.json and trial-tables.md (the tables pasted into docs/engine-trial.md).
//
// Node-only helpers (WAV I/O, band envelope, vowel onset, autocorrelation f0)
// are exported for test/engine/*. They are deliberately self-contained: the
// speech and audio modules are owned elsewhere and are not imported here.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  loadRubberBand, renderFit, shapeClip, hashSamples, roundSemitones, PITCH_MAX_TERM,
} from '../src/engine/rubberband.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURES = path.join(ROOT, 'fixtures');
export const OUT = path.join(ROOT, 'out', 'engine');
export const WASM_PATH = path.join(ROOT, 'vendor', 'rubberband-wasm', 'rubberband.wasm');

// ---------------------------------------------------------------------------
// The eight syllables of fixtures/clip1.wav ("mother fucker son of a bitch"),
// in clip seconds. Boundaries come from the clip's loudness envelope, read
// together with a 80-350 Hz band (voicing, nasals), the 350-2500 Hz bands
// (vowel formants) and a 4-10 kHz band of clip1_raw.wav (frication, bursts:
// Demucs removes most of it from clip1.wav). Envelopes: 10-20 ms RMS windows,
// 2-5 ms hops (.smoke/engine/env*.py). Anchors are read by hand as the vowel
// (voicing) onset: the start of the main rise of the 250-3500 Hz envelope
// where the 80-350 Hz band shows voicing. `--boundaries` also prints the
// speech contract's automatic anchor (steepest 5 ms rise in the first 60% of
// the slice) for comparison; it agrees within 10 ms on moth, son, of and
// bitch, and picks a later in-vowel rise on fuck, er (x2) and a. The trial's
// anchor-error measurement does not depend on these anchors matching any
// detector (see measureAnchorError). `prior` is the earlier hand-tuned anchor.
//
// Whisper's word times (fixtures/vox_align_whisper.json, clip starts at
// vox_full 2.600 s) are unusable for the first half of this phrase: it puts
// MOTHER at 0.02-0.36 and FUCKIN at 0.46-0.89, where the envelope shows the
// "mo" vowel at 0.47 and nothing voiced before 0.44. Its BITCH (2.535) agrees.
export const CLIP1_SYLLABLES = Object.freeze([
  {
    label: 'moth', start: 0.440, end: 0.795, anchor: 0.476, prior: 0.475,
    evidence: 'Envelope minimum -40.6 dB at 0.449 right before a 18 dB rise to the /a/ vowel (F1 ~850, F2 ~1300 Hz). '
      + 'The 0.10-0.44 s material is broadband noise with a 260-290 Hz pitch, not the ~430 Hz voice, so it is left out. '
      + 'End at the envelope minimum after the voiced "th" (-28.3 dB at 0.790-0.800).',
  },
  {
    label: 'er', start: 0.795, end: 1.160, anchor: 0.813, prior: 0.81,
    evidence: 'Starts at the post-"th" minimum; rise to -20 dB at 0.83. Ends where the raw 4-10 kHz band jumps 30 dB '
      + 'at 1.16 (the "f" of fuck) and the separated envelope bottoms out (-38 dB at 1.157-1.167).',
  },
  {
    label: 'fuck', start: 1.160, end: 1.487, anchor: 1.240, prior: 1.23,
    evidence: '"f" frication 1.16-1.20 (raw high band), voicing from ~1.20 (80-350 Hz band), steepest vowel rise '
      + '1.237-1.247 (+4.5 dB / 10 ms). Ends at the "ck" closure minimum (-29.3 dB at 1.487); voicing stops 1.45-1.49.',
  },
  {
    label: 'er', start: 1.487, end: 1.690, anchor: 1.506, prior: 1.53,
    evidence: 'Voicing resumes ~1.49 (f0 ~420 Hz) after the closure. Ends where the raw high band starts rising '
      + 'into the "s" of son (1.66-1.70) and the separated envelope falls below -29 dB.',
  },
  {
    label: 'son', start: 1.690, end: 2.085, anchor: 1.784, prior: 1.84,
    evidence: '"s" 1.69-1.78 (raw high band up to -40 dB, envelope dip -33 dB at 1.766-1.778). Voicing and a new '
      + 'harmonic pattern start together at 1.784 (80-350 Hz band +11 dB in 6 ms), so the vowel onset is 1.784, not '
      + 'the prior 1.84 (a smaller second rise). Ends in the dip at 2.08-2.09 after the "n" (350-1000 Hz band drops, low band holds).',
  },
  {
    label: 'of', start: 2.085, end: 2.205, anchor: 2.117, prior: null,
    evidence: 'Reduced /əv/: a local energy bump peaking at 2.13 after the "n" dip, then the weak "v" dip '
      + '(-24 to -25.6 dB at 2.15-2.18). The shortest syllable (120 ms) and the least certain boundary pair.',
  },
  {
    label: 'a', start: 2.205, end: 2.440, anchor: 2.224, prior: null,
    evidence: 'Schwa plateau 2.20-2.30 (-22 dB) after the "v" dip, decaying (creaky, f0 ~157 Hz at 2.24-2.27) '
      + 'into the "b" closure, where the 350-2500 Hz bands reach -40 dB by 2.44.',
  },
  {
    label: 'bitch', start: 2.440, end: 3.390, anchor: 2.538, prior: 2.55,
    evidence: '"b" closure 2.44-2.50 (envelope -40 dB), burst at 2.50 (raw high band +15 dB), vowel /ɪ/ from '
      + '~2.53: 250-3500 Hz band within 12 dB of its peak at 2.534, low band +9 dB at 2.544. "tch" frication '
      + '2.95-3.30 (raw spectrogram), clip ends 3.40.',
  },
]);

/**
 * The trial's syllable table: fixtures/clip_c1.json's syllables (the app's
 * hand-checked cuts) when that file is present, else CLIP1_SYLLABLES. `prior`
 * is the CLIP1_SYLLABLES anchor of the same syllable, for comparison.
 * @returns {{source: string, syllables: object[]}}
 */
export function loadTrialSyllables(fixtures = FIXTURES) {
  const file = path.join(fixtures, 'clip_c1.json');
  if (!fs.existsSync(file)) return { source: 'CLIP1_SYLLABLES (tools/engine-trial.mjs)', syllables: CLIP1_SYLLABLES };
  const clip = JSON.parse(fs.readFileSync(file, 'utf8'));
  const syllables = clip.syllables.map((s, i) => ({
    id: s.id, label: s.label, start: s.start, end: s.end, anchor: s.anchor,
    prior: CLIP1_SYLLABLES[i] && CLIP1_SYLLABLES[i].label === s.label ? CLIP1_SYLLABLES[i].anchor : null,
    evidence: `fixtures/clip_c1.json ${s.id} (hand-checked cut)`,
  }));
  return { source: 'fixtures/clip_c1.json', syllables };
}

/**
 * The gate's slices: loadTrialSyllables() cut from clip1 by sliceSyllables().
 * main() and test/engine/trial.test.js both slice through this, so the unit
 * test measures exactly the geometry the gate reports (they once disagreed:
 * the test sliced CLIP1_SYLLABLES while the gate sliced clip_c1.json).
 * @returns {{source: string, syllables: object[], slices: object[]}}
 */
export function trialSlices(mono, sr, fixtures = FIXTURES) {
  const table = loadTrialSyllables(fixtures);
  return { source: table.source, syllables: table.syllables, slices: sliceSyllables(mono, sr, table.syllables) };
}

/**
 * Pass bounds of the measurable criteria (docs/engine-trial.md, "Criteria").
 * - probeAnchorMaxMs: criterion 2a, the engine's time map on the synthetic
 *   probe at every job geometry (the bound the synthetic unit tests use).
 * - realOnsetMaxMs: criterion 2b, a real vowel onset against the same shift
 *   at 1x, on the syllables with an onset of MIN_ONSET_DEPTH_DB or more.
 * - probeShiftMaxCents: criterion 3's objective part (the listen decides it).
 * - medianRatioMax / worstRatioMax: criterion 4, "well under its own
 *   duration", export config in the Chrome worker, per stretch / any render.
 */
export const CRITERIA = Object.freeze({
  probeAnchorMaxMs: 6,
  realOnsetMaxMs: 10,
  probeShiftMaxCents: 6,
  medianRatioMax: 0.25,
  worstRatioMax: 0.5,
});

/** Export-config row of a speed matrix (the config ENGINE_PRESETS ships). */
const EXPORT_MATRIX_ROW = 'finer HQ reuse';

/**
 * Verdict per criterion from a trial's results: { pass: boolean|null, ... }
 * with the numbers it was judged on. null = not judged (no browser run, or
 * criterion 3, which is a listening gate).
 */
export function criterionVerdicts({ summary, rows = [], browser = null }) {
  const fin = (v) => v != null && Number.isFinite(v);
  const v = {};
  if (browser) {
    const ready = browser.ready || [];
    const workersOk = ready.length > 0 && ready.every((r) => r.info && r.info.crossOriginIsolated === false);
    const headersOk = Object.values(browser.headers || {}).every((h) => ['cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy', 'access-control-allow-origin'].every((k) => h[k] == null));
    const parity = browser.nodeParity || { identical: 0, differing: 1 };
    const warnings = (browser.consoleWarnings || []).length;
    v[1] = {
      pass: workersOk && headersOk && browser.page && browser.page.crossOriginIsolated === false && parity.differing === 0 && parity.identical === summary.jobs && warnings === 0,
      workersReady: ready.length, headersOk, nodeParity: parity, consoleWarnings: warnings,
    };
  } else {
    v[1] = { pass: null };
  }
  v['2a'] = { pass: fin(summary.probeMaxAbsMs) && summary.probeMaxAbsMs <= CRITERIA.probeAnchorMaxMs, probeMaxAbsMs: summary.probeMaxAbsMs, bound: CRITERIA.probeAnchorMaxMs };
  const over = rows.filter((r) => fin(r.realAnchorErrMs) && Math.abs(r.realAnchorErrMs) > CRITERIA.realOnsetMaxMs)
    .map((r) => ({ label: r.label, syllable: r.syllable, shift: r.shift, stretch: r.stretch, errMs: r.realAnchorErrMs }));
  v['2b'] = {
    pass: summary.realScoredSyllables > 0 ? over.length === 0 : null,
    realMaxAbsMs: summary.realMaxAbsMs, scoredSyllables: summary.realScoredSyllables, bound: CRITERIA.realOnsetMaxMs, over,
    // Not part of the verdict: unscored syllables within NEAR_LINE_DB of the
    // scoring line, and their renders that would exceed the bound if scored.
    nearLineOver: rows.filter((r) => fin(r.nearLineOnsetErrMs) && Math.abs(r.nearLineOnsetErrMs) > CRITERIA.realOnsetMaxMs)
      .map((r) => ({ label: r.label, syllable: r.syllable, shift: r.shift, stretch: r.stretch, errMs: r.nearLineOnsetErrMs, depthDb: r.onsetDepthDb })),
  };
  v[3] = {
    pass: null, lengthsExact: summary.lengthsExact, jobs: summary.jobs,
    objectivePass: summary.lengthsExact === summary.jobs && fin(summary.probeShiftMaxAbsCents) && summary.probeShiftMaxAbsCents <= CRITERIA.probeShiftMaxCents,
    probeShiftMaxAbsCents: summary.probeShiftMaxAbsCents, bound: CRITERIA.probeShiftMaxCents,
  };
  const m = browser && browser.matrix && browser.matrix.configs.find((c) => c.name === EXPORT_MATRIX_ROW);
  if (m) {
    const medians = TRIAL_STRETCHES.map((r) => m.perStretch[r].medianRatio);
    const worst = Math.max(...TRIAL_STRETCHES.map((r) => m.perStretch[r].maxRatio));
    v[4] = { pass: medians.every((x) => x <= CRITERIA.medianRatioMax) && worst <= CRITERIA.worstRatioMax, medianRatios: medians, worstRatio: worst, bounds: [CRITERIA.medianRatioMax, CRITERIA.worstRatioMax] };
  } else {
    v[4] = { pass: null };
  }
  return v;
}

export const TRIAL_SHIFTS = Object.freeze([-7, 0, 7]);
export const TRIAL_STRETCHES = Object.freeze([0.5, 1, 3]);
const GAP_SEC = 0.25;

// ---------------------------------------------------------------------------
// WAV I/O

/** @returns {{sampleRate: number, channels: Float32Array[]}} */
export function readWav(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a RIFF/WAVE file');
  let fmt = null;
  let off = 12;
  while (off + 8 <= b.length) {
    const id = tag(off);
    const size = dv.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 'fmt ') {
      let format = dv.getUint16(body, true);
      const channels = dv.getUint16(body + 2, true);
      const sampleRate = dv.getUint32(body + 4, true);
      const bits = dv.getUint16(body + 14, true);
      if (format === 0xfffe && size >= 26) format = dv.getUint16(body + 24, true);
      fmt = { format, channels, sampleRate, bits };
    } else if (id === 'data') {
      if (!fmt) throw new Error('data chunk before fmt chunk');
      const { format, channels, sampleRate, bits } = fmt;
      const bps = bits / 8;
      const frames = Math.floor(Math.min(size, b.length - body) / (bps * channels));
      const out = Array.from({ length: channels }, () => new Float32Array(frames));
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < channels; c++) {
          const p = body + (i * channels + c) * bps;
          let v;
          if (format === 3 && bits === 32) v = dv.getFloat32(p, true);
          else if (format === 1 && bits === 16) v = dv.getInt16(p, true) / 32768;
          else if (format === 1 && bits === 24) v = (((b[p + 2] << 24) | (b[p + 1] << 16) | (b[p] << 8)) >> 8) / 8388608;
          else if (format === 1 && bits === 32) v = dv.getInt32(p, true) / 2147483648;
          else throw new Error(`unsupported WAV format ${format}/${bits}`);
          out[c][i] = v;
        }
      }
      return { sampleRate, channels: out };
    }
    off = body + size + (size & 1);
  }
  throw new Error('no data chunk');
}

/** 16-bit PCM mono WAV bytes (clipped, no dither: every trial render peaks well below full scale). */
export function encodeWav16(samples, sampleRate) {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < 4; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); w(8, 'WAVE');
  w(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  w(36, 'data'); dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    dv.setInt16(44 + i * 2, Math.round(v * 32767), true);
  }
  return new Uint8Array(buf);
}

// ---------------------------------------------------------------------------
// Measurement

/** RBJ biquad coefficients, normalised. */
function biquad(type, f0, q, sr) {
  const w = (2 * Math.PI * f0) / sr;
  const cos = Math.cos(w), alpha = Math.sin(w) / (2 * q);
  const a0 = 1 + alpha;
  if (type === 'lp') return [(1 - cos) / 2 / a0, (1 - cos) / a0, (1 - cos) / 2 / a0, (-2 * cos) / a0, (1 - alpha) / a0];
  return [(1 + cos) / 2 / a0, -(1 + cos) / a0, (1 + cos) / 2 / a0, (-2 * cos) / a0, (1 - alpha) / a0];
}

function runBiquad(x, [b0, b1, b2, a1, a2]) {
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}

/** 4th-order Butterworth band-pass (two HP + two LP sections). */
export function bandpass(x, sr, lo, hi) {
  let y = x;
  for (const q of [0.5412, 1.3066]) y = runBiquad(y, biquad('hp', lo, q, sr));
  for (const q of [0.5412, 1.3066]) y = runBiquad(y, biquad('lp', hi, q, sr));
  return y;
}

/**
 * Band envelope in dB: RMS over `winMs`, one frame per `hopMs`.
 * Frame i covers samples [i*hop, i*hop + win).
 */
export function bandEnvelopeDb(x, sr, { lo = 250, hi = 3500, winMs = 6, hopMs = 1 } = {}) {
  const y = bandpass(x, sr, lo, hi);
  const win = Math.max(1, Math.round((winMs * sr) / 1000));
  const hop = Math.max(1, Math.round((hopMs * sr) / 1000));
  const cum = new Float64Array(y.length + 1);
  for (let i = 0; i < y.length; i++) cum[i + 1] = cum[i] + y[i] * y[i];
  const frames = Math.max(0, Math.floor((y.length - win) / hop) + 1);
  const db = new Float32Array(frames);
  for (let i = 0; i < frames; i++) db[i] = 10 * Math.log10((cum[i * hop + win] - cum[i * hop]) / win + 1e-12);
  return { db, hop, win };
}

/**
 * Vowel onset: the steepest 5 ms rise of the 250-3500 Hz envelope (6 ms
 * window, dB) whose upper end is within 30 dB of the loudest frame, searched
 * between sample `from` and sample `to`. Returns a sample index.
 */
export function vowelOnset(x, sr, { from = 0, to = x.length } = {}) {
  const { db, hop, win } = bandEnvelopeDb(x, sr);
  const span = 5; // frames (1 ms each)
  let max = -Infinity;
  for (let i = 0; i < db.length; i++) if (db[i] > max) max = db[i];
  let best = -1, bestRise = -Infinity;
  for (let i = 0; i + span < db.length; i++) {
    const centre = i * hop + win / 2 + (span * hop) / 2;
    if (centre < from || centre > to) continue;
    if (db[i + span] < max - 30) continue;
    const rise = db[i + span] - db[i];
    if (rise > bestRise) { bestRise = rise; best = centre; }
  }
  return best < 0 ? NaN : best;
}

/**
 * Autocorrelation f0 track. 2x decimation after a 2 kHz low-pass, 30 ms
 * frames, 10 ms hop, normalised autocorrelation with parabolic peak
 * interpolation. A frame is voiced when its best normalised peak exceeds
 * `threshold`; among peaks within 10% of the best, the shortest lag wins,
 * which suppresses sub-octave errors.
 * @returns {{t: number, f0: number, conf: number}[]} voiced frames only
 */
export function f0Track(x, sr, { fmin = 60, fmax = 600, frameMs = 30, hopMs = 10, threshold = 0.5 } = {}) {
  let y = x;
  for (const q of [0.5412, 1.3066]) y = runBiquad(y, biquad('lp', 2000, q, sr));
  const d = new Float32Array(Math.floor(y.length / 2));
  for (let i = 0; i < d.length; i++) d[i] = y[2 * i];
  const fs = sr / 2;
  const N = Math.round((frameMs * fs) / 1000);
  const hop = Math.round((hopMs * fs) / 1000);
  const minLag = Math.floor(fs / fmax), maxLag = Math.ceil(fs / fmin);
  const r = new Float64Array(maxLag + 2);
  const frames = [];
  for (let s = 0; s + N + maxLag <= d.length; s += hop) {
    let e0 = 0;
    for (let i = s; i < s + N; i++) e0 += d[i] * d[i];
    if (e0 < 1e-9) continue;
    for (let k = minLag - 1; k <= maxLag + 1; k++) {
      let acc = 0, ek = 0;
      for (let i = s; i < s + N; i++) { const v = d[i + k]; acc += d[i] * v; ek += v * v; }
      r[k] = acc / Math.sqrt(e0 * ek + 1e-12);
    }
    let best = 0;
    for (let k = minLag; k <= maxLag; k++) if (r[k] > best) best = r[k];
    if (best < threshold) continue;
    let lag = -1;
    for (let k = minLag; k <= maxLag; k++) {
      if (r[k] >= 0.9 * best && r[k] >= r[k - 1] && r[k] >= r[k + 1]) { lag = k; break; }
    }
    if (lag < 0) continue;
    const a = r[lag - 1], b = r[lag], c = r[lag + 1];
    const den = a - 2 * b + c;
    const frac = den < 0 ? (0.5 * (a - c)) / den : 0;
    frames.push({ t: (s + N / 2) * 2 / sr, f0: fs / (lag + frac), conf: b });
  }
  return frames;
}

export function median(values) {
  if (!values.length) return NaN;
  const v = Float64Array.from(values).sort();
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : 0.5 * (v[m - 1] + v[m]);
}

function quantile(values, q) {
  if (!values.length) return NaN;
  const v = Float64Array.from(values).sort();
  return v[Math.min(v.length - 1, Math.max(0, Math.round(q * (v.length - 1))))];
}

/** Median voiced f0 of a signal, or NaN when fewer than 3 frames are voiced. */
export function medianF0(x, sr, opts) {
  const fr = f0Track(x, sr, opts);
  return fr.length >= 3 ? median(fr.map((f) => f.f0)) : NaN;
}

// ---------------------------------------------------------------------------
// Trial

/** Clip slices for the eight syllables: samples, lead-in and body in samples. */
export function sliceSyllables(mono, sr, syllables = CLIP1_SYLLABLES) {
  return syllables.map((s, i) => {
    const a = Math.round(s.start * sr), e = Math.round(s.end * sr);
    const samples = mono.slice(a, e);
    const leadIn = Math.round((s.anchor - s.start) * sr);
    return { index: i + 1, ...s, samples, leadIn, bodyIn: samples.length - leadIn, durMs: (1000 * samples.length) / sr };
  });
}

/** Where a sample at input offset `d` lands under the pin map (1:1 before the anchor, scaled after). */
export function mappedPosition(d, leadIn, bodyIn, bodyOut) {
  return d <= leadIn ? d : leadIn + ((d - leadIn) * bodyOut) / bodyIn;
}

/** Inverse of mappedPosition: the input offset that should sound at output offset `t`. */
export function inversePosition(t, leadIn, bodyIn, bodyOut) {
  return t <= leadIn ? t : leadIn + ((t - leadIn) * bodyIn) / Math.max(1e-9, bodyOut);
}

/**
 * Vowel onset by level crossing: the first upward crossing, at or after
 * `from`, of the midpoint (in dB) between the quietest 250-3500 Hz envelope
 * frame in [from, pivot) and the loudest in [pivot, to). Envelope: 4 ms RMS,
 * 0.5 ms hop. Returns { at (samples), depthDb } or null.
 */
export function onsetCrossing(x, sr, from, pivot, to) {
  const env = bandEnvelopeDb(x, sr, { lo: 250, hi: 3500, winMs: 4, hopMs: 0.5 });
  const centre = (i) => i * env.hop + env.win / 2;
  const idx = (sample) => Math.max(0, Math.min(env.db.length - 1, Math.round((sample - env.win / 2) / env.hop)));
  const a = idx(from), p = idx(pivot), b = idx(to);
  if (!(p > a && b > p)) return null;
  let floor = Infinity, peak = -Infinity;
  for (let i = a; i < p; i++) floor = Math.min(floor, env.db[i]);
  for (let i = p; i <= b; i++) peak = Math.max(peak, env.db[i]);
  const thr = 0.5 * (floor + peak);
  for (let i = Math.max(a, 1); i <= b; i++) {
    if (env.db[i] >= thr && env.db[i - 1] < thr) {
      const f = (thr - env.db[i - 1]) / (env.db[i] - env.db[i - 1]);
      return { at: centre(i - 1) + f * env.hop, depthDb: peak - floor };
    }
  }
  return null;
}

/**
 * The trial's anchor probe: a signal with the same length and lead-in as a
 * syllable, whose "vowel" starts at exactly `leadIn` with a 1 ms ramp: band
 * noise at -40 dBFS before it, a 10-harmonic tone at `f0` from it. Rendering
 * it with a syllable's exact job geometry measures where the engine's time
 * map puts the anchor for that job, free of the guesswork of finding a vowel
 * onset in connected speech.
 */
export function anchorProbe(n, leadIn, sr, f0 = 200) {
  const x = new Float32Array(n);
  let seed = 0x1234567;
  const ramp = Math.round(0.001 * sr);
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    const noise = ((seed / 4294967296) - 0.5) * 0.035;
    if (i < leadIn) { x[i] = noise; continue; }
    const t = (i - leadIn) / sr;
    let v = 0;
    for (let h = 1; h <= 10; h++) v += Math.sin(2 * Math.PI * f0 * h * t) / h;
    const g = Math.min(1, (i - leadIn) / ramp) * Math.min(1, (n - i) / (0.005 * sr));
    x[i] = 0.12 * v * g + noise * 0.2;
  }
  return x;
}

const PROBE_SEARCH_MS = 40;
const PROBE_F0 = 200;

/** Anchor error of a probe render in ms: output onset minus input onset (both by onsetCrossing). */
export function probeAnchorErrMs(probeIn, probeOut, sr, leadIn, bodyIn, bodyOut) {
  const w = (PROBE_SEARCH_MS * sr) / 1000;
  const a = onsetCrossing(probeIn, sr, Math.max(0, leadIn - w), leadIn, Math.min(probeIn.length - 1, leadIn + w));
  const b = onsetCrossing(probeOut, sr, Math.max(0, leadIn - w), leadIn, Math.min(probeOut.length - 1, leadIn + (w * bodyOut) / bodyIn));
  return a && b ? (1000 * (b.at - a.at)) / sr : NaN;
}

/**
 * Pitch error of a probe render in cents: median f0 of the tone after the
 * anchor (15 ms frames, so even a 34 ms body yields a frame), searched within
 * +-40% of the expected 200 Hz x 2^(st/12). A shift that did not land falls
 * outside that window and reads as NaN or a large error.
 */
export function probeShiftErrCents(probeOut, sr, leadIn, semitones) {
  const target = PROBE_F0 * 2 ** (semitones / 12);
  const body = probeOut.subarray(leadIn + Math.round(0.005 * sr), probeOut.length - Math.round(0.005 * sr));
  const frames = f0Track(body, sr, { fmin: 0.7 * target, fmax: 1.4 * target, frameMs: 15, hopMs: 5, threshold: 0.8 });
  return frames.length ? cents(median(frames.map((f) => f.f0)) / target) : NaN;
}

/** Minimum onset depth for a real syllable's anchor to be measurable from its envelope. */
export const MIN_ONSET_DEPTH_DB = 10;

/**
 * Syllables whose onset depth is within this many dB under MIN_ONSET_DEPTH_DB
 * are "near the line": not scored for criterion 2b, but their real-onset
 * error is still measured (row.nearLineOnsetErrMs) and reported, so a small
 * change to the cut or the envelope cannot flip 2b silently.
 */
export const NEAR_LINE_DB = 1;

/**
 * Anchor error on a real syllable in ms (output onset minus input onset), or
 * NaN with `depthDb` when the input has no distinct onset near its anchor
 * (connected speech where voicing runs straight through: er, of, a).
 */
export function realAnchorErrMs(input, output, sr, leadIn, bodyIn, bodyOut) {
  const w = (PROBE_SEARCH_MS * sr) / 1000;
  const a = onsetCrossing(input, sr, Math.max(0, leadIn - w), leadIn, Math.min(input.length - 1, leadIn + 1.5 * w));
  if (!a || a.depthDb < MIN_ONSET_DEPTH_DB) return { errMs: NaN, depthDb: a ? a.depthDb : NaN };
  const b = onsetCrossing(output, sr, Math.max(0, leadIn - w), leadIn, Math.min(output.length - 1, leadIn + (1.5 * w * bodyOut) / bodyIn));
  return { errMs: b ? (1000 * (b.at - a.at)) / sr : NaN, depthDb: a.depthDb };
}

/**
 * Pitch shift actually applied, in cents: for every voiced output frame,
 * the voiced input frame the map says it came from (within 10 ms), the ratio
 * of their f0, folded into [-600, 600) cents around the expected shift (an
 * octave-wide window, so a harmonic picked on one side only does not count
 * as an error), then the median over at least `minFrames` frames with a
 * normalised autocorrelation peak of `threshold` or more (else NaN: creaky or
 * very short syllables). `folded` reports how many frames needed folding.
 */
export function measuredShiftCents(input, output, sr, leadIn, bodyIn, bodyOut, semitones, { threshold = 0.6, minFrames = 5 } = {}) {
  const fin = f0Track(input, sr, { ...f0Range(0), threshold });
  const fout = f0Track(output, sr, { ...f0Range(semitones), threshold });
  const expect = 100 * semitones;
  const errs = [];
  let folded = 0;
  for (const f of fout) {
    const u = inversePosition(f.t * sr, leadIn, bodyIn, bodyOut) / sr;
    if (u * sr < leadIn) continue; // the vowel only: lead-in consonants give spurious periods
    let best = null;
    for (const g of fin) if (Math.abs(g.t - u) <= 0.01 && (!best || Math.abs(g.t - u) < Math.abs(best.t - u))) best = g;
    if (!best) continue;
    let e = cents(f.f0 / best.f0) - expect;
    const k = Math.round(e / 1200);
    if (k !== 0) { e -= 1200 * k; folded++; }
    errs.push(e);
  }
  return { errCents: errs.length >= minFrames ? median(errs) : NaN, frames: errs.length, folded };
}

/**
 * f0 search range for a render shifted by `semitones`: 150-800 Hz moved with
 * the shift. clip1's speaker is at about 430 Hz (moth 450, fuck 438, son 427 in
 * clip_c1.json), with a weak fundamental; the old 65-400 Hz range could not
 * reach it and locked onto the 215 Hz subharmonic.
 */
export function f0Range(semitones) {
  const k = 2 ** (semitones / 12);
  return { fmin: 150 * k, fmax: 800 * k };
}

function fileTag(st, r) {
  const s = st > 0 ? `+${st}` : st < 0 ? `${st}` : '0';
  return `st${s}_x${String(r).replace('.', 'p')}`;
}

export function cents(ratio) { return 1200 * Math.log2(ratio); }
const ms = (samples, sr) => (1000 * samples) / sr;
const round = (v, d = 1) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v);

function boundaryReport(slices, sr) {
  return slices.map((s) => {
    const det = vowelOnset(s.samples, sr, { from: 0, to: 0.6 * s.samples.length });
    return {
      index: s.index, label: s.label, start: s.start, end: s.end, durMs: round(s.durMs),
      anchor: s.anchor, detectorAnchor: round(s.start + det / sr, 3), prior: s.prior,
      f0Hz: round(medianF0(s.samples, sr, f0Range(0)), 1),
    };
  });
}

/**
 * Criterion 2 and 3: render every syllable x shift x stretch, measure, and
 * optionally write WAVs. Anchor error is measured two ways:
 *  - probeAnchorErrMs: the same job geometry rendered on anchorProbe(), whose
 *    onset is exactly at the anchor (all 72 jobs);
 *  - realAnchorErrMs: the syllable's own onset (onsetCrossing) against the
 *    render with the same shift at 1x, where the time map is the identity. A
 *    pitch shift changes the band envelope and so moves a level-crossing
 *    onset by itself (son at +7 st, 1x: 37 ms with or without a map); the
 *    same-shift reference cancels that. Only syllables whose onset rises at
 *    least MIN_ONSET_DEPTH_DB are scored.
 */
export function renderGrid(rb, slices, sr, { quality = 'export', engineConfig, write = false, measureShift = true } = {}) {
  const rows = [];
  const w = (PROBE_SEARCH_MS * sr) / 1000;
  for (const s of slices) {
    const probe = anchorProbe(s.samples.length, s.leadIn, sr, PROBE_F0);
    const inOnset = onsetCrossing(s.samples, sr, Math.max(0, s.leadIn - w), s.leadIn, Math.min(s.samples.length - 1, s.leadIn + 1.5 * w));
    const scorable = inOnset && inOnset.depthDb >= MIN_ONSET_DEPTH_DB;
    const nearLine = inOnset && !scorable && inOnset.depthDb >= MIN_ONSET_DEPTH_DB - NEAR_LINE_DB;
    for (const st of TRIAL_SHIFTS) {
      const renders = TRIAL_STRETCHES.map((r) => {
        const bodyOut = Math.round(s.bodyIn * r);
        const job = { samples: s.samples, sampleRate: sr, leadIn: s.leadIn, bodyOut, semitones: st, formantPreserve: true, quality, engineConfig };
        const t0 = performance.now();
        const y = renderFit(rb, job);
        return { r, bodyOut, job, y, renderMs: performance.now() - t0, lr: rb.lastRender };
      });
      const ref = renders.find((x) => x.r === 1);
      const refOnset = scorable || nearLine ? onsetCrossing(ref.y, sr, Math.max(0, s.leadIn - w), s.leadIn, Math.min(ref.y.length - 1, s.leadIn + 1.5 * w)) : null;
      for (const { r, bodyOut, job, y, renderMs, lr } of renders) {
        const row = {
          syllable: s.index, label: s.label, shift: st, stretch: r,
          expectedLen: s.leadIn + bodyOut, outLen: y.length,
          produced: lr ? lr.produced : y.length, engineExpected: lr ? lr.expected : y.length,
          lengthExact: y.length === s.leadIn + bodyOut && (!lr || lr.produced === lr.expected),
          renderMs: round(renderMs, 2), hash: hashSamples(y),
        };
        const py = renderFit(rb, { ...job, samples: probe });
        row.probeAnchorErrMs = round(probeAnchorErrMs(probe, py, sr, s.leadIn, s.bodyIn, bodyOut), 2);
        row.onsetDepthDb = inOnset ? round(inOnset.depthDb, 1) : null;
        row.realAnchorErrMs = null;
        if (refOnset) {
          const o = onsetCrossing(y, sr, Math.max(0, s.leadIn - w), s.leadIn, Math.min(y.length - 1, s.leadIn + (1.5 * w * bodyOut) / s.bodyIn));
          const err = o ? round((1000 * (o.at - refOnset.at)) / sr, 2) : null;
          if (scorable) row.realAnchorErrMs = err;
          else row.nearLineOnsetErrMs = err;
        }
        if (measureShift) {
          const m = measuredShiftCents(s.samples, y, sr, s.leadIn, s.bodyIn, bodyOut, st);
          row.shiftErrCents = Number.isFinite(m.errCents) ? round(m.errCents, 1) : null;
          row.shiftFrames = m.frames;
          row.shiftFolded = m.folded;
          row.probeShiftErrCents = round(probeShiftErrCents(py, sr, s.leadIn, st), 2);
        }
        rows.push(row);
        if (write) {
          const file = `${String(s.index).padStart(2, '0')}_${s.label}_${fileTag(st, r)}.wav`;
          fs.writeFileSync(path.join(OUT, file), encodeWav16(y, sr));
          row.file = file;
          row.samples = y;
        }
      }
    }
  }
  return rows;
}

/** Summary of a grid's anchor and shift numbers. */
export function gridSummary(rows) {
  const abs = (v) => Math.abs(v);
  const fin = (v) => v != null && Number.isFinite(v);
  const probe = rows.map((r) => r.probeAnchorErrMs).filter(fin);
  const real = rows.filter((r) => fin(r.realAnchorErrMs));
  const byShift = {};
  // Finite values only: a job with no lead-in (clip_c1's "of", anchor at its
  // start) is not pinned and its probe has no onset to find (NaN).
  for (const st of TRIAL_SHIFTS) {
    const v = rows.filter((r) => r.shift === st).map((r) => r.probeAnchorErrMs).filter(fin).map(abs);
    byShift[st] = v.length ? round(Math.max(...v), 1) : null;
  }
  const out = {
    jobs: rows.length,
    lengthsExact: rows.filter((r) => r.lengthExact).length,
    probeMeasured: probe.length,
    probeMaxAbsMs: probe.length ? round(Math.max(...probe.map(abs)), 1) : null,
    probeMedianAbsMs: probe.length ? round(median(probe.map(abs)), 1) : null,
    probeMaxAbsByShift: byShift,
    realScoredSyllables: [...new Set(real.map((r) => r.label + r.syllable))].length,
    realMaxAbsMs: real.length ? round(Math.max(...real.map((r) => abs(r.realAnchorErrMs))), 1) : null,
  };
  // Unscored syllables just under the 2b line (NEAR_LINE_DB): reported, not judged.
  const near = rows.filter((r) => fin(r.nearLineOnsetErrMs));
  out.nearLineSyllables = [...new Set(near.map((r) => `${r.label} ${r.syllable} (${r.onsetDepthDb} dB)`))];
  out.nearLineMaxAbsMs = near.length ? round(Math.max(...near.map((r) => abs(r.nearLineOnsetErrMs))), 1) : null;
  const shifted = rows.filter((r) => r.shift !== 0);
  if (shifted.some((r) => 'probeShiftErrCents' in r)) {
    // A body under ~20 ms (an earlier 37 ms cut of "of" at 0.5x) leaves no 15 ms f0 frame: not measurable, not an error.
    const ps = shifted.map((r) => r.probeShiftErrCents).filter(fin);
    out.probeShiftMeasured = ps.length;
    out.probeShiftMaxAbsCents = ps.length ? round(Math.max(...ps.map(abs)), 1) : null;
    const meas = shifted.filter((r) => fin(r.shiftErrCents));
    out.realShiftMeasured = meas.length;
    out.realShiftOf = shifted.length;
    out.realShiftWithin30 = meas.filter((r) => abs(r.shiftErrCents) <= 30).length;
    out.realShiftMaxAbsCents = meas.length ? round(Math.max(...meas.map((r) => abs(r.shiftErrCents))), 1) : null;
    out.realShiftMedianAbsCents = meas.length ? round(median(meas.map((r) => abs(r.shiftErrCents))), 1) : null;
  }
  return out;
}

/** Placements of the app-job scenarios: [beat position, syllable id or null for a rest]. */
export const APP_SCENARIOS = Object.freeze({
  'one-beat': { title: 'one syllable per beat, then a rest (Space x8, X)', events: [[0, 'c1s1'], [1, 'c1s2'], [2, 'c1s3'], [3, 'c1s4'], [4, 'c1s5'], [5, 'c1s6'], [6, 'c1s7'], [7, 'c1s8'], [8, null]] },
  'of-held': { title: '"of" held for a bar (Space, Space, H, H, H, Space, X)', events: [[0, 'c1s5'], [1, 'c1s6'], [5, 'c1s7'], [6, null]] },
});

/** End of the audible part of y[from, from + len) in ms: the last 10 ms window within `db` (20) dB of the loudest. */
export function audibleEndMs(y, from, len, sr, db = 20) {
  const lin = 10 ** (-db / 20);
  const w = Math.max(1, Math.round(0.01 * sr));
  let peak = 0, last = -1;
  const rms = [];
  for (let a = from; a + w <= from + len; a += w) {
    let e = 0;
    for (let i = a; i < a + w; i++) e += y[i] * y[i];
    const v = Math.sqrt(e / w);
    rms.push(v);
    if (v > peak) peak = v;
  }
  rms.forEach((v, i) => { if (v >= peak * lin) last = i; });
  return ((last + 1) * w * 1000) / sr;
}

/** Fraction of y[from, from + len) at which 90 % of its energy has gone by (40 bins). */
export function energyT90(y, from, len) {
  const k = 40, e = new Float64Array(k);
  let tot = 0;
  for (let b = 0; b < k; b++) {
    for (let i = from + Math.floor((b * len) / k); i < from + Math.floor(((b + 1) * len) / k); i++) e[b] += y[i] * y[i];
    tot += e[b];
  }
  let c = 0;
  for (let b = 0; b < k; b++) { c += e[b]; if (c >= 0.9 * tot) return (b + 1) / k; }
  return 1;
}

/**
 * The fit jobs the app sends for fixtures/clip_c1.json placed on
 * fixtures/hyrule_castle.song.json (Chord pitch mode, Stretch, fill 1), built
 * with core/project + core/renderPlan + renderLengths exactly as the renderer
 * does, rendered, measured and mixed into the vocal line each scenario makes.
 * Core modules are imported here, not at the top, so the engine tests that
 * import this file do not depend on them. Null when a fixture is missing.
 */
export async function appJobs(rb, mono, sr, { write = false } = {}) {
  const songFile = path.join(FIXTURES, 'hyrule_castle.song.json');
  const clipFile = path.join(FIXTURES, 'clip_c1.json');
  if (!fs.existsSync(songFile) || !fs.existsSync(clipFile)) return null;
  const [{ createProject, putEvent }, { BeatGrid }, { buildRenderPlan, renderLengths }] = await Promise.all([
    import('../src/core/project.js'), import('../src/core/grid.js'), import('../src/core/renderPlan.js'),
  ]);
  const song = JSON.parse(fs.readFileSync(songFile, 'utf8'));
  const clip = JSON.parse(fs.readFileSync(clipFile, 'utf8'));
  const grid = new BeatGrid(song.beats);
  const labelOf = (id) => (clip.syllables.find((x) => x.id === id) || {}).label || id;
  const out = [];
  for (const [name, sc] of Object.entries(APP_SCENARIOS)) {
    const project = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
    project.defaults.length_mode = 'stretch'; // the trial measures filled slots
    for (const [pos, syl] of sc.events) putEvent(project, syl ? { type: 'place', voice: 1, pos, syllable: syl } : { type: 'rest', voice: 1, pos, hard: false });
    const plan = buildRenderPlan({ project, song, clips: [clip], grid });
    const t0 = Math.min(...plan.map((e) => e.audioStart));
    const t1 = Math.max(...plan.map((e) => e.audioEnd));
    const phrase = new Float32Array(Math.ceil((t1 - t0) * sr) + 1);
    const jobs = [];
    plan.forEach((e, k) => {
      const { leadIn, bodyOut } = renderLengths(e, sr);
      const samples = mono.slice(Math.round(e.sliceStart * sr), Math.round(e.sliceEnd * sr));
      const job = { samples, sampleRate: sr, leadIn, bodyOut, semitones: e.pitch.shift, formantPreserve: e.formantPreserve, quality: 'preview', sourceKey: `${e.syllableId}@${e.sliceStart}-${e.sliceEnd}` };
      const ts = performance.now();
      const y = renderFit(rb, job);
      const renderMs = performance.now() - ts;
      const lr = rb.lastRender;
      const bodyIn = samples.length - leadIn;
      const r = bodyOut / bodyIn;
      // The ideal: the input body stretched uniformly (sample and hold), for the envelope measures.
      const ideal = new Float32Array(leadIn + bodyOut);
      for (let i = 0; i < bodyOut; i++) ideal[leadIn + i] = samples[leadIn + Math.min(bodyIn - 1, Math.floor(i / r))];
      const row = {
        scenario: name, syllableId: e.syllableId, label: labelOf(e.syllableId), pos: e.pos, endReason: e.endReason,
        bodyInMs: round(ms(bodyIn, sr)), bodyOutMs: round(ms(bodyOut, sr)), stretch: round(r, 2), shift: round(e.pitch.shift, 3),
        lengthExact: y.length === leadIn + bodyOut && (!lr || lr.produced === lr.expected), capped: !!(lr && lr.capped),
        renderMs: round(renderMs, 1), renderRatio: round(renderMs / ms(y.length, sr), 3),
        audibleEndMs: round(audibleEndMs(y, leadIn, bodyOut, sr)), idealAudibleEndMs: round(audibleEndMs(ideal, leadIn, bodyOut, sr)),
        // The same with a 2 dB level tolerance (22 dB below the peak): a slowly
        // decaying fricative ("tch" of bitch, about -20 dB for 50 ms) moves the
        // 20 dB line by tens of ms for a 0.5 dB level change.
        audibleEnd22dBMs: round(audibleEndMs(y, leadIn, bodyOut, sr, 22)),
        t90: round(energyT90(y, leadIn, bodyOut), 3), idealT90: round(energyT90(ideal, leadIn, bodyOut), 3),
        warnings: e.warnings,
      };
      // What the tail extension prevents, for the short body only.
      if (bodyIn < 4096) {
        const z = renderFit(rb, { ...job, engineConfig: { tail: 'zero' } });
        row.zeroTailAudibleEndMs = round(audibleEndMs(z, leadIn, bodyOut, sr));
        if (write) {
          row.zeroTailFile = `app_${name}_${String(k + 1).padStart(2, '0')}_${row.label}_zero-tail.wav`;
          fs.writeFileSync(path.join(OUT, row.zeroTailFile), encodeWav16(z, sr));
          row.zeroTailSamples = z;
        }
      }
      const shaped = shapeClip(y, {
        fadeInMs: e.fadeInMs, fadeOutMs: e.fadeOutMs, sampleRate: sr,
        truncateAtSample: e.truncateAt != null ? (e.truncateAt - e.audioStart) * sr : null,
      });
      const at = Math.round((e.audioStart - t0) * sr);
      for (let i = 0; i < shaped.length && at + i < phrase.length; i++) phrase[at + i] += shaped[i];
      if (write) {
        row.file = `app_${name}_${String(k + 1).padStart(2, '0')}_${row.label}.wav`;
        fs.writeFileSync(path.join(OUT, row.file), encodeWav16(y, sr));
        row.samples = y;
      }
      jobs.push(row);
    });
    const entry = { scenario: name, title: sc.title, startSec: round(t0, 3), seconds: round(phrase.length / sr, 2), jobs };
    if (write) {
      entry.file = `app_${name}_phrase.wav`;
      fs.writeFileSync(path.join(OUT, entry.file), encodeWav16(phrase, sr));
      entry.samples = phrase;
    }
    out.push(entry);
  }
  return out;
}

function writeListeningSheet(slices, rows, sr, app = null, source = 'fixtures/clip1.wav') {
  const fadeMs = 4;
  const gap = new Float32Array(Math.round(GAP_SEC * sr));
  const parts = [];
  const index = [];
  let t = 0;
  const push = (samples, label) => {
    index.push(`${(t).toFixed(3).padStart(8)}  ${label}`);
    parts.push(samples, gap);
    t += (samples.length + gap.length) / sr;
  };
  // App jobs first: the vocal line as the app places it, then each fitted syllable.
  for (const sc of app || []) {
    push(sc.samples, `APP ${sc.scenario}: ${sc.title}, the vocal line as placed on Hyrule Castle (no backing)  ${sc.file}`);
    for (const j of sc.jobs) {
      push(shapeClip(j.samples, { fadeInMs: fadeMs, fadeOutMs: fadeMs, sampleRate: sr }),
        `APP ${sc.scenario} ${j.syllableId} ${j.label}  body ${j.bodyInMs} -> ${j.bodyOutMs} ms (${j.stretch}x), shift ${j.shift > 0 ? '+' : ''}${j.shift} st  ${j.file}`);
      if (j.zeroTailSamples) {
        push(shapeClip(j.zeroTailSamples, { fadeInMs: fadeMs, fadeOutMs: fadeMs, sampleRate: sr }),
          `APP ${sc.scenario} ${j.syllableId} ${j.label}  same job with the old zero tail guard, for comparison (goes quiet at ${j.zeroTailAudibleEndMs} of ${j.bodyOutMs} ms)  ${j.zeroTailFile}`);
      }
    }
  }
  for (const s of slices) {
    push(shapeClip(s.samples, { fadeInMs: fadeMs, fadeOutMs: fadeMs, sampleRate: sr }),
      `#${s.index} ${s.label}  RAW slice ${s.start.toFixed(3)}-${s.end.toFixed(3)} s (${Math.round(s.durMs)} ms, lead-in ${Math.round(ms(s.leadIn, sr))} ms)`);
    for (const st of TRIAL_SHIFTS) {
      for (const r of TRIAL_STRETCHES) {
        const row = rows.find((x) => x.syllable === s.index && x.shift === st && x.stretch === r);
        push(shapeClip(row.samples, { fadeInMs: fadeMs, fadeOutMs: fadeMs, sampleRate: sr }),
          `#${s.index} ${s.label}  shift ${st > 0 ? '+' : ''}${st} st  stretch ${r}x  (${Math.round(ms(row.outLen, sr))} ms)  ${row.file}`);
      }
    }
  }
  const total = parts.reduce((a, p) => a + p.length, 0);
  const sheet = new Float32Array(total);
  let o = 0;
  for (const p of parts) { sheet.set(p, o); o += p.length; }
  const wavPath = path.join(OUT, 'listening-sheet.wav');
  fs.writeFileSync(wavPath, encodeWav16(sheet, sr));
  const header = [
    'Remix Maker engine trial - listening sheet (criterion 3, a human gate)',
    `Source: fixtures/clip1.wav, syllables from ${source}. Engine: Rubber Band 3.3.0 WASM, R3 (EngineFiner), formants preserved, anchor pinned, tail extended (pitch-period loop, or a mirror where unvoiced).`,
    ...(app && app.length ? ['First the app jobs: the fit jobs the app sends for these syllables placed on Hyrule Castle (core/renderPlan, Chord mode, Stretch), each scenario as a vocal line, then each render; for "of" also the old zero tail guard.'] : []),
    `Then syllable by syllable; for each, the raw slice, then shifts -7, 0, +7 semitones, each at stretch 0.5x, 1x, 3x (body only; the lead-in keeps its length).`,
    `Gaps: ${GAP_SEC * 1000} ms. Edges: ${fadeMs} ms equal-power fades on every item (so slicing clicks are not blamed on the engine).`,
    `Total ${(total / sr).toFixed(2)} s.`,
    '',
    '   start s  item',
  ];
  fs.writeFileSync(path.join(OUT, 'listening-sheet.txt'), `${header.join('\n')}\n${index.join('\n')}\n`);
  const mp3 = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', wavPath, '-codec:a', 'libmp3lame', '-q:a', '2', path.join(OUT, 'listening-sheet.mp3')], { encoding: 'utf8' });
  return { seconds: total / sr, items: index.length, mp3: mp3.status === 0 ? 'listening-sheet.mp3' : `ffmpeg failed: ${mp3.stderr || mp3.error}` };
}

/**
 * Is reset+reuse safe? Renders the 72 grid jobs on fresh stretchers and on one
 * reset-and-reused stretcher per engine and compares the outputs bit for bit.
 */
function reuseCorrectness(rb, slices, sr) {
  const out = {};
  const errorLog = console.error;
  for (const engine of ['finer', 'faster']) {
    const res = { jobs: 0, identical: 0, differing: 0, wrongLength: 0, threw: 0 };
    for (const s of slices) {
      for (const st of TRIAL_SHIFTS) {
        for (const r of TRIAL_STRETCHES) {
          const base = { samples: s.samples, sampleRate: sr, leadIn: s.leadIn, bodyOut: Math.round(s.bodyIn * r), semitones: st };
          res.jobs++;
          const fresh = hashSamples(renderFit(rb, { ...base, engineConfig: { engine, reuse: false } }));
          try {
            console.error = () => {}; // R2's reused state calls an unsupported WASI clock and the wrapper logs it
            const y = renderFit(rb, { ...base, engineConfig: { engine, reuse: 'always' } });
            const lr = rb.lastRender;
            if (lr && lr.produced !== lr.expected) res.wrongLength++;
            if (hashSamples(y) === fresh) res.identical++; else res.differing++;
          } catch {
            res.threw++;
          } finally {
            console.error = errorLog;
          }
        }
      }
    }
    rb.dispose();
    out[engine] = res;
  }
  return out;
}

/** The criterion-4 matrix in Node. R2 reuse cells are skipped when reuseCorrectness found them wrong. */
/**
 * The speed matrix: {Finer, Faster} x {PitchHighQuality, PitchHighSpeed} x
 * {fresh instance, reset+reuse}, plus three extras (R3 short window, and
 * unsnapped pitch for both engines to show what rational snapping saves).
 */
export function matrixConfigs() {
  const configs = [];
  for (const engine of ['finer', 'faster']) {
    for (const pitch of ['quality', 'speed']) {
      for (const reuse of [false, true]) configs.push({ name: `${engine} ${pitch === 'quality' ? 'HQ' : 'HS'} ${reuse ? 'reuse' : 'fresh'}`, cfg: { engine, pitch, reuse } });
    }
  }
  configs.push({ name: 'finer HQ reuse, short window', cfg: { engine: 'finer', pitch: 'quality', reuse: true, window: 'short' }, extra: true });
  configs.push({ name: 'finer HQ reuse, unsnapped pitch', cfg: { engine: 'finer', pitch: 'quality', reuse: true, pitchSnap: 0 }, extra: true });
  configs.push({ name: 'faster HQ fresh, unsnapped pitch', cfg: { engine: 'faster', pitch: 'quality', reuse: false, pitchSnap: 0 }, extra: true });
  return configs;
}

function speedMatrix(rb, slices, sr, { reps = 5, shift = 7, invalid = {}, logCount = () => 0 } = {}) {
  const configs = matrixConfigs();
  const jobFor = (s, r, cfg) => ({ samples: s.samples, sampleRate: sr, leadIn: s.leadIn, bodyOut: Math.round(s.bodyIn * r), semitones: shift, formantPreserve: true, quality: 'export', engineConfig: cfg });
  // A reuse config whose engine fails the reuse check is still timed, with
  // reuse forced ('always'), so the matrix is complete; its output is invalid.
  const invalidFor = (c) => (c.cfg.reuse && invalid[c.cfg.engine]) || null;
  const cfgFor = (c) => (invalidFor(c) ? { ...c.cfg, reuse: 'always' } : c.cfg);
  const tryRender = (job) => { try { return renderFit(rb, job); } catch { return null; } };
  // Warm-up: V8 tiers wasm up from its baseline compiler after a few renders.
  for (let k = 0; k < 2; k++) for (const c of configs) for (const r of TRIAL_STRETCHES) tryRender(jobFor(slices[0], r, cfgFor(c)));
  const results = [];
  const hashes = new Map();
  for (const c of configs) {
    const perStretch = {};
    let threw = 0;
    const logBefore = logCount();
    for (const r of TRIAL_STRETCHES) {
      const times = [], ratios = [];
      for (let rep = 0; rep < reps; rep++) {
        for (const s of slices) {
          const job = jobFor(s, r, cfgFor(c));
          const t0 = performance.now();
          const y = tryRender(job);
          const dt = performance.now() - t0;
          if (!y) { threw++; continue; }
          times.push(dt);
          ratios.push(dt / ms(job.leadIn + job.bodyOut, sr));
          if (rep === 0 && !invalidFor(c)) {
            const k = `${c.cfg.engine}|${c.cfg.window || ''}|${c.cfg.pitchSnap ?? ''}|${s.index}|${r}`;
            const h = hashSamples(y);
            if (!hashes.has(k)) hashes.set(k, new Set());
            hashes.get(k).add(`${c.cfg.pitch}:${h}`);
          }
        }
      }
      perStretch[r] = { medianMs: round(median(times), 2), p90Ms: round(quantile(times, 0.9), 2), maxMs: round(Math.max(...times), 2), medianRatio: round(median(ratios), 3), p90Ratio: round(quantile(ratios, 0.9), 3), maxRatio: round(Math.max(...ratios), 3) };
    }
    results.push({ name: c.name, cfg: c.cfg, extra: !!c.extra, perStretch, engineLogLines: logCount() - logBefore, ...(invalidFor(c) ? { invalid: invalidFor(c), threw } : {}) });
  }
  // Does the pitch option change the output? Compare HQ and HS hashes per job.
  let identical = 0, differing = 0;
  for (const set of hashes.values()) {
    const byPitch = new Map([...set].map((e) => e.split(':')));
    if (byPitch.has('quality') && byPitch.has('speed')) (byPitch.get('quality') === byPitch.get('speed') ? identical++ : differing++);
  }
  return { shift, reps, configs: results, pitchOptionOutputs: { identical, differing } };
}

/** Engine configs compared for anchor accuracy (decides which engine may do preview). */
const ANCHOR_CONFIGS = [['finer (R3)', { engine: 'finer' }], ['finer (R3), short window', { engine: 'finer', window: 'short' }], ['faster (R2)', { engine: 'faster' }], ['finer (R3), no key-frame map', { engine: 'finer', pin: false }]];

/** Anchor error of one engine config on the real syllables' job geometries. */
function anchorGridFor(rb, slices, sr, cfg) {
  const rows = renderGrid(rb, slices, sr, { engineConfig: cfg, measureShift: true });
  return { cfg, ...gridSummary(rows), rows };
}

async function runBrowser({ port, headed, nodeRows, reps, invalid, syllables = CLIP1_SYLLABLES }) {
  const { openApp } = await import('./lib/browser.mjs');
  const config = {
    clip: '/fixtures/clip1.wav',
    syllables: syllables.map(({ label, start, end, anchor }) => ({ label, start, end, anchor })),
    shifts: TRIAL_SHIFTS, stretches: TRIAL_STRETCHES, reps, matrixShift: 7,
    matrix: matrixConfigs().map((c) => ({ ...c, invalid: c.cfg.reuse && invalid[c.cfg.engine] ? invalid[c.cfg.engine] : undefined })),
  };
  fs.writeFileSync(path.join(OUT, 'trial-config.json'), JSON.stringify(config, null, 2));
  const app = await openApp({ urlPath: '/trial/engine.html?auto=1', port, headless: !headed });
  try {
    await app.page.waitForFunction(() => window.__trialDone === true, null, { timeout: 15 * 60 * 1000, polling: 500 });
    const result = await app.page.evaluate(() => window.__trialResult);
    result.consoleLines = app.logs;
    result.consoleWarnings = app.logs.filter((l) => /WARNING|\[error\]|\[pageerror\]/.test(l));
    // Bitwise comparison with the Node renders of the same jobs.
    const nodeHash = new Map(nodeRows.map((r) => [`${r.syllable}|${r.shift}|${r.stretch}`, r.hash]));
    let same = 0, diff = 0;
    for (const r of result.grid || []) (nodeHash.get(`${r.syllable}|${r.shift}|${r.stretch}`) === r.hash ? same++ : diff++);
    result.nodeParity = { identical: same, differing: diff };
    return result;
  } finally {
    await app.close();
  }
}

function fmtMatrixTable(matrix, title) {
  const lines = [`#### ${title}`, '', `Shift ${matrix.shift > 0 ? '+' : ''}${matrix.shift} st, formants preserved, 8 syllables x ${matrix.reps} reps per cell after warm-up. ms = render time; ratio = render time / output duration.`, '',
    '| Config | 0.5x median ms (p90) | 1x median ms (p90) | 3x median ms (p90) | median ratio 0.5x / 1x / 3x | worst ratio | engine log lines |', '| --- | --- | --- | --- | --- | --- | --- |'];
  for (const c of matrix.configs) {
    const p = c.perStretch;
    if (!p) { lines.push(`| ${c.name} | n/a | n/a | n/a | not timed | - |`); continue; }
    const worst = Math.max(...TRIAL_STRETCHES.map((r) => p[r].maxRatio));
    const name = c.invalid ? `${c.name} (reuse forced; output invalid, ${c.threw} of ${matrix.reps * 24} renders threw)` : c.name;
    lines.push(`| ${name} | ${p[0.5].medianMs} (${p[0.5].p90Ms}) | ${p[1].medianMs} (${p[1].p90Ms}) | ${p[3].medianMs} (${p[3].p90Ms}) | ${p[0.5].medianRatio} / ${p[1].medianRatio} / ${p[3].medianRatio} | ${round(worst, 3)} | ${c.engineLogLines ?? '-'} |`);
  }
  return lines.join('\n');
}

export function writeTables(results) {
  const L = [];
  if (results.verdicts) {
    const word = (p) => (p === null ? 'not judged here' : p ? 'pass' : 'FAIL');
    L.push('### Criterion verdicts (bounds in CRITERIA, tools/engine-trial.mjs)', '', '| Criterion | Verdict | Judged on |', '| --- | --- | --- |');
    for (const k of ['1', '2a', '2b', '3', '4'].filter((x) => x in results.verdicts)) {
      const v = results.verdicts[k];
      const { pass, ...rest } = v;
      L.push(`| ${k} | ${word(pass)} | \`${JSON.stringify(rest)}\` |`);
    }
    L.push('', '### Real vowel onset, every scored render (ms, against the same shift at 1x)', '', '| # | Label | Shift st | Stretch | Real onset error ms |', '| --- | --- | --- | --- | --- |');
    for (const r of results.grid.filter((x) => x.realAnchorErrMs != null)) L.push(`| ${r.syllable} | ${r.label} | ${r.shift} | ${r.stretch} | ${r.realAnchorErrMs} |`);
    const near = results.grid.filter((x) => x.nearLineOnsetErrMs != null);
    if (near.length) {
      L.push('', `### Near the scoring line: onset within ${NEAR_LINE_DB} dB under ${MIN_ONSET_DEPTH_DB} dB (not scored, not judged; ms, against the same shift at 1x)`, '', '| # | Label | Onset depth dB | Shift st | Stretch | Onset error ms | Over the 2b bound if scored |', '| --- | --- | --- | --- | --- | --- | --- |');
      for (const r of near) L.push(`| ${r.syllable} | ${r.label} | ${r.onsetDepthDb} | ${r.shift} | ${r.stretch} | ${r.nearLineOnsetErrMs} | ${Math.abs(r.nearLineOnsetErrMs) > CRITERIA.realOnsetMaxMs ? 'yes' : 'no'} |`);
    }
    L.push('');
  }
  L.push('### Syllable boundaries (clip1.wav)', '', '| # | Label | Start s | End s | Length ms | Anchor s | Detector anchor s | Prior anchor s | f0 Hz |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const b of results.boundaries) L.push(`| ${b.index} | ${b.label} | ${b.start.toFixed(3)} | ${b.end.toFixed(3)} | ${b.durMs} | ${b.anchor.toFixed(3)} | ${b.detectorAnchor.toFixed(3)} | ${b.prior ?? '-'} | ${b.f0Hz} |`);
  L.push('', '### Anchor error by engine config (72 job geometries: 8 syllables x shifts -7/0/+7 x stretches 0.5/1/3)', '',
    '| Config | probe anchor max abs ms | probe anchor median abs ms | probe anchor max abs at -7 / 0 / +7 st | real syllables scored | real anchor max abs ms | probe shift max abs cents | engine log lines |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const [name, a] of Object.entries(results.anchorByEngine)) L.push(`| ${name} | ${a.probeMaxAbsMs} | ${a.probeMedianAbsMs} | ${a.probeMaxAbsByShift[-7]} / ${a.probeMaxAbsByShift[0]} / ${a.probeMaxAbsByShift[7]} | ${a.realScoredSyllables} | ${a.realMaxAbsMs} | ${a.probeShiftMaxAbsCents} | ${results.engineLogByPhase[`anchor grid: ${name}`]} |`);
  L.push('', '### Listening renders (export config) per syllable', '',
    '| # | Label | onset depth dB | lengths exact | probe anchor max abs ms | real anchor max abs ms | probe shift max abs cents | real shift: measured / max abs cents |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const b of results.boundaries) {
    const rows = results.grid.filter((r) => r.syllable === b.index);
    const g = gridSummary(rows);
    L.push(`| ${b.index} | ${b.label} | ${rows[0].onsetDepthDb} | ${g.lengthsExact}/${g.jobs} | ${g.probeMaxAbsMs ?? 'not measured (no lead-in)'} | ${g.realMaxAbsMs ?? 'not scored'} | ${g.probeShiftMaxAbsCents} | ${g.realShiftMeasured}/${g.realShiftOf}, ${g.realShiftMaxAbsCents ?? '-'} |`);
  }
  if (results.appJobs) L.push('', ...appJobsTable(results.appJobs));
  L.push('', fmtMatrixTable(results.speedNode, 'Speed matrix, Node ' + process.version));
  if (results.browser && results.browser.matrix) L.push('', fmtMatrixTable(results.browser.matrix, 'Speed matrix, Chrome module worker (time inside the worker)'));
  fs.writeFileSync(path.join(OUT, 'trial-tables.md'), `${L.join('\n')}\n`);
}

function stripSamples(rows) {
  return rows.map(({ samples, zeroTailSamples, ...rest }) => rest);
}

function stripApp(app) {
  return app && app.map(({ samples, jobs, ...rest }) => ({ ...rest, jobs: stripSamples(jobs) }));
}

function appJobsTable(app) {
  const L = ['### App jobs: clip_c1 on Hyrule Castle (core/renderPlan + renderLengths, preview quality)', '',
    '| Scenario | Syllable | body in ms | body out ms | stretch | shift st | length exact | capped | render ms (ratio) | audible to ms (ideal) | audible to ms at -22 dB | zero tail: audible to ms | t90 % (ideal) |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
  for (const sc of app) {
    for (const j of sc.jobs) {
      L.push(`| ${sc.scenario} | ${j.syllableId} ${j.label} | ${j.bodyInMs} | ${j.bodyOutMs} | ${j.stretch} | ${j.shift} | ${j.lengthExact ? 'yes' : 'NO'} | ${j.capped ? 'yes' : 'no'} | ${j.renderMs} (${j.renderRatio}) | ${j.audibleEndMs} (${j.idealAudibleEndMs}) | ${j.audibleEnd22dBMs} | ${j.zeroTailAudibleEndMs ?? '-'} | ${Math.round(100 * j.t90)} (${Math.round(100 * j.idealT90)}) |`);
    }
  }
  return L;
}

function logAppJobs(log, app) {
  if (!app) { log('App jobs: skipped (fixtures/hyrule_castle.song.json or clip_c1.json missing)'); return; }
  for (const sc of app) {
    log(`App jobs, ${sc.scenario} (${sc.title}):`);
    for (const j of sc.jobs) {
      log(`  ${(j.syllableId + ' ' + j.label).padEnd(11)} body ${String(j.bodyInMs).padStart(5)} -> ${String(j.bodyOutMs).padStart(6)} ms (${String(j.stretch).padStart(5)}x, ${j.shift} st) length ${j.lengthExact ? 'exact' : 'WRONG'}${j.capped ? ' CAPPED' : ''}, ${j.renderMs} ms (${j.renderRatio}), audible to ${j.audibleEndMs} ms (ideal ${j.idealAudibleEndMs}${j.zeroTailAudibleEndMs != null ? `, zero tail ${j.zeroTailAudibleEndMs}` : ''})`);
    }
  }
}

async function main(argv) {
  const has = (f) => argv.includes(f);
  const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
  const clipPath = path.join(FIXTURES, 'clip1.wav');
  if (!fs.existsSync(clipPath)) {
    console.log('fixtures/clip1.wav is missing: run `npm run fixtures` first. Nothing to do.');
    return;
  }
  fs.mkdirSync(OUT, { recursive: true });
  const { sampleRate: sr, channels } = readWav(fs.readFileSync(clipPath));
  const mono = channels[0];
  const table = trialSlices(mono, sr);
  const { slices } = table;
  const boundaries = boundaryReport(slices, sr);
  console.log(`Syllables (clip1.wav, from ${table.source}):`);
  for (const b of boundaries) console.log(`  #${b.index} ${b.label.padEnd(6)} ${b.start.toFixed(3)}-${b.end.toFixed(3)} (${b.durMs} ms) anchor ${b.anchor.toFixed(3)} detector ${b.detectorAnchor.toFixed(3)} prior ${b.prior ?? '-'} f0 ${b.f0Hz} Hz`);
  if (has('--boundaries')) return;

  const reps = Number(val('--reps', has('--quick') ? 2 : 5));
  const t0 = performance.now();
  const rb = await loadRubberBand(fs.readFileSync(WASM_PATH));
  console.log(`Engine loaded: compile ${rb.timings.compileMs.toFixed(1)} ms, instantiate ${rb.timings.instantiateMs.toFixed(1)} ms`);

  // Count engine log lines (the wasm prints through console.log).
  const engineLog = [];
  const log = console.log;
  console.log = (...a) => { const s = a.map(String).join(' '); if (s.startsWith('RubberBand')) engineLog.push(s); else log(...a); };

  const logByPhase = {};
  const phase = (name, fn) => { const before = engineLog.length; const r = fn(); logByPhase[name] = engineLog.length - before; return r; };
  const grid = phase('export grid (R3 finer)', () => renderGrid(rb, slices, sr, { quality: 'export', write: true }));
  log(`Rendered ${grid.length} listening renders to ${path.relative(ROOT, OUT)}`);
  const before = engineLog.length;
  const app = await appJobs(rb, mono, sr, { write: true });
  logByPhase['app jobs'] = engineLog.length - before;
  logAppJobs(log, app);
  const sheet = writeListeningSheet(slices, grid, sr, app, table.source);
  log(`Listening sheet: ${sheet.seconds.toFixed(1)} s, ${sheet.items} items, ${sheet.mp3}`);
  if (has('--sheet')) {
    // Listening material only: trial-results.json and trial-tables.md (the
    // timing and anchor tables) are left as the last full run wrote them.
    console.log = log;
    const summary = gridSummary(grid);
    const res = {
      date: new Date().toISOString(), node: process.version, syllableSource: table.source, boundaries,
      engineLogByPhase: logByPhase, summary, grid: stripSamples(grid), appJobs: stripApp(app), listeningSheet: sheet,
    };
    fs.writeFileSync(path.join(OUT, 'listening-results.json'), JSON.stringify(res, null, 2));
    log(`Export grid: lengths exact ${summary.lengthsExact}/${summary.jobs}; probe anchor max ${summary.probeMaxAbsMs} ms; real anchor max ${summary.realMaxAbsMs} ms; probe shift max ${summary.probeShiftMaxAbsCents} cents; engine log lines ${JSON.stringify(logByPhase)}`);
    log(`Wrote ${path.relative(ROOT, path.join(OUT, 'listening-results.json'))} in ${round((performance.now() - t0) / 1000, 1)} s`);
    rb.dispose();
    return;
  }
  const anchors = {};
  for (const [name, cfg] of ANCHOR_CONFIGS) anchors[name] = phase(`anchor grid: ${name}`, () => anchorGridFor(rb, slices, sr, cfg));
  for (const [k, a] of Object.entries(anchors)) log(`Anchor error ${k}: probe max ${a.probeMaxAbsMs} ms (median ${a.probeMedianAbsMs}), real max ${a.realMaxAbsMs} ms`);
  const reuse = phase('reuse correctness (R3 and R2, reuse forced)', () => reuseCorrectness(rb, slices, sr));
  for (const [k, r] of Object.entries(reuse)) log(`Reset+reuse vs fresh, ${k}: ${r.identical}/${r.jobs} bit-identical, ${r.wrongLength} wrong length, ${r.threw} threw`);
  const invalid = {};
  for (const [k, r] of Object.entries(reuse)) {
    if (r.identical !== r.jobs) invalid[k] = `reset+reuse output differs from fresh in ${r.jobs - r.identical}/${r.jobs} renders (${r.wrongLength} wrong length, ${r.threw} threw), so renderFit never reuses ${k} stretchers`;
  }
  const memBefore = rb.memoryBytes;
  const speedNode = phase('speed matrix', () => speedMatrix(rb, slices, sr, { reps, invalid, logCount: () => engineLog.length }));
  log(`Engine log lines by phase: ${JSON.stringify(logByPhase)}`);
  log(`Node speed matrix done (${speedNode.configs.length} configs, pitch option outputs identical ${speedNode.pitchOptionOutputs.identical}, differing ${speedNode.pitchOptionOutputs.differing}).`);
  for (const c of speedNode.configs) log(`  ${c.name.padEnd(34)} ${TRIAL_STRETCHES.map((r) => `${r}x ${c.perStretch[r].medianMs} ms (ratio ${c.perStretch[r].medianRatio})`).join('  ')}${c.invalid ? `  [reuse forced, output invalid, ${c.threw} threw]` : ''}`);
  console.log = log;

  const results = {
    date: new Date().toISOString(), node: process.version, platform: `${process.platform} ${process.arch}`,
    engine: { compileMs: rb.timings.compileMs, instantiateMs: rb.timings.instantiateMs, pitchMaxTerm: PITCH_MAX_TERM, wasmMemoryBytes: { beforeMatrix: memBefore, afterMatrix: rb.memoryBytes } },
    engineLogLines: engineLog.length, engineLogByPhase: logByPhase,
    engineLogDistinct: [...new Set(engineLog)].slice(0, 20),
    syllableSource: table.source, boundaries, grid: stripSamples(grid), appJobs: stripApp(app), listeningSheet: sheet,
    anchorByEngine: Object.fromEntries(Object.entries(anchors).map(([k, a]) => [k, { ...a, rows: stripSamples(a.rows) }])),
    reuseCorrectness: reuse,
    speedNode,
  };
  results.summary = gridSummary(grid);
  const g = results.summary;
  log(`Export grid: lengths exact ${g.lengthsExact}/${g.jobs}; probe anchor max ${g.probeMaxAbsMs} ms; real anchor max ${g.realMaxAbsMs} ms (${g.realScoredSyllables} syllables scored); probe shift max ${g.probeShiftMaxAbsCents} cents; real shift within 30 cents ${g.realShiftWithin30}/${g.realShiftMeasured} measured of ${g.realShiftOf}; engine log lines in this grid ${logByPhase['export grid (R3 finer)']}`);

  if (has('--browser')) {
    log('Running the Chrome worker trial...');
    results.browser = await runBrowser({ port: Number(val('--port', 8131)), headed: has('--headed'), nodeRows: grid, reps, invalid, syllables: table.syllables });
    fs.writeFileSync(path.join(OUT, 'browser-results.json'), JSON.stringify(results.browser, null, 2));
    const b = results.browser;
    log(`Chrome: ready ${JSON.stringify(b.ready && b.ready.map((r) => r.info ? { compileMs: round(r.info.compileMs, 1), readyMs: round(r.info.readyMs, 1), coi: r.info.crossOriginIsolated } : r))}`);
    log(`Chrome: renders identical to Node ${b.nodeParity.identical}/${b.nodeParity.identical + b.nodeParity.differing}; console warnings ${b.consoleWarnings.length}`);
  }
  results.criteria = CRITERIA;
  results.verdicts = criterionVerdicts({ summary: results.summary, rows: grid, browser: results.browser || null });
  for (const [k, v] of Object.entries(results.verdicts)) log(`Criterion ${k}: ${v.pass === null ? 'not judged here' : v.pass ? 'PASS' : 'FAIL'} ${JSON.stringify(v)}`);
  results.totalSeconds = round((performance.now() - t0) / 1000, 1);
  fs.writeFileSync(path.join(OUT, 'trial-results.json'), JSON.stringify(results, null, 2));
  writeTables(results);
  log(`Wrote ${path.relative(ROOT, path.join(OUT, 'trial-results.json'))} and trial-tables.md in ${results.totalSeconds} s`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => { console.error(err); process.exitCode = 1; });
}

export { roundSemitones };
