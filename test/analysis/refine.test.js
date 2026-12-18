import test from 'node:test';
import assert from 'node:assert/strict';
import {
  refineBeats, refineBeatsAsync, relockBeats, relockBeatsAsync, bandBins, createOnsetAnalyzer, onsetEnvelope,
  referencePower, REFINE_DEFAULTS,
} from '../../src/analysis/refine.js';

const SR = 44100;

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
}

/** Percussive events of one kind at `onsets` (s), optionally over a steady
 *  two-tone background. */
function render(kind, onsets, { seconds = 12, bg = 0, seed = 7 } = {}) {
  const n = Math.round(seconds * SR), x = new Float32Array(n), r = rng(seed);
  if (bg) for (let i = 0; i < n; i++) x[i] = bg * (Math.sin((2 * Math.PI * 220 * i) / SR) + 0.5 * Math.sin((2 * Math.PI * 330 * i) / SR));
  for (const t of onsets) {
    const s0 = Math.round(t * SR);
    if (kind === 'click') { x[s0] += 0.9; x[s0 + 1] -= 0.4; }
    if (kind === 'noise') for (let i = 0; i < 0.2 * SR && s0 + i < n; i++) x[s0 + i] += 0.5 * r() * Math.exp(-i / (0.04 * SR));
    if (kind === 'pluck') {
      for (let i = 0; i < 0.5 * SR && s0 + i < n; i++) {
        let v = 0;
        for (let h = 1; h < 8; h++) v += Math.sin((2 * Math.PI * 196 * h * i) / SR) / h;
        x[s0 + i] += 0.3 * v * Math.exp(-i / (0.15 * SR));
      }
    }
    if (kind === 'kick') {
      for (let i = 0; i < 0.3 * SR && s0 + i < n; i++) {
        const f = 50 + 100 * Math.exp(-i / (0.03 * SR));
        x[s0 + i] += 0.8 * Math.sin((2 * Math.PI * f * i) / SR) * Math.exp(-i / (0.1 * SR));
      }
    }
  }
  return x;
}

const ONSETS = Array.from({ length: 21 }, (_, i) => 0.5 + 0.5 * i);
const OFFSETS = [0.012, -0.02, 0.025, -0.008, 0];

for (const kind of ['click', 'noise', 'pluck', 'kick']) {
  for (const bg of [0, 0.1]) {
    test(`${kind}${bg ? ' over a steady tone' : ''}: beats up to 25 ms off land within 2 ms of the onset`, () => {
      const beats = ONSETS.map((t, i) => t - OFFSETS[i % OFFSETS.length]);
      const res = refineBeats(beats, [render(kind, ONSETS, { bg })], SR);
      assert.equal(res.clear.filter(Boolean).length, beats.length);
      const err = res.times.map((t, i) => (t - ONSETS[i]) * 1000);
      const mean = err.reduce((a, b) => a + b, 0) / err.length;
      assert.ok(Math.abs(mean) < 1.5, `mean error ${mean.toFixed(2)} ms (bias)`);
      assert.ok(err.every((e) => Math.abs(e) < 2), `max error ${Math.max(...err.map(Math.abs)).toFixed(2)} ms`);
      assert.ok(res.moved.every((m, i) => Math.abs(m - (res.times[i] - beats[i]) * 1000) < 0.02));
      assert.ok(res.stats.hopMs >= 2 && res.stats.hopMs <= 5);
    });
  }
}

test('a sustained pad has no clear onset: nothing moves', () => {
  const n = 12 * SR, x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / (2 * SR)) * (1 + 0.1 * Math.sin((2 * Math.PI * 0.3 * i) / SR));
    x[i] = 0.2 * env * (Math.sin((2 * Math.PI * 220 * i) / SR) + Math.sin((2 * Math.PI * 277.2 * i) / SR) + Math.sin((2 * Math.PI * 329.6 * i) / SR));
  }
  const beats = Array.from({ length: 22 }, (_, i) => 0.513 + 0.5 * i);
  const res = refineBeats(beats, [x], SR);
  assert.equal(res.stats.moved, 0);
  assert.deepEqual(res.times, beats);
  assert.ok(res.moved.every((m) => m === 0));
});

