#!/usr/bin/env node
// midio-pixel aa50582: tools/bench-analysis.mjs (copied unmodified apart from this line)
// Score the audio analysis against songs whose musical facts are known.
//
//   node tools/bench-analysis.mjs [--out report.json] [--only id,id] [--baseline report.json]
//
// Renders the synthetic songs in tools/lib/truth-songs.mjs, runs each through
// the same audioToTimeline the app uses (with a Node stand-in for the Web
// Audio band renders), and reports how well tempo, beats, downbeats, metre,
// key, chords, melody pitch and sections were recovered. With --baseline it
// also prints the change in each score.
//
// These are clean synthetic arrangements. A good score here is necessary and
// far from sufficient: it shows the analysis is right when the answer is
// unambiguous. See docs/analysis-evaluation.md.
import fs from 'node:fs';
import { installOfflineAudio, NodeAudioBuffer } from './lib/offline-audio.mjs';
import { TRUTH_SONGS, renderTruthSong } from './lib/truth-songs.mjs';

installOfflineAudio();
const { audioToTimeline } = await import('../src/audio/AudioAdapter.js');
const { Role } = await import('../src/core/NoteEvent.js');

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const only = flag('--only')?.split(',');
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** F-measure of estimated event times against reference times within a tolerance. */
export function eventF(reference, estimate, tolMs) {
  if (!reference.length || !estimate.length) return 0;
  const used = new Uint8Array(estimate.length);
  let hits = 0;
  for (const r of reference) {
    let best = -1, bestD = tolMs;
    for (let i = 0; i < estimate.length; i++) {
      const d = Math.abs(estimate[i] - r);
      if (!used[i] && d <= bestD) { best = i; bestD = d; }
    }
    if (best >= 0) { used[best] = 1; hits++; }
  }
  const p = hits / estimate.length, r = hits / reference.length;
  return p + r > 0 ? (2 * p * r) / (p + r) : 0;
}

/** MIREX key score: exact 1, fifth 0.5, relative 0.3, parallel 0.2. */
export function keyScore(truth, tonic, mode) {
  if (tonic === truth.tonic && mode === truth.mode) return 1;
  const up = (tonic - truth.tonic + 12) % 12;
  if (mode === truth.mode && (up === 7 || up === 5)) return 0.5;
  if (truth.mode === 'major' && mode === 'minor' && up === 9) return 0.3;
  if (truth.mode === 'minor' && mode === 'major' && up === 3) return 0.3;
  if (tonic === truth.tonic) return 0.2;
  return 0;
}

/** Pairwise agreement of section labels sampled once a second. */
function labelPairF(truthSections, boundariesMs, labels, durationMs) {
  const tl = [], el = [];
  for (let t = 500; t < durationMs; t += 1000) {
    const ts = truthSections.find((s) => t >= s.startMs && t < s.endMs);
    if (!ts) continue;
    let k = 0;
    while (k + 1 < boundariesMs.length && boundariesMs[k + 1] <= t) k++;
    tl.push(ts.label); el.push(labels[k]);
  }
  let both = 0, ref = 0, est = 0;
  for (let i = 0; i < tl.length; i++) for (let j = i + 1; j < tl.length; j++) {
    const a = tl[i] === tl[j], b = el[i] === el[j];
    if (a) ref++; if (b) est++; if (a && b) both++;
  }
  const p = est ? both / est : 0, r = ref ? both / ref : 0;
  return p + r > 0 ? (2 * p * r) / (p + r) : 0;
}

const NOTE = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

