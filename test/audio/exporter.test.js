import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AppState } from '../../src/ui/state.js';
import { parseProject, createProject } from '../../src/core/project.js';
import { decodeWav } from '../../src/audio/wav.js';
import { readZip } from '../../src/store/zip.js';
import { loadRubberBand, renderFit } from '../../src/engine/rubberband.js';
import { exportMix, exportProjectZip, exportFileName, renderMix } from '../../src/audio/exporter.js';
import { expectedLength } from '../../src/audio/renderer.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fx = (n) => path.join(ROOT, 'fixtures', n);
const WASM = path.join(ROOT, 'vendor/rubberband-wasm/rubberband.wasm');
const have = ['clip1.wav', 'clip_c1.json', 'hyrule_castle.song.json'].every((n) => fs.existsSync(fx(n))) && fs.existsSync(WASM);

/** AudioBuffer stand-in: what state.bedOrSong / clip buffers look like to the exporter. */
const bufferOf = (channels, sampleRate) => ({ sampleRate, length: channels[0].length, numberOfChannels: channels.length, duration: channels[0].length / sampleRate, getChannelData: (c) => channels[c] });

let rbPromise = null;
const engine = () => (rbPromise ||= loadRubberBand(new Uint8Array(fs.readFileSync(WASM))));

/** A fixture project with a short song bed (the first 12 s of silence-free noise) and a few placements. */
async function fixtureState({ seconds = 12 } = {}) {
  const song = JSON.parse(fs.readFileSync(fx('hyrule_castle.song.json'), 'utf8'));
  const clipJson = JSON.parse(fs.readFileSync(fx('clip_c1.json'), 'utf8'));
  const wav = decodeWav(fs.readFileSync(fx('clip1.wav')));
  const mono = wav.channels[0];
  const sr = song.sample_rate || 44100;
  const n = Math.round(seconds * sr);
  const bedL = new Float32Array(n);
  let seed = 7;
  for (let i = 0; i < n; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; bedL[i] = 0.2 * ((seed / 2 ** 32) * 2 - 1); }
  const project = createProject({ songFile: 'song.json', clipFiles: ['clip_c1.json'], clipIds: [clipJson.id] });
  const state = new AppState();
  state.load({
    folder: { id: 'fx', name: 'Fixture: remix' },
    files: { 'clip1.wav': new Uint8Array([1, 2, 3, 4]), 'song.flac': new Uint8Array([9, 8, 7]) },
    song,
    clips: [{ json: clipJson, buffer: bufferOf([mono], wav.sampleRate), mono }],
    project,
    songBuffer: bufferOf([bedL, bedL], sr),
  });
  // A pickup before the song (lead-in padding), a run of placements, a hard rest, voice 2.
  state.act('setCursor', -0.25);
  for (let i = 0; i < 4; i++) state.act('placeNext');
  state.act('setCursor', 5);
  state.act('placeNext');
  state.act('placeNext');
  state.act('rest', { hard: true });
  state.act('setVoice', 2);
  state.act('setCursor', 2);
  state.act('placeNext');
  return state;
}

