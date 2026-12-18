// Export (UI.md "Export", spec "Playback, mix and export"): the mix or the
// vocal line as a 24-bit WAV, and the project folder as a zip.
//
// Every entry is re-rendered at quality 'export' (never the preview cache),
// shaped exactly as the preview shapes it (renderer.js fitJobFor/shapeEntry),
// and mixed offline by mixdown() with the master limiter on (Settled
// decisions: the vocal-bus limiter alone lets Hyrule plus a +6 dB vocal reach
// +2.6 dBFS). A lead-in before the song is padded with silence; the padding is
// reported as offsetSec on the returned Blob, with the peak and any warnings.
//
// Renders go through the FitClient at 'now' priority but with only a few in
// flight at once, so a keypress render queued during an export waits behind
// at most that many jobs, not behind the whole song. A failed render skips
// its entry with a warning; export itself never fails over one syllable.
//
// Pure apart from Blob and TextEncoder (both exist in Node), so the whole
// pipeline runs under node --test with the real engine.

import { mixdown } from './mixdown.js';
import { encodeWav } from './wav.js';
import { writeZip } from '../store/zip.js';
import { fitJobFor, fitCapOf, shapeEntry } from './renderer.js';

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const yieldToUi = () => new Promise((r) => setTimeout(r, 0));

function abortError() {
  return typeof DOMException === 'function' ? new DOMException('Export cancelled', 'AbortError') : Object.assign(new Error('Export cancelled'), { name: 'AbortError' });
}

function checkAbort(signal) {
  if (signal?.aborted) throw abortError();
}

/** Channels of an AudioBuffer (or AudioBuffer-like), first two at most. */
function channelsOf(buf) {
  const n = Math.min(2, buf.numberOfChannels ?? buf.channels?.length ?? 0);
  const out = [];
  for (let c = 0; c < n; c++) out.push(buf.getChannelData ? buf.getChannelData(c) : buf.channels[c]);
  return out;
}

/** The three export levels of a project mix as a fresh object (missing ones are 0 dB). */
export function levelsOf(mix) {
  const num = (v) => (v == null || v === '' ? 0 : +v);
  return { song_gain_db: num(mix?.song_gain_db), vocal_gain_db: num(mix?.vocal_gain_db), duck_db: num(mix?.duck_db) };
}

/** The master stage's report on a result: { gainReductionDb (≤ 0), reducedSec, ceilingDb }, or null when it did not run. */
function masterOf(r) {
  const m = r.master;
  if (!m) return null;
  return {
    gainReductionDb: Number.isFinite(m.gainReductionDb) ? m.gainReductionDb : (m.minGain < 1 ? 20 * Math.log10(m.minGain) : 0),
    reducedSec: Number.isFinite(m.reducedSec) ? m.reducedSec : 0,
    ceilingDb: Number.isFinite(m.ceilingDb) ? m.ceilingDb : -1,
  };
}

/**
 * Render every entry of a plan with `render(job)` and mix it (the core of
 * exportMix, usable in Node).
 *
 * @param {object} opts
 * @param {object[]} opts.plan render plan entries
 * @param {(clipId: string) => ({ mono: Float32Array, buffer?: { sampleRate: number }, sampleRate?: number }|null)} opts.clipOf
 * @param {{ channels: Float32Array[], sampleRate: number }|null} [opts.bed]
 * @param {{ song_gain_db?: number, vocal_gain_db?: number, duck_db?: number }} [opts.mix]
 * @param {(job: object) => Promise<Float32Array>|Float32Array} opts.render
 * @param {boolean} [opts.vocalOnly]
 * @param {(p: { phase: string, done: number, total: number }) => void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.concurrency] renders in flight at once
 * @returns {Promise<object>} mixdown's result plus `stats`, the skipped-entry
 *   warnings and `levels` (the song/vocal/duck dB actually mixed, read when the call started)
 */