test('white noise and silence have no clear onsets', () => {
  const beats = Array.from({ length: 22 }, (_, i) => 0.513 + 0.5 * i);
  const r = rng(3);
  const noise = new Float32Array(12 * SR);
  for (let i = 0; i < noise.length; i++) noise[i] = 0.1 * r();
  assert.equal(refineBeats(beats, [noise], SR).stats.moved, 0);
  assert.equal(refineBeats(beats, [new Float32Array(12 * SR)], SR).stats.moved, 0);
});

test('an onset outside the +/-30 ms window does not pull the beat', () => {
  const onsets = ONSETS;
  const beats = onsets.map((t) => t + 0.045); // the onset is 45 ms before each beat
  const res = refineBeats(beats, [render('click', onsets)], SR);
  for (let i = 0; i < beats.length; i++) assert.ok(Math.abs(res.times[i] - beats[i]) <= 0.030 + 1e-9);
  // Nothing in the window is a peak of its own, so the beats stay.
  assert.equal(res.stats.moved, 0);
});

test('stereo: an out-of-phase source is not cancelled', () => {
  const x = render('noise', ONSETS);
  const y = Float32Array.from(x, (v) => -v);
  const beats = ONSETS.map((t) => t + 0.015);
  const res = refineBeats(beats, [x, y], SR);
  assert.equal(res.stats.moved, beats.length);
  assert.ok(res.times.every((t, i) => Math.abs(t - ONSETS[i]) < 0.002));
});

test('the async form gives the same result', async () => {
  const x = render('kick', ONSETS);
  const beats = ONSETS.map((t, i) => t + OFFSETS[i % OFFSETS.length]);
  let yields = 0;
  const a = refineBeats(beats, [x], SR);
  const b = await refineBeatsAsync(beats, [x], SR, {}, { maybeYield: async () => { yields++; } });
  assert.deepEqual(b.times, a.times);
  assert.ok(yields > 0);
});

test('the grid stays strictly increasing, beats at the edges of the audio are safe', () => {
  const x = render('click', [0.002, 0.3, 11.99]);
  const res = refineBeats([0, 0.29, 0.6, 11.98, 12.5], [x], SR);
  for (let i = 1; i < res.times.length; i++) assert.ok(res.times[i] > res.times[i - 1]);
  assert.ok(res.times.every(Number.isFinite));
});

test('band layout: no band narrower than two bins, edges ascending', () => {
  const N = 512;
  const edges = bandBins(SR, N, { ...REFINE_DEFAULTS });
  for (let i = 1; i < edges.length; i++) assert.ok(edges[i] - edges[i - 1] >= 2, `band ${i - 1}`);
  assert.ok(edges[0] >= 1 && edges[edges.length - 1] <= N / 2);
  const A = createOnsetAnalyzer([new Float32Array(10)], 48000);
  assert.equal(A.N, 512);
  assert.ok(A.hop / 48000 >= 0.002 && A.hop / 48000 <= 0.005);
});

test('relock: a grid drifting away from steady beats is pulled back onto them', () => {
  // Onsets every 0.6 s; the analysed grid runs 0.5% fast, so it ends ~0.3 beat early.
  const period = 0.6, count = 60;
  const onsets = Array.from({ length: count }, (_, i) => 0.3 + i * period);
  const x = render('kick', onsets, { seconds: 0.3 + count * period + 1, bg: 0.05 });
  const grid = onsets.map((_, i) => 0.3 + i * period * 0.995);
  const before = Math.max(...grid.map((t, i) => Math.abs(t - onsets[i])));
  assert.ok(before > 0.15, 'the test grid really drifts');
  const res = relockBeats(grid, [x], SR);
  assert.equal(res.times.length, grid.length);
  const errs = res.times.map((t, i) => Math.abs(t - onsets[i]));
  assert.ok(Math.max(...errs) < 0.025, `max error after relock ${(Math.max(...errs) * 1000).toFixed(1)} ms`);
  assert.ok(res.stats.maxAbsOffsetBeats <= 0.45 + 1e-9);
  for (let i = 1; i < res.times.length; i++) assert.ok(res.times[i] > res.times[i - 1]);
  // And the refinement then lands every beat on its onset.
  const fin = refineBeats(res.times, [x], SR);
  assert.ok(fin.times.every((t, i) => Math.abs(t - onsets[i]) < 0.002));
});