test('exportMix: 24-bit WAV, padded for lead-ins, sound at every audioStart, peak ≤ −1 dBFS', { skip: !have && 'fixtures or wasm missing' }, async () => {
  const rb = await engine();
  const state = await fixtureState();
  const plan = state.plan;
  assert.ok(plan.length >= 5, `plan has ${plan.length} entries`);
  const earliest = Math.min(...plan.map((e) => e.audioStart));
  assert.ok(earliest < 0, 'a lead-in starts before the song');
  const phases = new Set();
  const render = async (job) => renderFit(rb, job);
  const vocal = await exportMix(state, { vocalOnly: true, render, onProgress: (p) => phases.add(p.phase) });
  const mix = await exportMix(state, { render });
  assert.deepEqual([...phases], ['render', 'mix', 'encode', 'done']);
  const sr = state.songBuffer.sampleRate;
  const pad = Math.ceil(-earliest * sr - 1e-6);
  for (const [blob, label] of [[vocal, 'vocal'], [mix, 'mix']]) {
    assert.equal(blob.type, 'audio/wav');
    const w = decodeWav(new Uint8Array(await blob.arrayBuffer()));
    assert.equal(w.bitDepth, 24, label);
    assert.equal(w.sampleRate, sr, label);
    assert.equal(w.channels.length, 2, label);
    assert.equal(w.frames, pad + state.songBuffer.length, `${label}: song length + lead-in padding`);
    assert.equal(blob.frames, w.frames);
    assert.ok(Math.abs(blob.offsetSec - pad / sr) < 1e-12, `${label} offsetSec`);
    assert.ok(blob.peakDb <= -1 + 0.01, `${label} peak ${blob.peakDb.toFixed(3)} dBFS`);
    let p = 0;
    for (const ch of w.channels) for (let i = 0; i < ch.length; i++) p = Math.max(p, Math.abs(ch[i]));
    assert.ok(20 * Math.log10(p) <= -1 + 0.01, `${label} decoded peak ${(20 * Math.log10(p)).toFixed(3)} dBFS`);
    assert.equal(blob.stats.failed, 0);
    assert.equal(blob.stats.entries, plan.length);
  }
  const v = decodeWav(new Uint8Array(await vocal.arrayBuffer())).channels[0];
  for (const e of plan) {
    const i0 = pad + Math.round(e.audioStart * sr);
    const len = expectedLength(e, sr);
    let energy = 0;
    for (let i = i0; i < i0 + len; i++) energy += v[i] * v[i];
    assert.ok(energy > 1e-4, `${e.key}: sound in its span (energy ${energy.toExponential(2)})`);
  }
  // Before the first lead-in the vocal is silent.
  for (let i = 0; i < Math.round((pad / sr + earliest) * sr) - 1; i++) assert.equal(v[i], 0);
  assert.ok(mix.stats.entriesPerSec > 0);
});

test('exportMix: aborts with AbortError, and refuses without an engine or project', async () => {
  const state = new AppState();
  await assert.rejects(exportMix(state, { render: async () => new Float32Array(1) }), /No project/);
  const s2 = new AppState();
  s2.load({ folder: { id: 'x', name: 'x' }, song: { version: 1, beats: [{ t: 0, downbeat: true }, { t: 0.5, downbeat: false }], sections: [], sample_rate: 44100, duration_s: 1, bpm: 120, key: { tonic: 'C', scale: 'major' }, key_regions: [], chords: [], melody: [], tuning_cents: 0 }, clips: [], project: createProject({}), songBuffer: null });
  await assert.rejects(exportMix(s2, {}), /fit engine/);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(exportMix(s2, { render: async () => new Float32Array(1), signal: ac.signal }), { name: 'AbortError' });
});

test('renderMix: a failed render becomes a warning, the rest still mixes', async () => {
  const entries = [
    { key: '1@0', clipId: 'c', syllableId: 's1', sliceStart: 0, sliceEnd: 0.1, leadIn: 0.01, bodyOut: 0.1, renderBody: 0.1, audioStart: 0, audioEnd: 0.11, soundEnd: 0.11, truncateAt: null, fadeInMs: 0, fadeOutMs: 0, pitch: { shift: 0, skipped: false }, formantPreserve: true, anchorTime: 0.01 },
    { key: '1@1', clipId: 'c', syllableId: 's1', sliceStart: 0, sliceEnd: 0.1, leadIn: 0.01, bodyOut: 0.2, renderBody: 0.2, audioStart: 0.5, audioEnd: 0.71, soundEnd: 0.71, truncateAt: null, fadeInMs: 0, fadeOutMs: 0, pitch: { shift: 2, skipped: false }, formantPreserve: true, anchorTime: 0.51 },
  ];
  const sr = 8000;
  const mono = new Float32Array(sr).fill(0.1);
  const warn = console.warn;
  console.warn = () => {};
  let r;
  try {
    r = await renderMix({
      plan: entries,
      clipOf: () => ({ mono, buffer: { sampleRate: sr } }),
      bed: { channels: [new Float32Array(sr)], sampleRate: sr },
      render: async (job) => { if (job.semitones) throw new Error('boom'); return new Float32Array(job.leadIn + job.bodyOut).fill(0.5); },
      vocalOnly: true,
    });
  } finally {
    console.warn = warn;
  }
  assert.equal(r.stats.failed, 1);
  assert.equal(r.stats.rendered, 1);
  assert.ok(r.warnings.some((w) => w.includes('1@1') && w.includes('boom')), r.warnings.join('; '));
  assert.ok(r.channels[0][100] > 0, 'the good entry is in the mix');
});

