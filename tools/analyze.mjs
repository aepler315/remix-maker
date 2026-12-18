#!/usr/bin/env node
// Command-line song analysis: audio file -> song.json, plus the two checks
// milestone 1 asks for.
//
//   node tools/analyze.mjs <audio> [--out song.json]
//        [--no-relock] [--no-refine]
//        [--ref-beats ref.npy[,ref2.npy]]   compare beats with a reference
//        [--audition out.wav]               song -6 dB + beat clicks + chord pad
//        [--mp3]                            also encode the audition as MP3
//
// Decoding uses ffmpeg (native rate and channels); the analysis is the same
// src/analysis code the browser runs, with midio-pixel's offline-audio
// stand-in installed first.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { decodeFile, toAudioBufferLike, sha256File, writeWav16 } from './lib/node-audio.mjs';
import { installOfflineAudio } from '../vendor/midio-pixel/tools/lib/offline-audio.mjs';
import { BeatGrid } from '../src/core/grid.js';
import { midiToHz, nameToPc } from '../src/core/music.js';

/** Float64 array from a NumPy .npy file (v1-v3 header, little-endian f8). */
export function parseNpy(bytes) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (b.readUInt32BE(0) !== 0x934e554d || b.toString('latin1', 4, 6) !== 'PY') throw new Error('Not a .npy file');
  const major = b[6];
  const headerLen = major === 1 ? b.readUInt16LE(8) : b.readUInt32LE(8);
  const start = (major === 1 ? 10 : 12) + headerLen;
  const header = b.toString('latin1', major === 1 ? 10 : 12, start);
  const descr = /'descr':\s*'([^']+)'/.exec(header)?.[1];
  if (descr !== '<f8') throw new Error(`Unsupported .npy dtype ${descr}`);
  if (/'fortran_order':\s*True/.test(header)) throw new Error('Fortran-order .npy is not supported');
  const n = Math.floor((b.length - start) / 8);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = b.readDoubleLE(start + 8 * i);
  return out;
}

/** F-measure of estimated event times against reference times within a
 *  tolerance (greedy nearest unused match, the midio-pixel benchmark's rule). */
export function eventF(reference, estimate, tol) {
  if (!reference.length || !estimate.length) return 0;
  const est = Float64Array.from(estimate).sort();
  const used = new Uint8Array(est.length);
  let hits = 0;
  for (const r of reference) {
    // Binary search for the neighbourhood, then scan outward within tol.
    let lo = 0, hi = est.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (est[m] < r - tol) lo = m + 1; else hi = m; }
    let best = -1, bestD = tol;
    for (let i = lo; i < est.length && est[i] <= r + tol; i++) {
      const d = Math.abs(est[i] - r);
      if (!used[i] && d <= bestD) { best = i; bestD = d; }
    }
    if (best >= 0) { used[best] = 1; hits++; }
  }
  const p = hits / est.length, rr = hits / reference.length;
  return p + rr > 0 ? (2 * p * rr) / (p + rr) : 0;
}

/** Signed offsets (est - ref) of each reference beat's nearest estimate. */
function nearestOffsets(reference, estimate) {
  const est = Float64Array.from(estimate).sort();
  return Array.from(reference, (r) => {
    let lo = 0, hi = est.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (est[m] <= r) lo = m; else hi = m; }
    return Math.abs(est[lo] - r) <= Math.abs(est[hi] - r) ? est[lo] - r : est[hi] - r;
  });
}

const median = (xs) => { const s = Float64Array.from(xs).sort(); return s.length ? s[s.length >> 1] : NaN; };

/**
 * Compare beat times (seconds) with a reference: tempo ratio, F at 70 ms raw
 * and at the best constant offset (+/-250 ms), median signed offset and its
 * spread, scored only over the reference's span (a reference that skips an
 * intro would otherwise count the intro's beats as false positives).
 */
export function compareBeats(estimateSec, referenceSec, { tolMs = 70 } = {}) {
  const ref = Array.from(referenceSec, (t) => t * 1000);
  const lo = ref[0] - tolMs, hi = ref[ref.length - 1] + tolMs;
  const est = Array.from(estimateSec, (t) => t * 1000).filter((t) => t >= lo && t <= hi);
  const ibi = (a) => median(a.slice(1).map((t, i) => t - a[i]));
  const tempoRatio = ibi(ref) / ibi(est);
  const offs = nearestOffsets(ref, est);
  const med = median(offs);
  // F is flat across a run of offsets 2 x tol wide; report the middle of the
  // best run nearest the median offset (the scan reaches well past +/-tol so
  // a run is not cut short by the scan's own edge).
  const scan = [];
  for (let o = -250; o <= 250; o += 1) scan.push(eventF(ref, est.map((t) => t - o), tolMs));
  const top = Math.max(...scan);
  let best = { offsetMs: 0, f: top }, bestDist = Infinity;
  for (let i = 0; i < scan.length;) {
    if (scan[i] < top - 1e-9) { i++; continue; }
    let j = i;
    while (j + 1 < scan.length && scan[j + 1] >= top - 1e-9) j++;
    const centre = -250 + Math.round((i + j) / 2);
    if (Math.abs(centre - med) < bestDist) { bestDist = Math.abs(centre - med); best = { offsetMs: centre, f: top }; }
    i = j + 1;
  }
  return {
    refBeats: ref.length, estBeats: est.length,
    tempoRatio: +tempoRatio.toFixed(4),
    f70: +eventF(ref, est, tolMs).toFixed(3),
    bestOffsetMs: best.offsetMs, f70AtBestOffset: +best.f.toFixed(3),
    f30AtBestOffset: +eventF(ref, est.map((t) => t - best.offsetMs), 30).toFixed(3),
    medianOffsetMs: +med.toFixed(1),
    madOffsetMs: +median(offs.map((o) => Math.abs(o - med))).toFixed(1),
    windowMedianOffsetsMs: windowMedians(ref, offs, 20000),
  };
}

