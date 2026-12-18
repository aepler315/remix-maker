import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installOfflineAudio } from '../../vendor/midio-pixel/tools/lib/offline-audio.mjs';
import { BeatGrid } from '../../src/core/grid.js';
import { nameToPc } from '../../src/core/music.js';

installOfflineAudio();
const { analyzeSong, analyzeSongWithReport, songFingerprint, sha256Hex, fingerprintInputsStepped } = await import('../../src/analysis/analyzeSong.js');
const { fingerprintInputs } = await import('../../vendor/midio-pixel/src/audio/SongFingerprint.js');
const { decodeFile, toAudioBufferLike, hasTool } = await import('../../tools/lib/node-audio.mjs');
const { parseNpy, compareBeats } = await import('../../tools/analyze.mjs');
const { measureTuningCents } = await import('../../src/analysis/tuning.js');
const { relockBeats } = await import('../../src/analysis/refine.js');

const SR = 44100;
const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures');

/** 120 BPM 4/4 pop loop: kick on 1 and 3, a noise snare on 2 and 4, eighth
 *  hats, and a sustained triad per bar cycling C, Am, F, G. */
function synthSong({ seconds = 24, start = 0.25, period = 0.5 } = {}) {
  const n = Math.round(seconds * SR);
  const L = new Float32Array(n), R = new Float32Array(n);
  let seed = 11;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 - 0.5; };
  const add = (s0, len, f) => { for (let i = 0; i < len && s0 + i < n; i++) { const v = f(i); L[s0 + i] += v; R[s0 + i] += v; } };
  const onsets = [];
  const chords = [[60, 64, 67], [57, 60, 64], [53, 57, 60], [55, 59, 62]];
  for (let b = 0; start + b * period < seconds - 0.1; b++) {
    const t = start + b * period, s0 = Math.round(t * SR);
    onsets.push(t);
    if (b % 2 === 0) add(s0, 0.3 * SR, (i) => 0.7 * Math.sin(2 * Math.PI * (50 + 90 * Math.exp(-i / (0.03 * SR))) * i / SR) * Math.exp(-i / (0.12 * SR)));
    else add(s0, 0.2 * SR, (i) => 0.35 * rnd() * Math.exp(-i / (0.05 * SR)));
    add(s0, 0.05 * SR, (i) => 0.08 * rnd() * Math.exp(-i / (0.01 * SR)));
    add(Math.round((t + period / 2) * SR), 0.05 * SR, (i) => 0.06 * rnd() * Math.exp(-i / (0.01 * SR)));
    if (b % 4 === 0) {
      const notes = chords[(b / 4) % 4];
      add(s0, Math.round(4 * period * SR), (i) => {
        let v = 0;
        for (const m of notes) { const f = 440 * 2 ** ((m - 69) / 12); for (let h = 1; h <= 4; h++) v += Math.sin(2 * Math.PI * f * h * i / SR) / (h * h); }
        return 0.06 * v * Math.min(1, i / (0.01 * SR));
      });
    }
  }
  return { channels: [L, R], onsets };
}

const synth = synthSong();
const buffer = toAudioBufferLike({ sampleRate: SR, channels: synth.channels });