test('exportProjectZip: every folder file, project.json first, round-trips through readZip', async () => {
  const song = { version: 1, beats: [{ t: 0, downbeat: true }, { t: 0.5, downbeat: false }], sections: [], sample_rate: 44100, duration_s: 1, bpm: 120, key: { tonic: 'C', scale: 'major' }, key_regions: [], chords: [], melody: [], tuning_cents: 0 };
  const clip = { version: 1, id: 'c1', audio: 'clip1.wav', sample_rate: 44100, duration_s: 0.1, transcript: '', words: [], phrases: [], syllables: [] };
  const state = new AppState();
  const wavBytes = new Uint8Array([82, 73, 70, 70, 0, 1, 2]);
  const blobBytes = new Blob([new Uint8Array([5, 6, 7])]);
  state.load({
    folder: { id: 'z', name: 'Zip / test' },
    files: { 'clip1.wav': wavBytes, 'song.flac': blobBytes },
    song,
    clips: [{ json: clip, buffer: null, mono: new Float32Array(0) }],
    project: parseProject(JSON.stringify(createProject({ songFile: 'song.json', clipFiles: ['clip_c1.json'], clipIds: ['c1'] }))),
    songBuffer: null,
  });
  const zipBlob = await exportProjectZip(state);
  assert.equal(zipBlob.type, 'application/zip');
  const entries = await readZip(new Uint8Array(await zipBlob.arrayBuffer()));
  const names = entries.map((e) => e.name);
  assert.equal(names[0], 'project.json');
  assert.equal(names[1], 'song.json');
  for (const n of ['clip_c1.json', 'clip1.wav', 'song.flac']) assert.ok(names.includes(n), `${n} in ${names.join(', ')}`);
  const get = (n) => entries.find((e) => e.name === n).data;
  assert.deepEqual([...get('clip1.wav')], [...wavBytes]);
  assert.deepEqual([...get('song.flac')], [5, 6, 7]);
  const text = state.textFiles();
  assert.equal(new TextDecoder().decode(get('project.json')), text['project.json']);
  assert.equal(exportFileName(state, 'zip'), 'Zip _ test.zip');
  assert.equal(exportFileName(state, 'vocal'), 'Zip _ test - vocal.wav');
});