export function scoreSong(truth, result) {
  const bars = result.barGrid.map((b) => b.ms);
  // Estimated beats: each bar divided by its numerator.
  const beats = [];
  result.barGrid.forEach((b, i) => {
    const next = result.barGrid[i + 1]?.ms ?? b.ms + (b.numerator || 4) * result.beatPeriodMs;
    for (let k = 0; k < (b.numerator || 4); k++) beats.push(b.ms + (k * (next - b.ms)) / (b.numerator || 4));
  });
  const ratio = result.bpm / truth.bpm;
  const firstKey = truth.keys[0];
  // Key over time: the timeline's verdict at the middle of each true key region.
  const keyAt = (tMs) => {
    const tl = result.tonalityTimeline || [];
    let k = null;
    for (const e of tl) if (e.tMs <= tMs) k = e;
    return k || { tonic: result.analysis.tonic, mode: result.analysis.mode };
  };
  const regional = truth.keys.map((k, i) => {
    const end = truth.keys[i + 1]?.tMs ?? truth.durationMs;
    const est = keyAt(k.tMs + (end - k.tMs) * 0.75);
    return keyScore(k, est.tonic, est.mode);
  });
  // Chords: the per-bar PAD events against the true triad of the bar they start in.
  const pads = result.timeline.filter((e) => e.role === Role.PAD);
  let chordBars = 0, chordHits = 0, rootHits = 0;
  for (const c of truth.chords) {
    const mine = pads.filter((e) => e.tMs >= c.tMs - 120 && e.tMs < c.endMs - 120);
    if (!mine.length) { chordBars++; continue; }
    const pcs = new Set(mine.map((e) => e.pitch % 12));
    chordBars++;
    if (c.pcs.filter((pc) => pcs.has(pc)).length >= 2 && [...pcs].filter((pc) => !c.pcs.includes(pc)).length <= 1) chordHits++;
    const strongest = mine.reduce((a, b) => (b.vel > a.vel ? b : a)).pitch % 12;
    if (strongest === c.root) rootHits++;
  }
  // Melody: analysed melody notes near a true note, same pitch class.
  const melody = result.timeline.filter((e) => e.role === Role.MELODY);
  let melNear = 0, melRight = 0, melFound = 0;
  for (const m of truth.melody) {
    const near = melody.filter((e) => Math.abs(e.tMs - m.tMs) <= 90);
    if (!near.length) continue;
    melFound++; melNear++;
    if (near.some((e) => e.pitch % 12 === m.pitch % 12)) melRight++;
  }
  const st = result.structure;
  const truthBoundaries = truth.sections.slice(1).map((s) => s.startMs);
  const estBoundaries = (st?.boundariesMs || []).slice(1);
  return {
    id: truth.id,
    estimate: {
      bpm: +result.bpm.toFixed(2), beatsPerBar: result.barGrid[0]?.numerator ?? null, freeTime: !!result.freeTime,
      key: `${NOTE[result.analysis.tonic]} ${result.analysis.mode}`,
      sections: (st?.boundariesMs || []).length,
      keyRegions: result.harmony?.regions?.length ?? null,
    },
    truth: { bpm: truth.bpm, beatsPerBar: truth.beatsPerBar, key: `${NOTE[firstKey.tonic]} ${firstKey.mode}`, sections: truth.sections.length },
    scores: {
      tempo: Math.abs(ratio - 1) <= 0.04 ? 1 : 0,
      tempoOctave: [0.5, 1, 2, 2 / 3, 1.5, 1 / 3, 3].some((m) => Math.abs(ratio / m - 1) <= 0.04) ? 1 : 0,
      beatF: eventF(truth.beatsMs, beats, 70),
      downbeatF: eventF(truth.downbeatsMs, bars, 70),
      metre: result.barGrid.length && result.barGrid[0].numerator === truth.beatsPerBar ? 1 : 0,
      key: keyScore(firstKey, result.analysis.tonic, result.analysis.mode),
      keyOverTime: mean(regional),
      chord: chordBars ? chordHits / chordBars : 0,
      chordRoot: chordBars ? rootHits / chordBars : 0,
      melodyRecall: truth.melody.length ? melFound / truth.melody.length : 1,
      melodyPitch: melNear ? melRight / melNear : truth.melody.length ? 0 : 1,
      boundaryF3s: eventF(truthBoundaries, estBoundaries, 3000),
      boundaryF05s: eventF(truthBoundaries, estBoundaries, 500),
      sectionLabels: st ? labelPairF(truth.sections, st.boundariesMs, st.labels, truth.durationMs) : 0,
    },
  };
}

export async function runBench({ ids = null, log = () => {} } = {}) {
  const songs = [];
  for (const spec of TRUTH_SONGS) {
    if (ids && !ids.includes(spec.id)) continue;
    const t0 = Date.now();
    const { samples, sampleRate, truth } = renderTruthSong(spec, 44100);
    const result = await audioToTimeline(new NodeAudioBuffer([samples], sampleRate));
    const scored = scoreSong(truth, result);
    songs.push(scored);
    log(scored, Date.now() - t0);
  }
  const keys = Object.keys(songs[0]?.scores || {});
  const summary = Object.fromEntries(keys.map((k) => [k, +mean(songs.map((s) => s.scores[k])).toFixed(3)]));
  return { songs, summary };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = await runBench({
    ids: only,
    log: (s, ms) => {
      const sc = Object.entries(s.scores).map(([k, v]) => `${k} ${v.toFixed(2)}`).join('  ');
      console.log(`${s.id.padEnd(20)} ${s.estimate.bpm}/${s.truth.bpm} bpm  ${s.estimate.beatsPerBar}/${s.truth.beatsPerBar}  ${s.estimate.key} / ${s.truth.key}  (${(ms / 1000).toFixed(1)}s)\n    ${sc}`);
    },
  });
  console.log('\nMean over songs');
  const base = flag('--baseline') ? JSON.parse(fs.readFileSync(flag('--baseline'), 'utf8')).summary : null;
  for (const [k, v] of Object.entries(report.summary)) {
    const d = base && Number.isFinite(base[k]) ? `   ${v - base[k] >= 0 ? '+' : ''}${(v - base[k]).toFixed(3)}` : '';
    console.log(`  ${k.padEnd(14)} ${v.toFixed(3)}${d}`);
  }
  if (flag('--out')) fs.writeFileSync(flag('--out'), `${JSON.stringify(report, null, 1)}\n`);
}