test('relock leaves a grid alone where there is nothing to lock to', () => {
  const beats = Array.from({ length: 30 }, (_, i) => 0.5 + 0.5 * i);
  const res = relockBeats(beats, [new Float32Array(17 * SR)], SR);
  assert.ok(res.times.every((t, i) => Math.abs(t - beats[i]) < 1e-9));
});

test('relock never moves a beat by half a beat or more', () => {
  // Onsets exactly between grid beats: the off-beat is equally plausible
  // either way, and the cap keeps every beat's identity.
  const beats = Array.from({ length: 40 }, (_, i) => 0.5 + 0.5 * i);
  const onsets = beats.map((t) => t + 0.25);
  const res = relockBeats(beats, [render('click', onsets, { seconds: 22 })], SR);
  assert.ok(res.offsetsBeats.every((d) => Math.abs(d) <= 0.45 + 1e-9));
});

/** A decaying noise burst (a hat or a snare) at `t` seconds. */
function burst(x, t, amp, seed, { tauMs = 20, lenMs = 80 } = {}) {
  const r = rng(seed), i0 = Math.round(t * SR), m = Math.round((lenMs / 1000) * SR), tau = (tauMs / 1000) * SR;
  for (let i = 0; i < m && i0 + i < x.length; i++) if (i0 + i >= 0) x[i0 + i] += 2 * amp * r() * Math.exp(-i / tau);
}

/** A correct grid of `n` beats with a quiet hit on every beat and a louder
 *  one `at` beats from it (+0.62: a swung off-beat; -0.25: a 16th-note
 *  anticipation). `gain(k)` scales beat k's pair (a fade). */
function louderElsewhere(bpm, n, at, { onAmp = 0.25, offAmp = 0.9, gain = () => 1 } = {}) {
  const period = 60 / bpm, x = new Float32Array(Math.round((n * period + 1.5) * SR)), beats = [];
  for (let k = 0; k < n; k++) {
    const b = 0.6 + k * period;
    beats.push(b);
    burst(x, b, onAmp * gain(k), k + 1);
    burst(x, b + at * period, offAmp * gain(k), k + 5000);
  }
  return { x, beats, period };
}

for (const [label, at, bpms] of [['a louder swung off-beat', 0.62, [100, 170]], ['a louder 16th-note anticipation', -0.25, [90, 120]]]) {
  for (const bpm of bpms) {
    test(`regression: relock keeps a correct grid on the beat despite ${label} (${bpm} BPM, 240 beats)`, () => {
      // It used to slide the whole grid onto the louder onset class (-0.381
      // beat for the swing, -0.25 beat for the anticipation).
      const { x, beats, period } = louderElsewhere(bpm, 240, at);
      const res = relockBeats(beats, [x], SR);
      const worst = Math.max(...res.times.map((t, i) => Math.abs(t - beats[i]) / period));
      assert.ok(worst < 0.02, `relock moved a beat by ${worst.toFixed(3)} beat`);
      const fin = refineBeats(res.times, [x], SR);
      const err = Math.max(...fin.times.map((t, i) => Math.abs(t - beats[i]) * 1000));
      assert.ok(err < 5, `after refine the worst beat is ${err.toFixed(1)} ms off`);
    });
  }
}

test('regression: a fading outro does not drag the grid onto the louder off-beat', () => {
  // The re-lock's envelope used one silence floor per ~12 s chunk, so a fade
  // lowered its own floor and the off-beats took over (swing-Dm-88's outro).
  const n = 160;
  const { x, beats, period } = louderElsewhere(88, n, 0.62, { gain: (k) => (k < 100 ? 1 : 10 ** ((-50 * (k - 100)) / (n - 100) / 20)) });
  const res = relockBeats(beats, [x], SR);
  const worst = Math.max(...res.times.map((t, i) => Math.abs(t - beats[i]) / period));
  assert.ok(worst < 0.02, `relock moved a beat by ${worst.toFixed(3)} beat`);
});