export async function renderMix({ plan, clipOf, bed = null, mix = {}, render, vocalOnly = false, quality = 'export', onProgress = null, signal = null, concurrency = 4 }) {
  // Levels are read now, before the first await: a level changed while the
  // export renders must not reach the file (M7). setMix mutates the project's
  // mix object in place, so a caller may well pass the live one.
  const levels = levelsOf(mix);
  const warnings = [];
  const jobs = [];
  const slices = new Map();
  for (const entry of plan || []) {
    if (entry.missing) { warnings.push(`${entry.key}: syllable ${entry.syllableId} not found; skipped`); continue; }
    const clip = clipOf(entry.clipId);
    const sr = clip?.buffer?.sampleRate ?? clip?.sampleRate ?? clip?.json?.sample_rate;
    const job = clip ? fitJobFor(entry, clip.mono, sr, quality, slices) : null;
    if (!job) { warnings.push(`${entry.key}: no audio for ${entry.syllableId}; skipped`); continue; }
    const cap = fitCapOf(job);
    if (cap?.capped) {
      warnings.push(`${entry.key}: stretched past the engine's limit; it fades out after ${(cap.audibleSamples / sr).toFixed(2)} s of its ${((job.leadIn + job.bodyOut) / sr).toFixed(2)} s slot`);
    }
    jobs.push({ entry, job, sr });
  }
  const total = jobs.length;
  const progress = (phase, done) => { try { onProgress?.({ phase, done, total }); } catch { /* a UI callback must not stop the export */ } };
  const parts = new Array(total).fill(null);
  let next = 0;
  let done = 0;
  let failed = 0;
  const t0 = now();
  progress('render', 0);
  const lane = async () => {
    while (next < total) {
      checkAbort(signal);
      const k = next++;
      const { entry, job, sr } = jobs[k];
      try {
        const raw = await render(job);
        parts[k] = { startSec: entry.audioStart, samples: shapeEntry(entry, raw, sr), sampleRate: sr };
      } catch (e) {
        if (e?.name === 'AbortError') throw e;
        failed++;
        warnings.push(`${entry.key}: render failed (${e?.message || e}); skipped`);
      }
      done++;
      progress('render', done);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, total)) }, lane));
  const renderMs = now() - t0;
  checkAbort(signal);
  progress('mix', done);
  await yieldToUi();
  const t1 = now();
  const sampleRate = bed?.sampleRate || jobs[0]?.sr || 44100;
  const r = mixdown({
    bed,
    entries: parts.filter(Boolean),
    sampleRate,
    songGainDb: levels.song_gain_db,
    vocalGainDb: levels.vocal_gain_db,
    duckDb: levels.duck_db,
    vocalOnly,
    masterLimiter: true,
  });
  r.levels = levels;
  r.warnings = [...warnings, ...r.warnings];
  // Warn, never block: a silent vocal file is still written, but the UI must be able to say so.
  const placed = parts.some(Boolean);
  if (!placed) {
    r.warnings.push(total || (plan || []).length
      ? 'no placement rendered: the vocal line is silent'
      : 'no placements: the vocal line is silent');
  } else if (!(r.vocalPeak > 0)) {
    r.warnings.push('every placement rendered silent: the vocal line is silent');
  }
  r.stats = {
    entries: total,
    rendered: total - failed,
    failed,
    renderMs,
    mixMs: now() - t1,
    entriesPerSec: renderMs > 0 ? (total * 1000) / renderMs : null,
  };
  return r;
}

/**
 * The mix (or the vocal line alone) as a 24-bit WAV Blob. The Blob carries
 * `peak` (linear), `peakDb`, `vocalPeak`, `offsetSec` (silence padded before
 * song time 0), `sampleRate`, `frames`, `warnings`, `stats`, `levels`
 * ({ song_gain_db, vocal_gain_db, duck_db } as mixed: a snapshot taken when
 * the export started) and `master` ({ gainReductionDb ≤ 0, reducedSec,
 * ceilingDb } of the always-on master limiter; reducedSec is the time it held
 * more than 1 dB of reduction). Sustained or deep reduction is also a
 * warning (mixdown MASTER_WARN_*).
 *
 * @param {object} state AppState
 * @param {{ vocalOnly?: boolean, onProgress?: Function, signal?: AbortSignal,
 *           fit?: object, render?: (job: object) => Promise<Float32Array> }} [opts]
 *   fit defaults to state.services.fit; `render` replaces it (tests, Node).
 * @returns {Promise<Blob>}
 */