function windowMedians(refMs, offs, spanMs) {
  const out = [];
  for (let a = 0; a <= refMs[refMs.length - 1]; a += spanMs) {
    const w = offs.filter((_, i) => refMs[i] >= a && refMs[i] < a + spanMs);
    if (w.length) out.push(Math.round(median(w)));
  }
  return out;
}

/**
 * Audition mix: the song at -6 dB, a click on every beat (accented on
 * downbeats) and a soft sine triad following song.json's chords, voiced
 * root-nearest-C4 and tuned by tuning_cents. Scaled down if it would clip.
 * @returns {{channels: Float32Array[], gain: number, peak: number}}
 */
export function renderAudition(dec, song) {
  const sr = dec.sampleRate, n = dec.channels[0].length;
  const L = new Float32Array(n), R = new Float32Array(n);
  const songGain = 10 ** (-6 / 20);
  const l0 = dec.channels[0], r0 = dec.channels[1] || dec.channels[0];
  for (let i = 0; i < n; i++) { L[i] = songGain * l0[i]; R[i] = songGain * r0[i]; }

  // Clicks start on the beat's own sample at zero phase: no pre-roll, no
  // discontinuity, so what is heard as the click's onset is the beat time.
  const click = (freq, amp, tauMs, lenMs) => {
    const m = Math.round((lenMs / 1000) * sr), out = new Float32Array(m);
    for (let i = 0; i < m; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr) * Math.exp(-i / ((tauMs / 1000) * sr));
    return out;
  };
  const accent = click(2000, 0.55, 14, 70), plain = click(1200, 0.32, 10, 50);
  for (const b of song.beats) {
    const s0 = Math.round(b.t * sr), c = b.downbeat ? accent : plain;
    for (let i = 0; i < c.length && s0 + i < n; i++) if (s0 + i >= 0) { L[s0 + i] += c[i]; R[s0 + i] += c[i]; }
  }

  const grid = new BeatGrid(song.beats);
  const tune = (song.tuning_cents || 0) / 100;
  const ramp = Math.round(0.015 * sr);
  for (const ch of song.chords || []) {
    const rootPc = nameToPc(ch.root);
    let root = 60 + rootPc;
    if (root > 66) root -= 12;
    const third = ch.quality === 'min' ? 3 : ch.quality === 'dim' ? 3 : 4;
    const notes = [root, root + third, root + 7];
    const s0 = Math.max(0, Math.round(grid.timeAt(ch.start_beat) * sr));
    const s1 = Math.min(n, Math.round(grid.timeAt(ch.end_beat) * sr));
    const len = s1 - s0;
    if (len <= 2 * ramp) continue;
    for (const m of notes) {
      const w = (2 * Math.PI * midiToHz(m + tune)) / sr;
      for (let i = 0; i < len; i++) {
        const env = i < ramp ? i / ramp : i > len - ramp ? (len - i) / ramp : 1;
        const v = 0.045 * env * Math.sin(w * (s0 + i));
        L[s0 + i] += v; R[s0 + i] += v;
      }
    }
  }
  let peak = 0;
  for (let i = 0; i < n; i++) { const a = Math.abs(L[i]), b = Math.abs(R[i]); if (a > peak) peak = a; if (b > peak) peak = b; }
  const gain = peak > 0.98 ? 0.98 / peak : 1;
  if (gain < 1) for (let i = 0; i < n; i++) { L[i] *= gain; R[i] *= gain; }
  return { channels: [L, R], gain, peak };
}

function meterSummary(beats) {
  const down = beats.map((b, i) => (b.downbeat ? i : -1)).filter((i) => i >= 0);
  const counts = {};
  for (let k = 1; k < down.length; k++) { const m = down[k] - down[k - 1]; counts[m] = (counts[m] || 0) + 1; }
  const meter = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0];
  return { meter: meter ? +meter : null, counts, pickup: down[0] ?? 0, bars: down.length };
}