test('relock follows a drift away from the grid and back (Hyrule Castle\'s shape, 0.36 beat at worst)', () => {
  const bpm = 78, period = 60 / bpm, n = 240;
  const x = new Float32Array(Math.round((n * period + 3) * SR)), grid = [], truth = [];
  for (let k = 0; k < n; k++) {
    const t = 0.8 + k * period - 0.36 * period * Math.sin((Math.PI * k) / n) ** 2;
    truth.push(t); grid.push(0.8 + k * period);
    burst(x, t, 0.6, k + 1, { tauMs: 30, lenMs: 120 });
    burst(x, t + 0.5 * period, 0.3, k + 333, { tauMs: 30, lenMs: 120 });
  }
  assert.ok(Math.max(...grid.map((t, i) => Math.abs(t - truth[i]))) > 0.25, 'the test grid really drifts');
  const res = relockBeats(grid, [x], SR);
  const err = Math.max(...res.times.map((t, i) => Math.abs(t - truth[i]) * 1000));
  assert.ok(err < 10, `worst beat after relock ${err.toFixed(1)} ms off`);
});

test('relock carries the drift rate across a stretch with no onsets (a pad or a break)', () => {
  // Steady beats with a 24-beat silent gap; the analysed grid runs 0.4%
  // fast. Holding the offset through the gap (the old path) lets the grid
  // drift ~57 ms by its end; the line between the windows either side
  // (bridgeGaps) keeps the unheard beats where the music's tempo puts them.
  const period = 0.6, count = 120, gap0 = 48, gap1 = 72;
  const truth = Array.from({ length: count }, (_, i) => 0.4 + i * period);
  const x = render('kick', truth.filter((_, i) => i < gap0 || i >= gap1), { seconds: 0.4 + count * period + 1 });
  const grid = truth.map((_, i) => 0.4 + i * period * 0.996);
  const gapErr = (times) => Math.max(...times.slice(gap0, gap1).map((t, i) => Math.abs(t - truth[gap0 + i]))) * 1000;
  const held = relockBeats(grid, [x], SR, { bridgeEvidence: 0 });
  const res = relockBeats(grid, [x], SR);
  assert.ok(gapErr(held.times) > 30, `without bridging the gap drifts ${gapErr(held.times).toFixed(1)} ms`);
  assert.ok(gapErr(res.times) < 8, `bridged gap error ${gapErr(res.times).toFixed(1)} ms`);
  const heard = res.times.map((t, i) => (i < gap0 || i >= gap1 ? Math.abs(t - truth[i]) * 1000 : 0));
  assert.ok(Math.max(...heard) < 25, `worst heard beat ${Math.max(...heard).toFixed(1)} ms`);
});

test('a gap does not let relock wander onto a louder swung off-beat when the music returns', () => {
  // Through a silent window the path may drift freely; after it, the on-beat
  // peak is still where midio's phase is, and the path must stay on it.
  const { x, beats, period } = louderElsewhere(100, 160, 0.62);
  const g0 = Math.round(beats[60] * SR), g1 = Math.round(beats[84] * SR);
  x.fill(0, g0, g1);
  const res = relockBeats(beats, [x], SR);
  const worst = Math.max(...res.times.map((t, i) => Math.abs(t - beats[i]) / period));
  assert.ok(worst < 0.02, `relock moved a beat by ${worst.toFixed(3)} beat`);
});

test('relock: the async form gives the same grid', async () => {
  const { x, beats } = louderElsewhere(120, 64, 0.5);
  const drifted = beats.map((t, i) => t + 0.002 * i);
  const a = relockBeats(drifted, [x], SR);
  let yields = 0;
  const b = await relockBeatsAsync(drifted, [x], SR, {}, { maybeYield: async () => { yields++; } });
  assert.deepEqual(b.times, a.times);
  assert.ok(yields > 1);
});