export async function exportMix(state, { vocalOnly = false, onProgress = null, signal = null, fit = null, render = null } = {}) {
  const fitClient = fit || state?.services?.fit || null;
  const renderFn = render || (fitClient ? (job) => fitClient.render(job, { priority: 'now' }) : null);
  if (!renderFn) throw new Error('Export needs the fit engine (FitClient), which is not available');
  if (!state?.isOpen) throw new Error('No project is open');
  // Everything the file depends on is captured here, when the export starts:
  // the plan, the bed and the levels (a copy: setMix edits project.mix in place).
  const plan = state.plan || [];
  const bedBuf = state.bedOrSong;
  const bed = bedBuf ? { channels: channelsOf(bedBuf), sampleRate: bedBuf.sampleRate } : null;
  const levels = levelsOf(state.project?.mix);
  const r = await renderMix({
    plan,
    clipOf: (id) => state.clipById(id),
    bed,
    mix: levels,
    render: renderFn,
    vocalOnly,
    onProgress,
    signal,
    concurrency: (fitClient?.poolSize || 3) + 1,
  });
  checkAbort(signal);
  try { onProgress?.({ phase: 'encode', done: r.stats.entries, total: r.stats.entries }); } catch { /* ignore */ }
  await yieldToUi();
  const t = now();
  const wav = encodeWav(r.channels, r.sampleRate, { bitDepth: 24 });
  r.stats.encodeMs = now() - t;
  const blob = new Blob([wav], { type: 'audio/wav' });
  Object.assign(blob, {
    peak: r.peak,
    peakDb: r.peak > 0 ? 20 * Math.log10(r.peak) : -Infinity,
    vocalPeak: r.vocalPeak,
    offsetSec: r.offsetSec,
    sampleRate: r.sampleRate,
    frames: r.channels[0].length,
    vocalOnly,
    warnings: r.warnings,
    stats: r.stats,
    levels: r.levels,
    master: masterOf(r),
  });
  try { onProgress?.({ phase: 'done', done: r.stats.entries, total: r.stats.entries }); } catch { /* ignore */ }
  return blob;
}

/** A file name for an export: "<project> - mix.wav", "<project> - vocal.wav" or "<project>.zip". */
export function exportFileName(state, kind = 'mix') {
  const base = String(state?.folder?.name || 'remix').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'remix';
  if (kind === 'zip') return `${base}.zip`;
  return `${base} - ${kind === 'vocal' ? 'vocal' : 'mix'}.wav`;
}

async function bytesOf(v) {
  if (v == null) return null;
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === 'string') return new TextEncoder().encode(v);
  if (typeof v.arrayBuffer === 'function') return new Uint8Array(await v.arrayBuffer());
  return null;
}

/**
 * Every file of the open project folder as a zip Blob: project.json,
 * song.json, each clip json, then the audio and MIDI files. Async because
 * reading a Blob is.
 * @returns {Promise<Blob>}
 */
export async function exportProjectZip(state) {
  if (!state?.isOpen) throw new Error('No project is open');
  const enc = new TextEncoder();
  const text = state.textFiles();
  const names = Object.keys(text).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const files = names.map((name) => ({ name, data: enc.encode(text[name]) }));
  const seen = new Set(names);
  const binaries = { ...(state.files || {}) };
  if (state.midi?.name && state.midi.file && !binaries[state.midi.name]) binaries[state.midi.name] = state.midi.file;
  for (const name of Object.keys(binaries).sort()) {
    if (seen.has(name)) continue;
    const data = await bytesOf(binaries[name]);
    if (data) { files.push({ name, data }); seen.add(name); }
  }
  return new Blob([writeZip(files)], { type: 'application/zip' });
}

function rank(name) {
  return name === 'project.json' ? 0 : name === 'song.json' ? 1 : 2;
}