function printSummary(song, report, ms) {
  const m = meterSummary(song.beats);
  const barsOf = (beats) => (m.meter ? +(beats / m.meter).toFixed(2) : beats);
  const lines = [];
  lines.push(`audio        ${song.audio}  ${song.duration_s.toFixed(2)} s  ${song.sample_rate} Hz`);
  lines.push(`runtime      ${(ms / 1000).toFixed(2)} s  (${Object.entries(report.timings).map(([k, v]) => `${k} ${v} ms`).join(', ')})`);
  lines.push(`bpm          ${song.bpm}   meter ${m.meter}/4 (bar lengths ${JSON.stringify(m.counts)}), pickup ${m.pickup} beats`);
  lines.push(`beats        ${song.beats.length} (${m.bars} downbeats), ${song.beats[0].t.toFixed(3)} .. ${song.beats.at(-1).t.toFixed(3)} s`);
  lines.push(`sections     ${song.sections.map((s) => `${s.label} ${barsOf(s.end_beat - s.start_beat)} bars`).join(' | ')}`);
  lines.push(`key          ${song.key.tonic} ${song.key.scale} (pitch set ${song.key.confidence}, vendored ${song.key.mode_confidence})`);
  lines.push(`key regions  ${song.key_regions.map((r) => `${r.tonic} ${r.scale} beats ${r.start_beat}-${r.end_beat} (pitch set ${r.confidence}, vendored ${r.mode_confidence})`).join(' | ')}`);
  lines.push(`chords[16]   ${song.chords.slice(0, 16).map((c) => `${c.root}${c.quality === 'min' ? 'm' : ''}@${c.start_beat}`).join(' ')}`);
  lines.push(`chords       ${song.chords.length} bars with a chord`);
  lines.push(`melody       ${song.melody.length} notes`);
  lines.push(`tuning       ${song.tuning_cents} cents`);
  if (report.relock) lines.push(`relock       max |offset| ${report.relock.max_offset_beats} beat, median shift ${report.relock.median_offset_ms} ms`);
  if (report.refine) lines.push(`refine       ${report.refine.moved}/${report.refine.beats} beats moved, median |delta| ${report.refine.medianAbsMs.toFixed(1)} ms, p90 ${report.refine.p90AbsMs.toFixed(1)} ms, hop ${report.refine.hopMs.toFixed(2)} ms, gate ${JSON.stringify(report.refine.reasons)}`);
  lines.push(`analysis     ${JSON.stringify({ ...song.analysis, grid_fit: undefined })}`);
  console.log(lines.join('\n'));
}

async function main(argv) {
  const args = argv.slice(2);
  const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const has = (name) => args.includes(name);
  const input = args.find((a, i) => !a.startsWith('--') && !(i > 0 && ['--out', '--ref-beats', '--audition'].includes(args[i - 1])));
  if (!input) {
    console.error('usage: node tools/analyze.mjs <audio> [--out song.json] [--no-relock] [--no-refine] [--ref-beats a.npy[,b.npy]] [--audition out.wav] [--mp3]');
    process.exit(2);
  }
  installOfflineAudio();
  const { analyzeSongWithReport } = await import('../src/analysis/analyzeSong.js');
  const t0 = performance.now();
  const dec = await decodeFile(input);
  const tDecode = performance.now() - t0;
  const hash = sha256File(input);
  const { song, report } = await analyzeSongWithReport(toAudioBufferLike(dec), {
    fileName: path.basename(input), hash, relock: !has('--no-relock'), refine: !has('--no-refine'),
  });
  const ms = performance.now() - t0;
  report.timings = { decode: Math.round(tDecode), ...report.timings };
  const out = flag('--out');
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify(song, null, 1)}\n`);
  }
  printSummary(song, report, ms);
  if (out) console.log(`wrote        ${out}`);

  const refs = flag('--ref-beats');
  if (refs) {
    const variants = { analysed: report.analysedBeats.times };
    if (report.relock) variants.relocked = report.relock.times;
    variants.final = song.beats.map((b) => b.t);
    for (const ref of refs.split(',')) {
      const refBeats = parseNpy(fs.readFileSync(ref));
      console.log(`\nreference    ${ref}: ${refBeats.length} beats, ${refBeats[0].toFixed(2)} .. ${refBeats.at(-1).toFixed(2)} s`);
      for (const [name, times] of Object.entries(variants)) console.log(`  ${name.padEnd(9)} ${JSON.stringify(compareBeats(times, refBeats))}`);
    }
  }

  const aud = flag('--audition');
  if (aud) {
    const { channels, gain, peak } = renderAudition(dec, song);
    fs.mkdirSync(path.dirname(path.resolve(aud)), { recursive: true });
    writeWav16(aud, channels, dec.sampleRate);
    console.log(`\naudition     ${aud} (peak before scaling ${peak.toFixed(3)}, gain ${gain.toFixed(3)})`);
    if (has('--mp3')) {
      const mp3 = aud.replace(/\.wav$/i, '') + '.mp3';
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', aud, '-codec:a', 'libmp3lame', '-q:a', '2', mp3]);
      console.log(`             ${mp3}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv).catch((e) => { console.error(e); process.exit(1); });
}