test('regression: a clear onset inside the window moves the beat even with a louder onset just outside it', () => {
  // Contract: the strongest peak within +/-30 ms. A louder hit 100 ms later
  // used to block every move ('not-strongest').
  const beats = Array.from({ length: 40 }, (_, k) => 0.5 + 0.5 * k);
  const x = new Float32Array(Math.round(21 * SR));
  beats.forEach((b, k) => { burst(x, b + 0.012, 0.3, k + 1, { tauMs: 15, lenMs: 60 }); burst(x, b + 0.1, 0.9, k + 1000, { tauMs: 15, lenMs: 60 }); });
  const res = refineBeats(beats, [x], SR);
  assert.equal(res.stats.moved, beats.length, JSON.stringify(res.stats.reasons));
  const err = res.times.map((t, i) => Math.abs(t - beats[i] - 0.012) * 1000);
  assert.ok(Math.max(...err) < 2, `worst ${Math.max(...err).toFixed(2)} ms from the onset`);
});

test('the silence floor is one level for the whole song: faint noise after loud music has no onsets', () => {
  // 10 s of loud bursts, then 10 s of noise ~58 dB under the song's mean
  // level (below the -45 dB floor). Measured against its
  // own level the noise flickers by several dB; against the song's level it
  // is all below the floor.
  const x = new Float32Array(20 * SR), r = rng(5);
  for (let k = 0; k < 20; k++) burst(x, 0.25 + 0.5 * k, 0.8, k + 1);
  for (let i = 10 * SR; i < x.length; i++) x[i] = 0.0002 * r();
  const A = createOnsetAnalyzer([x], SR);
  const t0 = 14, frames = Math.round(2 / A.hopSec);
  const local = onsetEnvelope(A, t0, frames);
  const song = onsetEnvelope(A, t0, frames, { refPower: referencePower(A) });
  const mean = (e) => e.reduce((a, b) => a + b, 0) / e.length;
  assert.ok(mean(local) > 1, `own-level floor: mean rise ${mean(local).toFixed(2)} dB`);
  assert.ok(mean(song) < 0.05, `song-level floor: mean rise ${mean(song).toFixed(3)} dB`);
  // And no beat in the noise moves.
  const beats = Array.from({ length: 18 }, (_, k) => 10.33 + 0.5 * k);
  const res = refineBeats(beats, [x], SR);
  assert.equal(res.stats.moved, 0, JSON.stringify(res.stats.reasons));
});

// Review finding: Chrome's decoder scales positive samples by 32768/32767,
// and from that midio builds 80 bars instead of 81, re-anchoring its last
// bar (four beats at 808 ms) just before the end. The relock could only
// follow that by a jump the last windows never paid for, so the browser's
// tail ended 78-103 ms late.
{
  const { default: fs } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { decodeFile, hasTool } = await import('../../tools/lib/node-audio.mjs');
  const here = fileURLToPath(new URL('./', import.meta.url));
  const flac = `${here}../../fixtures/hyrule_castle.flac`;
  const skip = (!fs.existsSync(flac) && 'fixtures/ missing (npm run fixtures)') || (!hasTool('ffmpeg') && 'ffmpeg not on PATH');
  test('relock follows a midio re-anchor at the end of the song (Hyrule Castle as Chrome decodes it)', { skip }, async () => {
    const data = JSON.parse(fs.readFileSync(`${here}data/hyrule-chrome-grid.json`, 'utf8'));
    const dec = await decodeFile(flac);
    const ch = dec.channels.map((c) => c.map((v) => (v > 0 ? (v * 32768) / 32767 : v)));
    const rl = relockBeats(data.times, ch, dec.sampleRate);
    const rf = refineBeats(rl.times, ch, dec.sampleRate);
    const ref = data.reference, lastRef = ref.at(-1);
    const errs = [];
    for (const t of rf.times) {
      if (t < ref[0] - 0.1 || t > lastRef + 0.1) continue;
      let best = Infinity;
      for (const r of ref) if (Math.abs(t - r) < Math.abs(best)) best = t - r;
      errs.push(Math.round(best * 1000));
    }
    assert.ok(errs.length >= ref.length - 1, `beats in the tail: ${errs.length}`);
    assert.ok(errs.every((e) => Math.abs(e) <= 70), `tail errors (ms): ${errs.join(' ')}`);
    assert.ok(Math.abs(rl.windows.at(-1).offsetBeats) < 0.06, `last window offset ${rl.windows.at(-1).offsetBeats}`);
  });
}