test('synthetic 120 BPM song: tempo, meter, beats on the onsets, chords and key', async () => {
  const progress = [];
  const { song, report } = await analyzeSongWithReport(buffer, { fileName: 'synth.wav', fileBytes: new Uint8Array([1, 2, 3]), onProgress: (p) => progress.push(p.phase) });
  new BeatGrid(song.beats);
  assert.ok(Math.abs(song.bpm - 120) / 120 < 0.04, `bpm ${song.bpm}`);
  // Every downbeat four beats apart (4/4).
  const down = song.beats.map((b, i) => (b.downbeat ? i : -1)).filter((i) => i >= 0);
  for (let k = 1; k < down.length; k++) assert.equal(down[k] - down[k - 1], 4);
  // Beats sit on the onsets: each onset has a beat within 15 ms.
  const times = song.beats.map((b) => b.t);
  const misses = synth.onsets.filter((t) => !times.some((x) => Math.abs(x - t) < 0.015));
  assert.ok(misses.length <= 1, `${misses.length} onsets without a beat`);
  assert.ok(song.beats.every((b) => b.t >= 0 && b.t < 24));
  // Chords: the four triads in turn (bar-level reading; allow one miss).
  const want = [['C', 'maj'], ['A', 'min'], ['F', 'maj'], ['G', 'maj']];
  const bars = song.chords.filter((c) => c.end_beat - c.start_beat === 4);
  let right = 0;
  for (const c of bars) {
    const bar = Math.round((times[c.start_beat] - 0.25) / 2);
    const [root, quality] = want[((bar % 4) + 4) % 4];
    if (nameToPc(c.root) === nameToPc(root) && c.quality === quality) right++;
  }
  assert.ok(right >= bars.length - 1, `${right}/${bars.length} chords right`);
  assert.ok((song.key.tonic === 'C' && song.key.scale === 'major') || (song.key.tonic === 'A' && song.key.scale === 'minor'), JSON.stringify(song.key));
  assert.ok(Math.abs(song.tuning_cents) < 3, `tuning ${song.tuning_cents}`);
  // Sections tile the grid.
  assert.equal(song.sections[0].start_beat, 0);
  assert.equal(song.sections.at(-1).end_beat, song.beats.length - 1);
  // Identity fields.
  assert.equal(song.hash, `sha256:${await sha256Hex(new Uint8Array([1, 2, 3]))}`);
  assert.equal(song.hash, 'sha256:039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81');
  assert.match(song.fingerprint, /^fp2_[0-9a-f]{24}$/);
  assert.equal(song.fingerprint, await songFingerprint(buffer));
  assert.equal(song.audio, 'synth.wav');
  assert.equal(song.sample_rate, SR);
  assert.equal(song.duration_s, 24);
  assert.equal(song.beats_refined, true);
  for (const phase of ['fingerprint', 'tuning', 'relock', 'refine', 'done']) assert.ok(progress.includes(phase), phase);
  assert.ok(report.timings.timeline > 0);
});

test('cooperative mode gives the same song.json; relock and refine can be switched off', async () => {
  const a = await analyzeSong(buffer, { fingerprint: 'fp2_given', hash: 'ab' });
  const b = await analyzeSong(buffer, { fingerprint: 'fp2_given', hash: 'ab', cooperative: true });
  assert.deepEqual(b, a);
  assert.equal(a.fingerprint, 'fp2_given');
  const plain = await analyzeSong(buffer, { fingerprint: null, relock: false, refine: false });
  assert.equal(plain.beats_refined, false);
  assert.equal(plain.beats.length, a.beats.length);
  assert.deepEqual(plain.chords.map((c) => [c.start_beat, c.root]), a.chords.map((c) => [c.start_beat, c.root]));
});

test('regression: a throwing onProgress never aborts the analysis, vendored phases included', async () => {
  // The raw callback used to go to audioToTimeline, whose 'separate' calls
  // rejected the whole analysis.
  const phases = [];
  const song = await analyzeSong(buffer, {
    fingerprint: null, hash: 'ab',
    onProgress: (p) => { phases.push(p.phase); throw new Error('UI bug in the progress bar'); },
  });
  new BeatGrid(song.beats);
  for (const phase of ['fingerprint', 'timeline', 'separate', 'tuning', 'refine', 'done']) assert.ok(phases.includes(phase), `${phase} in ${phases}`);
  // The vendored 'done' is the timeline's end; 'done' is reported once, last.
  assert.equal(phases.filter((p) => p === 'done').length, 1);
  assert.equal(phases.at(-1), 'done');
});

test('an aborted analysis rejects', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(analyzeSong(buffer, { signal: ac.signal }), (e) => e.name === 'AbortError');
});

test('silence still yields a valid song.json', async () => {
  const quiet = toAudioBufferLike({ sampleRate: SR, channels: [new Float32Array(SR * 6)] });
  const song = await analyzeSong(quiet, { fileName: 'quiet.wav' });
  new BeatGrid(song.beats);
  assert.equal(song.fingerprint, null);
  assert.equal(song.sections.length, 1);
  assert.equal(song.tuning_cents, 0);
});