test('exportMix: levels are snapshotted when the export starts; a level change mid-render does not reach the file (M7)', { skip: !have && 'fixtures or wasm missing' }, async () => {
  const state = await fixtureState({ seconds: 4 });
  state.setMix({ song_gain_db: 0, vocal_gain_db: 0, duck_db: 0 });
  const render = async (job) => new Float32Array(job.leadIn + job.bodyOut).fill(0.1);
  const ref = await exportMix(state, { render });
  let calls = 0;
  const racing = async (job) => {
    // The user moves the sliders while the first syllable renders.
    if (calls++ === 0) state.setMix({ duck_db: 12, song_gain_db: -6, vocal_gain_db: 3 });
    await new Promise((r) => setTimeout(r, 0));
    return render(job);
  };
  state.setMix({ song_gain_db: 0, vocal_gain_db: 0, duck_db: 0 });
  const raced = await exportMix(state, { render: racing });
  assert.ok(calls > 1);
  assert.equal(state.project.mix.duck_db, 12, 'the change itself did land in the project');
  assert.deepEqual(raced.levels, { song_gain_db: 0, vocal_gain_db: 0, duck_db: 0 });
  assert.deepEqual(ref.levels, raced.levels);
  const a = new Uint8Array(await ref.arrayBuffer());
  const b = new Uint8Array(await raced.arrayBuffer());
  assert.equal(a.length, b.length);
  assert.ok(Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0, 'the raced export is byte-identical to the reference');
  // The next export picks the new levels up.
  const after = await exportMix(state, { render });
  assert.deepEqual(after.levels, { song_gain_db: -6, vocal_gain_db: 3, duck_db: 12 });
});

test('renderMix: copies the levels at the call; the master limiter gain reduction is a warning and on the result (M7)', async () => {
  const sr = 8000;
  const n = sr * 3;
  const bedCh = Float32Array.from({ length: n }, (_, i) => 0.79 * Math.sin((2 * Math.PI * 220 * i) / sr));
  const entry = { key: '1@0', clipId: 'c', syllableId: 's1', sliceStart: 0, sliceEnd: 0.1, leadIn: 0, bodyOut: 0.5, renderBody: 0.5, audioStart: 1, audioEnd: 1.5, soundEnd: 1.5, truncateAt: null, fadeInMs: 0, fadeOutMs: 0, pitch: { shift: 0, skipped: false }, formantPreserve: true, anchorTime: 1 };
  const mix = { song_gain_db: 12, vocal_gain_db: 0, duck_db: 3 };
  const r = await renderMix({
    plan: [entry],
    clipOf: () => ({ mono: new Float32Array(sr).fill(0.05), buffer: { sampleRate: sr } }),
    bed: { channels: [bedCh], sampleRate: sr },
    mix,
    render: async (job) => { mix.song_gain_db = 0; await new Promise((res) => setTimeout(res, 0)); return new Float32Array(job.leadIn + job.bodyOut).fill(0.05); },
  });
  assert.deepEqual(r.levels, { song_gain_db: 12, vocal_gain_db: 0, duck_db: 3 });
  assert.ok(r.master.gainReductionDb < -10 && r.master.gainReductionDb > -12, `${r.master.gainReductionDb}`);
  assert.ok(r.warnings.some((w) => /^master limiter reduced the mix by up to 1\d\.\d dB/.test(w)), r.warnings.join('; '));
});

test('renderMix: a placement past the engine stretch cap is reported', async () => {
  const sr = 8000;
  const base = { clipId: 'c', syllableId: 's1', sliceStart: 0, sliceEnd: 0.02, leadIn: 0, truncateAt: null, fadeInMs: 0, fadeOutMs: 0, pitch: { shift: 0, skipped: false }, formantPreserve: true };
  const plan = [
    { ...base, key: '1@0', bodyOut: 0.1, renderBody: 0.1, audioStart: 0, audioEnd: 0.1, soundEnd: 0.1, anchorTime: 0 },
    { ...base, key: '1@4', bodyOut: 70, renderBody: 70, audioStart: 1, audioEnd: 71, soundEnd: 71, anchorTime: 1 },
  ];
  const r = await renderMix({
    plan,
    clipOf: () => ({ mono: new Float32Array(sr).fill(0.1), buffer: { sampleRate: sr } }),
    render: async (job) => new Float32Array(job.leadIn + job.bodyOut),
    vocalOnly: true,
  });
  const capped = r.warnings.filter((w) => w.includes("engine's limit"));
  assert.equal(capped.length, 1, r.warnings.join('; '));
  assert.match(capped[0], /^1@4: stretched past the engine's limit; it fades out after \d+\.\d\d s of its 70\.00 s slot$/);
});