const HYRULE = path.join(FIXTURES, 'hyrule_castle.flac');
// An independent beat reference for Hyrule Castle: a +/-8-beat linear fit of
// librosa beats (23 ms frames), from the hyrule-nail-remixes project. It is
// not ground truth: our grid sits a steady ~40 ms earlier than it (librosa's
// onset strength peaks late on soft orchestral attacks), so only its tempo,
// shape and spread are compared, never its absolute phase.
const HY_GRID = `${process.env.REMIX_FIXTURE_SRC || 'V:/Development/hyrule-nail-remixes'}/work/hy_grid.npy`;
const noHyrule = (!fs.existsSync(HYRULE) && 'fixtures/ missing (npm run fixtures)') || (!hasTool('ffmpeg') && 'ffmpeg not on PATH');

test('fixture excerpt: 40 s of Hyrule Castle analyses at about 78 BPM, beats on a steady grid', { skip: noHyrule }, async () => {
  const dec = await decodeFile(HYRULE);
  const cut = { sampleRate: dec.sampleRate, channels: dec.channels.map((c) => c.slice(20 * dec.sampleRate, 60 * dec.sampleRate)) };
  const song = await analyzeSong(toAudioBufferLike(cut), { fileName: 'hyrule_castle.flac' });
  new BeatGrid(song.beats);
  // 78 BPM, or its double: either octave is a usable grid at this length.
  const ok = [1, 2].some((m) => Math.abs(song.bpm / (78 * m) - 1) < 0.04);
  assert.ok(ok, `bpm ${song.bpm}`);
  assert.ok(song.chords.length > 5);
  if (!fs.existsSync(HY_GRID)) return;
  const ref = Array.from(parseNpy(fs.readFileSync(HY_GRID))).filter((t) => t >= 21 && t <= 59).map((t) => t - 20);
  const c = compareBeats(song.beats.map((b) => b.t), ref);
  const msg = JSON.stringify(c);
  assert.ok(Math.abs(c.tempoRatio - 1) < 0.01 || Math.abs(c.tempoRatio - 0.5) < 0.005, msg);
  assert.ok(c.f70AtBestOffset >= 0.97, msg);
  assert.ok(c.madOffsetMs <= 12, msg);
});

test('fixture: Hyrule Castle pitch-shifted by +/-20 cents measures 20 cents sharper / flatter', { skip: noHyrule }, async () => {
  // asetrate raises pitch and tempo together by an exact ratio; the tuning
  // estimate must move by the same number of cents, with the right sign.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remix-maker-tuning-'));
  try {
    const cut = (name, af) => {
      const out = path.join(dir, name);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '20', '-t', '40', '-i', HYRULE, ...(af ? ['-af', af] : []), '-c:a', 'pcm_f32le', out]);
      return decodeFile(out);
    };
    const base = await cut('base.wav');
    const c0 = measureTuningCents(base.channels, base.sampleRate);
    for (const cents of [20, -20]) {
      const rate = Math.round(base.sampleRate * 2 ** (cents / 1200));
      const shifted = await cut(`shift${cents}.wav`, `asetrate=${rate},aresample=${base.sampleRate}`);
      const actual = 1200 * Math.log2(rate / base.sampleRate);
      const diff = measureTuningCents(shifted.channels, shifted.sampleRate) - c0;
      assert.ok(Math.abs(diff - actual) < 2, `shift ${actual.toFixed(2)} cents measured as ${diff.toFixed(2)}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fixture: the whole of Hyrule Castle keeps a drift-free grid', {
  skip: noHyrule || (!fs.existsSync(HY_GRID) && 'reference beats not available'),
}, async () => {
  // midio's grid drifts to ~280 ms early around 150 s (window medians against
  // the reference ran +11 .. -284 ms); the drift correction must flatten that
  // to a constant offset without the refinement scattering it again.
  const dec = await decodeFile(HYRULE);
  const { song, report } = await analyzeSongWithReport(toAudioBufferLike(dec), { fileName: 'hyrule_castle.flac', fingerprint: null });
  const ref = parseNpy(fs.readFileSync(HY_GRID));
  const before = compareBeats(report.analysedBeats.times, ref);
  const after = compareBeats(song.beats.map((b) => b.t), ref);
  const spread = (c) => Math.max(...c.windowMedianOffsetsMs) - Math.min(...c.windowMedianOffsetsMs);
  const msg = `before ${JSON.stringify(before.windowMedianOffsetsMs)} after ${JSON.stringify(after)}`;
  assert.ok(spread(before) > 150, `the contract grid still drifts (${msg})`);
  assert.ok(spread(after) <= 30, msg);
  assert.ok(after.f70AtBestOffset >= 0.98, msg);
  assert.ok(after.madOffsetMs <= 15, msg);
  // Key confidence is the pitch-set margin (keyConfidence.js), the vendored
  // one is kept as mode_confidence. The opening D minor region is
  // unambiguous on both counts.
  const k = JSON.stringify({ key: song.key, regions: song.key_regions });
  for (const r of [song.key, ...song.key_regions]) {
    assert.ok(r.confidence >= 0 && r.confidence <= 1 && r.mode_confidence >= 0 && r.mode_confidence <= 1, k);
  }
  assert.equal(`${song.key_regions[0].tonic} ${song.key_regions[0].scale}`, 'D minor', k);
  assert.ok(song.key_regions[0].confidence >= 0.9 && song.key_regions[0].mode_confidence >= 0.9, k);
  // The drift correction changes smoothly with midio's grid. Chrome's audio
  // graph puts midio's beats up to 0.02 ms from Node's; with offsets on the
  // 0.00625-beat grid, a 0.01 ms shift moved one window a whole step here
  // (4.2 ms on beats 160-171).
  const shifted = report.analysedBeats.times.map((t) => t + 1e-5);
  const again = relockBeats(shifted, dec.channels, dec.sampleRate).times;
  let worst = 0;
  for (let i = 0; i < again.length; i++) worst = Math.max(worst, Math.abs(again[i] - 1e-5 - report.relock.times[i]) * 1000);
  assert.ok(worst < 1, `a 0.01 ms shift of midio's grid moved the corrected grid by ${worst.toFixed(2)} ms`);
});

test('cooperative fingerprint: the same key as the synchronous one, without a timer per step', async () => {
  // 48 kHz stereo with a few seconds of material: several pieces at 8 kHz.
  const n = 48000 * 20 + 77, r = (() => { let x = 9; return () => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x / 0x7fffffff - 0.5; }; })();
  const chans = [0, 1].map((c) => Float32Array.from({ length: n }, (_, i) => 0.3 * Math.sin(i * (0.01 + 0.003 * c) * (1 + Math.sin(i / 48000))) + 0.05 * r()));
  const buf = toAudioBufferLike({ sampleRate: 48000, channels: chans });
  const sync = await songFingerprint(buf);
  const realSetTimeout = globalThis.setTimeout;
  let timers = 0, yields = 0;
  globalThis.setTimeout = (...a) => { timers++; return realSetTimeout(...a); };
  try {
    const coop = await songFingerprint(buf, { cooperative: true, maybeYield: async () => { yields++; } });
    assert.equal(coop, sync);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.ok(sync && sync.startsWith('fp2_'));
  assert.equal(timers, 0);
  // Resampling and level measurement step too, not only the frames.
  assert.ok(yields >= 50, `${yields} yields`);
  // The stepped inputs are the vendored ones, bit for bit (the cache key
  // depends on them), at 48 kHz stereo and at 8 kHz mono (returned as is).
  const want = fingerprintInputs(buf), got = fingerprintInputsStepped(buf);
  assert.deepEqual(got.signal, want.signal);
  assert.equal(got.durationMs, want.durationMs);
  for (let c = 0; c < 2; c++) assert.ok(got.signals[c].length === want.signals[c].length && got.signals[c].every((v, i) => v === want.signals[c][i]), `channel ${c}`);
  const mono8k = toAudioBufferLike({ sampleRate: 8000, channels: [chans[0].subarray(0, 80000)] });
  assert.deepEqual(fingerprintInputsStepped(mono8k), fingerprintInputs(mono8k));
});
